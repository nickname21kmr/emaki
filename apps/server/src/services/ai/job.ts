/**
 * 后台任务「查 AI 标注」（JOB_KINDS['ai-check']，io 道；「AI 图」插件启用了才跑，docs/plugins.md 12.13）：
 * 图库里还没有结论的 Pixiv 投稿，去 Pixiv 取投稿信息（匿名，和 Pixiv 补充同一个接口，一秒一个），看官方的 AI 标注和标签，
 * 结论记进 pixiv_ai_posts（domain/ai/marks.ts）。
 *
 * - 补充角色时已经取过、缓存里带着 aiType 的投稿直接用缓存，不再联网；
 * - 投稿不在了（删了、私密）：记进「不可访问」（和 Pixiv 补充共用，以后谁都不再请求），以前存过投稿信息的看标签；
 * - Pixiv 拒绝这一个投稿：记成没有 AI 标注（以前存过标签的看标签），不再请求；
 * - 断网、超时这类：这个投稿退避 30 分钟，连续 3 个失败就停下这一轮；访问受限（401、403、429）马上停下。
 */
import { setTimeout as sleep, setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { JobContext } from '../../core/jobs.ts';
import type { SqliteContext } from '../../datasource/sqlite/context.ts';
import { iso } from '../../datasource/sqlite/sql.ts';
import { aiOfArtwork, pendingAiPosts, savePixivAi, type PixivAiResult } from '../../domain/ai/marks.ts';
import { cachedArtwork, markPixivPostUnavailable } from '../../domain/evidence/pixiv.ts';
import { PixivAccessError, PixivClient, PixivPostError } from '../pixiv/client.ts';

/** 请求失败的投稿退避多久（这期间自动排的任务不挑它） */
const RETRY_BACKOFF = 30 * 60_000;
const backoff = new Map<string, number>();

/** 待查的投稿（去掉退避中的） */
export function readyAiPosts(ctx: SqliteContext): string[] {
  const now = Date.now();
  for (const [id, until] of backoff) if (until <= now) backoff.delete(id);
  return pendingAiPosts(ctx.db).filter((p) => !backoff.has(p));
}

export async function syncAiMarks(
  ctx: SqliteContext,
  job: JobContext,
  client: Pick<PixivClient, 'artwork'> = new PixivClient(),
  intervalMs = 1000,
): Promise<string> {
  const { db } = ctx;
  const posts = readyAiPosts(ctx);
  let checked = 0, ai = 0, requested = 0, cached = 0, gone = 0, failed = 0;
  const summary = () =>
    `AI 标注：查了 ${checked} 个投稿 · 是 AI 的 ${ai} 个 · 联网查询 ${requested} 个 · 复用缓存 ${cached} 个${gone ? ` · 投稿不在了 ${gone} 个` : ''}${failed ? ` · 失败 ${failed} 个` : ''}`;
  if (!posts.length) return summary();
  job.setTotal(posts.length);
  let consecutiveFailures = 0;
  const unavailable = db.prepare('SELECT 1 FROM pixiv_unavailable_posts WHERE post_id = ?').pluck();
  for (const postId of posts) {
    job.signal.throwIfAborted();
    const artwork = cachedArtwork(db, postId);
    let result: PixivAiResult | null = null;
    // 补充角色时取过、带着官方标注的，或者投稿已经不在了（只剩以前存的标签）：用缓存
    if (artwork && (artwork.aiType !== undefined || unavailable.get(postId))) {
      cached++;
      result = aiOfArtwork(artwork);
      await yieldToEventLoop(undefined, { signal: job.signal });
    } else {
      if (requested && intervalMs) await sleep(intervalMs, undefined, { signal: job.signal });
      // 同道有更急的任务（扫描、缩略图、查重、补充角色）：让出，没查的下一轮接着查
      if (job.shouldYield()) {
        job.requeue();
        return `${summary()}（已让出，稍后继续）`;
      }
      job.setMessage(`查 Pixiv 的 AI 标注 ${checked + 1}/${posts.length} · ${summary()}`);
      requested++;
      try {
        const fetched = await client.artwork(postId, job.signal);
        job.signal.throwIfAborted();
        if (fetched) result = aiOfArtwork(fetched);
        else {
          gone++;
          ctx.apply(() => markPixivPostUnavailable(db, postId, iso(ctx.clock())));
          // 以前存过投稿信息的看标签（官方标注不认旧缓存：那时候还没存它）
          if (artwork) result = aiOfArtwork({ tags: artwork.tags });
        }
        consecutiveFailures = 0;
      } catch (error) {
        job.signal.throwIfAborted();
        failed++;
        console.warn(`[ai-check] ${postId}: ${String(error)}`);
        if (error instanceof PixivAccessError) throw new Error(`${summary()}；${error.message}`);
        if (error instanceof PixivPostError) {
          // Pixiv 明确拒绝这个投稿：记成没有官方标注，不再请求
          result = artwork ? aiOfArtwork({ tags: artwork.tags }) : { ai: false, aiType: null, tag: null };
        } else {
          backoff.set(postId, Date.now() + RETRY_BACKOFF);
          if (++consecutiveFailures >= 3) throw new Error(`${summary()}；${(error as Error).message}`);
          job.advance(1, summary());
          continue;
        }
      }
    }
    if (result) {
      const r = result;
      ctx.apply(() => savePixivAi(ctx, postId, r, iso(ctx.clock())));
      checked++;
      if (r.ai) ai++;
    }
    job.advance(1, summary());
  }
  return summary();
}
