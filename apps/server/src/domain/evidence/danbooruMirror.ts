/**
 * Danbooru 上的同一张图（证据来源 danbooru，2026-12-05）：Pixiv 没认出来的图（没对上、只给了候选、Pixiv 拒绝，或者投稿已经删了），
 * 按 Pixiv 投稿号去 Danbooru 找转载的帖子，用 Danbooru 人工标的角色当证据。人工标注，置信度 1；采不采纳照样由 decideAuto 按阈值决定。
 *
 * - 每页给什么：帖子来源地址里认得出页码、和这张图同一页的，用那个帖子的角色；认不出页码的图（或者这页 Danbooru 上没有），
 *   只在这个投稿在 Danbooru 上的帖子全都只标了同一个角色时才用它（和 Pixiv 单角色投稿整篇关联一样）。
 * - 查过的结果记在 danbooru_pixiv_posts（不重复查）：Danbooru 上没有的过 MIRROR_RECHECK_DAYS 天再查一次（转载常常晚几天）。
 * 表 danbooru_pixiv_posts 只在这里写。
 */
import type { Db } from '../../db/connection.ts';
import { ART_SCOPE, NO_CHARACTER } from '../../readmodel/terms.ts';
import { pixivPageOf } from '../../services/source/parseSource.ts';
import { stmt } from '../tx.ts';

export const MIRROR_RECHECK_DAYS = 30;
/** Danbooru 人工标注的置信度 */
export const MIRROR_CONFIDENCE = 1;

/** 一个投稿在 Danbooru 上的一个帖子：来源地址里的页码（认不出是 null）和标的角色（Danbooru 标签） */
export interface MirrorPost {
  page: number | null;
  characters: string[];
}

/**
 * 能去 Danbooru 找同一张图的（i 是 v_counted_images 的别名）：Pixiv 来源、逐张找角色的图（ART_SCOPE）、没放下、没有角色、没归原创，
 * 而且 Pixiv 没认出来：检查结果是没对上、只给了候选、Pixiv 拒绝、投稿不在，或者投稿记在「不可访问」里。用户撤回过的（dismissed）不查
 */
export const MIRROR_ELIGIBLE = `i.source_site='pixiv' AND i.source_post_id IS NOT NULL AND i.shelved_at IS NULL
  AND ${ART_SCOPE} AND ${NO_CHARACTER('i')} AND i.original_at IS NULL
  AND (EXISTS (SELECT 1 FROM pixiv_character_checks p WHERE p.image_id=i.id AND p.post_id=i.source_post_id
      AND p.result IN ('unmatched','suggested','skipped','unavailable'))
    OR (EXISTS (SELECT 1 FROM pixiv_unavailable_posts u WHERE u.post_id=i.source_post_id)
      AND NOT EXISTS (SELECT 1 FROM pixiv_character_checks p WHERE p.image_id=i.id AND p.result='dismissed')))`;
/** 还没查过、或者上次 Danbooru 上没有而且过了重查期的 */
const MIRROR_PENDING = `${MIRROR_ELIGIBLE} AND NOT EXISTS (SELECT 1 FROM danbooru_pixiv_posts d WHERE d.post_id=i.source_post_id
  AND (d.posts<>'[]' OR d.checked_at>=@staleBefore))`;

const staleBefore = (now: number) => new Date(now - MIRROR_RECHECK_DAYS * 86_400_000).toISOString();

/** 待查的投稿（按投稿号） */
export function pendingMirrorPosts(db: Db, now: number): string[] {
  return stmt(db, `SELECT DISTINCT i.source_post_id FROM v_counted_images i WHERE ${MIRROR_PENDING} ORDER BY i.source_post_id`)
    .pluck().all({ staleBefore: staleBefore(now) }) as string[];
}

/** 待查的图片数（Pipeline 据此决定要不要排 Pixiv 补充） */
export function pendingMirrorCount(db: Db, now: number): number {
  return stmt(db, `SELECT COUNT(*) FROM v_counted_images i WHERE ${MIRROR_PENDING}`).pluck().get({ staleBefore: staleBefore(now) }) as number;
}

/** 这个投稿现在有资格的图（证据写给它们） */
export function mirrorImages(db: Db, postId: string): { id: number; relPath: string }[] {
  return stmt(db, `SELECT i.id, i.rel_path AS relPath FROM v_counted_images i WHERE ${MIRROR_ELIGIBLE} AND i.source_post_id=?`).all(postId) as {
    id: number;
    relPath: string;
  }[];
}

/** Danbooru 帖子 → 页码和角色（来源地址是这个投稿的原图名时才认页码） */
export function toMirrorPosts(postId: string, posts: { source: string; tag_string_character: string }[]): MirrorPost[] {
  return posts.map((p) => {
    const page = pixivPageOf(p.source.split('?')[0]!);
    return { page: page?.postId === postId ? page.page : null, characters: p.tag_string_character.split(' ').filter(Boolean) };
  });
}

export function saveMirror(db: Db, postId: string, posts: MirrorPost[], at: string): void {
  stmt(db, `INSERT INTO danbooru_pixiv_posts(post_id,checked_at,posts) VALUES (?,?,?)
    ON CONFLICT(post_id) DO UPDATE SET checked_at=excluded.checked_at,posts=excluded.posts`).run(postId, at, JSON.stringify(posts));
}

/** 这张图（图库里的相对路径）该给哪些角色：同一页的帖子；认不出页的，投稿在 Danbooru 上只标了同一个角色时用它 */
export function mirrorCharactersFor(postId: string, relPath: string, posts: readonly MirrorPost[]): string[] {
  const page = pixivPageOf(relPath);
  const own = page?.postId === postId ? posts.filter((p) => p.page === page.page && p.characters.length) : [];
  if (own.length) return [...new Set(own.flatMap((p) => p.characters))];
  const tagged = posts.filter((p) => p.characters.length);
  const all = new Set(tagged.flatMap((p) => p.characters));
  return all.size === 1 && tagged.every((p) => p.characters.length === 1) ? [...all] : [];
}
