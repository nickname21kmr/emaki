/**
 * Pixiv 补充的第二步：Pixiv 没认出来的图，按投稿号去 Danbooru 找同一张图（domain/evidence/danbooruMirror.ts），
 * 把 Danbooru 人工标的角色写成证据（来源 danbooru）；关联由反应 reevaluateAuto 按 decideAuto 决定。
 * 一轮加的关联记成一条「自动改动」（change_log pixiv-sync，payload 带 provider: 'danbooru'），设置里能撤回。
 * Danbooru 连不上时这轮停下、下次再查（和 Pixiv 补充里的 Danbooru 在线发现一样降级）。
 */
import type { JobContext } from '../../core/jobs.ts';
import { recordChange, type PixivPayload } from '../../datasource/sqlite/changeLog.ts';
import type { SqliteContext } from '../../datasource/sqlite/context.ts';
import { iso } from '../../datasource/sqlite/sql.ts';
import type { CharacterCatalog } from '../../domain/catalog/characterCatalog.ts';
import {
  MIRROR_CONFIDENCE,
  mirrorCharactersFor,
  mirrorImages,
  pendingMirrorPosts,
  saveMirror,
  toMirrorPosts,
  type MirrorPost,
} from '../../domain/evidence/danbooruMirror.ts';
import { replaceEvidence } from '../../domain/evidence/store.ts';
import { DanbooruError, type DanbooruClient } from '../danbooru/client.ts';

export async function syncDanbooruMirror(
  ctx: SqliteContext,
  job: JobContext,
  makeCatalog: () => { catalog: CharacterCatalog },
  client: Pick<DanbooruClient, 'postsByPixivId'>,
): Promise<string> {
  const { db } = ctx;
  const posts = pendingMirrorPosts(db, ctx.clock());
  if (!posts.length) return '';
  let checked = 0, found = 0, linked = 0;
  const summary = () => `Danbooru 同图：查了 ${checked} 个投稿 · 有转载的 ${found} 个 · 关联 ${linked} 张`;
  job.setTotal(posts.length);
  const roundLinks = db.prepare(`SELECT image_id, character_id, added_at FROM image_characters
    WHERE image_id IN (SELECT value FROM json_each(@ids)) AND decision='auto' AND evidence_provider='danbooru' AND added_at >= @since`);
  const round: PixivPayload = { links: [], originals: [], provider: 'danbooru' };
  try {
    for (const postId of posts) {
      job.signal.throwIfAborted();
      // 同道有更急的任务：让出，没查的投稿下一轮接着查
      if (job.shouldYield()) {
        job.requeue();
        return `${summary()}（已让出，稍后继续）`;
      }
      job.setMessage(`在 Danbooru 上找同一张图 ${checked + 1}/${posts.length} · ${summary()}`);
      let mirror: MirrorPost[];
      try {
        mirror = toMirrorPosts(postId, await client.postsByPixivId(postId, job.signal));
      } catch (error) {
        job.signal.throwIfAborted();
        if (error instanceof DanbooruError) return `${summary()}（Danbooru 连不上，剩下的下次再查：${error.message}）`;
        throw error;
      }
      checked++;
      if (mirror.some((p) => p.characters.length)) found++;
      const at = iso(ctx.clock());
      const { catalog } = makeCatalog();
      const ids = ctx.apply(() => {
        saveMirror(db, postId, mirror, at);
        const items = mirrorImages(db, postId)
          .map((img) => ({
            imageId: img.id,
            at,
            original: false,
            characters: [...new Set(mirrorCharactersFor(postId, img.relPath, mirror).map((t) => catalog.normalizeTag(t)))]
              .map((tag) => ({ tag, score: MIRROR_CONFIDENCE })),
          }))
          .filter((x) => x.characters.length);
        replaceEvidence(ctx, null, 'danbooru', items);
        return items.map((x) => x.imageId);
      });
      if (ids.length) {
        const added = roundLinks.all({ ids: JSON.stringify(ids), since: at }) as { image_id: number; character_id: number; added_at: string }[];
        round.links.push(...added.map((l) => [l.image_id, l.character_id, l.added_at] as [number, number, string]));
        linked += new Set(added.map((l) => l.image_id)).size;
      }
      job.advance(1, summary());
    }
  } finally {
    recordMirrorRound(ctx, round);
  }
  return summary();
}

/** 一轮加了关联就记一条（和 Pixiv 补充同一类，撤回时按来源 danbooru 精确去掉） */
function recordMirrorRound(ctx: SqliteContext, round: PixivPayload): void {
  if (!round.links.length) return;
  const images = new Set(round.links.map((l) => l[0])).size;
  const chars = [...new Set(round.links.map((l) => l[1]))];
  const names = ctx.db
    .prepare('SELECT name FROM characters WHERE id IN (SELECT value FROM json_each(?)) ORDER BY name LIMIT 3')
    .pluck()
    .all(JSON.stringify(chars)) as string[];
  recordChange(ctx, 'pixiv-sync', `Pixiv 补充（Danbooru 上的同一张图）：给 ${images} 张图加了角色（${names.join('、')}${chars.length > 3 ? ` 等 ${chars.length} 个` : ''}）`, round, {
    count: images,
    hint: `撤回这轮按 Danbooru 同图加的角色（${images} 张图）。`,
  });
}
