import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openDatabase, type Db } from '../../db/connection.ts';
import { migrate } from '../../db/migrate.ts';
import { EventBus } from '../../core/events.ts';
import { JobQueue, type JobContext } from '../../core/jobs.ts';
import { UndoStack } from '../../core/undo.ts';
import { createContext } from '../../datasource/sqlite/context.ts';
import { ChangeLog } from '../../datasource/sqlite/changeLog.ts';
import { CharacterCatalog } from '../../domain/catalog/characterCatalog.ts';
import { reevaluateAutoReaction } from '../../domain/curation/reevaluate.ts';
import { pendingMirrorCount } from '../../domain/evidence/danbooruMirror.ts';
import { CopyrightResolver } from '../catalog/copyrights.ts';
import { DanbooruError } from '../danbooru/client.ts';
import { syncDanbooruMirror } from './mirror.ts';

const A = 'alice_(game_a)', B = 'bob_(game_b)';
let db: Db;
let ctx: ReturnType<typeof createContext>;
let now: number;
let job: JobContext;
const makeCatalog = () => {
  const copyrights = new CopyrightResolver(db, { [A]: ['game_a'], [B]: ['game_b'] });
  return { catalog: new CharacterCatalog(db, { copyrights }), copyrights };
};
const src = (page: number, post = '12345678') => `https://i.pximg.net/img-original/img/2020/01/01/00/00/00/${post}_p${page}.png`;
const links = () => db.prepare(`SELECT ic.image_id, c.danbooru_tag AS tag, ic.evidence_provider AS provider FROM image_characters ic
  JOIN characters c ON c.id=ic.character_id ORDER BY ic.image_id, tag`).all();
function addImage(id: number, post: string, page: number, result: string | null = 'unmatched') {
  db.prepare(`INSERT INTO images (id,root_id,rel_path,file_name,width,height,bytes,format,sha256,added_at,modified_at,content_kind,source_site,source_post_id)
    VALUES (?,1,?,?,1,1,1,'png',?,'x','x','illustration','pixiv',?)`).run(id, `${post}_p${page}.png`, `${post}_p${page}.png`, `s${id}`, post);
  if (result) db.prepare(`INSERT INTO pixiv_character_checks (image_id,post_id,sha256,checked_at,result) VALUES (?,?,?,'before',?)`).run(id, post, `s${id}`, result);
}

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  db.exec("INSERT INTO library_roots(id,path) VALUES (1,'D:/Pictures')");
  now = Date.parse('2026-12-05T00:00:00Z');
  const bus = new EventBus();
  ctx = createContext({ db, bus, dataDir: '.', clock: () => now, undo: new UndoStack(), jobs: new JobQueue(bus, () => async () => {}) });
  ctx.propagation.register(reevaluateAutoReaction({ catalog: () => makeCatalog().catalog }));
  job = { signal: new AbortController().signal, setTotal: vi.fn(), advance: vi.fn(), setMessage: vi.fn(), shouldYield: () => false, requeue: vi.fn(), yielded: false };
  addImage(1, '12345678', 0);
  addImage(2, '12345678', 1);
});
afterEach(() => db.close());

it('页码对得上的按页给；认不出页的，投稿在 Danbooru 上只标了一个角色时整篇给', async () => {
  const client = { postsByPixivId: vi.fn().mockResolvedValue([{ id: 9, source: src(1), tag_string_character: A }]) };
  const summary = await syncDanbooruMirror(ctx, job, makeCatalog, client);
  expect(client.postsByPixivId).toHaveBeenCalledWith('12345678', expect.anything());
  expect(summary).toContain('关联 2 张');
  expect(links()).toEqual([{ image_id: 1, tag: A, provider: 'danbooru' }, { image_id: 2, tag: A, provider: 'danbooru' }]);
});

it('每页标的角色不同：只按页给；一页标了两个角色时，别的页不跟着给', async () => {
  addImage(3, '12345678', 2);
  const client = { postsByPixivId: vi.fn().mockResolvedValue([
    { id: 9, source: src(0), tag_string_character: A },
    { id: 10, source: src(1), tag_string_character: `${A} ${B}` },
  ]) };
  await syncDanbooruMirror(ctx, job, makeCatalog, client);
  expect(links()).toEqual([
    { image_id: 1, tag: A, provider: 'danbooru' },
    { image_id: 2, tag: A, provider: 'danbooru' },
    { image_id: 2, tag: B, provider: 'danbooru' },
  ]);
});

it('只查 Pixiv 没认出来的：有角色的、Pixiv 确认过的、标了原创的不查；投稿删了的照样查', async () => {
  addImage(3, '45600001', 0, 'linked');
  addImage(4, '78900001', 0, null);
  db.exec("INSERT INTO pixiv_unavailable_posts(post_id,checked_at) VALUES ('78900001','before')");
  addImage(5, '55500001', 0);
  db.exec("UPDATE images SET original_at='x', original_decision='manual' WHERE id=5");
  const client = { postsByPixivId: vi.fn().mockResolvedValue([]) };
  await syncDanbooruMirror(ctx, job, makeCatalog, client);
  expect(client.postsByPixivId.mock.calls.map((c) => c[0])).toEqual(['12345678', '78900001']);
});

it('查过的不重复查；Danbooru 上没有的过 30 天再查', async () => {
  const client = { postsByPixivId: vi.fn().mockResolvedValue([]) };
  await syncDanbooruMirror(ctx, job, makeCatalog, client);
  expect(pendingMirrorCount(db, now)).toBe(0);
  await syncDanbooruMirror(ctx, job, makeCatalog, client);
  expect(client.postsByPixivId).toHaveBeenCalledTimes(1);
  now += 31 * 86_400_000;
  expect(pendingMirrorCount(db, now)).toBe(2);
  await syncDanbooruMirror(ctx, job, makeCatalog, client);
  expect(client.postsByPixivId).toHaveBeenCalledTimes(2);
});

it('Danbooru 连不上：这轮停下，不记查过', async () => {
  const client = { postsByPixivId: vi.fn().mockRejectedValue(new DanbooruError('连不上', 'network')) };
  expect(await syncDanbooruMirror(ctx, job, makeCatalog, client)).toContain('Danbooru 连不上');
  expect(pendingMirrorCount(db, now)).toBe(2);
});

it('一轮记成一条可撤回的改动：撤回只去掉这轮按 Danbooru 加的，记否决，之后不再加回来', async () => {
  const client = { postsByPixivId: vi.fn().mockResolvedValue([{ id: 9, source: src(0), tag_string_character: A }]) };
  await syncDanbooruMirror(ctx, job, makeCatalog, client);
  const log = new ChangeLog(ctx);
  const [entry] = log.list('auto');
  expect(entry).toMatchObject({ kind: 'pixiv-sync', count: 2, revertable: true });
  expect(entry!.summary).toContain('Danbooru 上的同一张图');
  await log.revert(entry!.id);
  expect(links()).toEqual([]);
  expect(db.prepare('SELECT COUNT(*) FROM character_vetoes').pluck().get()).toBe(2);
  // 再查一遍（例如重查期过了）也不会加回来
  db.exec('DELETE FROM danbooru_pixiv_posts');
  db.exec("UPDATE pixiv_character_checks SET result='unmatched'");
  await syncDanbooruMirror(ctx, job, makeCatalog, client);
  expect(links()).toEqual([]);
});
