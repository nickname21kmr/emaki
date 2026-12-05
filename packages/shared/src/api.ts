/**
 * HTTP API 契约。
 *
 * 所有接口都在 `/api` 前缀下，JSON 进 JSON 出。
 * 前端只通过 `apps/web/src/lib/api.ts` 调用；后端的路由从命令 / 查询注册表生成（`apps/server/src/commands/`，
 * 输入的 zod schema 在 `schemas.ts`），旧地址的兼容层在 `apps/server/src/http/compat.ts`。
 * 改接口时：schemas.ts（输入）→ 这里（响应类型）→ 注册表里的定义 → 前端 api.ts。
 */
import type { AccessEvent, MeEvent } from './access.ts';
import type { ChangedEvent, CommandEvent, HelloEvent, ResyncEvent } from './events.ts';
import type {
  Character,
  CharacterSource,
  CollectionKind,
  CollectionMembership,
  CollectionPage,
  CollectionSummary,
  DuplicateGroup,
  Exclusion,
  ExclusionKind,
  FocusPoint,
  ID,
  ContentKind,
  ContentKindSummary,
  ImageDetail,
  ImageItem,
  ImageStatus,
  Job,
  JobKind,
  LibraryRootMode,
  LibraryStats,
  Rating,
  Settings,
  UnrecognizedItem,
  Work,
} from './domain.ts';

// ---------------------------------------------------------------- 通用

/** 收拢组图选「自动」时的门槛：当前筛选结果超过这么多张才收拢，少的时候逐张展开 */
export const AUTO_COLLAPSE_MIN = 300;

export interface Page<T> {
  /** 收拢组图时的格数；total 仍是图片张数 */
  displayTotal?: number;
  /** 这一列表收拢了组图（collapseCollections='auto' 时由结果张数决定，翻页沿用第一页的决定） */
  collapsed?: boolean;
  items: T[];
  /** 下一页游标；null 表示没有更多 */
  nextCursor: string | null;
  /** 满足筛选条件的总数 */
  total: number;
}

export interface PageQuery {
  cursor?: string;
  /** 默认 60，最大 200 */
  limit?: number;
}

/**
 * 所有会改数据的接口都返回它。
 * 带 undoToken 的操作可以通过 `POST /api/undo/:token` 撤销（顶栏的撤销按钮 / Ctrl+Z）。
 */
export interface MutationResult {
  ok: true;
  /** 给 toast 用的一句话，例如「已将 12 张图归到 圣园未花」 */
  message: string;
  undoToken: string | null;
  /** 做了但撤销不了（文件已移到系统回收站）：前端在撤销栈里占一格，Ctrl+Z 不会越过它去撤销更早的操作 */
  irreversible?: true;
  /** 这次移到回收站把更早的几次挤出了可撤销的窗口（文件已放进系统回收站）：这些 token 撤销不了了 */
  expiredUndoTokens?: string[];
}

/** POST /api/images/import: copy downloaded local files into an existing library root. */
export interface ImportImagesBody {
  rootId: ID;
  /** Relative destination folder; empty string means the root itself. */
  dir: string;
  /**
   * modifiedAt：入库后的文件改成这个修改时间（手机上传保留手机上的时间，docs/mobile.md 5.4）；不给就是复制时的时间。
   * copies：这份内容在一起放进来的这一组（一个 Pixiv 作品的各页）里出现几次，图库里已经有这么多份就算已经有了；不给是 1（有一份就算）。
   * 插件整个作品一起放进来时由宿主算（services/plugins/runtime/host.ts，domain/library/import.ts 的 pageCopies）
   */
  files: { path: string; fileName?: string; modifiedAt?: string; copies?: number }[];
  /** Only set when the user wants to keep both versions of a same-named file. */
  keepBoth?: boolean;
}
export interface ImportImagesResult extends MutationResult {
  items: ({ path: string; status: 'imported' | 'existing'; imageId: ID; absPath: string }
    | { path: string; status: 'failed'; error: string; code?: 'needs_confirm'; existingImageId?: ID })[];
}

/** POST /api/images/:id/replace: upgrade an existing image, retaining its identity and metadata. */
export interface ReplaceImageBody { path: string }
export interface ReplaceImageResult extends MutationResult { imageId: ID; absPath: string }

export interface ApiError {
  ok: false;
  error: string;
  /** 机器可读的错误码 */
  /** needs_confirm：要用户确认，error 是要问的问题（例如添加父文件夹时合并已有文件夹） */
  /** unauthorized：没带或带错了凭证（401，MCP 的访问凭证、局域网入口的设备凭证） */
  /** forbidden：不许这样调用（403，只许本机、只许 Emaki 自己的页面、设备没有这个权限） */
  /** device_revoked：这台设备已经被电脑移除（401，局域网入口）；too_many_requests：请求太频繁（429，局域网入口的配对） */
  /** unsupported：传上来的文件电脑读不了（422，手机上传：格式不支持），同一个文件再传也一样 */
  code:
    | 'not_found'
    | 'bad_request'
    | 'unauthorized'
    | 'device_revoked'
    | 'forbidden'
    | 'conflict'
    | 'needs_confirm'
    | 'too_many_requests'
    | 'not_implemented'
    | 'unsupported'
    | 'internal';
}

// ---------------------------------------------------------------- 统计

/** GET /api/stats：按命名口径数出来的原始计数（MCP、各页面的标题用）。界面上要显示的数优先读 GET /api/summary */
export type GetStatsResponse = LibraryStats;

/**
 * GET /api/summary：侧栏、首页、命令面板、统计条要显示的所有计数（P5，附录 #28、#29）。
 * 全部由服务端按命名口径（readmodel/terms.ts）算好，前端只展示、不再自己加减。每个数的定义见 docs/core-architecture.md 第 6 节；
 * 和旧的 LibraryStats、/api/unrecognized/summary 的对账见 apps/server/src/readmodel/summary.test.ts
 */
export interface LibrarySummary {
  /** 计入统计的张数（可见、没被排除） */
  images: {
    /** 全部类型（= LibraryStats.imageCount） */
    total: number;
    /** 插画（= kindCounts.illustration） */
    illustrations: number;
    /** 别册：插画以外的类型（= total − illustrations） */
    annex: number;
    /** 按类型（各项之和 = total） */
    byKind: Record<ContentKind, number>;
    /** 动图（跨类型，D5） */
    animated: number;
    /** 归为原创的 */
    original: number;
    /** AI 图（插画里的；「AI 图」插件停用时是 0，docs/plugins.md 12.13） */
    ai: number;
    /** 总体积（字节） */
    bytes: number;
    /** 平均每张的体积；没有图时 null */
    averageBytes: number | null;
  };
  /** 新收：只数插画（BI-11） */
  added: {
    /** 最近 7 天每天的张数，从旧到新，[6] 是今天（本地时区） */
    last7Days: number[];
    /** 这 7 天合计（「本周新收」） */
    week: number;
    /** 今天 */
    today: number;
    /** 插画里最晚的入库时间 */
    lastAt: string | null;
  };
  /** 有插画的角色数 */
  characters: number;
  /** 有插画的作品数（和作品列表同口径，附录 #26） */
  works: number;
  /**
   * 待处理（唯一定义）：待处理数 total = images + books，侧栏角标、首页「待处理」、命令面板都是它。
   * 不含待识别（识别跑完会自动处理）、放下的（用户说了不找了）、照片 · 文字等（别册不催）
   */
  triage: {
    /** 等你确认的张数：未识别「插画 · 漫画」队列里模型看过、还没认出的（有建议 + 没认出；漫画页不等识别） */
    images: number;
    /** 成册待整理的条目数（同一系列算一条） */
    books: number;
    /** 待处理数 = images + books */
    total: number;
    /** 待识别：「插画 · 漫画」队列里还没跑过识别的插画 */
    waiting: number;
    /** 放下的 */
    shelved: number;
  };
  /**
   * 已认出比例（唯一定义，附录 #29）：分母 scope = 要找角色的图（插画，加上设置开着时的漫画页；不在整本处理的合集里、不在漫画区，
   * 也就是未识别「插画 · 漫画」这一类的范围，含放下的），分子 recognized = 其中有角色或归为原创的。放下的不算认出
   */
  recognition: { scope: number; recognized: number; ratio: number | null };
  /** 识别进度：pending = 计入统计里还没识别、识别任务会看的；seenRatio = 1 − pending / images.total */
  tagging: { pending: number; seenRatio: number | null };
  /** 没处理的重复组 */
  duplicates: number;
  /** 能对上 Danbooru 的自建角色 */
  customMatchable: number;
  /** 合集本数（页数 > 0 的） */
  collections: Record<CollectionKind, number>;
  /** 「原创」作品的 id，还没有时为 null（侧栏「原创」入口） */
  originalWorkId: ID | null;
  lastScanAt: string | null;
  /** 7 天内有文件夹首次导入（同 LibraryStats.recentImport） */
  recentImport: LibraryStats['recentImport'];
}

// ---------------------------------------------------------------- 作品

export type WorkSort = 'imageCount' | 'recent' | 'name';

/** GET /api/works?sort= */
export interface ListWorksQuery {
  sort?: WorkSort;
}
export type ListWorksResponse = Work[];

/** GET /api/works/:id */
export type GetWorkResponse = Work;

// ---------------------------------------------------------------- 角色

export type CharacterSort = 'imageCount' | 'recent' | 'name' | 'newCount';

/** GET /api/characters */
export interface ListCharactersQuery extends PageQuery {
  /** 作品筛选；特殊值 `recent` = 最近 30 天有新增的 */
  workId?: ID | 'recent';
  /** 按名字 / 别名 / Danbooru 标签 / 作品名模糊搜索 */
  q?: string;
  sort?: CharacterSort;
  source?: CharacterSource;
  /** 也列出「只出现在非插画里」的角色（默认隐藏） */
  includeOther?: boolean;
}
export type ListCharactersResponse = Page<Character> & {
  /** 当前筛选下被隐藏的「插画 0 张、但有其他类型」的角色数 */
  otherOnlyCount: number;
};

/** GET /api/characters/top?limit=9 —— 「你最常看的」，按收藏张数排序 */
export interface TopCharactersQuery {
  limit?: number;
  workId?: ID | 'recent';
}
export type TopCharactersResponse = Character[];

/** GET /api/characters/:id */
export interface GetCharacterResponse {
  character: Character;
  works: Work[];
  /** 经常一起出现的角色（同一张图里） */
  related: { character: Character; sharedCount: number }[];
}

/** POST /api/characters —— 新建自建角色 */
export interface CreateCharacterBody {
  name: string;
  workIds: ID[];
  aliases?: string[];
  danbooruTag?: string | null;
}

/** PATCH /api/characters/:id */
export interface UpdateCharacterBody {
  name?: string;
  aliases?: string[];
  danbooruTag?: string | null;
  workIds?: ID[];
  coverImageId?: ID | null;
  coverFocus?: Pick<FocusPoint, 'x' | 'y'> | null;
  pinned?: boolean;
}

/** POST /api/characters/:id/seen —— 清掉「+N」角标，无 undo */

/** POST /api/characters/:id/merge —— 把 :id 合并进 targetId */
export interface MergeCharacterBody {
  targetId: ID;
}

/** GET /api/characters/:id/cover-candidates?limit=12 —— 「换封面」面板（CB-7） */
export interface CoverCandidatesQuery {
  /** 默认 12，最多 48 */
  limit?: number;
}

/** 候选封面：和自动封面同一套排序（漫画页最后 → 分级档位 → 画面质量分）；封面不是手动设的时，第一张就是当前自动封面 */
export type CoverCandidate = ImageItem & { coverScore: number };

export interface CoverCandidatesResponse {
  items: CoverCandidate[];
}

// ---------------------------------------------------------------- 图片

/** page = 合集里的页序，只在 collectionId 是具体 id 时有效，否则当 addedAt */
export type ImageSort = 'addedAt' | 'modifiedAt' | 'fileName' | 'bytes' | 'random' | 'page';

/** GET /api/images */
export interface ListImagesQuery extends PageQuery {
  characterId?: ID;
  workId?: ID;
  status?: ImageStatus;
  rating?: Rating[];
  /** 文件名 / 标签搜索 */
  q?: string;
  orientation?: 'portrait' | 'landscape' | 'square';
  /** 画面（多归属，只看识别过的图的标签） */
  theme?: BrowseTheme;
  /** 自定义画面：有其中任一一般标签（分数达到 TAG_FILTER_MIN_SCORE）的图 */
  tags?: string[];
  /** 自定义画面：必含，这些标签每个都要有 */
  tagsAll?: string[];
  /** 自定义画面：这些标签一个都不能有 */
  tagsNone?: string[];
  favorite?: boolean;
  /** true = 用户归为原创的图；false = 没归为原创的 */
  original?: boolean;
  /** 「AI 图」插件启用时：true = 只看 AI 图，false = 不看 AI 图；插件停用时不管它 */
  ai?: boolean;
  /** 内容类型；不传或 'all' = 全部类型 */
  kind?: ContentKind[] | 'all';
  /** 是否动图（D5，和类型是两个维度）：true = 只看动图，false = 只看静态图；不传 = 都要 */
  animated?: boolean;
  /** true = 分级可信（识别过，或手动设过分级） */
  rated?: boolean;
  /** 随机排序的种子（0–1073741823），只在 sort='random' 时生效：同一个种子结果相同 */
  seed?: number;
  /** 合集：具体 id = 这一本的页；'none' = 不在任何合集里的图（T38c） */
  collectionId?: ID | 'none';
  /** 只看这些图（组图详情从筛选结果点进来时用） */
  imageIds?: ID[];
  /** 收拢组图：同一组只占一格。'auto' = 结果超过 AUTO_COLLAPSE_MIN 张才收拢 */
  collapseCollections?: boolean | 'auto';
  /** 收拢时 memberIds 给整组可见成员，而不是只给命中筛选的（首页「最新入库」） */
  includeWholeCollections?: boolean;
  /** 构图相近的候选（给组图手动加图用，复用查重的 dHash 范围） */
  similarTo?: ID;
  /** 画师（合集页「画师」里的 tag）：识别出这位画师的图，同一个人的不同标签一起算 */
  artist?: string;
  /** 姿势类别（full_01 这样；姿势检索打开时才能用）：归到这一类的图。不传 sort 时按离代表骨架的距离排（近的在前） */
  poseClass?: string;
  /** PoseWear 姿势（full_single_P001、pair_P054 这样；姿势检索打开时才能用）：匹配到这个姿势的图（不只是主要姿势；双人同一组差分只给一张）。不传 sort 时按匹配名次排（骨架和标签的加权分） */
  posewearPose?: string;
  /** 和 posewearPose 一起用：去掉低置信的（lowtag+skel） */
  posewearReliable?: boolean;
  sort?: ImageSort;
  order?: 'asc' | 'desc';
}
export type ListImagesResponse = Page<ImageItem>;

/** GET /api/images/:id */
export type GetImageResponse = ImageDetail;

/** PATCH /api/images/:id */
export interface UpdateImageBody {
  /** Confirm a source URL; null deliberately clears it; 'auto' restores filename parsing. */
  source?: { url: string; artist?: string } | null | 'auto';
  characterIds?: ID[];
  rating?: Rating;
  favorite?: boolean;
  /** 'auto' = 清掉手动设置，按规则重判 */
  kind?: ContentKind | 'auto';
}

export type BulkImageAction =
  | { type: 'assign'; characterId: ID }
  | { type: 'assignTag'; danbooruTag: string }
  | { type: 'unassign'; characterId: ID }
  | { type: 'exclude' }
  | { type: 'restore' }
  | { type: 'favorite'; value: boolean }
  | { type: 'rating'; value: Rating }
  /** 改内容类型；'auto' = 恢复自动判断 */
  | { type: 'kind'; value: ContentKind | 'auto' }
  /** 移到系统回收站（不是永久删除） */
  | { type: 'trash' }
  /** 放下：不找角色了，不再出现在未识别（T34a）；false = 放回 */
  | { type: 'shelve'; value: boolean }
  /** 归为原创（true）/ 移出原创（false）：挂到「原创」作品、离开未识别 */
  | { type: 'original'; value: boolean }
  /** 「AI 图」插件：标成 AI（true）/ 不是 AI（false）/ 恢复自动判断（'auto'） */
  | { type: 'ai'; value: boolean | 'auto' }
  /**
   * 手动改画师：add 加上、remove 去掉、set 换成这几位（空 = 没有画师）。artists 是标签（Artist.tag / ImageArtist.tags）
   * 或新名字（服务端规范成小写、空格换下划线）。改过的图之后识别不再动它
   */
  | { type: 'artist'; mode: 'add' | 'remove' | 'set'; artists: string[] }
  /** 画师改回自动识别：清掉手动改的，交给「识别画师」重新认 */
  | { type: 'artist-auto' };

/** POST /api/images/bulk */
export interface BulkImagesBody {
  ids: ID[];
  action: BulkImageAction;
}

/**
 * POST /api/images/move —— 把图移到图库里的某个文件夹（磁盘上真的移动），识别和整理结果都保留，可撤销。
 * 合集（本子、画集）里的页不移动；重名的自动改成「a (1).jpg」。
 */
export interface MoveImagesBody {
  /** 二选一：选中的图，或某个角色的全部图 */
  ids?: ID[];
  characterId?: ID;
  /** 目标：图库文件夹 + 里面的子目录（'' = 图库文件夹本身），不存在会新建 */
  rootId: ID;
  dir: string;
}

/**
 * POST /api/images/move/preview —— 移动前先数：服务端实际会移哪些图（按角色移动时以这里返回的 ids 为准再提交）。
 */
export interface MovePreview {
  /** 会真的移动的图（不含本来就在目标里的、合集里的） */
  ids: ID[];
  /** 已经在目标文件夹里的张数 */
  alreadyThere: number;
  /** 合集（本子、画集）里不动的张数 */
  inCollection: number;
  /** 会移动的图里同时属于别的角色的张数（按角色移动时是「除这个角色以外」，选中的图是「两个及以上角色」） */
  otherCharacters: number;
}

/**
 * 最近的改动（GET /api/changes?group=auto|move）：后台自动做的改动和「移动到文件夹」，重启后也能撤回。
 * - auto-associate：自建角色自动绑上了 Danbooru 标签
 * - pixiv-sync：一轮 Pixiv 补充加的角色和原创标记
 * - auto-retract：证据不再支持（重新识别没再认出、来源失效）时撤回的自动关联和自动原创（D2）
 * - move：一次移动到文件夹
 */
export type ChangeKind = 'auto-associate' | 'pixiv-sync' | 'auto-retract' | 'move';

export interface ChangeEntry {
  id: ID;
  kind: ChangeKind;
  createdAt: string;
  /** 一句话说明做了什么 */
  summary: string;
  revertedAt: string | null;
  /** 撤回时的补充说明（例如哪些文件没能移回） */
  note: string | null;
  /** 现在撤回会动到的张数（确认框里用）；0 表示已经没什么可撤回的 */
  count: number;
  /** 确认框里的一句话：撤回会做什么；不能撤回时说明原因 */
  revertHint: string;
  /** 现在还能撤回（没撤回过、相关数据没被改掉） */
  revertable: boolean;
}

/** GET /api/changes 的 group：auto = 自动关联、Pixiv 补充和证据不再支持时的撤回，move = 移动到文件夹 */
export type ChangeGroup = 'auto' | 'move';

/** SSE：后台刚做了一次自动改动（前端弹提示、刷新「最近的自动改动」） */
export interface AutoChangeEvent {
  type: 'auto-change';
  /** 可补发的事件 id（core/events.ts） */
  id: number;
  change: ChangeEntry;
}

/** GET /api/settings/source-mode?mode= —— 切换 Pixiv 投稿号识别方式前先数会影响多少张 */
export interface SourceModePreview {
  mode: 'strict' | 'broad';
  /** 自动来源会变的张数（手工填的来源不算） */
  changed: number;
  /** 投稿号变了、先去掉 Pixiv 建议的张数 */
  suggestionsDropped: number;
  /** 拿到新投稿号、要重新补 Pixiv 角色的张数；其中 cached 张有缓存，不用联网 */
  requeued: number;
  cached: number;
}

/**
 * 图片文件本身不走 JSON：
 * - GET /api/images/:id/thumb?w=480  缩略图（webp，按宽度取最近的档位 240/480/960）
 * - GET /api/images/:id/file         原图
 * - POST /api/images/:id/reveal      在资源管理器中显示
 */
export const THUMB_WIDTHS = [240, 480, 960] as const;
export type ThumbWidth = (typeof THUMB_WIDTHS)[number];

// ---------------------------------------------------------------- 画师

/**
 * GET /api/artists —— 识别出来的画师（PixAI 的 style 输出，分数达到门槛才算），按张数从多到少。
 * 认不出画师的图不在这里。
 */
export interface Artist {
  /** Danbooru 标签，如 mishima_kurone */
  tag: string;
  /** 显示名：Danbooru 资料里的日文 / 汉字名（读音最对得上标签的那个）；没同步过就是标签去掉下划线 */
  name: string;
  /** 合并进来的全部标签（同一个人的旧名、社团名被认成了另一个画师） */
  tags: string[];
  /** 其他名字：日文名、中文名、账号名、社团（搜索用） */
  aliases: string[];
  /** 推特账号（不带 @） */
  twitter: string | null;
  /** 只数计入张数的插画 */
  imageCount: number;
  /** 封面：这位画师分数最高的一张 */
  cover: Pick<ImageItem, 'id' | 'dominantColor' | 'rating' | 'width' | 'height'> | null;
  /** 用户手动拆开 / 合并过这个人的标签（可以恢复自动合并） */
  manual: boolean;
}
export type ListArtistsResponse = Artist[];

/**
 * POST /api/artists/links —— 自动合并猜错了时手动改：
 * split = 这些标签各自单独算一个人；merge = 这些标签并到 into 所在的人；auto = 去掉这些标签的手动设置
 */
export interface UpdateArtistLinksBody {
  tags: string[];
  mode: 'split' | 'merge' | 'auto';
  /** merge 时：并到哪位画师（他的标签） */
  into?: string;
}

// ---------------------------------------------------------------- 合集（T38）

/**
 * GET    /api/collections            列表（按 title 排，无题排最后；页数为 0 的不列）
 * GET    /api/collections/counts     数目：每一类、每种成员来源的本数、书架格数、页数（不用为了数目拉全部摘要）
 * GET    /api/collections/:id        一本：目次、出场角色、作品、同系列
 * POST   /api/collections            把一个文件夹做成合集 → MutationResult & { collection }
 * PATCH  /api/collections/:id        改名、改类型、换封面、页序、系列、已整理、手动关联
 * DELETE /api/collections/:id        不成册（留一行 dismissed，自动判定不会再建）
 * POST   /api/collections/bulk       批量：标为已整理、关联角色 / 作品、改类型
 */
export interface ListCollectionsQuery {
  /** 类型，可多选（查询串里逗号分隔：kind=doujin,artbook）；空的等于不筛 */
  kind?: CollectionKind | CollectionKind[];
  /**
   * 成员怎么来的，可多选：folder = 按文件夹成册，selection = 手动挑的，post = 同一投稿自动收拢。
   * 大库上同一投稿的组图可能有几千组，书架先只拉别的（membership=folder,selection）
   */
  membership?: CollectionMembership | CollectionMembership[];
  characterId?: ID;
  workId?: ID;
  seriesKey?: string;
  pending?: boolean;
  /** 搜书名、文件夹名、社团、作者、原作、汉化组（searchKey 归一化后包含） */
  q?: string;
  /** title（缺省）：无题排最后，再按标题、卷号；recent：最近加图的在前 */
  sort?: 'title' | 'recent';
  /** 只要排在前面的这么多本 */
  limit?: number;
}
export type ListCollectionsResponse = CollectionSummary[];

/** 一组合集的数目：只数页数 > 0 的（和列表同一口径） */
export interface CollectionTally {
  /** 本数（组图是组数） */
  count: number;
  /** 书架上的格数：同一系列两本以上合成一格（和书架的 toShelfUnits 一样） */
  units: number;
  /** 页数合计（组图是张数） */
  pages: number;
}
export interface CollectionCountsQuery {
  /** 和列表的 q 同一个搜索规则 */
  q?: string;
}
/** 每一类的数目，以及按成员来源分开的（同一投稿的组图是 group.membership.post） */
export type CollectionCountsResponse = Record<
  CollectionKind,
  CollectionTally & { membership: Record<CollectionMembership, CollectionTally> }
>;

export interface GetCollectionResponse {
  collection: CollectionSummary;
  pages: CollectionPage[];
  cast: { character: Character; pageCount: number; manual: boolean }[];
  works: { work: Work; pageCount: number; manual: boolean }[];
  folderPath: string;
  pageOrder: 'name' | 'mtime';
  evidence: string | null;
  reviewed: boolean;
  /** 同系列各话，按 volumeNo 升序（含自己）；没有系列时为 [] */
  series: CollectionSummary[];
}

export interface CreateCollectionBody {
  /** 这张图所在的文件夹做成合集 */
  fromImageId?: ID;
  imageIds?: ID[];
  organizeFiles?: boolean;
  title?: string;
  kind: CollectionKind;
}

export interface UpdateCollectionBody {
  organizeFiles?: boolean;
  addImageIds?: ID[];
  removeImageIds?: ID[];
  /** null = 恢复自动名 */
  title?: string | null;
  kind?: CollectionKind | 'auto';
  coverImageId?: ID | null;
  pageOrder?: 'name' | 'mtime';
  /** null = 恢复自动 */
  seriesKey?: string | null;
  volumeNo?: number | null;
  reviewed?: boolean;
  manualCharacterIds?: ID[];
  manualWorkIds?: ID[];
}

export type BulkCollectionAction =
  | { type: 'review' }
  | { type: 'addCharacter'; characterId: ID }
  | { type: 'addCharacterTag'; danbooruTag: string }
  | { type: 'addWork'; workId: ID }
  | { type: 'kind'; value: CollectionKind };
export interface BulkCollectionsBody {
  ids: ID[];
  action: BulkCollectionAction;
}

// ---------------------------------------------------------------- 未识别

/** 未识别的两个大类：插画和漫画（要找角色）/ 照片、文字等（别册里没有角色的） */
export const UNRECOGNIZED_AREAS = ['art', 'annex'] as const;
export type UnrecognizedArea = (typeof UNRECOGNIZED_AREAS)[number];
/** 插画和漫画的分段：有建议 / 没认出 / 待识别 / 放下的 */
export const UNRECOGNIZED_BUCKETS = ['suggested', 'unsure', 'untagged', 'shelved'] as const;
export type UnrecognizedBucket = (typeof UNRECOGNIZED_BUCKETS)[number];
/** 「照片 · 文字等」大类里的四类（D5 起动图不是类型：动的插画和静态插画一样在「插画 · 漫画」里） */
export const UNRECOGNIZED_ANNEX_KINDS = ['screenshot', 'text', 'photo', 'meme'] as const;
export type UnrecognizedAnnexKind = (typeof UNRECOGNIZED_ANNEX_KINDS)[number];
/** 「插画 · 漫画」大类里再按类型分：插画 / 漫画（content_kind = 'comic' 的单页；按漫画导入的文件夹本来就不在未识别里） */
export const UNRECOGNIZED_ART_KINDS = ['illustration', 'comic'] as const;
export type UnrecognizedArtKind = (typeof UNRECOGNIZED_ART_KINDS)[number];

/** GET /api/unrecognized —— 参数和大类不匹配时一律忽略，不报错 */
export interface ListUnrecognizedQuery extends PageQuery {
  /** 同 ListImagesQuery.collapseCollections */
  collapseCollections?: boolean | 'auto';
  /** 默认 'art' */
  area?: UnrecognizedArea;
  /** 只对 art 有效；不传 = 有建议 + 没认出 + 待识别，不含放下的。total 是所请求分段的数量 */
  bucket?: UnrecognizedBucket;
  /** 只在 art + bucket='unsure' 时有效 */
  theme?: UnrecognizedTheme;
  /** 只对 annex 有效；不传 = 四类合起来 */
  kind?: UnrecognizedAnnexKind;
  /** 只对 art 有效：只看插画或只看漫画，total 和三个分段计数也只算这一类。不传 = 两种都要 */
  artKind?: UnrecognizedArtKind;
}

/** GET /api/unrecognized/summary 的参数 */
export interface UnrecognizedSummaryQuery {
  /** 传了以后 art 的 total / 分段 / themes 只算这一类；retaggable、art.kinds、annex 不变 */
  artKind?: UnrecognizedArtKind;
}

/** 「插画 · 漫画」里一类图的分段张数（total 不含放下的） */
export interface UnrecognizedArtCounts {
  total: number;
  suggested: number;
  unsure: number;
  untagged: number;
  shelved: number;
}

/** GET /api/unrecognized/summary —— art.total = suggested + unsure + untagged（不含放下的）；themes 只统计 unsure */
export interface UnrecognizedSummary {
  art: {
    total: number;
    suggested: number;
    unsure: number;
    untagged: number;
    shelved: number;
    themes: Record<UnrecognizedTheme, number>;
    /** 识别过、没认出角色、没放下的插画：「用主模型重新识别」会把它们再认一遍（不受 artKind 影响） */
    retaggable: number;
    /** 插画、漫画各自的分段张数（不受 artKind 影响），两项相加就是不筛选时的分段张数 */
    kinds: Record<UnrecognizedArtKind, UnrecognizedArtCounts>;
  };
  annex: { total: number; kinds: Record<UnrecognizedAnnexKind, number> };
}
/** POST /api/unrecognized/retag：标记了多少张、启动（或已在跑）的识别任务 */
export interface RetagResult {
  marked: number;
  job: Job | null;
}
export type ListUnrecognizedResponse = Page<UnrecognizedItem> & {
  // 下面三个分段计数在传了 artKind 时只算那一类
  /** 未识别图里 tagger 给出过建议的张数（整个队列，不只是这一页） */
  suggestedCount: number;
  /** 识别过、但没有任何建议的张数 */
  unsureCount: number;
  /** 还没跑过识别（也没有建议）的张数 */
  untaggedCount: number;
  /** 别册（既不是插画也不是漫画）里没有角色的张数 */
  annexCount: number;
};

/**
 * 「没认出」里的画面主题（T27 补充），顺序就是目次顺序。一图一组，见 services/classify/theme.ts。
 * ai 是「AI 图」插件（docs/plugins.md 12.13）的一组：插件停用时没有图归进来，网页也不画
 */
export const UNRECOGNIZED_THEMES = ['legs', 'chest', 'nsfw', 'swim', 'kemono', 'costume', 'multi', 'other', 'comic', 'odd', 'ai'] as const;
export type UnrecognizedTheme = (typeof UNRECOGNIZED_THEMES)[number];

/**
 * 浏览用的画面筛选（图库、角色页、作品页）：和未识别的主题同一套标签规则，但可以多归属——
 * 穿丝袜的泳装图在「腿·足」和「泳装」里都能看到。敏感交给分级筛选，不在这里。
 */
export const BROWSE_THEMES = ['legs', 'chest', 'swim', 'kemono', 'costume', 'multi'] as const;
export type BrowseTheme = (typeof BROWSE_THEMES)[number];

/** GET /api/content-kinds —— 按 CONTENT_KINDS 顺序，6 项，count 可以为 0（动图不是类型，张数见 LibraryStats.animatedCount） */
export type ListContentKindsResponse = ContentKindSummary[];

/**
 * POST /api/unrecognized/:imageId/accept —— 采纳一个建议（可能会新建角色）；
 * 传 danbooruTags 时一次采纳这张图的多个建议，只有一条撤销
 */
export type AcceptSuggestionBody = { danbooruTag: string } | { danbooruTags: string[] };

// ---------------------------------------------------------------- 重复

/** GET /api/duplicates?resolved=false */
export interface ListDuplicatesQuery {
  resolved?: boolean;
}
export type ListDuplicatesResponse = DuplicateGroup[];

/** POST /api/duplicates/:id/resolve —— 保留 keepIds，其余移入回收站 */
export interface ResolveDuplicateBody {
  keepIds: ID[];
  /** 「全部处理」一次点下去的各组传同一个值：在「最近 5 次可撤销」里只算一次 */
  batch?: string;
}

/** POST /api/duplicates/:id/ignore —— 标记为「不是重复」 */

// ---------------------------------------------------------------- 排除

/** GET /api/exclusions */
export type ListExclusionsResponse = Exclusion[];

/** POST /api/exclusions */
export interface CreateExclusionBody {
  kind: ExclusionKind;
  target: string;
}

/** DELETE /api/exclusions/:id —— 恢复 */

// ---------------------------------------------------------------- 搜索（⌘K）

export type SearchHit =
  | { type: 'character'; character: Character; workName: string | null }
  | { type: 'characterCandidate'; danbooruTag: string; name: string; workName: string | null; matchedName?: string }
  | { type: 'work'; work: Work }
  /** name：显示名，有中文用中文，否则把下划线换成空格 */
  | { type: 'tag'; tag: string; imageCount: number; name: string };

/** GET /api/search?q=&limit=20 */
export interface SearchQuery {
  q: string;
  limit?: number;
  /** 角色选择器也需要能选中尚未建档的建议。 */
  forAssignment?: boolean;
}
export type SearchResponse = SearchHit[];

// ---------------------------------------------------------------- 标签

/** GET /api/tags?q=&limit=20 —— 一般标签联想（自定义画面用）；q 为空 = 最常见的 */
export interface TagSuggestionsQuery {
  q?: string;
  limit?: number;
}
export interface TagSuggestion {
  /** 原始标签名，如 `white_hair` */
  tag: string;
  /** 显示名：有中文用中文，否则把下划线换成空格 */
  name: string;
  /** 有这个标签的图数（分数达到 TAG_FILTER_MIN_SCORE 的） */
  count: number;
}
export type TagSuggestionsResponse = TagSuggestion[];

/** GET /api/search/phrase?q= —— 「两个黑色长发女孩」→ 2girls + black_hair + long_hair（只给库里有的标签） */
export interface TagPhraseQuery {
  q?: string;
}
export interface TagPhraseResponse {
  /** 认出来的标签，按出现顺序；count 和标签联想一样是分数达标的张数 */
  tags: TagSuggestion[];
  /** 没认出来的字（归一化之后的，几段之间空格隔开）；全认出来是空串 */
  rest: string;
  /** 同时有这些标签的图数（和图库「必含」同一口径，不限类型）；一个标签都没认出时是 0 */
  total: number;
}

/** 自定义画面按标签筛图时的最低分数（和内置画面里最宽的一组一致） */
export const TAG_FILTER_MIN_SCORE = 0.5;
/** 自定义画面的数量 / 名字 / 标签上限（标签是三组合计） */
export const CUSTOM_THEME_LIMITS = { themes: 30, name: 12, tags: 20 } as const;

/** 移除的图库文件夹保留整理结果的天数：这期间重新添加同一个文件夹能找回 */
export const REMOVED_ROOT_KEEP_DAYS = 30;

/** GET /api/tagger/promotable —— 当前可补采纳的模型建议 */
export interface PromotableSuggestions {
  /** 涉及的图片张数 */
  images: number;
  /** 建议条数 */
  suggestions: number;
  threshold: number;
}

// ---------------------------------------------------------------- 设置

/** GET /api/settings */
export type GetSettingsResponse = Settings;

/** PUT /api/settings —— 深合并；libraryRoots 用下面单独的接口改 */
export type UpdateSettingsBody = DeepPartial<Omit<Settings, 'libraryRoots'>> & {
  /** 只在设置时传，读取时永远不回显 */
  danbooruApiKey?: string;
};

/** GET /api/tagger/models —— 可选的识别模型，给设置页的下拉框用 */
export interface TaggerModelInfo {
  /** = Settings.tagger.model 的取值 */
  repo: string;
  label: string;
  /** 要下载的文件总大小 */
  sizeBytes: number;
  /** 能认的角色标签数 */
  characterCount: number;
  /** 训练数据截止（YYYY-MM），之后出的角色认不出 */
  dataUntil: string;
  /** 选 GPU 时走哪个后端 */
  gpu: 'dml' | 'webgpu';
  /** 一句话：什么情况下选它 */
  note: string;
  isDefault: boolean;
  /** 模型文件已经在本机、校验过 */
  downloaded: boolean;
}
export type ListTaggerModelsResponse = TaggerModelInfo[];

/** POST /api/library-roots { path } / DELETE /api/library-roots/:id / PATCH { enabled } */
export interface AddLibraryRootBody {
  path: string;
  /** 新文件夹包含图库里已有的文件夹时，确认合并成一个（不传则返回 needs_confirm） */
  merge?: boolean;
  /** comic = 按漫画导入（跳过识别）；不传 = auto */
  mode?: LibraryRootMode;
  /** 按漫画导入时页面的分级；不传 = general */
  comicRating?: Rating;
}

/** PATCH /api/library-roots/:id */
export interface UpdateLibraryRootBody {
  enabled?: boolean;
  mode?: LibraryRootMode;
  comicRating?: Rating;
  /** 把里面的一个子文件夹按漫画导入（已经是的话改分级） */
  comicFolder?: { relDir: string; comicRating?: Rating };
  /** 子文件夹不再按漫画导入 */
  removeComicFolder?: string;
}

// ---------------------------------------------------------------- 后台任务

/** GET /api/jobs */
export type ListJobsResponse = Job[];

/** POST /api/jobs */
export interface StartJobBody {
  kind: JobKind;
  /** 仅 pixiv-tags：重新获取待补投稿的标签；默认复用缓存。 */
  refreshPixiv?: boolean;
}

/**
 * library-changed 的来由（按 actor 定，docs/core-architecture.md 第 5.2 节）：
 * 'mutation' 是用户或 AI 助手的操作（后端已经硬失效缓存）；任务种类是那个后台任务写的库；'system' 是启动修补。
 * 后两种后端只软失效（旧结果最多再用几秒），前端也可以按需节流。
 */
export type LibraryChangedReason = 'mutation' | 'system' | JobKind;

/**
 * GET /api/events —— Server-Sent Events（events.ts）
 * job、job-item 是进度，不补发；changed、command、auto-change、plugin-notice 带 id，断线重连按 Last-Event-ID 补发，补不上推 resync。
 * 前端按 changed 的变化类型只刷新相关的查询（lib/events.ts）。
 * access 只推给本机入口，me 只推给那台设备的局域网连接（access.ts），都不编号、不补发。
 */
export type ServerEvent =
  | { type: 'job'; job: Job }
  | JobItemEvent
  | ChangedEvent
  | CommandEvent
  | AutoChangeEvent
  | PluginNoticeEvent
  | ResyncEvent
  | HelloEvent
  | AccessEvent
  | MeEvent;

/**
 * 插件的通知（docs/plugins.md 第 8 节）：「出错太多次，自动停用了」（auto-disabled）、「改内部的插件改的点变了，自动停用了」
 * （points-changed，第 7 节）、「Emaki 连着几次启动就停，改内部的插件自动停用了」（crash-loop）。网页上弹一条，点「去看看」到插件详情。
 * 带 id、断线重连补发（漏了就不知道插件停了）；后端重启前的补不上，原因在插件页、详情上照样写着
 */
export interface PluginNoticeEvent {
  type: 'plugin-notice';
  id: number;
  plugin: string;
  /** 插件显示的名字（你改过的名字） */
  name: string;
  kind: 'auto-disabled' | 'points-changed' | 'crash-loop';
  /** 原因（插件详情上同一句） */
  message: string;
}

/**
 * 识别胶卷（SEL-19）：tag 任务刚识别完的一张图。每批最多推一条、每秒最多 4 条；
 * 只用来给首页横幅和侧栏任务环做「在干活」的反馈，不触发任何 query 失效。
 */
export interface JobItemEvent {
  type: 'job-item';
  jobId: ID;
  imageId: ID;
  dominantColor: string | null;
  rating: Rating;
  kind: ContentKind;
  /** 这张图归到的角色（最多 2 个），没认出来是空数组 */
  characterNames: string[];
  /** 最高的角色分数；没认出来是 null */
  score: number | null;
}

// ---------------------------------------------------------------- 系统

/**
 * 防休眠的当前状态（设置 → 识别里显示）：off 设置里关着；idle 开着但没有任务在跑；active 正在阻止休眠
 * （screenOn：现代待机的电脑上屏幕也保持亮着）；failed 没生效（detail 是原因）；unsupported 这个系统不支持。
 */
export interface KeepAwakeStatus {
  state: 'off' | 'idle' | 'active' | 'failed' | 'unsupported';
  screenOn: boolean;
  detail: string | null;
}

/** GET /api/health */
export interface HealthResponse {
  ok: true;
  /** sqlite：真实图库；demo：演示数据（真实引擎 + 演示数据，界面上显示「演示数据」角标） */
  dataSource: 'demo' | 'sqlite';
  /** 根 package.json 的 version */
  version: string;
  /** 图库数据库所在目录的绝对路径（演示模式是数据目录下的 demo；只监听本机，返回路径没有问题） */
  dataDir: string;
  /** 这次启动的随机 id，重启就变：前端据此丢掉旧的撤销记录（撤销栈只在后端内存里） */
  bootId: string;
  /** 防休眠状态；演示数据下没有 */
  keepAwake?: KeepAwakeStatus;
}

/** POST /api/system/pick-folder —— 由后端弹出系统「选择文件夹」对话框；取消时 path 为 null */
export interface PickFolderResponse {
  path: string | null;
}

/**
 * 这次 Emaki 是怎么跑起来的：启动它的 scripts/start.mjs、apps/server/scripts/dev-watch.mjs（npm run dev）用环境变量告诉后端
 * （services/system/lifecycle.ts）
 */
export interface LaunchInfo {
  /** 在后台跑的（开机启动、start.mjs --background）：没有窗口，重启、退出要在设置 →「开机启动」里点 */
  background: boolean;
  /** npm run dev（开发模式） */
  dev: boolean;
  /** 能从设置里重启：start.mjs、npm run dev 启动的才行（它们等着把后端再拉起来）；直接跑后端的只能退出 */
  canRestart: boolean;
  /** 在后台跑时输出写在哪个文件 */
  logFile: string | null;
}

/** GET /api/system/autostart —— 设置 →「开机启动」：登录 Windows 后在后台启动（services/system/autostart.ts） */
export interface AutostartStatus {
  /** 这台电脑上能不能设：目前只支持 Windows，演示数据不设；不能时 reason 说为什么 */
  supported: boolean;
  reason: string | null;
  /** 登录后会在后台启动这一份 Emaki：「启动」文件夹里有快捷方式、指向这里、没在任务管理器里禁用 */
  enabled: boolean;
  /** 快捷方式指向这里，但在任务管理器的「启动应用」里被禁用了（在这里打开会一起解除） */
  disabledInTaskManager: boolean;
  /** 快捷方式指向的是别的位置、或者别的启动方式的 Emaki：它的命令行（在这里打开会换成这一份） */
  other: string | null;
  /** 开机时怎么启动，跟着这次的方式：start（和桌面图标一样，网页在 5174）、dev（npm run dev，网页在 5173） */
  mode: 'start' | 'dev';
  /** 快捷方式的位置（不支持时 null） */
  shortcut: string | null;
  launch: LaunchInfo;
}

/** PUT /api/system/autostart */
export interface SetAutostartResponse {
  ok: true;
  message: string;
  status: AutostartStatus;
}

/** POST /api/system/network-check —— 连不上 Danbooru 时排查用 */
export interface NetworkCheckResponse {
  proxy: {
    /** 实际在用的代理；null 是直连 */
    url: string | null;
    /** env：.env 或环境变量；system：Windows 系统代理；pac：系统的自动配置脚本 */
    source: 'env' | 'system' | 'pac' | null;
    /** 检测到了但没用上的原因，比如系统代理开着、端口却没在监听 */
    note: string | null;
  };
  targets: { name: string; url: string; ok: boolean; ms: number | null; message: string }[];
  /** 一句话结论和建议 */
  summary: string;
}

// ---------------------------------------------------------------- 撤销

/** POST /api/undo/:token */
export type UndoResponse = MutationResult;

/** live 还能撤销；undone 已经撤销过；expired 不在撤销栈里了（被挤掉、后端重启过，或者不认识） */
export type UndoTokenStatus = 'live' | 'undone' | 'expired';

/** POST /api/undo/status：问一批 token 现在还能不能撤销（助手勘误条用） */
export interface UndoStatusBody {
  tokens: string[];
}
export interface UndoStatusResponse {
  status: Record<string, UndoTokenStatus>;
}

// ---------------------------------------------------------------- 工具类型

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K];
};

/** GET /api/characters/danbooru-matches：等待用户处理的自建角色匹配。 */
export interface CustomCharacterMatch {
  characterId: ID;
  characterName: string;
  danbooruTag: string;
  matchName: string;
  workName: string | null;
  existingCharacterId: ID | null;
  existingCharacterName: string | null;
}
