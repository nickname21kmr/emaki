/**
 * 领域模型 —— 前后端共享的唯一事实来源。
 *
 * 约定：
 * - 所有 ID 都是字符串（后端用 SQLite INTEGER 主键时转成字符串再返回）。
 * - 所有时间都是 ISO 8601 字符串（UTC）。
 * - 「张数」一律指计入统计（可见、没被排除）的图片数量；口径的唯一定义在服务端 readmodel/terms.ts。
 */

import type { JobKind } from './jobs.ts';
import type { TriageQueue } from './rules.ts';

export type ID = string;
export type ISODate = string;

/** Danbooru 的分级，WD14 tagger 也输出这四档。 */
export type Rating = 'general' | 'sensitive' | 'questionable' | 'explicit';

/** 标签类别，与 Danbooru 的 category 对应。 */
export type TagCategory = 'general' | 'character' | 'copyright' | 'artist' | 'meta';

/**
 * 图片列表的旧筛选（ListImagesQuery.status）。图片本身不再带 status（P5，附录 #27），改看三个事实：
 * tagged（识别过没有）、characterCount（角色数）、queue（在哪个待处理队列），以及 excluded。
 * - recognized：有角色、归为原创，或不是插画 / 漫画
 * - unrecognized：插画 / 漫画里没有角色、没归原创的（含放下的、成册的页）
 * - excluded：被排除的
 */
export type ImageStatus = 'recognized' | 'unrecognized' | 'excluded';

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'gif' | 'avif' | 'bmp' | 'html';

/**
 * 图片内容类型（T27）。插画是默认类型；其余统称「别册」：不计入角色张数、不进未识别队列（漫画除外，见 T27 补充）。
 * 类型互斥；「是否动图」是另一个维度（D5，ImageItem.animated），不是类型：动的插画就是插画，动的表情就是表情。
 */
export type ContentKind = 'illustration' | 'comic' | 'screenshot' | 'text' | 'photo' | 'meme';
export const CONTENT_KINDS: readonly ContentKind[] = ['illustration', 'comic', 'screenshot', 'text', 'photo', 'meme'];
/** 别册里的类型 = 除插画以外的全部 */
export const ANNEX_KINDS: readonly ContentKind[] = CONTENT_KINDS.filter((k) => k !== 'illustration');
/** 类型是怎么判出来的（D5 之前动图按格式判，'format' 不再出现） */
export type ContentKindSource = 'name' | 'folder' | 'camera' | 'size' | 'tags' | 'manual' | 'default';

/** 图片来源站点，从文件名 / EXIF / 侧车文件推断（例如 pixiv 的 `12345678_p0.png`）。 */
export interface ImageSource {
  site: 'pixiv' | 'twitter' | 'danbooru' | 'fanbox' | 'other';
  url?: string;
  artist?: string;
  postId?: string;
}

/** 作品（IP），对应 Danbooru 的 copyright 标签。 */
export interface Work {
  id: ID;
  /** 显示名（中文优先），例如「蔚蓝档案」 */
  name: string;
  /** Danbooru copyright 标签，例如 `blue_archive`；自建作品为 null */
  danbooruTag: string | null;
  /** 别名，用于搜索：日文名、英文名、简称… */
  aliases: string[];
  characterCount: number;
  /** 只数插画（D3） */
  imageCount: number;
  /** 关联到这部作品、但不是插画的张数（漫画、截图等） */
  otherCount: number;
  /** 最近 30 天新增的插画数，用于「最近在收」 */
  recentImageCount: number;
  coverImageId: ID | null;
  /** 封面图的分级，用于开启「模糊敏感图片」时模糊封面；没有封面时为 general */
  coverRating: Rating;
  /** 作品主题色（从封面图提取），用于 chip 的小色点 / 头像底色 */
  color: string;
  /** 扇形叠放用的封面（0–3 张，互不重复）；[0] 就是 coverImageId */
  covers: CoverRef[];
  /** 封面图的主色（给模糊垫底）；没有封面时为 null */
  coverColor: string | null;
}

/** 一张封面：图、分级（决定是否模糊）、主色、焦点 */
export interface CoverRef {
  imageId: ID;
  rating: Rating;
  color: string | null;
  focus: FocusPoint | null;
  /** 封面图文件的修改时间（版本）：替换了文件、外部改了文件，缩略图地址跟着变，不会看到旧的（合集封面带它） */
  modifiedAt?: ISODate;
}

export type CharacterSource = 'danbooru' | 'custom';

/** 焦点坐标（0~1）。默认是手动 CSS object-position；image 表示原图里的主体位置。 */
export interface FocusPoint {
  x: number;
  y: number;
  /** 自动推断的焦点；前端结合原图和容器比例换算，不能直接当 CSS 百分比。 */
  space?: 'image';
  /** 大腿、脚是画面重点时主体在原图里的高度（外观设置选「跟着构图」时用 y 的替代值）；没有就是 undefined */
  legsY?: number;
}

export interface Character {
  id: ID;
  /** 显示名（中文优先），例如「圣园未花」 */
  name: string;
  /** Danbooru character 标签，例如 `mika_(blue_archive)`；未匹配时为 null */
  danbooruTag: string | null;
  /** danbooru = 从 Danbooru 同步来的；custom = 用户自建 */
  source: CharacterSource;
  /** 搜索用别名：ミカ、mika、未花… */
  aliases: string[];
  /** 所属作品（一个角色可能跨作品，例如 Fate 系列），第一个是主作品 */
  workIds: ID[];
  /** 只数插画（D3） */
  imageCount: number;
  /** 关联到这个角色、但不是插画的张数（漫画、截图等） */
  otherCount: number;
  /** 自上次查看该角色以来新增的张数，显示为「+N」角标 */
  newCount: number;
  coverImageId: ID | null;
  /** 封面图的分级（同 Work.coverRating） */
  coverRating: Rating;
  coverFocus: FocusPoint | null;
  /** 封面是用户手动设的（自动选图不会换掉它）；false = 自动选图 */
  coverManual: boolean;
  /** 封面图的主色（给模糊垫底）；没有封面时为 null */
  coverColor: string | null;
  /** 最近 30 天入库的张数（「最近在收」的 +N 和排序用；newCount 是「上次查看以来」） */
  recentCount: number;
  /** 该角色最近一张图的入库时间 */
  lastAddedAt: ISODate | null;
  /** 用户标星 */
  pinned: boolean;
}

export interface TagScore {
  tag: string;
  category: TagCategory;
  /** 0~1；人工添加的标签为 1 */
  score: number;
}

export interface ImageItem {
  /** 只在收拢后的组图卡片上有：memberIds 是当前筛选命中的成员（首页带 includeWholeCollections 时是整组） */
  collectionGroup?: { id: ID; title: string | null; kind: CollectionKind; count: number; total: number; allFavorite: boolean; memberIds: ID[] };
  id: ID;
  /** 相对于所属库根目录的路径 */
  relPath: string;
  fileName: string;
  libraryRootId: ID;
  width: number;
  height: number;
  bytes: number;
  format: ImageFormat;
  /** 入库时间 */
  addedAt: ISODate;
  /** 文件修改时间 */
  modifiedAt: ISODate;
  /** 缩略图地址里的版本（文件内容 sha 的前 16 位）：内容变了地址就变，浏览器才能放心长期缓存 */
  fileVersion?: string;
  rating: Rating;
  /** 被排除了（「已排除」页才列出来） */
  excluded: boolean;
  /** 识别过没有：当前这份文件有没有识别结果（换了文件、外部改了文件之后是 false，等重新识别，P4a） */
  tagged: boolean;
  /** 关联的角色数（= characterIds.length） */
  characterCount: number;
  /**
   * 在哪个待处理队列，服务端按命名口径算好（triageQueue 的说明）：art 未识别「插画 · 漫画」、shelved 放下的、
   * annex「照片 · 文字等」、book 在整本处理的合集里；null = 不在。前端不要自己从类型、角色推
   */
  queue: TriageQueue | null;
  /** 内容类型（T27） */
  kind: ContentKind;
  /** 是动图（D5）：分析模块按帧数、格式判断（多帧的 GIF / WebP / PNG、HTML 逐帧动画），和类型无关，不能手动改 */
  animated: boolean;
  characterIds: ID[];
  /** 与 characterIds 同序、同长度：网格悬停时显示「这是谁」（T33，BR-5） */
  characterNames: string[];
  workIds: ID[];
  /** 主色（hex），用于图片加载前的占位底色 */
  dominantColor: string;
  source: ImageSource | null;
  /** 收藏 / 喜欢 */
  favorite: boolean;
  /** 用户归为原创了（画师原创角色，不算未识别） */
  original?: boolean;
}

/** 图片详情 = 列表项 + 全部标签。 */
export interface ImageDetail extends ImageItem {
  /** An explicit source edit takes precedence over scans, even when source is null. */
  sourceManual: boolean;
  absPath: string;
  tags: TagScore[];
  /** tagger 给出的、还没被采纳的角色建议 */
  characterSuggestions: CharacterSuggestion[];
  /** 已关联角色的来历（和 characterIds 同序）：手动还是自动、自动的依据哪个来源（P3a 统一来历） */
  characterLinks: CharacterLinkProvenance[];
  /** 类型是怎么判出来的；还没判过为 null */
  kindSource: ContentKindSource | null;
  /** 给人看的判定依据，例如「文件夹「表情包2」」「识别标签 comic 0.93」；手动设置时为 null */
  kindReason: string | null;
  /** 为什么算动图，例如「GIF · 24 帧」「HTML 逐帧动画 · 12 帧」；不是动图为 null（D5） */
  animatedReason: string | null;
  /** 所在合集（T38c）；pageNo 是可见页里的序号，恒在 1..pageCount 之间（RV-C-8） */
  collection: {
    id: ID;
    kind: CollectionKind;
    title: string | null;
    pageNo: number;
    pageCount: number;
    /** 第几卷 / 第几话（系列里的书才有） */
    volumeNo: number | null;
    /** 合集文件夹的最后一级名字（判断按「话」还是按「册」） */
    folderName: string;
  } | null;
  /** 画师（识别的或手动改的）；同一个人的几个标签合成一条 */
  artists: ImageArtist[];
  /** 用户手动改过画师：识别、补跑都不再动 */
  artistsManual: boolean;
  /** 算不算 AI 图、依据什么（「AI 图」插件启用时才有，停用时是 null；docs/plugins.md 12.13） */
  ai: ImageAiMark | null;
}

/**
 * 一张图算不算 AI 图（「AI 图」插件）。依据：manual 你标的（之后自动的不再改它）；pixiv Pixiv 官方的 AI 标注（投稿的 aiType）；
 * tag 投稿标签（2022 年 10 月以前的、已删的投稿）；null 没有依据（不是 Pixiv 的图，或者 Pixiv 上没有 AI 标注）
 */
export interface ImageAiMark {
  ai: boolean;
  source: 'manual' | 'pixiv' | 'tag' | null;
  /** source = tag 时是哪个标签 */
  tag: string | null;
  /** Pixiv 的图、还没去 Pixiv 查过 */
  pending: boolean;
}

/** 一条「图 ↔ 角色」关联的来历（看图器的角色栏用）。完整来历（规则、actor、时间）在库里，见 docs/core-architecture.md 第 2.2 节 */
export interface CharacterLinkProvenance {
  characterId: ID;
  /** manual = 用户归的（包括单张采纳建议）；auto = 规则自动关联的 */
  decision: 'manual' | 'auto';
  /** 依据的证据来源：tagger = 识别模型，pixiv = Pixiv 投稿标签，danbooru = Danbooru 上的同一张图；没有证据为 null */
  source: 'tagger' | 'pixiv' | 'danbooru' | null;
  /** 证据的分数（模型的置信度）；没有为 null */
  score: number | null;
}

/** 一张图上的一位画师 */
export interface ImageArtist {
  /** 这个人的代表标签（按画师筛图用它，和 Artist.tag 一致） */
  tag: string;
  /** 显示名：Danbooru 资料里的日文名等，没有就是标签 */
  name: string;
  /** 这张图上属于这个人的标签（去掉这位画师时一起去掉） */
  tags: string[];
}

/**
 * 合集（T38）：本子 = 漫画为主的同人志 / 单行本；画集 = 插画集；组图 = 收在一起的散图（手动挑的，或同一投稿的多张）。
 * 本子、画集按文件夹成册，一个文件夹最多一本；组图的成员可以来自任意目录，页照常逐张识别。
 */
export type CollectionKind = 'doujin' | 'artbook' | 'group';
export type CollectionMembership = 'folder' | 'selection' | 'post';

export interface CollectionSummary {
  id: ID;
  kind: CollectionKind;
  /** null = 无题（文件夹名是一串哈希） */
  title: string | null;
  /** 文件夹名原文（NFC） */
  folderName: string;
  event: string | null;
  circle: string | null;
  artist: string | null;
  parody: string | null;
  translator: string | null;
  seriesKey: string | null;
  volumeNo: number | null;
  pageCount: number;
  /** 0–3 张：[0] 封面，[1][2] 书中约 35%、65% 处的页 */
  covers: CoverRef[];
  /** 封面页识别过没有（没识别过的封面分级不可信，开模糊时显示布面） */
  coverTagged: boolean;
  origin: 'auto' | 'manual';
  /** 成员怎么来的：folder = 按文件夹成册（跟着文件夹走）；selection = 手动挑的图；post = 同一投稿自动收拢 */
  membership: CollectionMembership;
  /** 待整理：本子没有出场角色；画集还有没认出的插画页（RV-C-10） */
  pending: boolean;
  /** 画集：没认出角色的插画页数；本子恒为 0 */
  unrecognizedPageCount: number;
  lastAddedAt: ISODate | null;
  /** 只在按 characterId / workId 筛选时有：这个角色 / 作品出现的页数 */
  matchPageCount?: number;
}

export interface CollectionPage {
  imageId: ID;
  /** File revision, also used by reader and thumbnail URLs after replacement/undo. */
  modifiedAt: ISODate;
  /** 可见页里的序号，1..n */
  pageNo: number;
  width: number;
  height: number;
  rating: Rating;
  kind: ContentKind;
  dominantColor: string;
  /** 识别过没有：没识别过的本子页分级不可信，开模糊时按敏感处理（RV-C-12） */
  tagged: boolean;
}

/** GET /api/content-kinds 的一项：别册首页的抽屉 */
export interface ContentKindSummary {
  kind: ContentKind;
  count: number;
  /** 最近 30 天入库的张数 */
  recentCount: number;
  lastAddedAt: ISODate | null;
  /** 这一类最多的顶层文件夹 */
  topFolder: string | null;
  /** ≤ 3 张，最新的 */
  previews: { id: ID; rating: Rating; dominantColor: string; width: number; height: number }[];
}

export interface CharacterSuggestion {
  /** 建议的依据；Pixiv 标签没有模型置信度。 */
  source: 'tagger' | 'pixiv' | 'danbooru';
  /** 如果库里已有该角色则给出 id，否则为 null（采纳时会新建角色） */
  characterId: ID | null;
  danbooruTag: string;
  /** 建议的显示名 */
  name: string;
  workName: string | null;
  score: number;
}

/** 「未识别」队列中的一项。 */
export interface UnrecognizedItem {
  image: ImageItem;
  suggestions: CharacterSuggestion[];
  /** tagger 是否已经处理过这张图 */
  tagged: boolean;
}

export type DuplicateKind =
  /** 字节完全相同 */
  | 'exact'
  /** 通过原图复核的画面相同或缩放 / 压缩副本 */
  | 'similar';

export interface DuplicateGroup {
  id: ID;
  kind: DuplicateKind;
  /** 内部排序值，不是相似概率；旧版本数据可能来自哈希距离 */
  similarity: number;
  /** 原尺寸解码像素相等 / Pixelmatch 通过；旧组尚未复核时缺省 */
  comparison?: 'pixels' | 'visual';
  images: ImageItem[];
  /** 推荐保留的图片（在合集里 / 分辨率最高 / 体积最大 / 最早入库） */
  suggestedKeepId: ID;
  /**
   * 默认保留的全部图片：推荐的那张，加上组里所有在合集（画集、本子）里的页。
   * 书里的页尽量不删，只删合集外的副本（用户 2026-10-04）
   */
  suggestedKeepIds: ID[];
  resolved: boolean;
  /**
   * 可能和别的组是同一套图（差分 CG、连拍）：同一文件夹、尺寸相同、代表图两两相近。
   * 同一个值的组在列表里挨着；只用来放在一起展示，不代表可以删。没有就是 null
   */
  setId: ID | null;
}

export type ExclusionKind = 'image' | 'folder' | 'tag' | 'character';

export interface Exclusion {
  id: ID;
  kind: ExclusionKind;
  /** image → 图片 id；folder → 绝对路径；tag → 标签名；character → 角色 id */
  target: string;
  /** 给人看的描述 */
  label: string;
  /** 这条规则排除掉的图片数量 */
  imageCount: number;
  /** 预览图（最多 4 张） */
  previewImageIds: ID[];
  createdAt: ISODate;
}

export interface LibraryRoot {
  id: ID;
  path: string;
  enabled: boolean;
  imageCount: number;
  lastScanAt: ISODate | null;
  /** 第一次扫描这个文件夹的时间（首页「刚导入」状态用） */
  importedAt: ISODate | null;
  /** comic = 按漫画导入：页面直接归漫画、不跑识别，每个子文件夹成一本 */
  mode: LibraryRootMode;
  /** 按漫画导入时，没识别过的页面用这个分级（导入时选，默认全年龄） */
  comicRating: Rating;
  /** 里面按漫画导入的子文件夹（整个文件夹是漫画时不用） */
  comicFolders: ComicFolder[];
}

export interface ComicFolder {
  /** 相对图库文件夹的路径，如 漫画/魔都精兵的奴隶 */
  relDir: string;
  comicRating: Rating;
}

export type LibraryRootMode = 'auto' | 'comic';

export interface LibraryStats {
  /** 全部类型的计入张数 */
  imageCount: number;
  /** 有插画的角色数 */
  characterCount: number;
  workCount: number;
  unrecognizedCount: number;
  duplicateGroupCount: number;
  excludedCount: number;
  /** 自建角色里已对上 Danbooru 标签的数量（顶栏「N 个自建角色能对上 Danbooru」） */
  customMatchableCount: number;
  totalBytes: number;
  /** 最近 7 天每天新增的张数，从旧到新，长度 7 */
  addedLast7Days: number[];
  lastScanAt: ISODate | null;
  /** 放下的张数：插画和漫画、没有角色、不找了（T34a，RV-T-4）；不在 unrecognizedCount 里 */
  shelvedCount: number;
  /** 未识别里还没跑过识别的张数（unrecognizedCount 的子集） */
  untaggedCount: number;
  /**
   * 7 天内有文件夹首次导入：at = 最近一次首次导入时间，count = 这些文件夹里计入张数的图，
   * pending = 其中还没识别的（口径同 pendingTagCount）；否则 null
   */
  recentImport: { at: ISODate; count: number; pending: number } | null;
  /** 插画里最晚的入库时间 */
  lastAddedAt: ISODate | null;
  /** 计入张数的图按类型计数（各项之和 = imageCount） */
  kindCounts: Record<ContentKind, number>;
  /** 计入张数的图里是动图的张数（D5：跨类型，动的插画也算在 kindCounts.illustration 里） */
  animatedCount: number;
  /** 全部类型里还没跑过识别的计入张数（首页识别进度用） */
  pendingTagCount: number;
  /** 合集本数（页数 > 0 的） */
  collectionCounts: Record<CollectionKind, number>;
  /** 待整理的合集条目数（同一系列算一条） */
  pendingCollectionCount: number;
  /** 「原创」作品（标签 original）的 id，还没有时为 null：侧栏「原创」入口用 */
  originalWorkId: ID | null;
  /** 用户归为原创的计入张数 */
  originalCount: number;
}

export type ThemePreference = 'system' | 'light' | 'dark';

/**
 * 自定义「画面」筛选：用户拿识别标签自己拼的一组（标签分数够才算有）。
 * 图要有 all 里的每一个、tags 里的任一个（tags 空时不要求）、没有 none 里的任何一个。
 * 三组合计 1–20 个，tags 和 all 至少一个；旧数据只有 tags
 */
export interface CustomTheme {
  id: string;
  /** 1–12 字 */
  name: string;
  /** 任一：有其中一个就行（danbooru 风格的一般标签名） */
  tags: string[];
  /** 必含 */
  all?: string[];
  /** 不含 */
  none?: string[];
}
export type TaggerDevice = 'cpu' | 'dml';

export interface Settings {
  libraryRoots: LibraryRoot[];
  tagger: {
    /** 模型仓库名，例如 `SmilingWolf/wd-eva02-large-tagger-v3` */
    model: string;
    device: TaggerDevice;
    generalThreshold: number;
    characterThreshold: number;
    /** 达到该分数自动采纳角色，低于则进入「未识别」等人工确认 */
    autoAcceptThreshold: number;
    /**
     * 按证据来源的自动阈值（tagger 识别模型、pixiv 投稿标签，以后的插件来源是 plugin:<id>）。
     * 没设的来源用 autoAcceptThreshold。Pixiv 的证据：确认对上的置信度是 1，只是候选的是 0
     */
    autoAcceptBySource?: Partial<Record<string, number>>;
    batchSize: number;
    /**
     * 分流（2026-09-27）：文件时间早于 legacyBefore 的图用 legacyModel 识别——旧模型数据截至 2024-02，
     * 那之前的文件里不会有更新的角色，旧模型快约 5 倍。null = 不分流，全部用 model。
     */
    legacyModel: string | null;
    /** YYYY-MM-DD；按文件修改时间比较 */
    legacyBefore: string | null;
    /** 相机拍的照片（EXIF 有相机型号）不识别角色 */
    skipCameraPhotos: boolean;
    /** 旧文件里旧模型没认出角色的，也用新模型再认一遍（慢，默认关） */
    retryOld: boolean;
    /** 扫描、识别等后台任务运行时不让电脑休眠（默认开；只挡睡眠，不挡关屏） */
    keepAwake: boolean;
    /** 识别画师（PixAI 的画师输出，默认关）：打开后识别时顺便记画师，并给已识别的图补跑 */
    artists: boolean;
    /**
     * 识别后自动查 Pixiv 标签补充没认出的角色（默认关）：会把文件名里的 Pixiv 投稿 ID 发给 pixiv.net，不上传图片。
     * 只管识别后的自动补充；「未识别」页的按钮是用户手动点的，关着也能跑
     */
    pixiv: boolean;
    /** Pixiv 文件名解析：严格识别固定格式；宽泛兼容投稿号_标题。默认严格。 */
    pixivFilenameMode: 'strict' | 'broad';
    /**
     * 「未识别」里也列出漫画页（content_kind = 'comic'，默认开）。关掉后漫画页不进未识别的列表、计数、侧栏和首页待处理；
     * 识别、自动关联、Pixiv 补充照常（和模型一样能自动关联的，Pixiv 也会查，附录 #1），别册 · 漫画里照样能看
     */
    comicInUnrecognized: boolean;
  };
  danbooru: {
    /** 是否允许联网同步标签元数据 */
    enabled: boolean;
    /** 可选：Danbooru 用户名 + API key，用于标识身份（读接口限速与账号无关） */
    username: string;
    hasApiKey: boolean;
    lastSyncAt: ISODate | null;
  };
  dedupe: {
    /** 感知哈希的汉明距离阈值（0~64），越小越严格 */
    hammingThreshold: number;
    /** 上次查重跑完的时间；从没跑过为 null（只读，客户端不能写） */
    lastRunAt: ISODate | null;
  };
  /**
   * 外观里存在图库的部分。设置分「图库设置」（服务端，这里）和「本机偏好」（浏览器 usePrefs）：按「换一台设备、一个浏览器还该不该一样」判断，
   * 见 docs/core-architecture.md 第 6 节。模糊、密度、底色、行高、视图这些是本机偏好，不在这里（P5，附录 #32）
   */
  ui: {
    theme: ThemePreference;
  };
  browse: {
    /** 自定义画面筛选，最多 30 个，顺序即显示顺序 */
    customThemes: CustomTheme[];
  };
  /** 按姿势找图（实验，默认关）：打开要先有两个模型（GET /api/pose/status 的 models.ready） */
  pose: {
    enabled: boolean;
    /** 显示 51 类（按人偶挑姿势、找同姿势的图）；默认藏起来，图库用 PoseWear 姿势库 */
    showClasses: boolean;
  };
}

/** 任务种类登记在 jobs.ts（JOB_KINDS） */
export type { JobKind };
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface Job {
  id: ID;
  kind: JobKind;
  /** 插件的任务（kind 是 plugin）：插件登记的任务名，和是哪个插件（docs/plugins.md 第 6 节）。界面上用 jobTitle(job) */
  title?: string;
  plugin?: string;
  status: JobStatus;
  /** 已处理数量 */
  progress: number;
  /** 总量（未知时为 null） */
  total: number | null;
  message: string;
  /** 预计还要多少秒（识别、画师补跑按当前速度估）；不知道时 null。界面用它，不要从 message 里抠（附录 #38） */
  etaSeconds: number | null;
  startedAt: ISODate | null;
  finishedAt: ISODate | null;
}
