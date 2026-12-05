/**
 * 「AI 图」插件（内置，默认停用，2026-12-05，docs/plugins.md 12.13）：一张图算不算 AI 图。表 pixiv_ai_posts、image_ai_marks 只在这里写。
 *
 * 和「原创」平级但互相独立（AI 画的初音还是初音，不影响认角色），不是内容类型。一张图的结论按先后：
 * 1. 你手动改的（image_ai_marks：标成 AI / 不是 AI），之后自动的不再改它；
 * 2. Pixiv 投稿的结论（pixiv_ai_posts）：Pixiv 官方的 AI 标注（aiType，2022 年 10 月起投稿时必须选）为准，
 *    官方标了「不是 AI」的就不是；官方没标过的（更早的投稿、取不到的已删投稿）看投稿标签里有没有 AIイラスト、NovelAI 这类；
 * 3. 都没有就不是。不是 Pixiv 的图只能手动标。
 *
 * 插件停用时这里的数据留着，界面上一律不显示、查询不用它（启用状态由调用方按 Plugins.builtinEnabled 判断）。
 */
import type { ImageAiMark } from '@emaki/shared';
import type { Db } from '../../db/connection.ts';
import type { UndoRecorder } from '../../datasource/sqlite/undo.ts';
import { currentActor } from '../../propagation/actor.ts';
import { stmt, type DomainTx } from '../tx.ts';

/**
 * 投稿标签里认作 AI 的（比对前 NFKC、小写、去掉空格、下划线、连字符、中点）。只收明确说 AI 生成、或者是生成工具名的；
 * 单独的「AI」不算（星野アイ这类角色名、「AI」题材的图）
 */
const AI_TAGS = new Set(
  [
    'AIイラスト',
    'AI生成',
    'AI生成イラスト',
    'AI生成画像',
    'AI画像',
    'AIグラビア',
    'AIart',
    'AI artwork',
    'AI-generated',
    'AI绘画',
    'AI繪畫',
    'AI绘图',
    'AI繪圖',
    'AI作画',
    'NovelAI',
    'NovelAIDiffusion',
    'StableDiffusion',
    'Midjourney',
    'nijijourney',
    'WaifuDiffusion',
  ].map((t) => tagKey(t)),
);

function tagKey(tag: string): string {
  return tag.normalize('NFKC').toLowerCase().replace(/[\s_\-・]/g, '');
}

/** 标签里第一个 AI 标签（原样返回，给人看）；没有是 null */
export function aiTagOf(tags: readonly string[]): string | null {
  return tags.find((t) => AI_TAGS.has(tagKey(t))) ?? null;
}

/** 一个投稿的结论 */
export interface PixivAiResult {
  ai: boolean;
  /** Pixiv 官方的 AI 标注：0 没标过、1 不是、2 是；取不到（只有以前存下的标签）是 null */
  aiType: 0 | 1 | 2 | null;
  tag: string | null;
}

/** 投稿信息 → 结论：官方标注为准，官方没标过的看标签 */
export function aiOfArtwork(artwork: { aiType?: number; tags: { tags: { tag: string }[] } }): PixivAiResult {
  const aiType = artwork.aiType === 0 || artwork.aiType === 1 || artwork.aiType === 2 ? artwork.aiType : null;
  const tag = aiTagOf(artwork.tags.tags.map((t) => t.tag));
  return { ai: aiType === 2 || (aiType !== 1 && tag !== null), aiType, tag };
}

/** 记下一个投稿的结论，返回这个投稿在图库里的图（声明变化用） */
export function savePixivAi(tx: DomainTx, postId: string, r: PixivAiResult, at: string): number[] {
  stmt(
    tx.db,
    `INSERT INTO pixiv_ai_posts (post_id, ai, ai_type, tag, checked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(post_id) DO UPDATE SET ai = excluded.ai, ai_type = excluded.ai_type, tag = excluded.tag, checked_at = excluded.checked_at`,
  ).run(postId, r.ai ? 1 : 0, r.aiType, r.tag, at);
  const ids = stmt(tx.db, "SELECT id FROM images WHERE source_site = 'pixiv' AND source_post_id = ?").pluck().all(postId) as number[];
  if (ids.length) tx.changed({ type: 'curation.aiChanged', ids });
  return ids;
}

/**
 * 还要去查的投稿（i 是 v_counted_images 的别名）：Pixiv 来源、还没有结论的；记在「不可访问」里的（删了、私密）
 * 只有以前存下了投稿信息时才查（只能看标签）
 */
const AI_PENDING = `i.source_site = 'pixiv' AND i.source_post_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM pixiv_ai_posts a WHERE a.post_id = i.source_post_id)
  AND (NOT EXISTS (SELECT 1 FROM pixiv_unavailable_posts u WHERE u.post_id = i.source_post_id)
    OR EXISTS (SELECT 1 FROM pixiv_artwork_cache c WHERE c.post_id = i.source_post_id))`;

/** 待查的投稿号：最近入库的先查（新下载的图先有结论） */
export function pendingAiPosts(db: Db): string[] {
  return stmt(db, `SELECT i.source_post_id FROM v_counted_images i WHERE ${AI_PENDING} GROUP BY 1 ORDER BY MAX(i.added_at) DESC, 1 DESC`)
    .pluck()
    .all() as string[];
}

export function pendingAiCount(db: Db): number {
  return stmt(db, `SELECT COUNT(DISTINCT i.source_post_id) FROM v_counted_images i WHERE ${AI_PENDING}`).pluck().get() as number;
}

/**
 * 手动改：true 标成 AI、false 不是 AI、null 恢复自动判断（删掉手动的那一行）。能撤销，声明 curation.aiChanged
 */
export function setManualAi(tx: DomainTx, u: UndoRecorder | null, ids: number[], value: boolean | null, at: string, actor: string = currentActor()): void {
  if (!ids.length) return;
  const json = JSON.stringify(ids);
  u?.set('image_ai_marks', 'image_id IN (SELECT value FROM json_each(?))', [json]);
  if (value === null) stmt(tx.db, 'DELETE FROM image_ai_marks WHERE image_id IN (SELECT value FROM json_each(?))').run(json);
  else
    stmt(
      tx.db,
      `INSERT INTO image_ai_marks (image_id, ai, actor, at) SELECT value, ?, ?, ? FROM json_each(?) WHERE true
       ON CONFLICT(image_id) DO UPDATE SET ai = excluded.ai, actor = excluded.actor, at = excluded.at`,
    ).run(value ? 1 : 0, actor, at, json);
  tx.changed({ type: 'curation.aiChanged', ids });
}

/** 看图器上的结论和依据 */
export function imageAi(db: Db, id: number): ImageAiMark {
  const r = stmt(
    db,
    `SELECT m.ai AS manual, p.ai AS auto, p.ai_type AS aiType, p.tag,
       (i.source_site = 'pixiv' AND i.source_post_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pixiv_unavailable_posts u WHERE u.post_id = i.source_post_id)) AS pixiv
     FROM images i
     LEFT JOIN image_ai_marks m ON m.image_id = i.id
     LEFT JOIN pixiv_ai_posts p ON i.source_site = 'pixiv' AND p.post_id = i.source_post_id
     WHERE i.id = ?`,
  ).get(id) as { manual: number | null; auto: number | null; aiType: number | null; tag: string | null; pixiv: number } | undefined;
  if (!r) return { ai: false, source: null, tag: null, pending: false };
  if (r.manual !== null) return { ai: r.manual === 1, source: 'manual', tag: null, pending: false };
  // 没有结论：Pixiv 的图（投稿还在）是还没查；投稿不在了、没存过投稿信息的，查不到了
  if (r.auto === null) return { ai: false, source: null, tag: null, pending: r.pixiv === 1 };
  if (r.auto === 1) return r.aiType === 2 ? { ai: true, source: 'pixiv', tag: null, pending: false } : { ai: true, source: 'tag', tag: r.tag, pending: false };
  return { ai: false, source: r.aiType === 1 ? 'pixiv' : null, tag: null, pending: false };
}
