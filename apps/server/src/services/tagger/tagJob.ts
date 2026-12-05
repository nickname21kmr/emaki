/**
 * 「识别角色」后台任务：候选图 → 推理子进程 → TagResultWriter 写库。
 * 保持 3 批在途（下一批预处理和本批推理重叠）；可取消、可让出给扫描；DML 子进程崩溃自动转 CPU 重试一次。
 */
import type { ContentKind, Rating, Settings } from '@emaki/shared';
import type { EventBus } from '../../core/events.ts';
import type { JobContext } from '../../core/jobs.ts';
import type { Db } from '../../db/connection.ts';
import { CharacterCatalog } from '../../domain/catalog/characterCatalog.ts';
import { CopyrightResolver, type CopyrightSource } from '../catalog/copyrights.ts';
import { toAbs } from '../fs/paths.ts';
import { analyze, recordCameras } from '../../domain/analysis/analyze.ts';
import { collectingTx } from '../../domain/tx.ts';
import { readCameraFromExif, readJpegExifHead } from '../image/exif.ts';
import type { TagStage } from '../pipeline.ts';
import { VramBusyError } from '../inference/residency.ts';
import { acquireTagger, releaseTagger, shutdownTagger, type TaggerLike, type TaggerStartOptions } from './client.ts';
import { ARTIST_THRESHOLD } from './artists.ts';
import { ensureModelFiles, isModelReady } from './download.ts';
import { clampBatch, findModel, TAGGER_MODELS, type TaggerModelSpec } from './models.ts';
import type { HostItemResult, HostThresholds } from './protocol.ts';
import { NOT_SKIPPED, noteReadFailures, skipIds } from './readBackoff.ts';
import { ResilientTagger } from './resilient.ts';
import { TagResultWriter } from '../../domain/evidence/tagger.ts';
import { POSE_LOW_MIN, POSE_TAGS } from '../../domain/evidence/poseTags.ts';
import type { Change } from '../../propagation/changes.ts';
import { COUNTED, NO_CHARACTER, TAGGABLE } from '../../readmodel/terms.ts';
import { formatEta } from '@emaki/shared';

export interface TagJobDeps {
  db: Db;
  bus: EventBus;
  modelsDir: string;
  /** readSettings(db).tagger（同步） */
  getTaggerSettings(): Settings['tagger'];
  /** 每次任务 new 一个 catalog；T11 / T12 注入升级版 */
  makeCatalog?: () => { catalog: CharacterCatalog; copyrights: CopyrightSource };
  /** 每批写完、同一事务里：声明变化（见 TagResultWriter 的 afterBatchInTx） */
  afterBatchInTx?: (imageIds: number[], changes: Change[]) => void;
  /**
   * 读到的相机交给分析模块写，读到相机的重判类型；fn 在一个事务里执行，声明的变化（image.kindChanged）交给变更传播。
   * 引擎里是 ctx.apply；不给时只开事务、不传播（单元测试）
   */
  applyAnalysis?: (fn: (emit: (c: Change) => void) => void) => void;
  log?: (msg: string) => void;
  now?: () => number;
  // 测试注入
  clientFactory?: (o: TaggerStartOptions) => Promise<TaggerLike>;
  ensureFiles?: typeof ensureModelFiles;
  isModelReady?: typeof isModelReady;
}

/** manual：用户点了「运行识别」（不传时按手动算）。自动排上的不下载还没下载的旧图模型 */
export type TagRunner = (ctx: JobContext, o?: { manual?: boolean }) => Promise<string>;

/** 等 p；取消时马上返回 null，不等它（p 自己接着跑完，结果丢掉） */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * 候选图。分两轮（legacyBefore 为 null 时只有主模型一轮，和以前一样）：
 * - 旧模型轮：没识别过、文件时间早于 @before
 * - 主模型轮：没识别过、文件时间不早于 @before；以及别的模型识别过、没认出角色、文件时间不早于 @before 的（@retryOld = 1 时不看时间）；
 *   以及用户在「未识别」里要求重新识别的（retag = 1，不管之前是哪个模型认的）
 * 两轮都只看计入统计的图（COUNTED），跳过相机照片（@skipCamera = 1）和按漫画导入的文件夹（TAGGABLE，和首页「还没识别」同一份口径）。
 * @before 为 NULL 时主模型轮覆盖全部。
 */
const BASE = `${COUNTED()} AND ${TAGGABLE}`;
const NEWER = '(@before IS NULL OR i.modified_at >= @before)';
const WHERE_PRIMARY = `${BASE} AND (
  (i.tagged_at IS NULL AND ${NEWER})
  OR i.retag = 1
  OR (i.tagged_at IS NOT NULL AND i.tagger_model IS NOT @model AND (${NEWER} OR @retryOld = 1)
      AND ${NO_CHARACTER('i')}))`;
const WHERE_LEGACY = `${BASE} AND i.tagged_at IS NULL AND i.modified_at < @before`;
const count = (where: string) => `SELECT COUNT(*) AS n FROM images i JOIN library_roots r ON r.id = i.root_id WHERE ${where} AND ${NOT_SKIPPED}`;
const batch = (where: string) => `SELECT i.id AS id, r.path AS rootPath, i.rel_path AS relPath, i.format AS format, i.camera AS camera
  FROM images i JOIN library_roots r ON r.id = i.root_id
  WHERE ${where} AND ${NOT_SKIPPED} AND i.id < @beforeId ORDER BY i.id DESC LIMIT @limit`;

/** 这次要跑的几轮：先旧模型（快），再主模型 */
interface Pass {
  spec: TaggerModelSpec;
  where: string;
}
function planPasses(t: Settings['tagger']): Pass[] {
  const primary = findModel(t.model);
  if (!primary) throw new Error(`不支持的模型：${t.model}。可选：${TAGGER_MODELS.map((m) => m.repo).join('、')}`);
  const legacy = t.legacyBefore && t.legacyModel && t.legacyModel !== t.model ? findModel(t.legacyModel) : null;
  return [...(legacy ? [{ spec: legacy, where: WHERE_LEGACY }] : []), { spec: primary, where: WHERE_PRIMARY }];
}
const passParams = (t: Settings['tagger'], p: Pass) => ({
  model: p.spec.repo,
  before: t.legacyBefore && t.legacyModel && t.legacyModel !== t.model && findModel(t.legacyModel) ? t.legacyBefore : null,
  skipCamera: t.skipCameraPhotos === false ? 0 : 1,
  retryOld: t.retryOld ? 1 : 0,
  skip: skipIds(),
});

interface Row {
  id: number;
  rootPath: string;
  relPath: string;
  format: string;
  camera: string | null;
}

/**
 * 同时在途的请求数。子进程推理时 JS 线程是卡住的，新请求只能在两次推理之间交给预处理线程，
 * 所以要提前多发几个；一张一批的模型（PixAI）每个请求只有一张，多给一个
 */
const inFlight = (batchSize: number) => (batchSize === 1 ? 4 : 3);
/** 识别胶卷的 job-item 最短间隔（每秒最多 4 条） */
const ITEM_MS = 250;

const mb = (n: number) => (n / 1048576).toFixed(0);


export function createTagJobRunner(deps: TagJobDeps): TagRunner {
  const { db } = deps;
  const log = deps.log ?? (() => {});
  const factory = deps.clientFactory ?? acquireTagger;
  const ensure = deps.ensureFiles ?? ensureModelFiles;
  const modelReady = deps.isModelReady ?? isModelReady;

  return async (ctx, o = {}) => {
    const manual = o.manual ?? true;
    const t = deps.getTaggerSettings();
    const passes = planPasses(t);
    const counts = passes.map((p) => (db.prepare(count(p.where)).get(passParams(t, p)) as { n: number }).n);
    let grand = counts.reduce((a, b) => a + b, 0);
    const nowIso = () => new Date(deps.now?.() ?? Date.now()).toISOString();
    let doneAll = 0;
    const summaries: string[] = [];
    let yieldedAny = false;
    /** 这一轮已经计进进度的张数（这一轮中途失败时补齐剩下的） */
    let passAdvanced = 0;
    const advance = (n: number, message?: string) => {
      passAdvanced += n;
      ctx.advance(n, message);
    };
    ctx.setTotal(grand);
    for (let k = 0; k < passes.length; k++) {
      if (ctx.signal.aborted) break;
      const legacy = k < passes.length - 1;
      if (counts[k] === 0 && legacy) continue;
      passAdvanced = 0;
      let r: Awaited<ReturnType<typeof runPass>>;
      try {
        r = await runPass(passes[k]!, counts[k]!, legacy);
      } catch (err) {
        // 旧图模型下载不了、起不来：跳过旧图这一轮，主模型那一轮照常跑。显存不够不算起不来：整个任务过一会儿再试
        if (!legacy || ctx.signal.aborted || err instanceof VramBusyError) throw err;
        const left = Math.max(0, counts[k]! - passAdvanced);
        log(`旧图模型那一轮出错，跳过：${(err as Error).message}`);
        summaries.push(`旧图模型用不了，跳过 ${left} 张旧图（${(err as Error).message}）`);
        ctx.advance(left);
        continue;
      }
      if (r.message) summaries.push(r.message);
      if (r.yielded) {
        yieldedAny = true;
        break;
      }
    }
    if (yieldedAny && !ctx.signal.aborted) {
      ctx.requeue();
      return `识别角色：已让出给扫描（本次处理 ${doneAll} 张）`;
    }
    return summaries.join('；') || '没有需要识别的图片';

    async function runPass(pass: Pass, total: number, legacy: boolean): Promise<{ message: string | null; yielded: boolean }> {
    const spec = pass.spec;
    const params = passParams(t, pass);
    const selBatch = db.prepare(batch(pass.where));
    const itemImage = db.prepare('SELECT dominant_color, rating, content_kind FROM images WHERE id = ?');
    const itemChars = db.prepare(
      'SELECT c.name, ic.evidence_score AS score FROM image_characters ic JOIN characters c ON c.id = ic.character_id WHERE ic.image_id = ? ORDER BY ic.evidence_score DESC',
    );

    const { catalog, copyrights } = deps.makeCatalog?.() ?? {
      catalog: new CharacterCatalog(db, { copyrights: CopyrightResolver.fromAsset(db) }),
      copyrights: CopyrightResolver.fromAsset(db),
    };
    const writer = new TagResultWriter(db, catalog, copyrights, {
      repo: spec.repo,
      generalThreshold: t.generalThreshold,
      afterBatchInTx: deps.afterBatchInTx,
      now: deps.now,
      artists: !!t.artists && spec.labelsFormat === 'pixai-json',
      poseLow: true,
    });

    // 阶段 0：没有作品的角色补挂作品。调低阈值后已有的达标建议不在这里自动归（撤销不了），由设置页的按钮做
    db.transaction(() => catalog.backfillWorks(nowIso()))();

    if (total === 0) return { message: null, yielded: false };

    // 自动排上的识别不在后台下载旧图模型（1 GB 多，离线时还会每次都失败）：这一轮先跳过，用户点「运行识别」才下
    if (legacy && !manual && !modelReady(spec, deps.modelsDir)) {
      advance(total);
      return { message: `旧图模型（${spec.label.replace(/（.*$/, '')}）还没下载，跳过 ${total} 张旧图；点「运行识别」会下载`, yielded: false };
    }

    ctx.setMessage('识别角色：检查模型文件…');
    const files = await ensure(spec, deps.modelsDir, {
      signal: ctx.signal,
      onProgress: (p) => ctx.setMessage(`下载模型 ${p.file}（${p.source}）${mb(p.received)}/${mb(p.total)} MB`),
    });
    if (ctx.signal.aborted) return { message: '识别角色：已取消', yielded: false };

    const tag = passes.length > 1 ? `${spec.label.replace(/（.*$/, '')} · ` : '';
    ctx.setMessage(t.device === 'dml' ? `识别角色：${tag}加载模型到显卡（首次约 30–90 秒）…` : `识别角色：${tag}加载模型…`);
    const opts: TaggerStartOptions = {
      repo: spec.repo,
      modelPath: files.modelPath,
      labelsPath: files.labelsPath,
      device: t.device,
      batchSize: clampBatch(spec, t.device, t.batchSize),
      modelsDir: deps.modelsDir,
    };
    let deviceLabel = '';
    let fallbackNote = '';
    const describe = (c: TaggerLike) => {
      deviceLabel = c.device === 'dml' ? `GPU·DirectML#${c.info.dmlDeviceId}` : c.device === 'webgpu' ? 'GPU·WebGPU' : 'CPU';
      if (c.device === 'webgpu' && spec.gpu === 'dml') fallbackNote = 'DirectML 不可用，已改用 WebGPU（慢一些）';
      else if (c.info.fallbackReason || (c.device === 'cpu' && t.device === 'dml')) {
        fallbackNote = spec.webgpuFallback || spec.gpu === 'webgpu' ? '显卡用不了，已改用 CPU（很慢）' : 'DirectML 不可用，已改用 CPU（较慢，可在设置里换 SwinV2 模型）';
      }
      log(`tagger 子进程 pid=${c.info.pid} device=${c.device}${c.info.fallbackReason ? `（${c.info.fallbackReason}）` : ''}`);
    };
    // 加载模型可能要几分钟：取消时不等它，加载好的子进程交给空闲定时器关
    const first = await untilAborted(factory(opts), ctx.signal);
    if (!first) {
      if (!deps.clientFactory) releaseTagger();
      return { message: '识别角色：已取消', yielded: false };
    }
    describe(first);
    // 加载模型的这几秒里又入库了图（一张一张下图时，第一张入库就开始识别）：游标从最新的往前走，这些图这一轮也会识别，
    // 总数跟着加上，免得进度超过 100%（2026-12-06 侧栏显示过 2200%：开始时 1 张，加载完已经 62 张）
    const fresh = (db.prepare(count(pass.where)).get(params) as { n: number }).n;
    if (fresh > total) {
      grand += fresh - total;
      counts[passes.indexOf(pass)] = fresh;
      total = fresh;
      ctx.setTotal(grand);
    }
    const tagger = new ResilientTagger(first, opts, factory, { onSwitch: describe, log, signal: ctx.signal });
    // 还没回来的请求数：取消时不为 0，子进程可能卡在 DML 里，不能留给下一次识别（不能看 queue，取消后它很快就空了）
    let unsettled = 0;

    try {
      if (fallbackNote) ctx.setMessage(fallbackNote);
      const th: HostThresholds = {
        general: t.generalThreshold,
        // 角色候选：达到建议阈值或模型这个来源的自动阈值（较低的那个）的都要，全部记成证据
        character: Math.min(t.characterThreshold, t.autoAcceptBySource?.tagger ?? t.autoAcceptThreshold),
        ...(t.artists ? { artist: ARTIST_THRESHOLD } : {}),
        // 姿势标签的低分（按姿势找图用）：名单里分数在 [0.17, 一般标签阈值) 的另外给出，不进 image_tags
        low: { tags: POSE_TAGS, min: POSE_LOW_MIN },
      };
      const B = tagger.current.batchSize;
      let beforeId = Number.MAX_SAFE_INTEGER;
      let yielded = false;
      let done = 0;
      let skipped = 0;
      const t0 = performance.now();
      let lastItem = 0;

      // 识别胶卷（SEL-19）：这一批里挑一张（优先认出了角色的），限流每秒最多 4 条
      const emitItem = (results: HostItemResult[]) => {
        if (!ctx.jobId || performance.now() - lastItem < ITEM_MS) return;
        const ok = results.filter((r) => r.ok);
        const pick = [...ok].reverse().find((r) => r.character.length) ?? ok[ok.length - 1];
        if (!pick) return;
        const img = itemImage.get(pick.id) as { dominant_color: string | null; rating: Rating; content_kind: ContentKind } | undefined;
        if (!img) return;
        const chars = itemChars.all(pick.id) as { name: string; score: number | null }[];
        lastItem = performance.now();
        deps.bus.emit({
          type: 'job-item',
          jobId: ctx.jobId,
          imageId: String(pick.id),
          dominantColor: img.dominant_color,
          rating: img.rating,
          kind: img.content_kind,
          characterNames: chars.slice(0, 2).map((c) => c.name),
          score: chars[0]?.score ?? null,
        });
      };

      // 缩略图任务最后才读相机信息；和它并行时，这里先把本批 JPEG 的相机读出来，相机照片当场跳过（不送进模型）。
      // 相机由分析模块写，类型变了由它声明（以前这里改了类型不声明，附录 #3）
      const applyAnalysis = deps.applyAnalysis ?? ((fn: (emit: (c: Change) => void) => void) => db.transaction(() => fn(collectingTx(db).changed))());
      const next = async (): Promise<Row[]> => {
        for (;;) {
          const rows = selBatch.all({ ...params, beforeId, limit: B }) as Row[];
          if (!rows.length) return rows;
          beforeId = rows[rows.length - 1]!.id;
          const unknown = rows.filter((r) => r.format === 'jpeg' && r.camera === null);
          if (!unknown.length) return rows;
          const cams = await Promise.all(
            unknown.map(async (r) => [r, await readJpegExifHead(toAbs(r.rootPath, r.relPath)).then(readCameraFromExif, () => '')] as const),
          );
          const hits = cams.filter(([, c]) => c).map(([r]) => r.id);
          applyAnalysis((emit) => {
            recordCameras(db, cams.map(([r, camera]) => ({ id: r.id, camera })));
            analyze({ db, changed: emit }, hits);
          });
          if (!hits.length || !params.skipCamera) return rows;
          advance(hits.length);
          skipped += hits.length;
          const keep = rows.filter((r) => !hits.includes(r.id));
          if (keep.length) return keep;
        }
      };
      const queue: { rows: Row[]; p: Promise<HostItemResult[]> }[] = [];
      const fill = async () => {
        while (queue.length < inFlight(B) && !ctx.signal.aborted) {
          if (ctx.shouldYield()) {
            yielded = true; // 同一条道里有更急的任务：不再发新批
            break;
          }
          const rows = await next();
          if (!rows.length) break;
          const p = tagger.tag(rows.map((r) => ({ id: r.id, path: toAbs(r.rootPath, r.relPath) })), th);
          // 两个回调都要有：排队中的 promise 被 reject 会触发 unhandledRejection，把服务进程带崩
          unsettled++;
          p.then(
            () => unsettled--,
            () => unsettled--,
          );
          queue.push({ rows, p });
        }
      };

      await fill();
      while (queue.length) {
        const { rows, p } = queue.shift()!;
        // 出错原样抛出，任务 failed；取消时还在重试的请求会以「识别已停止」结束，不算失败。
        // 取消后不再等在途的请求（卡住的要等 5 分钟超时），子进程算完的结果丢掉，下次再认
        const results = await untilAborted(p, ctx.signal).catch((err: unknown) => {
          if (ctx.signal.aborted) return null;
          throw err;
        });
        if (!results) continue;
        await fill(); // 先把下一批发出去，再写库
        noteReadFailures(results);
        writer.writeBatch(results);
        emitItem(results);
        done += rows.length;
        doneAll += rows.length;
        const rate = done / ((performance.now() - t0) / 1000);
        // 剩余时间只按这一轮的速度估（旧模型快、新模型慢）；后面还有轮次时注明
        const later = counts.slice(passes.indexOf(pass) + 1).reduce((a, b) => a + b, 0);
        const left = (total - done) / rate;
        ctx.setEta?.(left);
        const rest = `这一轮剩余约 ${formatEta(left) ?? '—'}${later ? ` · 之后还有 ${later} 张用新模型` : ''}`;
        advance(rows.length, `${tag}${done} / ${total} · ${deviceLabel} · ${rate.toFixed(1)} 张/秒 · ${rest}`);
      }
      if (yielded && !ctx.signal.aborted) return { message: null, yielded: true };
      const s = writer.stats;
      return {
        message: `${tag}识别角色：完成 ${done} 张 · 新建角色 ${s.createdCharacters} · 建议 ${s.suggestions} · 失败 ${s.failed}${skipped ? ` · 跳过相机照片 ${skipped} 张` : ''}`,
        yielded: false,
      };
    } finally {
      tagger.close();
      // 换模型的轮次之间立刻释放（两个大模型同时占显存会爆）；最后一轮照旧空闲 60 秒后关
      if (!deps.clientFactory) {
        // 取消时还有请求没回来：子进程可能卡住了，现在就关（不等，5 秒后强杀），下次识别起新的，不再拿到卡住的那个
        if (ctx.signal.aborted && unsettled > 0) void shutdownTagger();
        else if (passes.indexOf(pass) < passes.length - 1) await shutdownTagger();
        else releaseTagger();
      }
      log(`统计 ${JSON.stringify(writer.stats)}`);
    }
    }
  };
}

/** 给 T07 Pipeline 的阶段对象 */
export function createTagStage(deps: TagJobDeps): TagStage {
  return {
    isReady: () => {
      const s = findModel(deps.getTaggerSettings().model);
      return !!s && isModelReady(s, deps.modelsDir);
    },
    pendingCount: () => {
      const t = deps.getTaggerSettings();
      const skip = skipIds();
      const passes = planPasses(t);
      const ready = deps.isModelReady ?? isModelReady;
      // 旧图模型没下载时旧图不算：自动排上也不会去下，只为它们排任务是白跑
      return passes.reduce((n, p, k) => {
        if (k < passes.length - 1 && !ready(p.spec, deps.modelsDir)) return n;
        return n + (deps.db.prepare(count(p.where)).get({ ...passParams(t, p), skip }) as { n: number }).n;
      }, 0);
    },
    run: createTagJobRunner(deps),
  };
}
