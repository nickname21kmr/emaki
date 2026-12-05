/**
 * 后台任务链：把 JobKind 映射到各个 service，并负责链式触发
 *   scan → thumbnail → tag（模型就绪时）→ dedupe；tag 之后按需 danbooru-sync，设置里打开了再补 pixiv-tags。
 * 各阶段由对应任务注入（register）；没有注入的阶段 runner 抛 NotImplementedError，任务显示 failed 并提示缺哪一项。
 */
import { JOB_KINDS, JOB_LABEL, type JobKind, type PausableJobKind } from '@emaki/shared';
import type { JobContext, JobQueue, JobRunner } from '../core/jobs.ts';
import { NotImplementedError } from '../http/errors.ts';
import { VramBusyError } from './inference/residency.ts';
import type { ThumbnailService } from './image/ThumbnailService.ts';
import { formatScanSummary, type Scanner, type ScanSummary } from './scan/Scanner.ts';
import type { ScanRequests } from './scan/ScanRequests.ts';

/** T10 */
export interface TagStage {
  isReady(): boolean;
  pendingCount(): number;
  /** manual：用户点了「运行识别」。自动续跑时不去下载还没下载的旧图模型 */
  run(ctx: JobContext, o?: { manual?: boolean }): Promise<void | string>;
}
/** T11 */
export interface DanbooruStage {
  shouldRunAfterTag(): boolean;
  run: JobRunner;
}
/** 画师（默认关，设置里打开） */
export interface ArtistStage {
  enabled(): boolean;
  /** 模型文件在不在：不在时不自动续补 */
  isReady(): boolean;
  pendingCount(): number;
  run: JobRunner;
}
/** T16 */
export interface DedupeStage {
  run(ctx: JobContext): Promise<string>;
}
/** 按姿势找图（实验，默认关）：打开了、模型在才自动续跑 */
export interface PoseStage {
  enabled(): boolean;
  isReady(): boolean;
  pendingCount(): number;
  /**
   * 自动排之前先等多少毫秒（0 = 现在就排）：显卡上放不下姿势模型、识别模型又还在空闲倒计时时，等它关了再跑
   * （services/pose/client.ts 的 poseWaitMs）。不给就不等
   */
  waitMs?(): number | Promise<number>;
  run: JobRunner;
}
/** 补充姿势标签（按姿势找图，实验）：用户点了才跑（requested），补完或取消时 done() 清掉；没补完就重启的接着补 */
export interface PoseTagsStage {
  enabled(): boolean;
  requested(): boolean;
  pendingCount(): number;
  done(): void;
  run: JobRunner;
}
/** 重新匹配 PoseWear 姿势（按姿势找图，实验）：打开了、用户没暂停、有骨架或标签换过的图就自动排上 */
export interface PoseMatchStage {
  enabled(): boolean;
  pendingCount(): number;
  run: JobRunner;
}
/** 按 Pixiv 标签补充角色（会联网）：enabled() 只管识别后的自动排队，手动点按钮照常跑 */
export interface PixivStage {
  enabled(): boolean;
  pendingCount(): number;
  run: JobRunner;
}
/** 查 AI 标注（「AI 图」插件，会联网，docs/plugins.md 12.13）：插件启用了、用户没取消过、有没查的投稿就自动排上 */
export interface AiStage {
  enabled(): boolean;
  pendingCount(): number;
  run: JobRunner;
}

export interface PipelineDeps {
  /** 延迟获取，避免构造时循环依赖 */
  jobs: () => JobQueue;
  requests: ScanRequests;
  scanner: Scanner;
  thumbs: ThumbnailService;
  pixelPendingCount: () => number;
  tag?: TagStage;
  danbooru?: DanbooruStage;
  dedupe?: DedupeStage;
  artists?: ArtistStage;
  pixiv?: PixivStage;
  ai?: AiStage;
  pose?: PoseStage;
  poseTags?: PoseTagsStage;
  poseMatch?: PoseMatchStage;
  /**
   * 「要查重」的标记（P2：持久化在 pending_work 里，可见性和文件内容变化的反应会标记，重启不丢）。
   * 不给时只在内存里（单元测试）。查重开始时 peek() 记下标记，跑完 done(那个值) 只清掉那之前的标记
   */
  dedupeWork?: { pending(): boolean; mark(): void; peek(): string | null; done(seen: string | null): void };
  /**
   * 用户的暂停（取消了识别、画师补跑、Pixiv 补充之后不再自动续跑，直到手动开始）。P4a 起持久化在 pending_work 里，重启不丢；
   * 不给时只在内存里（单元测试）
   */
  pauses?: { get(kind: PausableKind): boolean; set(kind: PausableKind, paused: boolean): void };
  /** 有新图以后等多久没有新图再查重（默认 DEDUPE_SETTLE_MS；测试里给 0） */
  dedupeSettleMs?: number;
  /** 显存不够没跑成的任务过多久再试（默认 VRAM_RETRY_MS） */
  vramRetryMs?: number;
  /** T20：refreshTagCounts */
  afterTag?: () => void;
  /** 扫描完成（没被取消）后的钩子，例如 T08 重新同步监听 */
  afterScan?: (s: ScanSummary) => void;
}

/** 取消后记成用户暂停的任务（任务种类注册表里 pausable 的那几种，packages/shared/src/jobs.ts） */
export type PausableKind = PausableJobKind;

/** 延后的文件（2 秒内刚写入）过多久再扫 */
const DEFERRED_RETRY_MS = 3000;
/**
 * 有新图进来以后，连续这么久没有新图再查重（查重每次都是全库重算，1～2 秒）：一张一张下载时不用每张都查一遍。
 * 启动时补的、手动点的不等
 */
export const DEDUPE_SETTLE_MS = 30_000;
/**
 * 要用显卡的任务（识别、画师、姿势、补充姿势标签）显存不够、关掉空闲的别的模型也不够（别的程序占着，比如游戏）时，
 * 这一轮不跑（不退回 CPU：游戏会卡），过这么久再试（services/inference/residency.ts）
 */
export const VRAM_RETRY_MS = 60_000;

export type PipelineStages = Partial<
  Pick<PipelineDeps, 'tag' | 'danbooru' | 'dedupe' | 'artists' | 'pixiv' | 'ai' | 'pose' | 'poseTags' | 'poseMatch' | 'afterTag' | 'afterScan'>
>;

/** 每种任务的执行体（阶段）：一个阶段只能有一个注册者 */
const STAGES = ['tag', 'danbooru', 'dedupe', 'artists', 'pixiv', 'ai', 'pose', 'poseTags', 'poseMatch'] as const;

export class Pipeline {
  private memoryDedupe = false;
  private get dedupeDirty(): boolean {
    return this.d.dedupeWork ? this.d.dedupeWork.pending() : this.memoryDedupe;
  }
  private set dedupeDirty(v: boolean) {
    if (!v) throw new Error('清掉查重标记用 dedupeDone');
    if (this.d.dedupeWork) this.d.dedupeWork.mark();
    else this.memoryDedupe = true;
  }
  private dedupeDone(seen: string | null): void {
    if (this.d.dedupeWork) this.d.dedupeWork.done(seen);
    else this.memoryDedupe = false;
  }
  /** 最近一次有新图（扫描到、入库放进来）的时间：查重等它安静 DEDUPE_SETTLE_MS 再跑 */
  private lastNewImagesAt = 0;
  private dedupeTimer: NodeJS.Timeout | null = null;
  /** 有新图：标记要查重，记下时间 */
  private noteNewImages(): void {
    this.dedupeDirty = true;
    this.lastNewImagesAt = Date.now();
  }
  /** 要查重时排上：最近有新图就等它安静下来（定时器到点再看一眼，期间又来了新图就接着等） */
  private maybeDedupe(): void {
    if (!this.dedupeDirty) return;
    const wait = this.lastNewImagesAt + (this.d.dedupeSettleMs ?? DEDUPE_SETTLE_MS) - Date.now();
    if (wait <= 0) {
      this.d.jobs().enqueue('dedupe');
      return;
    }
    if (this.dedupeTimer) clearTimeout(this.dedupeTimer);
    this.dedupeTimer = setTimeout(() => {
      this.dedupeTimer = null;
      this.maybeDedupe();
    }, wait);
    this.dedupeTimer.unref?.();
  }
  private readonly memoryPauses = new Set<PausableKind>();
  private paused(kind: PausableKind): boolean {
    return this.d.pauses ? this.d.pauses.get(kind) : this.memoryPauses.has(kind);
  }
  private setPaused(kind: PausableKind, v: boolean): void {
    if (this.d.pauses) this.d.pauses.set(kind, v);
    else if (v) this.memoryPauses.add(kind);
    else this.memoryPauses.delete(kind);
  }
  /** 用户取消了识别：之后不再自动续跑，直到用户手动开始（持久化，重启不丢） */
  private get tagPaused(): boolean {
    return this.paused('tag');
  }
  private set tagPaused(v: boolean) {
    this.setPaused('tag', v);
  }
  /** 用户取消了画师补跑：之后不自动续跑，直到手动点「补跑」或重新打开开关 */
  private get artistsPaused(): boolean {
    return this.paused('artists');
  }
  private set artistsPaused(v: boolean) {
    this.setPaused('artists', v);
  }
  /** 用户点了「运行识别」：下一次识别可以下载旧图模型（自动排上的不下） */
  private tagManual = false;
  private get pixivPaused(): boolean {
    return this.paused('pixiv-tags');
  }
  private set pixivPaused(v: boolean) {
    this.setPaused('pixiv-tags', v);
  }
  private pixivFailed = false;
  /** 这一轮 Pixiv 补充是用户点按钮开始的（让出后续跑的也算）：关掉设置时不取消它 */
  private pixivManual = false;
  /** 查 AI 标注出错停下了（访问受限、连续失败）：不自动再排，等重新启用插件或者重启 */
  private aiFailed = false;

  /** 识别、扫描结束后的钩子：可以有多个注册者，按注册顺序都调用 */
  private readonly afterTagHooks: (() => void)[] = [];
  private readonly afterScanHooks: ((s: ScanSummary) => void)[] = [];

  constructor(private d: PipelineDeps) {
    if (d.afterTag) this.afterTagHooks.push(d.afterTag);
    if (d.afterScan) this.afterScanHooks.push(d.afterScan);
    this.registerBuiltinKinds();
  }

  /**
   * 让后续任务在 open() 之后注册自己的阶段和钩子（附录 #34）。支持多个注册者：
   * 钩子（afterTag、afterScan）累加、按注册顺序都调用；一个阶段只能有一个执行体，同一阶段注册两次直接报错，
   * 不再是后注册的悄悄盖掉前面的
   */
  register(stages: PipelineStages): void {
    for (const key of STAGES) {
      const stage = stages[key];
      if (!stage) continue;
      if (this.d[key]) throw new Error(`后台任务阶段 ${key} 已经注册过了`);
      this.d = { ...this.d, [key]: stage };
    }
    if (stages.afterTag) this.afterTagHooks.push(stages.afterTag);
    if (stages.afterScan) this.afterScanHooks.push(stages.afterScan);
  }

  /**
   * 每种任务的执行体（docs/plugins.md 9.2 的 job.kind，E3）：一种任务登记一个，队列按种类到这里查（JobQueue 的 resolveRunner）。
   * 内置的在构造时登记（registerBuiltinKinds）；以后插件的任务种类（E5）也登记进同一张表，不在这里加分支
   */
  private readonly kinds = new Map<JobKind, JobRunner>();

  /** 登记一种任务的执行体；同一种登记两次直接报错 */
  registerKind(kind: JobKind, run: JobRunner): void {
    if (this.kinds.has(kind)) throw new Error(`任务种类 ${kind} 已经登记过了`);
    this.kinds.set(kind, run);
    // 内置任务的执行体是内部点 job:<种类>（docs/plugins.md 第 7 节）：补丁在队列里套（core/jobs.ts），指纹按这里登记的执行体算
    this.d.jobs().points?.define(`job:${kind}`, { kind: 'job', label: `后台任务「${JOB_LABEL[kind]}」` }, run);
  }

  /** 登记过的任务种类 */
  registeredKinds(): JobKind[] {
    return [...this.kinds.keys()];
  }

  runner =
    (kind: JobKind): JobRunner =>
    async (ctx) => {
      const run = this.kinds.get(kind);
      if (!run) throw new Error(`没有登记的任务种类：${kind}`);
      try {
        return await run(ctx);
      } catch (error) {
        // 显存不够：不算出错，过一会儿再试
        if (!(error instanceof VramBusyError) || ctx.signal.aborted) throw error;
        this.retryAfterVram(kind);
        return error.message;
      }
    };

  /** 等显存的重试（每种任务一个定时器） */
  private readonly vramRetry = new Map<JobKind, NodeJS.Timeout>();
  private retryAfterVram(kind: JobKind): void {
    const retry: Partial<Record<JobKind, () => unknown>> = {
      tag: () => this.requestTag(),
      artists: () => this.requestArtists(),
      pose: () => this.maybePose(),
      'pose-tags': () => this.requestPoseTags(),
    };
    const again = retry[kind];
    if (!again || this.vramRetry.has(kind)) return;
    const t = setTimeout(() => {
      this.vramRetry.delete(kind);
      again();
    }, this.d.vramRetryMs ?? VRAM_RETRY_MS);
    t.unref?.();
    this.vramRetry.set(kind, t);
  }

  private registerBuiltinKinds(): void {
    this.registerKind('scan', async (ctx) => {
      const s = await this.d.scanner.scan(ctx);
      // 取消的扫描不触发后续任务（这时也没做丢失判定）
      if (!ctx.signal.aborted) {
        this.afterScan(s);
        for (const hook of this.afterScanHooks) hook(s);
      }
      return formatScanSummary(s);
    });
    this.registerKind('thumbnail', async (ctx) => {
      const msg = await this.d.thumbs.runBackfill(ctx);
      if (!ctx.signal.aborted && !ctx.yielded) this.afterThumbnail();
      return msg;
    });
    this.registerKind('tag', async (ctx) => {
      if (!this.d.tag) throw new NotImplementedError('T10', '角色识别');
      const manual = this.tagManual;
      this.tagManual = false;
      const msg = await this.d.tag.run(ctx, { manual });
      if (ctx.signal.aborted) this.tagPaused = true;
      if (!ctx.signal.aborted && !ctx.yielded) {
        for (const hook of this.afterTagHooks) hook();
        if (this.d.danbooru?.shouldRunAfterTag()) this.d.jobs().enqueue('danbooru-sync');
        this.maybeDedupe();
        // 开着画师的：接着补（新图、WD 识别的旧图、重启前没补完的）；用户取消过就等他手动再点
        const a = this.d.artists;
        if (this.canAutoArtists()) this.d.jobs().enqueue('artists');
        // 开着姿势检索的：新图接着提取姿势（显卡道里排在画师后面；显卡放不下两个模型时等识别模型空下来）
        this.maybePose();
        // 用户开始过「补充姿势标签」、还没补完（比如中途重启）：接着补
        if (this.canAutoPoseTags()) this.d.jobs().enqueue('pose-tags');
        // 标签换过的图重新匹配 PoseWear 姿势（提取过姿势的）
        this.requestPoseMatch();
        // 放在最后：enqueue 会马上启动空闲的 io 道，先排的话 Pixiv 会抢在同步、查重前面
        this.maybePixiv();
        this.maybeAi();
      }
      return msg;
    });
    this.registerKind('pixiv-tags', async (ctx) => {
      if (!this.d.pixiv) throw new NotImplementedError('pixiv', 'Pixiv 角色补充');
      // 手动点的（含让出后的续跑）关着也跑；自动排上的到开跑时再查一次：排队期间用户可能关掉了开关
      if (!this.pixivManual && (!this.d.pixiv.enabled() || this.pixivPaused)) return '补充 Pixiv 角色：设置里没有打开';
      try {
        const msg = await this.d.pixiv.run(ctx);
        // 让出时不排 Danbooru 同步，等续跑的那一轮跑完再排
        if (!ctx.signal.aborted && !ctx.yielded && this.d.danbooru?.shouldRunAfterTag()) this.d.jobs().enqueue('danbooru-sync');
        // 补充角色时取到的投稿带着 AI 标注（存在缓存里）：「AI 图」插件开着就接着记下来，不用再联网
        if (!ctx.signal.aborted && !ctx.yielded) this.maybeAi();
        return msg;
      } catch (error) {
        this.pixivFailed = true;
        throw error;
      } finally {
        if (ctx.signal.aborted) this.pixivPaused = true;
        // 这一轮结束了（不是让出）：手动标记用完
        if (!ctx.yielded) this.pixivManual = false;
      }
    });
    this.registerKind('ai-check', async (ctx) => {
      const a = this.d.ai;
      if (!a) throw new NotImplementedError('ai', '查 AI 标注');
      // 排队期间插件可能停用了
      if (!a.enabled()) return '查 AI 标注：「AI 图」插件没有启用';
      try {
        return await a.run(ctx);
      } catch (error) {
        this.aiFailed = true;
        throw error;
      } finally {
        if (ctx.signal.aborted) this.setPaused('ai-check', true);
      }
    });
    this.registerKind('artists', async (ctx) => {
      if (!this.d.artists) throw new NotImplementedError('artists', '识别画师');
      if (!this.d.artists.enabled()) return '识别画师：设置里没有打开';
      const msg = await this.d.artists.run(ctx);
      if (ctx.signal.aborted) this.artistsPaused = true;
      // 认出新画师后，同步 Danbooru 拿日文名、推特（打开了联网同步时）
      if (!ctx.signal.aborted && !ctx.yielded && this.d.danbooru?.shouldRunAfterTag()) this.d.jobs().enqueue('danbooru-sync');
      return msg;
    });
    this.registerKind('dedupe', async (ctx) => {
      if (!this.d.dedupe) throw new NotImplementedError('T16', '查重');
      const seen = this.d.dedupeWork?.peek() ?? null;
      const msg = await this.d.dedupe.run(ctx);
      if (!ctx.signal.aborted) this.dedupeDone(seen);
      return msg;
    });
    this.registerKind('danbooru-sync', async (ctx) => {
      if (!this.d.danbooru) throw new NotImplementedError('T11', 'Danbooru 同步');
      return this.d.danbooru.run(ctx);
    });
    // 插件的任务：执行体在插件的子进程里，排队时直接给（JobQueue.enqueueTask），不经这张表
    this.registerKind('plugin', async () => {
      throw new NotImplementedError('插件的任务要经插件启动');
    });
    this.registerKind('pose', async (ctx) => {
      if (!this.d.pose) throw new NotImplementedError('pose', '提取姿势');
      if (!this.d.pose.enabled()) return '提取姿势：设置里没有打开';
      const msg = await this.d.pose.run(ctx);
      if (ctx.signal.aborted) this.setPaused('pose', true);
      // 提取时已经顺便匹配了；这期间标签换过的图再补一轮
      if (!ctx.signal.aborted && !ctx.yielded) this.requestPoseMatch();
      return msg;
    });
    this.registerKind('pose-tags', async (ctx) => {
      const p = this.d.poseTags;
      if (!p) throw new NotImplementedError('pose-tags', '补充姿势标签');
      if (!p.enabled()) return '补充姿势标签：姿势检索没有打开';
      let vramBusy = false;
      try {
        const msg = await p.run(ctx);
        // 补了低分标签的图重新匹配 PoseWear 姿势
        if (!ctx.signal.aborted && !ctx.yielded) this.requestPoseMatch();
        return msg;
      } catch (error) {
        vramBusy = error instanceof VramBusyError;
        throw error;
      } finally {
        // 补完、用户取消、出错都清掉请求（进度按张记着，再点接着补）；让出的、显存不够等着再试的接着排，请求留着
        if (!ctx.yielded && !vramBusy) p.done();
      }
    });
    this.registerKind('pose-match', async (ctx) => {
      const p = this.d.poseMatch;
      if (!p) throw new NotImplementedError('pose-match', '重新匹配姿势');
      if (!p.enabled()) return '重新匹配姿势：设置里没有打开';
      const msg = await p.run(ctx);
      if (ctx.signal.aborted) this.setPaused('pose-match', true);
      return msg;
    });
  }

  private afterScan(s: ScanSummary) {
    // 有「刚写入、延后处理」的文件：它们的目录已在 requests 里，过一会儿再扫一次，
    // 否则要等下一个文件事件才会入库（浏览器刚下载完的图就是这种情况）
    if (s.deferred > 0) {
      const t = setTimeout(() => {
        // 这期间别的扫描（监听触发的）可能已经把这些目录取走了：没有待扫的就不排，空请求会被当成全量扫描
        if (this.d.requests.pending) this.d.jobs().enqueue('scan', { requeueIfRunning: true });
      }, DEFERRED_RETRY_MS);
      t.unref();
    }
    const changed = s.added + s.updated + s.moved + s.restored > 0;
    if (changed) this.noteNewImages();
    if (changed || this.d.pixelPendingCount() > 0) {
      // 识别在另一条道里和缩略图并行，扫描完就排上（它自己读原图，不依赖缩略图）
      this.maybeTag();
      this.d.jobs().enqueue('thumbnail');
    }
    // 没有新图也要接着往下走：进程重启（开发模式改代码、崩溃、关掉再开）会丢掉跑到一半的识别，
    // 启动时的扫描没有新图，不接着走的话剩下的图永远不会被识别
    else this.afterThumbnail();
  }

  /**
   * 显式导入已经完成入库，接续像素处理、标记要查重，不重复扫描。
   * 识别不在这里排：同一次提交里反应 queueTagging 已经排过了（它先跑，识别马上开始）；这里再要一次，
   * 识别已经在跑，就会多排一轮什么都不识别的（2026-12-05 量过：3 天 107 次，每次约 1.2 秒）。缩略图做完 afterThumbnail 还会再看一眼
   */
  afterImport(): void {
    this.noteNewImages();
    this.d.jobs().enqueue('thumbnail');
  }

  /** 启动时发现从没查过重、或查重之后又有新图：下次任务链走到时补跑查重 */
  markDedupeDirty(): void {
    this.dedupeDirty = true;
  }

  /** 用户手动开始某个任务（取消识别后再点「运行识别」→ 恢复自动续跑） */
  noteManualStart(kind: JobKind): void {
    // 暂停按任务种类的注册表（pausable）清掉；下面是各任务自己的「手动开始」标记
    if (JOB_KINDS[kind].pausable) this.setPaused(kind as PausableKind, false);
    if (kind === 'tag') {
      this.tagManual = true;
      this.pixivFailed = false;
    }
    if (kind === 'pixiv-tags') {
      this.pixivFailed = false;
      this.pixivManual = true;
    }
  }

  private afterThumbnail() {
    // 模型还没下载时 isReady() 为 false：不会自动触发 1.26 GB 的下载，用户点「运行识别」才开始
    // 查重只依赖缩略图阶段算好的 dHash，先跑（几秒），不用等识别跑完（CR-14）；刚有新图时等安静下来（maybeDedupe）
    this.maybeDedupe();
    this.maybeTag();
  }

  private maybeTag() {
    const t = this.d.tag;
    const tagNeeded = !!t?.isReady() && t.pendingCount() > 0;
    if (tagNeeded && !this.tagPaused) this.d.jobs().enqueue('tag');
    // 识别确实不用跑（比如重启后）才接着补画师；识别被用户暂停时也不接，免得新图先被 PixAI 跑一遍画师、恢复识别后再跑一遍
    else if (!tagNeeded && this.canAutoArtists()) this.d.jobs().enqueue('artists');
    if (!tagNeeded && !this.tagPaused) this.maybePixiv();
    if (!tagNeeded) this.maybeAi();
    if (!tagNeeded) this.maybePose();
    if (!tagNeeded && this.canAutoPoseTags()) this.d.jobs().enqueue('pose-tags');
    // 启动时（姿势库升级了、上次没匹配完）：识别不用跑就接着匹配
    if (!tagNeeded) this.requestPoseMatch();
  }

  /** 重新匹配姿势：打开了、用户没暂停、有要匹配的图（骨架、标签换过，或者姿势库升级了） */
  private canAutoPoseMatch(): boolean {
    const p = this.d.poseMatch;
    return !!p && p.enabled() && !this.paused('pose-match') && p.pendingCount() > 0;
  }

  /** 有图要重新匹配 PoseWear 姿势：能自动跑时排一轮；正在跑也再排一轮（游标可能已经走过这些图）；返回排上了没有 */
  requestPoseMatch(): boolean {
    if (!this.canAutoPoseMatch()) return false;
    this.d.jobs().enqueue('pose-match', { requeueIfRunning: true });
    return true;
  }

  /** 补充姿势标签：姿势检索打开了、用户要求了、还有能补的图（识别要跑的时候等识别跑完，识别会顺便收新图的） */
  private canAutoPoseTags(): boolean {
    const p = this.d.poseTags;
    return !!p && p.enabled() && p.requested() && p.pendingCount() > 0;
  }

  /** 用户点了「补充姿势标签」（请求已经记下）：排一轮；正在跑也再排一轮 */
  requestPoseTags(): boolean {
    if (!this.canAutoPoseTags()) return false;
    this.d.jobs().enqueue('pose-tags', { requeueIfRunning: true });
    return true;
  }

  /** 姿势检索打开了、模型在、用户没暂停、有没提取的图 */
  private canAutoPose(): boolean {
    const p = this.d.pose;
    return !!p && p.enabled() && p.isReady() && !this.paused('pose') && p.pendingCount() > 0;
  }

  /** 刚打开姿势检索（或者导入、要求重提）：能自动跑时排一轮；正在跑也再排一轮。用户的操作，不等识别模型 */
  requestPose(): void {
    if (this.canAutoPose()) this.d.jobs().enqueue('pose', { requeueIfRunning: true });
  }

  private poseTimer: NodeJS.Timeout | null = null;
  /**
   * 自动排提取姿势（识别完、启动时）：显卡上两个模型放不下、识别模型还在空闲倒计时（一张一张下图时刚识别完）时，
   * 等它到点关了再排，免得现在关掉它、下一张图来了又重新加载。已经在等的不重复等
   */
  private maybePose(): void {
    if (!this.canAutoPose() || this.poseTimer) return;
    const enqueue = () => {
      if (this.canAutoPose()) this.d.jobs().enqueue('pose');
    };
    const wait = (ms: number) => {
      if (this.poseTimer) return;
      if (ms <= 0) return enqueue();
      this.poseTimer = setTimeout(() => {
        this.poseTimer = null;
        this.maybePose();
      }, ms);
      this.poseTimer.unref?.();
    };
    let ms: number | Promise<number>;
    try {
      ms = this.d.pose?.waitMs?.() ?? 0;
    } catch {
      ms = 0;
    }
    if (typeof ms === 'number') wait(ms);
    else ms.then(wait, enqueue);
  }

  private maybePixiv(requeueIfRunning = true): void {
    const p = this.d.pixiv;
    // 自动补充会把投稿 ID 发给 pixiv.net：设置里打开了才排（手动点按钮走 startJob，不经过这里）
    if (p?.enabled() && !this.pixivPaused && !this.pixivFailed && p.pendingCount() > 0)
      this.d.jobs().enqueue('pixiv-tags', { requeueIfRunning });
  }

  /**
   * 设置里刚打开自动查 Pixiv：清掉之前的暂停和失败，有积压的就排一轮。
   * 正在跑的（用户手动点的）不再追加一轮，剩下的等下次识别完再补
   */
  requestPixiv(): void {
    this.pixivPaused = false;
    this.pixivFailed = false;
    this.maybePixiv(false);
  }

  /**
   * 用户或助手的操作让一些图重新登记了 Pixiv 补充（资格变了）：设置里打开了自动补充、用户没暂停、没失败时排一轮。
   * 和 requestPixiv 不同，不清用户的暂停
   */
  requestPixivAuto(): void {
    this.maybePixiv(false);
  }

  /** 查 AI 标注：插件启用了、用户没取消过、没出错停下、有没查的投稿 */
  private maybeAi(): void {
    const a = this.d.ai;
    if (a?.enabled() && !this.paused('ai-check') && !this.aiFailed && a.pendingCount() > 0) this.d.jobs().enqueue('ai-check');
  }

  /**
   * 刚启用「AI 图」插件：清掉之前的取消和出错，有没查的投稿就排一轮（启用就是要它开始查）。
   * 别的时候（改了来源、新图）用 requestAiAuto，不清用户的取消
   */
  requestAi(): void {
    this.setPaused('ai-check', false);
    this.aiFailed = false;
    this.maybeAi();
  }

  requestAiAuto(): void {
    this.maybeAi();
  }

  /** 正在跑或排着的 Pixiv 补充是用户点按钮开始的：关掉设置时只取消自动排上的 */
  isPixivManual(): boolean {
    return this.pixivManual;
  }

  private canAutoArtists(): boolean {
    const a = this.d.artists;
    return !!a && a.enabled() && a.isReady() && !this.artistsPaused && a.pendingCount() > 0;
  }

  /**
   * 有图需要识别了（比如图库文件夹从「按漫画导入」改回来）：模型在、用户没暂停、有待识别的图时排上；
   * 正在识别也再排一轮（这一轮的游标可能已经走过这些图）
   */
  requestTag(): void {
    const t = this.d.tag;
    if (t?.isReady() && !this.tagPaused && t.pendingCount() > 0) this.d.jobs().enqueue('tag', { requeueIfRunning: true });
  }

  /**
   * 有图改回了自动识别画师：能自动续补时（开着、模型在、用户没暂停）排一轮；正在跑也再排一轮，
   * 游标已经走过的图这一轮挑不到。用户暂停过就等他手动点「补跑」
   */
  requestArtists(): void {
    if (this.canAutoArtists()) this.d.jobs().enqueue('artists', { requeueIfRunning: true });
  }

  /** 用户取消了排队中的任务（runner 不会执行，收不到 aborted）：同样记暂停 */
  notePaused(kind: JobKind): void {
    if (JOB_KINDS[kind].pausable) this.setPaused(kind as PausableKind, true);
    if (kind === 'pixiv-tags') this.pixivManual = false;
  }
}
