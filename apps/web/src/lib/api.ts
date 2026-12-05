/**
 * 前端唯一的 HTTP 出口。页面组件不要直接 fetch，走 lib/queries.ts 里的 hook。
 * 接口定义见 packages/shared/src/api.ts。
 */
import type {
  AcceptSuggestionBody,
  AccessStatus,
  AccessTicket,
  AddLibraryRootBody,
  AlbumSyncInfo,
  ApiError,
  AutostartStatus,
  BulkCollectionsBody,
  BulkImagesBody,
  ChangeEntry,
  ChangeGroup,
  Character,
  CollectionCountsQuery,
  CollectionCountsResponse,
  CollectionSummary,
  ContentKind,
  CoverCandidatesQuery,
  CoverCandidatesResponse,
  CreateCharacterBody,
  CreateCollectionBody,
  CreateExclusionBody,
  CustomCharacterMatch,
  DeviceInfo,
  DomainChange,
  GetCharacterResponse,
  GetCollectionResponse,
  GetImageResponse,
  GetSettingsResponse,
  GetStatsResponse,
  HealthResponse,
  ID,
  ImportImagesBody,
  ImportImagesResult,
  Job,
  JobKind,
  LibrarySummary,
  ListArtistsResponse,
  ListCharactersQuery,
  ListCharactersResponse,
  ListCollectionsQuery,
  ListCollectionsResponse,
  ListContentKindsResponse,
  ListDuplicatesQuery,
  ListDuplicatesResponse,
  ListExclusionsResponse,
  ListImagesQuery,
  ListImagesResponse,
  ListJobsResponse,
  ListTaggerModelsResponse,
  ListUnrecognizedQuery,
  ListUnrecognizedResponse,
  ListWorksQuery,
  ListWorksResponse,
  Me,
  MoveImagesBody,
  MovePreview,
  MutationResult,
  NavSection,
  PluginCallResult,
  PluginPackage,
  PluginsState,
  PluginView,
  NetworkCheckResponse,
  PickFolderResponse,
  PromotableSuggestions,
  ReplaceImageBody,
  ReplaceImageResult,
  RetagResult,
  Scope,
  SearchResponse,
  Settings,
  SetAutostartResponse,
  SourceModePreview,
  StartJobBody,
  TagPhraseResponse,
  TagSuggestionsResponse,
  TopCharactersQuery,
  TopCharactersResponse,
  UndoKind,
  UndoStatusResponse,
  UnrecognizedSummary,
  UnrecognizedSummaryQuery,
  UpdateArtistLinksBody,
  UpdateCharacterBody,
  UpdateCollectionBody,
  UpdateImageBody,
  UpdateLibraryRootBody,
  UpdateSettingsBody,
  UploadBatch,
  UploadTarget,
  Work,
} from '@emaki/shared';
import { SLOW_REQUEST_MS, suspect } from './connection';
import { noteResponse } from './deviceAuth';
import { uuid } from './random';

/**
 * 写命令的结果附带的说明（命令层放在响应头里，docs/core-architecture.md 第 4.1、9 节）：
 * command 命令名；undo 撤销栈里怎么记（token 可撤销、barrier 不可撤销的命令＝撤销屏障、none 不占位置，由注册表决定，前端不再自己判断）；
 * eventId 这次推出去的最后一条 changed 事件（前端等它到了就不用自己刷新，lib/events.ts 的 settleRefresh）；changes 变了哪些事实
 */
export interface CommandMeta {
  command: string;
  undo: UndoKind;
  eventId: number | null;
  changes: DomainChange[];
}

const META = Symbol('emaki.command');

/** 写命令的说明（不是命令的接口、旧后端没有） */
export const metaOf = (value: unknown): CommandMeta | undefined =>
  value && typeof value === 'object' ? ((value as Record<symbol, CommandMeta | undefined>)[META] ?? undefined) : undefined;

/** 把说明挂到结果上（不可枚举：不进 JSON、不影响比较） */
export function attachMeta<T extends object>(target: T, meta: CommandMeta): T {
  Object.defineProperty(target, META, { value: meta, enumerable: false, configurable: true });
  return target;
}

/** 把 from 上的说明搬到 target（包一层 MutationResult 时用） */
export function withMeta<T extends object>(target: T, from: unknown): T {
  const meta = metaOf(from);
  return meta ? attachMeta(target, meta) : target;
}

function readMeta(res: Response): CommandMeta | undefined {
  const command = res.headers.get('x-emaki-command');
  if (!command) return undefined;
  const event = res.headers.get('x-emaki-event');
  const changes = res.headers.get('x-emaki-changes');
  return {
    command,
    undo: (res.headers.get('x-emaki-undo') as UndoKind | null) ?? 'none',
    eventId: event ? Number(event) : null,
    changes: changes ? (changes.split(',') as DomainChange[]) : [],
  };
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiError['code'] | 'network',
    message: string,
  ) {
    super(message);
  }
}

type QueryValue = string | number | boolean | string[] | undefined | null;

function toQueryString(params?: object): string {
  if (!params) return '';
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params as Record<string, QueryValue>)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length) sp.set(key, value.join(','));
    } else {
      sp.set(key, String(value));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** raw：请求体是二进制（插件的 zip 包），不转 JSON */
export async function request<T>(method: string, path: string, body?: unknown, raw?: { data: Blob; type: string }): Promise<T> {
  let res: Response;
  const headers: Record<string, string> = {};
  if (raw) headers['Content-Type'] = raw.type;
  else if (body !== undefined) headers['Content-Type'] = 'application/json';
  // 写请求带 operationId（Idempotency-Key）：同一个键重试，服务端返回第一次的结果，不会做两遍
  if (method !== 'GET') headers['Idempotency-Key'] = uuid();
  // 连不上、或者很久没回应：让连接状态探一下是不是电脑不在了（lib/connection.ts）
  const slow = setTimeout(suspect, SLOW_REQUEST_MS);
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body: raw ? raw.data : body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    suspect();
    throw new ApiRequestError(0, 'network', '连不上后端：可能正在重启，过几秒再试；一直这样的话，看看后端窗口是不是关了');
  } finally {
    clearTimeout(slow);
  }
  // 开发模式下 vite 代理连不上后端时回 502 / 503 / 504（后端重启要十几秒）：按「连不上」处理，查询会自动重试
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    suspect();
    throw new ApiRequestError(res.status, 'network', '后端暂时连不上（可能正在重启），过几秒再试一次');
  }
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) {
    const err = data as Partial<ApiError> | undefined;
    // 局域网入口上没有凭证 / 被电脑移除了：整页换成「连接到电脑」；403 forbidden 时重新取 /api/me（lib/deviceAuth.ts）
    noteResponse(res.status, err?.code, path);
    throw new ApiRequestError(res.status, err?.code ?? 'internal', err?.error ?? `请求失败（${res.status}）`);
  }
  const meta = readMeta(res);
  if (meta && data && typeof data === 'object') attachMeta(data, meta);
  return data as T;
}

const get = <T>(path: string, params?: object) => request<T>('GET', `${path}${toQueryString(params)}`);
const post = <T>(path: string, body: unknown = {}) => request<T>('POST', path, body);
const patch = <T>(path: string, body: unknown) => request<T>('PATCH', path, body);
const del = <T>(path: string) => request<T>('DELETE', path);
const put = <T>(path: string, body: unknown) => request<T>('PUT', path, body);

/**
 * 缩略图生成方式的版本，拼在缩略图地址里（tv）。换缩略图生成方式时加一（档位、画质、缩放的做法）。
 * 地址带着文件版本 v 的缩略图，浏览器会存 30 天、不再回来问（服务端 commands/queries.ts 的 getThumbnail）；
 * 文件没变而缩略图的做法变了，只有地址跟着变才看得到新的。服务端不读这个参数
 */
const THUMB_VERSION = 1;

/** 图片 URL（不走 fetch，直接给 <img src>） */
export const imageUrl = {
  thumb: (id: ID, width: 240 | 480 | 960 = 480, version?: string) =>
    `/api/images/${encodeURIComponent(id)}/thumb?w=${width}&tv=${THUMB_VERSION}${version ? `&v=${encodeURIComponent(version)}` : ''}`,
  file: (id: ID, version?: string) => `/api/images/${encodeURIComponent(id)}/file${version ? `?v=${encodeURIComponent(version)}` : ''}`,
};

export const api = {
  importImages: (body: ImportImagesBody) => post<ImportImagesResult>('/images/import',body),
  replaceImage: (id: ID, body: ReplaceImageBody) => post<ReplaceImageResult>(`/images/${encodeURIComponent(id)}/replace`,body),
  stats: () => get<GetStatsResponse>('/stats'),
  summary: () => get<LibrarySummary>('/summary'),
  contentKinds: () => get<ListContentKindsResponse>('/content-kinds'),

  works: (q: ListWorksQuery = {}) => get<ListWorksResponse>('/works', q),
  work: (id: ID) => get<Work>(`/works/${encodeURIComponent(id)}`),

  customCharacterMatches: () => get<CustomCharacterMatch[]>('/characters/danbooru-matches'),
  characters: (q: ListCharactersQuery = {}) => get<ListCharactersResponse>('/characters', q),
  topCharacters: (q: TopCharactersQuery = {}) => get<TopCharactersResponse>('/characters/top', q),
  character: (id: ID) => get<GetCharacterResponse>(`/characters/${encodeURIComponent(id)}`),
  createCharacter: (body: CreateCharacterBody) =>
    post<MutationResult & { character: Character }>('/characters', body),
  updateCharacter: (id: ID, body: UpdateCharacterBody) =>
    patch<MutationResult>(`/characters/${encodeURIComponent(id)}`, body),
  /** 「换封面」候选（CB-7） */
  coverCandidates: (id: ID, q: CoverCandidatesQuery = {}) =>
    get<CoverCandidatesResponse>(`/characters/${encodeURIComponent(id)}/cover-candidates`, q),
  markCharacterSeen: (id: ID) => post<{ ok: true }>(`/characters/${encodeURIComponent(id)}/seen`),
  mergeCharacter: (id: ID, targetId: ID) =>
    post<MutationResult>(`/characters/${encodeURIComponent(id)}/merge`, { targetId }),

  images: (q: ListImagesQuery = {}) => get<ListImagesResponse>('/images', q),
  image: (id: ID) => get<GetImageResponse>(`/images/${encodeURIComponent(id)}`),
  updateImage: (id: ID, body: UpdateImageBody) => patch<MutationResult>(`/images/${encodeURIComponent(id)}`, body),
  bulkImages: (body: BulkImagesBody) => post<MutationResult>('/images/bulk', body),
  revealImage: (id: ID) => post<{ ok: true }>(`/images/${encodeURIComponent(id)}/reveal`),

  collections: (q: ListCollectionsQuery = {}) => get<ListCollectionsResponse>('/collections', q),
  collectionCounts: (q: CollectionCountsQuery = {}) => get<CollectionCountsResponse>('/collections/counts', q),
  artists: () => get<ListArtistsResponse>('/artists'),
  collection: (id: ID) => get<GetCollectionResponse>(`/collections/${encodeURIComponent(id)}`),
  createCollection: (body: CreateCollectionBody) => post<MutationResult & { collection: CollectionSummary }>('/collections', body),
  updateCollection: (id: ID, body: UpdateCollectionBody) => patch<MutationResult>(`/collections/${encodeURIComponent(id)}`, body),
  deleteCollection: (id: ID) => del<MutationResult>(`/collections/${encodeURIComponent(id)}`),
  bulkCollections: (body: BulkCollectionsBody) => post<MutationResult>('/collections/bulk', body),

  unrecognized: (q: ListUnrecognizedQuery = {}) => get<ListUnrecognizedResponse>('/unrecognized', q),
  unrecognizedSummary: (q: UnrecognizedSummaryQuery = {}) => get<UnrecognizedSummary>('/unrecognized/summary', q),
  retagUnrecognized: () => post<RetagResult>('/unrecognized/retag'),
  acceptSuggestion: (imageId: ID, body: AcceptSuggestionBody) =>
    post<MutationResult>(`/unrecognized/${encodeURIComponent(imageId)}/accept`, body),

  duplicates: (q: ListDuplicatesQuery = {}) => get<ListDuplicatesResponse>('/duplicates', q),
  /** batch：「全部处理」各组传同一个，在最近 5 次可撤销里只算一次 */
  resolveDuplicate: (id: ID, keepIds: ID[], batch?: string) =>
    post<MutationResult>(`/duplicates/${encodeURIComponent(id)}/resolve`, batch ? { keepIds, batch } : { keepIds }),
  ignoreDuplicate: (id: ID) => post<MutationResult>(`/duplicates/${encodeURIComponent(id)}/ignore`),

  exclusions: () => get<ListExclusionsResponse>('/exclusions'),
  createExclusion: (body: CreateExclusionBody) => post<MutationResult>('/exclusions', body),
  deleteExclusion: (id: ID) => del<MutationResult>(`/exclusions/${encodeURIComponent(id)}`),

  search: (q: string, limit = 20, forAssignment = false) => get<SearchResponse>('/search', { q, limit, ...(forAssignment ? { forAssignment } : {}) }),
  /** 一般标签联想（自定义画面）；q 为空 = 最常见的 */
  tags: (q: string, limit = 20) => get<TagSuggestionsResponse>('/tags', { q, limit }),
  /** 一句话拆成标签（图库搜索框的「按标签」） */
  tagPhrase: (q: string) => get<TagPhraseResponse>('/search/phrase', { q }),

  settings: () => get<GetSettingsResponse>('/settings'),
  /** 可选的识别模型（设置页下拉框） */
  taggerModels: () => get<ListTaggerModelsResponse>('/tagger/models'),
  /** 当前可补采纳的模型建议 */
  promotableSuggestions: (kind?: ContentKind) => get<PromotableSuggestions>('/tagger/promotable', { kind }),
  /** 把达标的建议归到角色（可撤销） */
  promoteSuggestions: (kind?: ContentKind) => post<MutationResult>('/tagger/promote', { kind }),
  /** 设置用 PATCH（PUT 是兼容的旧写法） */
  updateSettings: (body: UpdateSettingsBody) => patch<Settings>('/settings', body),
  addLibraryRoot: (body: AddLibraryRootBody) => post<MutationResult>('/library-roots', body),
  updateArtistLinks: (body: UpdateArtistLinksBody) => post<MutationResult>('/artists/links', body),
  updateLibraryRoot: (id: ID, body: UpdateLibraryRootBody) => patch<MutationResult>(`/library-roots/${encodeURIComponent(id)}`, body),
  removeLibraryRoot: (id: ID) => del<MutationResult>(`/library-roots/${encodeURIComponent(id)}`),

  jobs: () => get<ListJobsResponse>('/jobs'),
  startJob: (kind: JobKind, options?: Pick<StartJobBody, 'refreshPixiv'>) => post<Job>('/jobs', { kind, ...options }),
  cancelJob: (id: ID) => del<{ ok: true }>(`/jobs/${encodeURIComponent(id)}`),

  undo: (token: string) => post<MutationResult>(`/undo/${encodeURIComponent(token)}`),
  /** 只读的查询用 GET；令牌多了地址太长时用 POST */
  undoStatus: (tokens: string[]) =>
    tokens.length <= 50 ? get<UndoStatusResponse>('/undo/status', { tokens }) : post<UndoStatusResponse>('/undo/status', { tokens }),

  health: () => get<HealthResponse>('/health'),
  /** 谁在调用：本机入口 local、全部范围；局域网入口是这台设备和它真正生效的范围（lib/capabilities.ts） */
  me: () => get<Me>('/me'),
  /** 由后端弹出系统「选择文件夹」对话框；用户取消时 path 为 null */
  pickFolder: () => post<PickFolderResponse>('/system/pick-folder'),
  /** 设置 →「开机启动」：登录 Windows 后在后台启动；重启、退出 Emaki（都只在这台电脑上） */
  autostart: () => get<AutostartStatus>('/system/autostart'),
  setAutostart: (enabled: boolean) => put<SetAutostartResponse>('/system/autostart', { enabled }),
  restartEmaki: () => post<{ ok: true; message: string }>('/system/restart'),
  quitEmaki: () => post<{ ok: true; message: string }>('/system/quit'),
  /** 移到图库里的某个文件夹（磁盘上真的移动），可撤销 */
  moveImages: (body: MoveImagesBody) => post<MutationResult>('/images/move', body),
  /** 移动前先数：服务端会移哪些图（按角色移动时拿这里的 ids 再提交） */
  previewMove: (body: MoveImagesBody) =>
    !body.ids || body.ids.length <= 200 ? get<MovePreview>('/images/move/preview', body) : post<MovePreview>('/images/move/preview', body),
  /** 切换 Pixiv 投稿号识别方式：先数影响，再切换（可撤销） */
  previewSourceMode: (mode: 'strict' | 'broad') => get<SourceModePreview>(`/settings/source-mode?mode=${mode}`),
  setSourceMode: (mode: 'strict' | 'broad') => post<MutationResult>('/settings/source-mode', { mode }),
  /** 最近的改动（自动关联、Pixiv 补充 / 移动到文件夹），重启后也能撤回 */
  changes: (group: ChangeGroup) => get<ChangeEntry[]>(`/changes?group=${group}`),
  revertChange: (id: ID) => post<MutationResult>(`/changes/${encodeURIComponent(id)}/revert`),
  /** 连一下 Danbooru、Hugging Face 和国内镜像，排查同步失败 */
  checkNetwork: () => get<NetworkCheckResponse>('/system/network-check'),

  // 插件（docs/plugins.md 第 9 节）：都能撤销
  /** 全部插件和生效的结果；safe：按安全模式算（网址带 ?safe） */
  plugins: (safe = false) => get<PluginsState>('/plugins', safe ? { safe: 1 } : undefined),
  setPluginEnabled: (id: string, enabled: boolean) => post<MutationResult>(`/plugins/${encodeURIComponent(id)}/enabled`, { enabled }),
  /** 停用全部改内部的插件（安全模式下「插件」页的「全部停用」） */
  disableInternalPlugins: () => post<MutationResult>('/plugins/disable-internal', {}),
  /** 插件的设置（setting@1）：凭证只写不读；空字符串是清掉 */
  setPluginSettings: (id: string, values: Record<string, string | null>) =>
    post<MutationResult>(`/plugins/${encodeURIComponent(id)}/settings`, { values }),
  /** 改装的插件的授权：清单要的里面给哪些（文件夹 null 是不给，不写是照旧） */
  setPluginGrant: (
    id: string,
    grant: { scopes: string[]; network: string[]; background: boolean; folders: Record<string, { rootId: string; dir: string } | null> },
  ) => post<MutationResult>(`/plugins/${encodeURIComponent(id)}/grant`, grant),
  renamePlugin: (id: string, name: string | null) => post<MutationResult>(`/plugins/${encodeURIComponent(id)}/name`, { name }),
  removePlugin: (id: string) => del<MutationResult>(`/plugins/${encodeURIComponent(id)}`),
  createOverride: (body: { name: string; values: Record<string, string>; enabled?: boolean }) =>
    post<MutationResult & { id: string }>('/plugins/overrides', body),
  setOverrideValues: (id: string, values: Record<string, string>) =>
    post<MutationResult>(`/plugins/${encodeURIComponent(id)}/overrides`, { values }),
  setNav: (body: { sections?: Record<NavSection, string[]>; visible?: Record<string, boolean> }) => post<MutationResult>('/plugins/nav', body),
  chooseOverride: (key: string, plugin: string | null) => post<MutationResult>('/plugins/overrides/choice', { key, plugin }),
  // 装插件（E2）：先准备（读清单、算要新给的权限），授权单上确认了再装
  inspectPluginZip: (file: File) =>
    request<PluginPackage>('PUT', `/plugins/packages?name=${encodeURIComponent(file.name)}`, undefined, { data: file, type: 'application/zip' }),
  inspectPlugin: (source: { kind: 'folder'; path: string } | { kind: 'git'; url: string; ref?: string }) =>
    post<PluginPackage>('/plugins/packages/inspect', { source }),
  checkPluginUpdate: (id: string) => post<PluginPackage>(`/plugins/${encodeURIComponent(id)}/check-update`),
  installPlugin: (token: string, folders?: Record<string, { rootId: string; dir: string }>, showInNav?: boolean) =>
    post<MutationResult & { id: string }>('/plugins/install', { token, ...(folders && { folders }), ...(showInNav !== undefined && { showInNav }) }),
  /** 准备好的包（助手的保存卡片、确认链接只有 token） */
  pluginPackage: (token: string) => get<PluginPackage>(`/plugins/packages/${encodeURIComponent(token)}`),

  // 插件的视图（docs/plugins.md 第 5 节，服务端 http/pluginViews.ts）：不进撤销栈，视图里改了数据的命令照常有撤销 token
  pluginView: (id: string, page: string) => get<PluginView>(`/plugins/${encodeURIComponent(id)}/pages/${encodeURIComponent(page)}`),
  pluginCall: (id: string, name: string, args: Record<string, unknown>) =>
    post<PluginCallResult>(`/plugins/${encodeURIComponent(id)}/call`, { name, arguments: args }),
  pluginStorage: (id: string, body: { op: 'get' | 'delete'; key: string } | { op: 'set'; key: string; value: unknown } | { op: 'list'; prefix?: string }) =>
    post<{ value?: unknown; keys?: string[]; ok?: boolean }>(`/plugins/${encodeURIComponent(id)}/storage`, body),
  pluginError: (id: string, message: string, source = '视图') =>
    post<{ autoDisabled: boolean }>(`/plugins/${encodeURIComponent(id)}/errors`, { source, message }),

  // 手机访问（docs/mobile.md 第 2 节）：scope 是 devices，只有本机入口能用（局域网入口上是 403）；都不可撤销、不占撤销栈
  accessStatus: () => get<AccessStatus>('/access'),
  /** 打开 / 关闭局域网入口、改端口、改电脑名称（name 为 null 恢复成计算机名），立即生效 */
  configureAccess: (body: { enabled?: boolean; port?: number; name?: string | null }) =>
    patch<{ ok: true; message: string; status: AccessStatus }>('/access', body),
  /** 批准连接请求：scopes 不给是默认权限 */
  approveDevice: (id: string, body: { scopes?: Scope[]; name?: string } = {}) =>
    post<{ ok: true; message: string; device: DeviceInfo }>(`/access/requests/${encodeURIComponent(id)}/approve`, body),
  rejectDevice: (id: string) => post<{ ok: true; message: string }>(`/access/requests/${encodeURIComponent(id)}/reject`),
  updateDevice: (id: string, body: { name?: string; scopes?: Scope[] }) =>
    patch<{ ok: true; message: string; device: DeviceInfo }>(`/devices/${encodeURIComponent(id)}`, body),
  /** 移除设备：它立即断开，要用的话得重新请求 */
  revokeDevice: (id: string) => del<{ ok: true; message: string }>(`/devices/${encodeURIComponent(id)}`),
  /** 扫码添加用的一次性口令（2 分钟有效，用一次就失效）；局域网入口没开时 409 */
  createAccessTicket: () => post<AccessTicket>('/access/tickets'),

  // 手机上传（docs/mobile.md 5.4）：电脑上看最近的批次、撤销一批、改每台设备的落点（scope devices，只有本机入口能用）
  uploadTargets: () => get<UploadTarget[]>('/uploads/targets'),
  uploadBatches: () => get<UploadBatch[]>('/uploads/batches'),
  /** rootId 为 null 恢复默认（收件箱/手机/<设备名>） */
  setDeviceUpload: (id: string, body: { rootId: ID | null; dir?: string }) =>
    patch<{ ok: true; message: string; target: UploadTarget }>(`/devices/${encodeURIComponent(id)}/upload`, body),
  /** 这一批新入库的图移到回收站（可撤销） */
  undoUploadBatch: (id: string) => post<MutationResult>(`/uploads/batches/${encodeURIComponent(id)}/undo`),

  // 同步相册（docs/mobile.md 5.5，scope upload）：手机上看、改自己的不给 deviceId；电脑上给
  albumSync: (deviceId?: string) => get<AlbumSyncInfo>('/uploads/albums', deviceId ? { deviceId } : undefined),
  setAlbums: (body: AlbumSyncChanges & { deviceId?: string }) =>
    patch<{ ok: true; message: string; info: AlbumSyncInfo }>('/uploads/albums', body),
};

/** 改同步相册：哪些相册同步、新图放到哪（dir 为 null 恢复自动）；只在 Wi-Fi、充电时；电脑上让手机盘点 */
export interface AlbumSyncChanges {
  albums?: { path: string; sync?: boolean; dir?: string | null }[];
  wifiOnly?: boolean;
  chargingOnly?: boolean;
  requestInventory?: boolean;
}
