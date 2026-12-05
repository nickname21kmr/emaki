/**
 * 后台任务种类的注册表（docs/core-architecture.md 第 7 节，附录 #34）：每种任务的名称、执行通道、优先级、显示名、能否取消……只登记在这一处。
 * 服务端的任务队列（通道、优先级）、任务链（哪些会记用户的暂停）、HTTP / MCP 的参数校验（能手动启动哪些），
 * 网页的任务名、进度动词、侧栏环里的字，都从这里取，不再各抄一份。
 *
 * 加一种任务：在这里登记一行（JobKind 跟着变），再在服务端 services/pipeline.ts 给它接上执行体。
 */

export interface JobKindSpec {
  /** 显示名（设置页的任务列表、首页横幅、命令面板、服务端的任务消息） */
  label: string;
  /**
   * 执行通道：识别角色、画师主要吃显卡走 gpu；其余吃 CPU / 硬盘走 io；插件的任务（多是联网下载）单走 plugin，
   * 不和扫描、缩略图互相堵。几条道同时跑，道内一次一个
   */
  lane: 'io' | 'gpu' | 'plugin';
  /** 道内的优先级：数字越小越先跑（新放进来的图要先扫描、出缩略图，别被一个多小时的识别堵住） */
  priority: number;
  /** 能不能取消（排队中、进行中都算） */
  cancellable: boolean;
  /** 能不能由用户 / 助手手动启动（POST /api/jobs、命令 jobs.start） */
  startable: boolean;
  /** 取消后记成用户的暂停：之后不再自动续跑，直到用户手动开始（持久化在 pending_work 的 pause:<任务>） */
  pausable: boolean;
  /** 会联网 */
  network: boolean;
  /** 进度条旁边的动词，比「进行中」更具体 */
  verb: string;
  /** 侧栏任务环里的字 */
  glyph: string;
}

export const JOB_KINDS = {
  scan: {
    label: '扫描图库',
    lane: 'io',
    priority: 0,
    cancellable: true,
    startable: true,
    pausable: false,
    network: false,
    verb: '扫描中',
    glyph: '扫',
  },
  thumbnail: {
    label: '生成缩略图',
    lane: 'io',
    priority: 1,
    cancellable: true,
    startable: true,
    pausable: false,
    network: false,
    verb: '生成中',
    glyph: '图',
  },
  dedupe: {
    label: '查找重复',
    lane: 'io',
    priority: 2,
    cancellable: true,
    startable: true,
    pausable: false,
    network: false,
    verb: '查找中',
    glyph: '重',
  },
  tag: {
    label: '识别角色',
    lane: 'gpu',
    priority: 3,
    cancellable: true,
    startable: true,
    pausable: true,
    network: false,
    verb: '识别中',
    glyph: '识',
  },
  'danbooru-sync': {
    label: '同步 Danbooru',
    lane: 'io',
    priority: 4,
    cancellable: true,
    startable: true,
    pausable: false,
    network: true,
    verb: '同步中',
    glyph: '同',
  },
  artists: {
    label: '识别画师',
    lane: 'gpu',
    priority: 5,
    cancellable: true,
    startable: true,
    pausable: true,
    network: false,
    verb: '识别中',
    glyph: '画',
  },
  'pixiv-tags': {
    label: '补充 Pixiv 角色',
    lane: 'io',
    priority: 6,
    cancellable: true,
    startable: true,
    pausable: true,
    network: true,
    verb: '查询中',
    glyph: 'P',
  },
  // 「AI 图」插件（内置，默认停用，docs/plugins.md 12.13）：启用了才跑，去 Pixiv 取投稿的 AI 标注；不在 jobs.start 里，启用插件时排上
  'ai-check': {
    label: '查 AI 标注',
    lane: 'io',
    priority: 7,
    cancellable: true,
    startable: false,
    pausable: true,
    network: true,
    verb: '查询中',
    glyph: 'AI',
  },
  // 按姿势找图（实验）：设置里打开才跑；不在 jobs.start 里，经 pose.extract 启动
  pose: {
    label: '提取姿势',
    lane: 'gpu',
    priority: 7,
    cancellable: true,
    startable: false,
    pausable: true,
    network: false,
    verb: '提取中',
    glyph: '姿',
  },
  // 给识别过的旧图补收姿势标签的低分（按姿势找图用）：用户点了才跑（pose.backfillTags），取消就停，下次接着补
  'pose-tags': {
    label: '补充姿势标签',
    lane: 'gpu',
    priority: 8,
    cancellable: true,
    startable: false,
    pausable: false,
    network: false,
    verb: '补充中',
    glyph: '标',
  },
  // PoseWear 姿势匹配（按姿势找图，实验）：提取姿势时顺便匹配，这个任务只补骨架、标签换过的图和姿势库升级后的整库重算；
  // 有要补的就自动排上，取消后等用户点「重新匹配姿势」（pose.rematch）
  'pose-match': {
    label: '重新匹配姿势',
    lane: 'io',
    priority: 9,
    cancellable: true,
    startable: false,
    pausable: true,
    network: false,
    verb: '匹配中',
    glyph: '配',
  },
  // 插件的后台任务（docs/plugins.md 第 6 节，E5）：一种 kind 装下所有插件的任务，每个任务的名字是插件登记的（Job.title）；
  // 执行体在插件的子进程里（服务端 services/plugins/runtime/），经 plugins 的命令启动，不在 jobs.start 里
  plugin: {
    label: '插件任务',
    lane: 'plugin',
    priority: 10,
    cancellable: true,
    startable: false,
    pausable: false,
    network: true,
    verb: '进行中',
    glyph: '插',
  },
} as const satisfies Record<string, JobKindSpec>;

/** artists：给还没识别过画师的图补跑 PixAI，只记画师（2026-10-04） */
export type JobKind = keyof typeof JOB_KINDS;

/** 全部任务种类（按登记顺序） */
export const JOB_KIND_LIST = Object.keys(JOB_KINDS) as JobKind[];

/** 能手动启动的任务（HTTP、MCP 的枚举由它生成） */
export const STARTABLE_JOB_KINDS = JOB_KIND_LIST.filter((k) => JOB_KINDS[k].startable) as [JobKind, ...JobKind[]];

/** 取消后记成用户暂停的任务 */
export type PausableJobKind = { [K in JobKind]: (typeof JOB_KINDS)[K]['pausable'] extends true ? K : never }[JobKind];
export const PAUSABLE_JOB_KINDS = JOB_KIND_LIST.filter((k) => JOB_KINDS[k].pausable) as PausableJobKind[];

export const jobSpec = (kind: JobKind): JobKindSpec => JOB_KINDS[kind];
