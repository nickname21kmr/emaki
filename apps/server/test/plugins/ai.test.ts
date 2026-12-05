/**
 * 「AI 图」插件（内置，默认停用，docs/plugins.md 12.13）：默认停用时什么都不变；启用后排上「查 AI 标注」，
 * Pixiv 官方标注为准、更早的投稿看标签、删了的看以前存的标签；手动改的优先、能撤销、能恢复自动判断；
 * 未识别里单独一组、图库能筛、看图器写明依据、统计条有张数；停用就停下任务、全部收起。
 */
import type { ImageDetail, ImageItem, Page, PluginsState, UnrecognizedSummary } from '@emaki/shared';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../src/core/events.ts';
import type { JobContext } from '../../src/core/jobs.ts';
import { aiOfArtwork, aiTagOf } from '../../src/domain/ai/marks.ts';
import { cacheArtwork } from '../../src/domain/evidence/pixiv.ts';
import { bulkImagesCall } from '../../src/http/compat.ts';
import { syncAiMarks } from '../../src/services/ai/job.ts';
import { PixivPostError, type PixivArtwork } from '../../src/services/pixiv/client.ts';
import { SqliteDataSource } from '../helpers/client.ts';
import { makeTmpDir } from '../helpers/tmp.ts';

process.env.EMAKI_LOG_LEVEL = 'silent';

const AI = 'core.ai';
let ds: SqliteDataSource;
let ran: string[];
let now = Date.parse('2026-12-05T08:00:00Z');

const art = (id: string, aiType: number | undefined, tags: string[] = []): PixivArtwork => ({
  id,
  pageCount: 1,
  tags: { tags: tags.map((tag) => ({ tag })) },
  ...(aiType !== undefined && { aiType }),
});

beforeEach(async () => {
  ran = [];
  const dir = makeTmpDir('ai-plugin');
  const lib = path.join(dir, 'library');
  mkdirSync(lib);
  // 后台任务不真的跑（不联网）：只记排上了哪种
  ds = await SqliteDataSource.open(new EventBus(), path.join(dir, 'data'), {
    memory: true,
    autoJobs: false,
    importDict: false,
    clock: () => now,
    jobRunner: (kind) => async () => {
      ran.push(kind);
      return '';
    },
  });
  const db = ds.ctx.db;
  const root = db.prepare("INSERT INTO library_roots (path, enabled, content_mode) VALUES (?, 1, 'auto') RETURNING id").pluck().get(lib) as number;
  const ins = db.prepare(
    `INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at, tagged_at,
       content_kind, rating, theme, source_site, source_post_id)
     VALUES (?, ?, ?, ?, 100, 100, 10, 'png', ?, ?, '2026-01-01', '2026-01-02', 'illustration', 'general', 'legs', ?, ?)`,
  );
  // 1：官方标了 AI；2：官方没标过（旧投稿）、有 AI 标签；3：官方标了不是 AI（标签说 NovelAI 也不算）；
  // 4：补充角色时已经取过（缓存带着官方标注）；5：投稿删了、以前存过带 AI 标签的投稿信息；6：不是 Pixiv 的图
  const rows: [number, string | null, string | null][] = [
    [1, 'pixiv', '10000001'],
    [2, 'pixiv', '10000002'],
    [3, 'pixiv', '10000003'],
    [4, 'pixiv', '10000004'],
    [5, 'pixiv', '10000005'],
    [6, null, null],
  ];
  for (const [id, site, post] of rows) ins.run(id, root, `${id}.png`, `${id}.png`, `sha-${id}`, `2026-01-0${id}`, site, post);
});
afterEach(async () => {
  await ds.close();
});

const q = <T = unknown>(name: string, input: unknown = {}) => ds.registry.query<T>(name, input);
const exec = <T = { undoToken?: string; message: string }>(name: string, input: unknown = {}) => {
  now += 1000;
  return ds.registry.execute<T>(name, input);
};
const info = async () => (await q<PluginsState>('plugins.state')).plugins.find((p) => p.id === AI)!;
const ids = async (input: object) => (await q<Page<ImageItem>>('images.list', { limit: 50, ...input })).items.map((i) => Number(i.id)).sort();
const detail = (id: number) => q<ImageDetail>('images.get', { id: String(id) });
const job = (): JobContext => ({
  signal: new AbortController().signal,
  setTotal: vi.fn(),
  advance: vi.fn(),
  setMessage: vi.fn(),
  shouldYield: () => false,
  requeue: vi.fn(),
  yielded: false,
});
/** 假的 Pixiv：按投稿号给投稿信息；null 是投稿不在了 */
const pixiv = (posts: Record<string, PixivArtwork | null | Error>) => ({
  artwork: vi.fn(async (id: string) => {
    const r = posts[id];
    if (r instanceof Error) throw r;
    return r ?? null;
  }),
});
const enable = () => exec('plugins.setEnabled', { id: AI, enabled: true });
async function checkAll() {
  const db = ds.ctx.db;
  cacheArtwork(db, { ...art('10000004', 2), englishTagsRequested: true }, 'x');
  cacheArtwork(db, art('10000005', undefined, ['オリジナル', 'AI生成']), 'x');
  db.prepare("INSERT INTO pixiv_unavailable_posts (post_id, checked_at) VALUES ('10000005', 'x')").run();
  const client = pixiv({
    '10000001': art('10000001', 2),
    '10000002': art('10000002', 0, ['女の子', 'AIイラスト']),
    '10000003': art('10000003', 1, ['NovelAI']),
  });
  const msg = await syncAiMarks(ds.ctx, job(), client, 0);
  return { client, msg };
}

describe('判定', () => {
  it('官方标注为准：2 是、1 不是；没标过（0、取不到）的看标签', () => {
    expect(aiOfArtwork(art('1', 2)).ai).toBe(true);
    expect(aiOfArtwork(art('1', 1, ['AIイラスト'])).ai).toBe(false);
    expect(aiOfArtwork(art('1', 0, ['AIイラスト']))).toEqual({ ai: true, aiType: 0, tag: 'AIイラスト' });
    expect(aiOfArtwork(art('1', undefined, ['ai_generated']))).toMatchObject({ ai: true, aiType: null });
    expect(aiOfArtwork(art('1', 0, ['オリジナル'])).ai).toBe(false);
  });

  it('AI 标签：全角半角、大小写、空格下划线都认；单独的「AI」、带 AI 字样的角色名不算', () => {
    expect(aiTagOf(['ＡＩイラスト'])).toBe('ＡＩイラスト');
    expect(aiTagOf(['Stable Diffusion'])).toBe('Stable Diffusion');
    expect(aiTagOf(['novelAI'])).toBe('novelAI');
    expect(aiTagOf(['AI', '星野アイ', 'AI少女'])).toBeNull();
  });
});

describe('「AI 图」插件', () => {
  it('默认停用：看图器、筛选、未识别、统计都和以前一样', async () => {
    const p = await info();
    expect(p.enabled).toBe(false);
    expect(p.enableNotice).toMatch(/Pixiv/);
    expect((await q<PluginsState>('plugins.state')).disabledEntries).toContain('lightbox.ai');
    await checkAll();
    expect((await detail(1)).ai).toBeNull();
    expect(await ids({ ai: true })).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await q<UnrecognizedSummary>('unrecognized.summary')).art.themes.ai).toBe(0);
    expect((await q<{ images: { ai: number } }>('library.summary')).images.ai).toBe(0);
  });

  it('启用就排上「查 AI 标注」；停用就停', async () => {
    await enable();
    expect((await info()).enabled).toBe(true);
    expect(ran).toContain('ai-check');
    expect(ds.ctx.jobs.list().some((j) => j.kind === 'ai-check')).toBe(true);
    await exec('plugins.setEnabled', { id: AI, enabled: false });
    expect(ds.ctx.jobs.list().filter((j) => j.kind === 'ai-check' && (j.status === 'queued' || j.status === 'running'))).toEqual([]);
  });

  it('查：缓存里带官方标注的不联网、删了的看以前的标签；图库能筛、看图器写明依据、未识别单独一组、统计条有张数', async () => {
    await enable();
    const { client, msg } = await checkAll();
    expect(client.artwork.mock.calls.map((c) => c[0]).sort()).toEqual(['10000001', '10000002', '10000003']);
    expect(msg).toContain('是 AI 的 4 个');
    expect(await ids({ ai: true })).toEqual([1, 2, 4, 5]);
    expect(await ids({ ai: false })).toEqual([3, 6]);
    expect((await detail(1)).ai).toEqual({ ai: true, source: 'pixiv', tag: null, pending: false });
    expect((await detail(2)).ai).toEqual({ ai: true, source: 'tag', tag: 'AIイラスト', pending: false });
    expect((await detail(3)).ai).toEqual({ ai: false, source: 'pixiv', tag: null, pending: false });
    expect((await detail(5)).ai).toMatchObject({ ai: true, source: 'tag', tag: 'AI生成' });
    expect((await detail(6)).ai).toEqual({ ai: false, source: null, tag: null, pending: false });
    const sum = await q<UnrecognizedSummary>('unrecognized.summary');
    expect(sum.art.themes.ai).toBe(4);
    expect(sum.art.themes.legs).toBe(2);
    expect((await q<{ images: { ai: number } }>('library.summary')).images.ai).toBe(4);
    // 查过的不再查
    expect((await syncAiMarks(ds.ctx, job(), client, 0)).startsWith('AI 标注：查了 0 个投稿')).toBe(true);
  });

  it('还没查的 Pixiv 图写「还没查」；投稿不在了记进不可访问、以后不再请求；Pixiv 拒绝的记成没有标注', async () => {
    await enable();
    expect((await detail(1)).ai).toMatchObject({ ai: false, source: null, pending: true });
    const client = pixiv({ '10000001': null, '10000002': new PixivPostError('400'), '10000003': art('10000003', 1), '10000004': art('10000004', 2) });
    await syncAiMarks(ds.ctx, job(), client, 0);
    expect(ds.ctx.db.prepare("SELECT 1 FROM pixiv_unavailable_posts WHERE post_id = '10000001'").get()).toBeTruthy();
    expect((await detail(1)).ai).toMatchObject({ ai: false, pending: false });
    expect((await detail(2)).ai).toMatchObject({ ai: false, pending: false });
    // 五个投稿各请求过一次（10000005 这里也不在了）；再跑一遍一个都不请求
    expect(client.artwork).toHaveBeenCalledTimes(5);
    await syncAiMarks(ds.ctx, job(), client, 0);
    expect(client.artwork).toHaveBeenCalledTimes(5);
  });

  it('手动改的优先，之后查到的不改它；能撤销，能恢复自动判断', async () => {
    await enable();
    await checkAll();
    // 看图器走批量操作的兼容地址：动作 ai → 命令 curation.setAi
    expect(bulkImagesCall({ ids: ['1'], action: { type: 'ai', value: false } })).toEqual({ name: 'curation.setAi', input: { ids: ['1'], value: false } });
    const res = await exec('curation.setAi', { ids: ['1'], value: false });
    expect(await ids({ ai: true })).toEqual([2, 4, 5]);
    expect((await detail(1)).ai).toEqual({ ai: false, source: 'manual', tag: null, pending: false });
    await exec('curation.setAi', { ids: ['6'], value: true });
    expect(await ids({ ai: true })).toEqual([2, 4, 5, 6]);
    await ds.registry.execute('history.undo', { token: res.undoToken });
    expect((await detail(1)).ai).toMatchObject({ ai: true, source: 'pixiv' });
    await exec('curation.setAi', { ids: ['6'], value: 'auto' });
    expect((await detail(6)).ai).toMatchObject({ ai: false, source: null });
  });

  it('插件停用时不能手动标（标了也看不到）', async () => {
    await expect(exec('curation.setAi', { ids: ['1'], value: true })).rejects.toThrow(/没有启用/);
  });

  it('开关是开关：只认 1 和空', async () => {
    await expect(exec('plugins.setSettings', { id: AI, values: { excludeStats: 'yes' } })).rejects.toThrow(/开关/);
    await exec('plugins.setSettings', { id: AI, values: { excludeStats: '1' } });
    expect((await info()).settings).toEqual([
      { id: 'excludeDaily', value: null, filled: false },
      { id: 'excludeStats', value: '1', filled: true },
    ]);
  });
});
