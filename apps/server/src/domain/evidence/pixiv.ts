/**
 * Pixiv 证据的存储（docs/core-architecture.md 第 2.1 节，P3b）：投稿缓存、待查记录、不可访问的投稿，以及把匹配结果写成证据。
 * pixiv_artwork_cache / pixiv_character_checks / pixiv_unavailable_posts 只在 domain/evidence/ 里写。
 *
 * Pixiv 只负责把投稿标签解释成「候选 + 置信度」证据，外加原创信号（附录 #2）：匹配器确认对上的候选置信度是 1，
 * 只是候选（有歧义、作品对不上、多页多角色……）的是 0，同一作品别的页已经认出来的候选也算确认（corroboratedCandidate）；采不采纳由 decideAuto 按设置里 Pixiv 的自动阈值决定
 * （没单独设就用 autoAcceptThreshold），不再有自己的 automatic 判断和写死的 0.8。
 *
 * 资格（要不要联网去查）和模型一致：插画、漫画（动的插画、动的漫画也在内，D5；漫画页不看「未识别里也列出漫画页」，附录 #1）、没放下、
 * 不在整本处理的合集里、不在漫画区、来源是 Pixiv 投稿、还没有角色、投稿不是明确不存在的。模型分数落在哪一档都不影响。
 */
import { z } from 'zod';
import type { Db } from '../../db/connection.ts';
import { PixivArtworkSchema } from '../../services/pixiv/client.ts';
import { CharacterCatalog } from '../catalog/characterCatalog.ts';
import { stmt } from '../tx.ts';
import type { CharacterCandidate } from './store.ts';
import { ART_SCOPE, NO_CHARACTER } from '../../readmodel/terms.ts';

/** Pixiv 证据的置信度 */
export const PIXIV_CONFIDENCE = {
  /** 匹配器确认对上（投稿标签明确是这个角色、作品吻合、没有歧义） */
  confirmed: 1,
  /** 只是候选：等人确认 */
  candidate: 0,
} as const;

/**
 * 能去查 Pixiv 的图（i 是 v_counted_images 的别名），不看原创：逐张找角色的图（ART_SCOPE：插画、漫画，不在整本处理的合集里、不在漫画区）、
 * 没放下、没有角色，来源是 Pixiv 投稿、投稿不是明确不存在的
 */
export const PIXIV_ELIGIBLE_BASE = `i.source_site='pixiv' AND i.source_post_id IS NOT NULL AND i.shelved_at IS NULL
  AND ${ART_SCOPE} AND ${NO_CHARACTER('i')}
  AND NOT EXISTS (SELECT 1 FROM pixiv_unavailable_posts p WHERE p.post_id=i.source_post_id)`;
export const PIXIV_ELIGIBLE = `${PIXIV_ELIGIBLE_BASE} AND i.original_at IS NULL`;
/** 登记了、还没查的：用内容哈希识别文件版本，改时间或移动文件不会让记录失效。 */
export const PIXIV_PENDING = `${PIXIV_ELIGIBLE} AND EXISTS (SELECT 1 FROM pixiv_character_checks p WHERE p.image_id=i.id
  AND p.checked_at IS NULL AND p.post_id=i.source_post_id AND p.sha256=i.sha256)`;

/**
 * 登记待查：ids 给了 = 自动登记（只登记这些图、只在投稿或文件变了时重来）；不给 = 显式补跑，还重查未匹配、失败、跳过，
 * 以及仍留着 Pixiv 建议的图。用户撤掉过的（dismissed）、关联上了的、标了原创的不重来
 */
export function queuePixivImages(db: Db, ids?: number[]): void {
  const automatic = ids !== undefined;
  db.prepare(`INSERT INTO pixiv_character_checks(image_id,post_id,sha256)
    SELECT i.id,i.source_post_id,i.sha256 FROM v_counted_images i WHERE ${PIXIV_ELIGIBLE}
    ${automatic ? 'AND i.id IN (SELECT value FROM json_each(?))' : ''}
    ON CONFLICT(image_id) DO UPDATE SET post_id=excluded.post_id,sha256=excluded.sha256,checked_at=NULL,result=NULL
    WHERE pixiv_character_checks.post_id<>excluded.post_id OR pixiv_character_checks.sha256<>excluded.sha256
    ${automatic ? '' : `OR COALESCE(pixiv_character_checks.result,'') NOT IN ('linked','original','suggested','dismissed')
      OR (pixiv_character_checks.result='suggested' AND EXISTS
        (SELECT 1 FROM v_character_suggestions cs WHERE cs.image_id=excluded.image_id))`}`)
    .run(...(automatic ? [JSON.stringify(ids)] : []));
}

/** 以前只查静态图时漏掉的动图补登记（有资格的动图：动的插画、漫画） */
export function queueUnseenPixivAnimations(db: Db): void {
  const ids = db
    .prepare(
      `SELECT i.id FROM v_counted_images i WHERE ${PIXIV_ELIGIBLE}
       AND i.animated = 1 AND i.tagged_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pixiv_character_checks p WHERE p.image_id=i.id)`,
    )
    .pluck()
    .all() as number[];
  if (ids.length) queuePixivImages(db, ids);
}

/** 显式刷新：只清这一轮真的会处理的投稿的缓存 */
export function clearPendingPixivCache(db: Db): void {
  db.prepare(`DELETE FROM pixiv_artwork_cache WHERE post_id IN (SELECT i.source_post_id FROM v_counted_images i WHERE ${PIXIV_PENDING})`).run();
}

/** 记下这张图查过了：result 是这轮 Pixiv 给的结论（linked 确认、original 原创、suggested 只有候选、unmatched、unavailable、skipped） */
export function completePixivCheck(db: Db, imageId: number, at: string, result: string): void {
  stmt(
    db,
    `UPDATE pixiv_character_checks SET checked_at=?,result=? WHERE image_id=?`,
  ).run(at, result, imageId);
}

/** 明确不存在的投稿：之后不再请求 */
export function markPixivPostUnavailable(db: Db, postId: string, at: string): void {
  stmt(db, 'INSERT OR IGNORE INTO pixiv_unavailable_posts(post_id,checked_at) VALUES (?,?)').run(postId, at);
}

// 旧缓存没有请求语言标记。即使这次响应没有译名，也记下已经请求过英文。
// detailsRequested：取的时候已经带上了标题、说明（2026-12-05 以前的缓存没有，只给了候选的投稿补取一次）
const CachedArtwork = PixivArtworkSchema.extend({ englishTagsRequested: z.literal(true).optional(), detailsRequested: z.literal(true).optional() });
type CachedArtwork = z.infer<typeof CachedArtwork>;

/** 投稿缓存：只存来源的元数据，不存匹配结论（本地规则会变） */
export function cachedArtwork(db: Db, id: string): CachedArtwork | undefined {
  const raw = db.prepare('SELECT artwork FROM pixiv_artwork_cache WHERE post_id=?').pluck().get(id) as string | undefined;
  if (raw === undefined) return;
  try {
    const parsed = CachedArtwork.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.id === id) return parsed.data;
  } catch {
    /* 旧的、坏的缓存重新获取 */
  }
}

export function cacheArtwork(db: Db, artwork: CachedArtwork, fetchedAt: string): void {
  db.prepare(`INSERT INTO pixiv_artwork_cache(post_id,artwork,fetched_at) VALUES (?,?,?)
    ON CONFLICT(post_id) DO UPDATE SET artwork=excluded.artwork,fetched_at=excluded.fetched_at`).run(
    artwork.id,
    JSON.stringify(CachedArtwork.parse(artwork)),
    fetchedAt,
  );
}

/** 同一作品里互相印证：这个候选至少在这么多页上已经认出来 */
export const CORROBORATING_PAGES = 3;

/**
 * 同一作品里互相印证（2026-12-04）：Pixiv 只给了候选（多页多个候选、有歧义……），但这个投稿别的页已经认出了其中一个，就是它。
 * 条件：候选里只有这一个在别的页上认出来过（模型认出的、手动关联的、插件给的；不算 Pixiv 自己加的），
 * 至少 CORROBORATING_PAGES 页，而且超过这个投稿在图库里的页数的一半。认出了两个候选的（真的多角色）不动。
 * 返回印证上的候选标签，没有就是 null
 */
export function corroboratedCandidate(db: Db, postId: string, tags: readonly string[]): string | null {
  if (!tags.length) return null;
  const pages = stmt(db, `SELECT COUNT(*) FROM v_counted_images i WHERE i.source_site='pixiv' AND i.source_post_id=?`)
    .pluck().get(postId) as number;
  const recognized = stmt(db, `SELECT COALESCE(c.danbooru_tag,'emaki:character:'||c.id) AS tag, COUNT(DISTINCT ic.image_id) AS n
    FROM image_characters ic JOIN v_counted_images i ON i.id=ic.image_id JOIN characters c ON c.id=ic.character_id
    WHERE i.source_site='pixiv' AND i.source_post_id=? AND NOT (ic.decision='auto' AND ic.evidence_provider='pixiv')
    GROUP BY 1`).all(postId) as { tag: string; n: number }[];
  const hits = recognized.filter((r) => tags.includes(r.tag));
  if (hits.length !== 1) return null;
  const [hit] = hits as [{ tag: string; n: number }];
  return hit.n >= CORROBORATING_PAGES && hit.n * 2 > pages ? hit.tag : null;
}

/**
 * 匹配器的结论 → 角色候选：确认对上的置信度 1、只是候选的 0；自建角色记占位标签和真引用（已经不在的跳过）。
 * 多页投稿里的形态（match.forms）只当候选；同一作品里印证上的（corroborated）算确认
 */
export function pixivCandidates(
  db: Db,
  match: { tags: string[]; automatic: boolean; forms?: string[] },
  corroborated: string | null = null,
): CharacterCandidate[] {
  const scoreOf = (tag: string) =>
    (match.automatic && !match.forms?.includes(tag)) || tag === corroborated ? PIXIV_CONFIDENCE.confirmed : PIXIV_CONFIDENCE.candidate;
  const out: CharacterCandidate[] = [];
  const alive = stmt(db, 'SELECT 1 FROM characters WHERE id = ? AND danbooru_tag IS NULL');
  for (const tag of match.tags) {
    const score = scoreOf(tag);
    if (!CharacterCatalog.isCustomTag(tag)) {
      out.push({ tag, score });
      continue;
    }
    const id = CharacterCatalog.customId(tag);
    if (id !== null && alive.get(id)) out.push({ tag, characterId: id, score });
  }
  return out;
}
