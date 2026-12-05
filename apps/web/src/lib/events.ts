import {
  JOB_KINDS,
  type AccessEvent,
  type AccessStatus,
  type CommandEvent,
  type DomainChange,
  type Job,
  type JobItemEvent,
  type LibraryChangedReason,
  type PluginNoticeEvent,
  type ServerEvent,
} from '@emaki/shared';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useReducer } from 'react';
import { toast } from 'sonner';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { api, type CommandMeta } from './api';
import { refreshMe } from './capabilities';
import { streamBroken, streamOpened } from './connection';
import { goTo, qk } from './queries';
import { useUndoStore } from './stores';

/** 正在跑的后台任务（SSE 推送），给侧边栏 / 首页的进度条用。 */
interface JobsLive {
  jobs: Record<string, Job>;
  /** 识别胶卷（SEL-19）：每个任务最近识别完的几张，seq 全局递增 */
  items: Record<string, (JobItemEvent & { seq: number })[]>;
  /** 每收到一条 job-item 加 1：侧栏任务环跳一下 */
  beat: number;
  /** 这边看到每个任务开始跑、结束的时间（本机时钟，侧栏任务环用；不用后端的时间，手机和电脑的钟可能不准） */
  times: Record<string, JobTimes>;
  upsert: (job: Job) => void;
  pushItem: (item: JobItemEvent) => void;
  /** 用后端的任务列表整个替换（连上 / 重连 SSE 时） */
  reset: (jobs: Job[]) => void;
}

export const useLiveJobs = create<JobsLive>((set) => ({
  jobs: {},
  items: {},
  beat: 0,
  times: {},
  upsert: (job) =>
    set((s) => {
      const prev = s.times[job.id];
      const running = job.status === 'running';
      const start = prev?.start ?? (running ? Date.now() : null);
      const end = running ? null : (prev?.end ?? Date.now());
      const times = prev && prev.start === start && prev.end === end ? s.times : { ...s.times, [job.id]: { start, end } };
      return { jobs: { ...s.jobs, [job.id]: job }, times };
    }),
  pushItem: (item) =>
    set((s) => ({
      beat: s.beat + 1,
      items: { ...s.items, [item.jobId]: [...(s.items[item.jobId] ?? []), { ...item, seq: s.beat + 1 }].slice(-6) },
    })),
  // 连上、重连时已经在跑的当作跑了很久（马上显示），已经结束的不再留
  reset: (jobs) =>
    set({
      jobs: Object.fromEntries(jobs.map((j) => [j.id, j])),
      times: Object.fromEntries(jobs.map((j) => [j.id, { start: -Infinity, end: j.status === 'running' ? null : -Infinity }])),
    }),
}));

/**
 * 正在运行的任务。队列分两条道（识别 / 其他）后最多同时两个：
 * 传 kind 取那一种；不传时识别优先（它最久，横幅和引导页要看它）。
 */
export const useRunningJob = (kind?: Job['kind']) =>
  useLiveJobs((s) => {
    const running = Object.values(s.jobs).filter((j) => j.status === 'running' && (!kind || j.kind === kind));
    return running.find((j) => j.kind === 'tag') ?? running[0] ?? null;
  });

/** 这一种任务有没有在跑（useIsJobRunning 的选择器，单独拿出来好测） */
export const isJobRunning = (jobs: Record<string, Job>, kind: Job['kind']): boolean =>
  Object.values(jobs).some((j) => j.status === 'running' && j.kind === kind);

/**
 * 只看「有没有在跑」的地方用它（首页整页、待处理卡片）：返回布尔值，任务的进度事件每 150ms 来一条，值不变就不重渲染。
 * 要显示进度的（导入面板、横幅）才用 useRunningJob，它每条事件都换一个 Job 对象
 */
export const useIsJobRunning = (kind: Job['kind']) => useLiveJobs((s) => isJobRunning(s.jobs, kind));

export interface JobTimes {
  start: number | null;
  end: number | null;
}

/** 跑了多久才显示任务环：一张一张下图时扫描、缩略图、识别、查重都是一两秒，不显示，侧栏不跟着闪 */
export const JOB_SHOW_AFTER_MS = 1000;
/** 显示过的任务结束后环留多久：同一条道接着跑的下一个任务接在同一个位置，下面的图标不挪 */
export const JOB_LINGER_MS = 2000;
const LANE_ORDER = ['gpu', 'io', 'plugin'] as const;
/** 0～1，不超过 100%（任务跑的过程中又进来了图，进度可能比开始时数的总数多）；总数不知道是 null */
const fraction = (job: Job): number | null => (job.total ? Math.min(1, Math.max(0, job.progress / job.total)) : null);

export interface JobSlot {
  /** 位置（React key）：按任务道分，同一条道上接连的任务共用一个位置 */
  key: string;
  job: Job;
  /** 0～1；不知道总量是 null（转圈） */
  progress: number | null;
}

/**
 * 侧栏任务环显示哪些（纯函数，好测）：跑了不到 1 秒的不显示；显示过的结束后留 2 秒（完成的显示满环）。
 * 显卡道（识别、姿势）在前，然后 io 道、插件。next：下一次要变的时间（到点重新算），没有是 null
 */
export function jobSlots(jobs: Job[], times: Record<string, JobTimes>, now: number): { slots: JobSlot[]; next: number | null } {
  const slots: JobSlot[] = [];
  let next: number | null = null;
  const later = (t: number) => {
    if (t > now && (next === null || t < next)) next = t;
  };
  for (const lane of LANE_ORDER) {
    const inLane = jobs.filter((j) => (JOB_KINDS[j.kind]?.lane ?? 'io') === lane);
    const shown: { job: Job; start: number }[] = [];
    for (const job of inLane) {
      const start = times[job.id]?.start ?? -Infinity;
      if (job.status !== 'running') continue;
      if (start + JOB_SHOW_AFTER_MS <= now) shown.push({ job, start });
      else later(start + JOB_SHOW_AFTER_MS);
    }
    shown.sort((a, b) => a.start - b.start);
    shown.forEach(({ job }, i) => slots.push({ key: `${lane}:${i}`, job, progress: fraction(job) }));
    if (shown.length) continue;
    // 这条道上刚结束、显示过的（跑了 1 秒以上）：留一会儿
    let recent: { job: Job; end: number } | null = null;
    for (const job of inLane) {
      const t = times[job.id];
      if (job.status === 'running' || t?.start == null || t.end == null) continue;
      if (t.end - t.start < JOB_SHOW_AFTER_MS || t.end + JOB_LINGER_MS <= now) continue;
      if (!recent || t.end > recent.end) recent = { job, end: t.end };
    }
    if (recent) {
      const { job, end } = recent;
      slots.push({ key: `${lane}:0`, job, progress: job.status === 'done' ? 1 : (fraction(job) ?? 0) });
      later(end + JOB_LINGER_MS);
    }
  }
  return { slots, next };
}

/** 侧栏、手机「更多」里的任务环（jobSlots），到点自己刷新 */
export function useJobSlots(): JobSlot[] {
  const { jobs, times } = useLiveJobs(useShallow((s) => ({ jobs: s.jobs, times: s.times })));
  const [, tick] = useReducer((x: number) => x + 1, 0);
  const { slots, next } = jobSlots(Object.values(jobs), times, Date.now());
  useEffect(() => {
    if (next === null) return;
    const t = setTimeout(tick, Math.max(0, next - Date.now()) + 20);
    return () => clearTimeout(t);
  }, [next]);
  return slots;
}

/** 会随识别进度重新排序的列表：作品、Top 角色、最近在收 */
const isRankQuery = (key: readonly unknown[]) => key[0] === 'works' || (key[0] === 'characters' && key[1] === 'top');
/** 未识别的列表（不含汇总计数）：识别进行中只标记过期，由用户点「有新结果」再刷新（TR-12） */
const isUnrecognizedList = (key: readonly unknown[]) => key[0] === 'unrecognized' && key[1] !== 'summary';
/** 重复组：识别不会改变它，而真实库一次要传 6 MB（T22），识别期间只标记过期 */
const isDuplicates = (key: readonly unknown[]) => key[0] === 'duplicates';

/** 缓存里的一个查询，只看这里用到的两样（测试里的假 client 只给 queryKey） */
interface CachedQuery {
  queryKey: readonly unknown[];
  state?: { data?: unknown; isInvalidated?: boolean };
}
/** 图库、角色的列表（Top 角色归排名类列表管） */
const isPagedList = (key: readonly unknown[]) => key[0] === 'images' || (key[0] === 'characters' && key[1] !== 'top');
/**
 * 翻了不止一页的图库 / 角色列表：重拉就是已加载的每一页顺序重拉一遍（翻了 20 页是 20 个请求），列表还会在鼠标下挪位。
 * 后台任务写库时这种列表只标记过期，最多 DEEP_LIST_MS 重拉一次（createInvalidator）；只有第一页的照常实时刷新
 */
export function isDeepList(q: CachedQuery): boolean {
  const pages = (q.state?.data as { pages?: unknown } | undefined)?.pages;
  return isPagedList(q.queryKey) && Array.isArray(pages) && pages.length > 1;
}
const DEEP_LIST_MS = 30_000;

/**
 * 每种变化要刷新哪些查询（按 queryKey 的第一段；附录 #36）。changed 事件带着这次变了的事实，前端只刷新相关的查询，
 * 不再每个修改都全部重新获取。图片上的决定会改各处的图、计数、封面，所以 IMAGE_VIEWS 一大组；
 * 查重（一次 6 MB）、排除规则、设置、模型列表这些只在相关的变化时刷新。撤销状态（undo-status）每次都刷新
 */
const IMAGE_VIEWS = [
  'images',
  'image',
  'image-count',
  'collections',
  'collection',
  'characters',
  'character',
  'works',
  'work',
  'search',
  'unrecognized',
  'stats',
  'summary',
  'content-kinds',
  'undo-status',
] as const;
const WITH_FILES = [...IMAGE_VIEWS, 'duplicates', 'changes', 'settings', 'artists'] as const;
/** 不是查询的第一段：表示「按姿势筛的图库列表」（images 查询里带 poseClass 或 posewearPose 的），见 matchesRoots */
const POSE_LISTS = 'images:pose';

/** 这个查询在不在要刷新的范围里：按第一段；POSE_LISTS 另外匹配带姿势筛选的图库列表 */
export function matchesRoots(roots: ReadonlySet<string>, key: readonly unknown[]): boolean {
  if (roots.has(String(key[0]))) return true;
  const q = key[1] as { poseClass?: unknown; posewearPose?: unknown } | undefined;
  return roots.has(POSE_LISTS) && key[0] === 'images' && !!(q?.poseClass || q?.posewearPose);
}
/** 这一批刷新碰不碰图库 / 角色的列表：all 全部，some 一部分（只有角色，或者只有按姿势筛的图库），none 不碰 */
function listScope(roots: ReadonlySet<string> | null): 'all' | 'some' | 'none' {
  if (!roots || (roots.has('images') && roots.has('characters'))) return 'all';
  return roots.has('images') || roots.has('characters') || roots.has(POSE_LISTS) ? 'some' : 'none';
}
export const REFRESH: Record<DomainChange, readonly string[]> = {
  'image.added': WITH_FILES,
  'image.gone': WITH_FILES,
  'image.returned': WITH_FILES,
  'image.fileChanged': WITH_FILES,
  'image.moved': WITH_FILES,
  'image.trashed': WITH_FILES,
  'image.restored': WITH_FILES,
  'root.visibilityChanged': WITH_FILES,
  'root.modeChanged': WITH_FILES,
  'image.kindChanged': IMAGE_VIEWS,
  'image.animatedChanged': IMAGE_VIEWS,
  'image.sourceChanged': IMAGE_VIEWS,
  'evidence.changed': [...IMAGE_VIEWS, 'tags', 'custom-character-matches'],
  'curation.charactersChanged': IMAGE_VIEWS,
  'curation.originalChanged': IMAGE_VIEWS,
  'curation.aiChanged': IMAGE_VIEWS,
  'curation.shelvedChanged': IMAGE_VIEWS,
  'curation.ratingChanged': IMAGE_VIEWS,
  'curation.favoriteChanged': IMAGE_VIEWS,
  'curation.artistsChanged': [...IMAGE_VIEWS, 'artists'],
  'curation.vetoesChanged': IMAGE_VIEWS,
  'catalog.characterChanged': [...IMAGE_VIEWS, 'custom-character-matches', 'changes'],
  'catalog.merged': [...IMAGE_VIEWS, 'custom-character-matches', 'changes'],
  'catalog.bindingChanged': [...IMAGE_VIEWS, 'custom-character-matches', 'changes'],
  'visibility.rulesChanged': [...IMAGE_VIEWS, 'exclusions', 'duplicates'],
  'visibility.changed': [...IMAGE_VIEWS, 'exclusions', 'duplicates'],
  'collections.changed': IMAGE_VIEWS,
  'duplicates.changed': ['duplicates', 'stats', 'summary', 'undo-status'],
  'settings.changed': [...IMAGE_VIEWS, 'settings', 'tagger-models', 'pose'],
  // 按姿势找图（实验）：只动姿势数据。刷新姿势相关的查询和按姿势筛的图库列表（POSE_LISTS），别的列表、计数都不受影响。
  // 以前跟着刷新整组 IMAGE_VIEWS：提取姿势时每 3 秒重拉一遍图库已加载的每一页、角色、作品、未识别，后端一直被占着，看图和筛选都慢
  'pose.changed': ['pose', POSE_LISTS],
  'library.opened': [...WITH_FILES, 'exclusions', 'tags', 'custom-character-matches'],
  // 插件（docs/plugins.md）：侧栏、停用的页面、覆盖的值；默认排序变了，没给排序的图片列表也要重拉。
  // 改内部的插件加上、撤掉补丁也推这一条（第 7 节）：「一个作品算一张」这类改的是角色、作品、画师的张数，这几样也重拉
  // 放长了过期时间的那几种（EVENT_FRESH_ROOTS）也带上：它们只靠事件标记过期，插件很少开关，多拉一次不费事。
  // 「AI 图」插件启用、停用、改开关：未识别的分组、看图器里的 AI 标记、首页统计条跟着变
  'plugins.changed': ['plugins', 'images', 'image', 'unrecognized', 'characters', 'character', 'works', 'work', 'collections', 'collection', 'content-kinds', 'artists', 'summary', 'stats'],
};

/** 命令本身没声明变化（画师的合并关系、标记看过、启动任务……）时按命令刷新；不在这里的就什么也不刷 */
const BY_COMMAND: Record<string, readonly string[]> = {
  'catalog.linkArtists': ['artists', 'images', 'image', 'collections', 'collection', 'undo-status'],
  'catalog.markSeen': ['characters', 'character'],
  'jobs.start': ['jobs'],
  'jobs.cancel': ['jobs'],
  'unrecognized.retag': ['jobs', 'unrecognized'],
  'history.undo': ['undo-status'],
  // 手机访问：不推 changed，SSE 的 access 事件会让它重新取；SSE 断着时靠这里
  'access.configure': ['access'],
  'devices.approve': ['access'],
  'devices.reject': ['access'],
  'devices.update': ['access'],
  'devices.revoke': ['access'],
  // 手机上传：批次的进度、撤销、落点（入库本身有 image.added，图库那边照常刷新）
  'upload.begin': ['uploads'],
  'upload.complete': ['uploads'],
  'upload.undoBatch': ['uploads'],
  'devices.setUpload': ['uploads'],
  // 同步相册：App 报相册、盘点、进度；改同步设置
  'upload.reportAlbums': ['uploads'],
  'upload.setAlbums': ['uploads'],
};

/** 这些变化要刷新的查询（第一段）；null 是全部 */
export function rootsFor(changes: readonly DomainChange[] | null | undefined, command?: string): Set<string> | null {
  if (!changes) return null;
  const roots = new Set<string>(command ? (BY_COMMAND[command] ?? []) : []);
  for (const c of changes) {
    const r = REFRESH[c];
    if (!r) return null; // 不认识的变化（新后端）：全部刷新
    for (const k of r) roots.add(k);
  }
  return roots;
}

/**
 * 可以放心放长 staleTime 的重列表（lib/queryClient.ts 给它们设 EVENT_FRESH_STALE_MS）：都在 IMAGE_VIEWS 里，
 * 除了查重结果和姿势数据（不影响它们），每一种变化都会把它们标记过期，标记过的查询不看 staleTime，重连时全部刷新。
 * 没放进来的：summary、stats 有按天变的数；artists 只在文件、手动改画师时刷新（识别顺带写的画师不刷它）；
 * duplicates 的「默认保留」跟着合集归属变，而合集变了不刷它；search、unrecognized 汇总自己写着更短的时间。
 * queryClient.test.ts 对着 REFRESH 核对这张表
 */
export const EVENT_FRESH_ROOTS = ['images', 'image', 'characters', 'character', 'works', 'work', 'collections', 'collection', 'content-kinds'] as const;
export const EVENT_FRESH_STALE_MS = 10 * 60_000;

/**
 * changed 事件 → 只让相关的 query 失效。用户和助手的操作马上刷新；后台任务的（扫描、识别……）节流 400ms，避免扫描时疯狂刷新。
 * 识别进行中每几秒来一次：排名类列表（作品网格、Top、最近在收）只标记过期、最多一分钟重拉一次，
 * 免得鼠标下的卡片不停换位（MS-6 / TR-12）；其余照常刷新。
 * 后台任务（扫描、识别……）写库时，翻了不止一页的图库 / 角色列表（isDeepList）也只标记过期、最多 30 秒重拉一次：
 * 这种列表重拉一次就是已加载的每一页都拉一遍。不带变化类型的事件（任务结束兜底的那条、resync）照常全部刷新。
 * 被压下的那次到时候要补上，不然任务结束前后的几次更新就一直停在过期状态，后面没有事件来补。
 * 同一批里只要有一条是用户或助手的操作，整批按用户操作处理：马上刷新、什么都不压（写操作等的就是这一批）。
 *
 * invalidate 返回这次刷新的 promise（写操作等它，刷新完再算做完：前端只刷新一遍，见 settleRefresh）。
 * changes 不给（null）= 全部刷新（重连补不上、旧后端）
 */
export function createInvalidator(client: QueryClient) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rankTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRankRefresh = 0;
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  let lastListRefresh = 0;
  // 翻页列表被压下、还没补拉的范围（同 pending.roots）。不靠查询上的过期标记认：翻到下一页成功后那个标记就没了
  let owedLists: Set<string> | null = null;
  // 攒着还没刷的：要刷的查询（null = 全部）、最后一次的 reason、这一批里有没有用户的操作、等着它的 promise
  let pending: {
    roots: Set<string> | null;
    reason?: LibraryChangedReason;
    userInitiated: boolean;
    done: Promise<void>;
    resolve: () => void;
  } | null = null;
  const refreshRanks = () => {
    lastRankRefresh = Date.now();
    void client.invalidateQueries({ predicate: (q) => isRankQuery(q.queryKey) });
  };
  const refreshDeepLists = () => {
    const roots = owedLists;
    owedLists = null;
    lastListRefresh = Date.now();
    if (roots) void client.invalidateQueries({ predicate: (q) => isDeepList(q) && matchesRoots(roots, q.queryKey) });
  };
  const flush = () => {
    const p = pending;
    pending = null;
    clearTimeout(timer);
    if (!p) return;
    const now = Date.now();
    // 有用户的操作：整批不当后台事件（以前按最后一条的 reason 算，用户的操作会跟着后到的识别事件被压下）
    const reason = p.userInitiated ? 'mutation' : p.reason;
    const throttleRanks = reason === 'tag' && now - lastRankRefresh < 60_000;
    // 全是后台任务的事件，而且知道变了什么：翻页列表可以缓一缓
    const throttleLists = !p.userInitiated && p.roots !== null && now - lastListRefresh < DEEP_LIST_MS;
    const hit = (key: readonly unknown[]) => !p.roots || matchesRoots(p.roots, key);
    if (!p.roots || [...p.roots].some((r) => r === 'works' || r === 'characters')) {
      clearTimeout(rankTimer);
      if (!throttleRanks) lastRankRefresh = now;
      // 一分钟到了再补拉一次；至少隔 11 秒，等后端 10 秒的软缓存过期，不然拉回来的还是旧的
      else rankTimer = setTimeout(refreshRanks, Math.max(lastRankRefresh + 60_000 - now, 11_000));
    }
    const lists = listScope(p.roots);
    if (throttleLists && p.roots && lists !== 'none') {
      // 记下欠着的范围，30 秒到了补拉一次（同样至少隔 11 秒）
      owedLists = new Set([...(owedLists ?? []), ...p.roots]);
      clearTimeout(listTimer);
      listTimer = setTimeout(refreshDeepLists, Math.max(lastListRefresh + DEEP_LIST_MS - now, 11_000));
    } else if (lists !== 'none') {
      lastListRefresh = now;
      // 图库、角色的列表这次全都真的重拉了，欠着的不用补；只刷了一部分（只有角色、只有按姿势筛的）时欠着的照旧到点补
      if (lists === 'all') {
        clearTimeout(listTimer);
        owedLists = null;
      }
    }
    const quiet = (q: CachedQuery) =>
      (throttleRanks && isRankQuery(q.queryKey)) ||
      (reason === 'tag' && (isUnrecognizedList(q.queryKey) || isDuplicates(q.queryKey))) ||
      (throttleLists && isDeepList(q));
    void Promise.all([
      client.invalidateQueries({ predicate: (q) => hit(q.queryKey) && !quiet(q) }),
      client.invalidateQueries({ predicate: (q) => hit(q.queryKey) && quiet(q), refetchType: 'none' }),
    ]).finally(p.resolve);
  };
  // reason：'mutation' 是用户或助手的操作，任务种类（scan、tag、thumbnail…）是那个后台任务写的库，'system' 是启动修补
  const invalidate = (reason?: LibraryChangedReason, changes: readonly DomainChange[] | null = null, command?: string): Promise<void> => {
    const roots = rootsFor(changes, command);
    if (!pending) {
      let resolve!: () => void;
      const done = new Promise<void>((r) => (resolve = r));
      pending = { roots: new Set(), reason, userInitiated: false, done, resolve };
    }
    const cur = pending;
    cur.roots = roots && cur.roots ? new Set([...cur.roots, ...roots]) : null;
    cur.reason = reason;
    // 不带 reason 的（resync）也算：它要的是马上全部刷新
    if (reason === 'mutation' || reason === undefined) cur.userInitiated = true;
    clearTimeout(timer);
    // 用户、助手的操作：马上刷新（同一轮里来的几条合在一起，后到的后台事件不再把它往后拖）；后台任务：节流
    timer = setTimeout(flush, cur.userInitiated ? 0 : 400);
    return cur.done;
  };
  const dispose = () => {
    clearTimeout(timer);
    clearTimeout(rankTimer);
    clearTimeout(listTimer);
  };
  return { invalidate, dispose };
}

// ------------------------------------------------------------------ 事件 id：写操作等自己的那条事件（只刷新一遍）

/** 这次连着的后端的启动 id、收到的最后一条可补发事件的 id */
/** 插件自动停用的通知的标题（docs/plugins.md 第 7、8 节） */
const NOTICE_TITLE: Record<PluginNoticeEvent['kind'], (name: string) => string> = {
  'auto-disabled': (name) => `「${name}」出错太多次，已经自动停用`,
  'points-changed': (name) => `「${name}」改的地方变了，已经自动停用`,
  'crash-loop': (name) => `「${name}」可能让 Emaki 启动就停，已经自动停用`,
};

const position = { boot: null as string | null, last: 0 };
/** 每条 changed 事件触发的那次刷新（写操作等它） */
const refreshes = new Map<number, Promise<void>>();
const seenWaiters = new Set<{ id: number; resolve: (seen: boolean) => void }>();

function noteEvent(id: number, refresh?: Promise<void>) {
  if (refresh) {
    refreshes.set(id, refresh);
    if (refreshes.size > 200) refreshes.delete(refreshes.keys().next().value!);
  }
  if (id > position.last) position.last = id;
  for (const w of seenWaiters) if (position.last >= w.id) (seenWaiters.delete(w), w.resolve(true));
}

/** 测试用：重置事件位置 */
export function resetEventPosition(boot: string | null = null, last = 0) {
  position.boot = boot;
  position.last = last;
  refreshes.clear();
}

/** 等 id 这条事件到（SSE 断着、或者等太久就算没到） */
export function eventSeen(id: number, timeoutMs = 1500): Promise<boolean> {
  if (position.last >= id) return Promise.resolve(true);
  return new Promise((resolve) => {
    const w = { id, resolve };
    seenWaiters.add(w);
    setTimeout(() => {
      if (seenWaiters.delete(w)) resolve(false);
    }, timeoutMs);
  });
}

/**
 * 写操作成功后：命令层在响应头里给了这次推出去的最后一条 changed 事件的 id。SSE 已经（或者马上）按事件类型刷新了相关的查询，
 * 这里等那次刷新做完就行，不再自己全部重新获取一遍（附录 #36：以前每个修改要拉两遍）。SSE 断着、等不到时自己按变化类型刷新。
 * 不是命令的接口（或者旧后端，没有说明）照旧全部刷新
 */
export async function settleRefresh(client: QueryClient, meta: CommandMeta | undefined): Promise<void> {
  if (!meta) return void (await client.invalidateQueries());
  if (meta.eventId === null) {
    const roots = rootsFor([], meta.command);
    if (roots?.size) await client.invalidateQueries({ predicate: (q) => matchesRoots(roots, q.queryKey) });
    return;
  }
  if (await eventSeen(meta.eventId)) return void (await refreshes.get(meta.eventId));
  const roots = rootsFor(meta.changes, meta.command);
  await client.invalidateQueries(roots ? { predicate: (q) => matchesRoots(roots, q.queryKey) } : undefined);
}

/**
 * AI 助手做的、可撤销的修改：放进网页的撤销栈（按 boot 认领，后端重启过的不要；已经有这条的不重复）。
 * 只认助手：用户自己的从 HTTP 响应拿令牌；手机（device:<id>）的操作由手机上的页面从它自己的响应拿，
 * 电脑上的页面不该把手机的操作放进自己的撤销栈（docs/mobile.md 2.5）
 */
export function adoptCommand(event: CommandEvent) {
  if (event.actor !== 'assistant' || event.undo !== 'token' || !event.undoToken) return;
  const store = useUndoStore.getState();
  if (store.boot && event.boot !== store.boot) return;
  if (store.entries.some((e) => e.token === event.undoToken)) return;
  store.push({
    token: event.undoToken,
    label: `助手：${event.message}`,
    by: event.actor,
    ...(event.imageIds?.length ? { focus: { images: event.imageIds } } : {}),
  });
}

/**
 * access 事件（只推给本机入口，docs/mobile.md 2.3）：requested 是手机发来了请求、算出了校验码，先把它放进缓存，
 * 批准提示马上就能弹出来；不管哪种都让 GET /api/access 重新取（批准、拒绝、过期、撤销、改配置都是 changed）。
 * 不编号、不补发：SSE 连上（hello）时也重新取一次
 */
export function handleAccessEvent(client: QueryClient, event: AccessEvent) {
  const req = event.request;
  if (event.reason === 'requested' && req)
    client.setQueryData<AccessStatus | null>(qk.access, (s) =>
      s && !s.requests.some((r) => r.id === req.id) ? { ...s, requests: [...s.requests, req] } : s,
    );
  void client.invalidateQueries({ queryKey: qk.access });
}

/** 重新建连接时带上收到的最后一条的 id（浏览器自己重连时会带 Last-Event-ID，这里补上手动重建的情况） */
const eventsUrl = () =>
  position.boot && position.last ? `/api/events?lastEventId=${encodeURIComponent(`${position.boot}.${position.last}`)}` : '/api/events';

/** EventSource.CLOSED（node 跑测试时没有 EventSource） */
const CLOSED = 2;

/**
 * 连 /api/events，断了自己重连。网络错误时浏览器会自动重连；但开发时后端重启那十几秒里 vite 代理回 502，
 * EventSource 收到非 200 就直接关掉、再也不连，这里退避着重新建一个。
 */
export function openEventStream(
  on: {
    open: () => void;
    message: (data: string) => void;
    error?: () => void;
    /** 连接被关掉、要退避重连时（EventSource 拿不到状态码：局域网入口上凭证没了也是这样，调用方去探一下） */
    closed?: () => void;
  },
  make: () => EventSource = () => new EventSource(eventsUrl()),
): () => void {
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  const connect = () => {
    const s = make();
    source = s;
    s.onopen = () => {
      delay = 1000;
      on.open();
    };
    s.onmessage = (msg: MessageEvent) => on.message(msg.data as string);
    s.onerror = () => {
      on.error?.();
      if (s.readyState !== CLOSED) return; // 还在 CONNECTING：浏览器自己会重连
      s.close();
      on.closed?.();
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10_000);
    };
  };
  connect();
  // 离开页面（换地址、刷新）时关掉：页面进了浏览器的往返缓存还会一直占着连接，
  // 同一个窗口里来回五六次就把浏览器对本机的 6 条连接占满，新页面的请求全部排队（实测卡 9–47 秒）。从往返缓存回来再连
  const hide = () => {
    clearTimeout(retry);
    source?.close();
    source = undefined;
  };
  const show = (e: PageTransitionEvent) => {
    if (e.persisted && !source) {
      delay = 1000;
      connect();
    }
  };
  const win = typeof window === 'undefined' ? null : window;
  win?.addEventListener('pagehide', hide);
  win?.addEventListener('pageshow', show);
  return () => {
    win?.removeEventListener('pagehide', hide);
    win?.removeEventListener('pageshow', show);
    clearTimeout(retry);
    source?.close();
  };
}

export type StreamHandlers = Parameters<typeof openEventStream>[0];

/** 几个标签页之间转发事件的频道上的消息 */
type SharedMessage =
  | { type: 'ask' }
  | { type: 'state'; open: boolean; hello: string | null }
  | { type: 'open' }
  | { type: 'message'; data: string }
  | { type: 'error' }
  | { type: 'closed' };

export interface SharedStreamDeps {
  locks: Pick<LockManager, 'request'>;
  channel: { postMessage: (m: SharedMessage) => void; onmessage: ((e: { data: SharedMessage }) => void) | null; close: () => void };
  /** 这个标签页现在在不在前台 */
  visible: () => boolean;
  /** 回到前台时调 fn；返回取消 */
  onVisible: (fn: () => void) => () => void;
  make?: () => EventSource;
}

const SHARED_LOCK = 'emaki-events';

function sharedDeps(): SharedStreamDeps | null {
  if (typeof navigator === 'undefined' || !navigator.locks || typeof BroadcastChannel === 'undefined' || typeof document === 'undefined')
    return null;
  return {
    locks: navigator.locks,
    channel: new BroadcastChannel(SHARED_LOCK) as unknown as SharedStreamDeps['channel'],
    visible: () => document.visibilityState === 'visible',
    onVisible: (fn) => {
      const h = () => document.visibilityState === 'visible' && fn();
      document.addEventListener('visibilitychange', h);
      return () => document.removeEventListener('visibilitychange', h);
    },
  };
}

/**
 * 同一个浏览器里开着几个 Emaki 标签页时只连一条 /api/events。浏览器对同一个网站最多同时开 6 个连接（HTTP/1.1），
 * 以前每个标签页各占一条长连接，开上几个，新页面的图片就一直排队、一直转圈。
 * 用 Web Locks 选一个标签页去连（拿着锁的那个），它收到的事件经 BroadcastChannel 转给别的标签页，各自照常处理（刷新自己的查询）。
 * 回到前台的标签页把锁抢过来自己连（在后台的标签页可能被浏览器冻住，前台的这个总能收到）；拿着锁的关掉了，排着队的下一个接上，
 * 连上时带着自己收到的最后一条的 id，中间漏的服务端补发。后开的标签页问一声现在连没连上、拿到最近的 hello。
 * 没有 Web Locks / BroadcastChannel 的环境各连各的。
 */
export function openSharedEventStream(on: StreamHandlers, deps: SharedStreamDeps | null = sharedDeps()): () => void {
  if (!deps) return openEventStream(on);
  const { locks, channel } = deps;
  let disposed = false;
  /** 正在连着（拿着锁）：调它关掉连接、放开锁 */
  let leading: (() => void) | null = null;
  /** 排队等锁的那次请求 */
  let queued: AbortController | null = null;
  /** 拿着锁时：连没连上、最近的 hello（转给后开的标签页） */
  let state = { open: false, hello: null as string | null };
  /** 跟着别人收时：还没连上过、或者断了（下次连上要跑 on.open） */
  let broken = true;

  const lead = (release: () => void) => {
    const close = openEventStream(
      {
        open: () => {
          state.open = true;
          broken = false;
          on.open();
          channel.postMessage({ type: 'open' });
        },
        message: (data) => {
          if (data.includes('"type":"hello"')) state.hello = data;
          on.message(data);
          channel.postMessage({ type: 'message', data });
        },
        error: () => {
          state.open = false;
          on.error?.();
          channel.postMessage({ type: 'error' });
        },
        closed: () => {
          on.closed?.();
          channel.postMessage({ type: 'closed' });
        },
      },
      deps.make,
    );
    leading = () => {
      leading = null;
      state = { open: false, hello: null };
      close();
      release();
    };
  };

  const request = (steal: boolean) => {
    queued?.abort();
    const mine = steal ? null : new AbortController();
    queued = mine;
    locks
      .request(SHARED_LOCK, steal ? { steal: true } : { signal: mine!.signal }, () => {
        if (queued === mine) queued = null;
        return new Promise<void>((release) => (disposed ? release() : lead(release)));
      })
      .catch(() => {
        // 自己撤掉的排队（要抢锁、卸载了）不算；被别的标签页抢走了：关掉自己的连接，跟着它收，排队等下次
        if (mine?.signal.aborted || disposed) return;
        leading?.();
        request(false);
      });
  };

  channel.onmessage = ({ data: m }) => {
    if (leading) {
      if (m.type === 'ask') channel.postMessage({ type: 'state', ...state });
      return;
    }
    if (m.type === 'state' || m.type === 'open') {
      if (m.type === 'state' && !m.open) return;
      if (broken) {
        broken = false;
        on.open();
        if (m.type === 'state' && m.hello) on.message(m.hello);
      }
    } else if (m.type === 'message') on.message(m.data);
    else if (m.type === 'error') {
      broken = true;
      on.error?.();
    } else if (m.type === 'closed') on.closed?.();
  };

  const offVisible = deps.onVisible(() => {
    if (!leading && !disposed) request(true);
  });
  if (deps.visible()) request(true);
  else {
    request(false);
    channel.postMessage({ type: 'ask' });
  }

  return () => {
    disposed = true;
    offVisible();
    queued?.abort();
    leading?.();
    channel.close();
  };
}

/** 图库变了（changed 事件）时要知道的：插件的视图转给 iframe（emaki/changed，features/plugins/view/） */
const libraryChangeListeners = new Set<(reason: string) => void>();
export function onLibraryChanged(fn: (reason: string) => void): () => void {
  libraryChangeListeners.add(fn);
  return () => libraryChangeListeners.delete(fn);
}

/**
 * 一条 SSE 事件（useServerEvents 收到的，测试也直接调）：changed 按变化类型刷新并记下事件 id（写操作等它）；
 * command 是 AI 助手做的、可撤销的修改时放进撤销栈；resync 全部刷新；hello 记下这次连着的后端和位置；
 * me（只有局域网入口上的设备收到）重新取 /api/me
 */
export function handleServerEvent(client: QueryClient, invalidate: ReturnType<typeof createInvalidator>['invalidate'], event: ServerEvent) {
  switch (event.type) {
    case 'hello': {
      // 第一次连上（页面刚打开，/api/me 刚取过）还是断线重连
      const reconnect = position.boot !== null;
      // 后端重启过：位置从头算（resync 已经让前端全部刷新）
      if (position.boot !== event.boot) resetEventPosition(event.boot, event.lastId);
      else noteEvent(event.lastId);
      // access 事件不补发：连上时重新取一次手机访问的状态（局域网入口上取过一次是 null（403），不再取）
      if (client.getQueryData(qk.access) !== null) void client.invalidateQueries({ queryKey: qk.access });
      // me 事件也不补发：重连时断线期间电脑上可能改了这台设备的权限（本机入口上不取）
      if (reconnect) refreshMe(client);
      break;
    }
    case 'access':
      handleAccessEvent(client, event);
      break;
    case 'me':
      // 电脑上改了这台设备的名称或权限（只推给这台设备）：重新取 /api/me，入口马上跟着变
      refreshMe(client);
      break;
    case 'resync':
      void invalidate(undefined, null);
      break;
    case 'job':
      useLiveJobs.getState().upsert(event.job);
      if (event.job.status !== 'running') void client.invalidateQueries({ queryKey: qk.jobs });
      break;
    case 'changed':
      noteEvent(event.id, invalidate(event.reason, event.changes.length || event.command ? event.changes : null, event.command));
      for (const fn of libraryChangeListeners) fn(event.reason);
      break;
    case 'command':
      noteEvent(event.id);
      adoptCommand(event);
      break;
    case 'job-item':
      // 只做「在干活」的反馈，不让任何 query 失效
      useLiveJobs.getState().pushItem(event);
      break;
    case 'plugin-notice':
      noteEvent(event.id);
      // 插件出错太多次、改内部的插件改的地方变了、可能让 Emaki 启动就崩，自动停用了（docs/plugins.md 第 7、8 节）：说一声，点「去看看」到插件详情
      toast.warning(NOTICE_TITLE[event.kind](event.name), {
        description: event.message,
        duration: 12_000,
        action: { label: '去看看', onClick: () => goTo(`/plugins/${encodeURIComponent(event.plugin)}`) },
      });
      break;
    case 'auto-change':
      noteEvent(event.id);
      void client.invalidateQueries({ queryKey: ['changes'] });
      // 自动关联改了用户建的角色：提一句在哪能撤回（Pixiv 补充一轮一条，太频繁，只刷新列表）
      if (event.change.kind === 'auto-associate') {
        toast(event.change.summary, { description: '不对的话，到「设置 → 识别 → 最近的自动改动」里撤回' });
      }
      // 重新识别后证据不再支持、自动撤回了关联：说一声在哪能加回来
      if (event.change.kind === 'auto-retract') {
        toast(event.change.summary, { description: '要加回来的话，到「设置 → 识别 → 最近的自动改动」里撤回' });
      }
      break;
  }
}

/**
 * 订阅后端 SSE。在 App 根部调用一次。
 * changed → 只让相关的 query 失效（见 createInvalidator）；command → AI 助手做的、可撤销的修改放进撤销栈；
 * resync（断线太久或者后端重启过，补发不了）→ 全部刷新。
 * 连上 / 重连 → 用 GET /api/jobs 重置实时任务表；漏掉的事件服务端按 Last-Event-ID 补发。
 */
export function useServerEvents() {
  const client = useQueryClient();
  useEffect(() => {
    const { invalidate, dispose } = createInvalidator(client);
    // 连上（包括后端重启后重连）时以后端为准：后端重启会丢掉跑到一半的任务，
    // 不重置的话页面会一直显示那个已经不存在的「正在识别」
    const onOpen = () => {
      api
        .jobs()
        .then((jobs) => {
          useLiveJobs.getState().reset(jobs);
          client.setQueryData(qk.jobs, jobs);
        })
        .catch(() => {});
      // 后端重启过的话，它的撤销栈已经空了：丢掉之前记下的撤销
      api
        .health()
        .then((h) => h.bootId && useUndoStore.getState().setBoot(h.bootId))
        .catch(() => {});
    };
    const onMessage = (data: string) => handleServerEvent(client, invalidate, JSON.parse(data) as ServerEvent);
    // 几个标签页共用一条连接（openSharedEventStream）
    const close = openSharedEventStream({
      // 连上了：断过的话算重新连上（lib/connection.ts：提示收起、全部重新取、失败过的图片重新加载）
      open: () => {
        streamOpened();
        onOpen();
      },
      message: onMessage,
      // 断开期间记下的撤销不知道是哪次启动的，等重新连上再认领。
      // 断开、连不上：探一下 /api/health —— 探不通是电脑不在了；401 是局域网入口上凭证没了（没批准过 / 被电脑移除了），
      // 切到配对页（lib/deviceAuth.ts）
      error: () => {
        useUndoStore.getState().setBoot(null);
        streamBroken();
      },
    });
    return () => {
      dispose();
      close();
    };
  }, [client]);
}
