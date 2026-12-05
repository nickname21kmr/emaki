/**
 * 同步相册（B2，docs/mobile.md 5.5）：表 device_albums、device_sync 只有这里写（单一写入者）。
 *
 * - App 报上来手机上的相册（一个相册 = 一个文件夹，不含子文件夹）、盘点结果、同步状态（reportAlbums）；
 * - 电脑上或手机上改哪些相册同步、新图放到哪、只在 Wi-Fi / 充电时，电脑上让手机盘点（setAlbums）；
 * - 传上来的图放到电脑上的哪里（albumPlace，upload.ts 的 completeUpload 用）。
 *
 * 新图放到哪（autoDir），第一次打开同步时定下来，之后不再自动变：
 * 1. 跟着老图走：盘点时这个相册里已经在电脑上的图，大部分（过半、至少 3 张）在同一个文件夹 → 放那里。
 *    App 0.8.0 起看整个图库（老图拷到了「上传到」外面也跟着，dir_root 记那个图库文件夹）；旧的 App 只报「上传到」里的；
 * 2. 没有老图：「上传到」下按手机路径里有意义的部分取名（albumFolderName：去掉 DCIM / Pictures / Download 这类标准目录、
 *    纯数字的编号、「图片收藏」这类泛称），和别的相册取出来的名字一样（不分大小写）就放到那个相册定下来的文件夹。
 *
 * 建议同步（suggests，2026-12-03 起）：App 存图的文件夹（albumCategory 是 normal）、至少 10 张、最近半年还有新图。
 * 以前按「电脑上已有的图过半在『上传到』里」建议：新用户一个建议都没有，老图拷到了别处的也没有，全拷过的又全都建议。
 * 相机、截图单独一组不建议；聊天软件、购物出行工具类 App、缓存、散图不建议（hint 写为什么）。
 */
import type {
  AlbumCategory,
  AlbumDirReason,
  AlbumSyncConfig,
  AlbumSyncInfo,
  AlbumSyncState,
  DeviceAlbum,
  UploadTarget,
} from '@emaki/shared';
import type { Device } from '../../access/devices.ts';
import type { SqliteContext } from '../../datasource/sqlite/context.ts';
import { BadRequestError, NotFoundError } from '../../http/errors.ts';
import { ROOT_ACTIVE, VISIBLE } from '../../readmodel/terms.ts';
import { ComicAreas } from '../../services/classify/comicAreas.ts';
import { normalizeSubdir } from '../library/move.ts';
import { safeName, uploadTarget } from './upload.ts';

/** 跟着老图走，至少要有这么多张作证 */
export const MIN_EVIDENCE = 3;
/** 建议同步：至少这么多张 */
export const SUGGEST_MIN_COUNT = 10;
/** 建议同步：最新一张在这么多天内（还在往里存图） */
export const ACTIVE_DAYS = 180;
const DAY_MS = 86_400_000;
/** App 报的「正在盘点 / 同步」这么久没更新就不算在跑了（App 被系统杀掉了） */
export const STALE_RUNNING_MS = 15 * 60_000;

const now = (ctx: SqliteContext) => new Date(ctx.clock()).toISOString();

/** 手机上的相册路径：反斜杠换成正斜杠，去掉两头和重复的斜杠；不能有 . 和 .. 这样的段 */
export function normalizeAlbumPath(input: string): string {
  const parts = input.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) throw new BadRequestError(`相册路径不对：${input}`);
  return parts.join('/');
}

/** 手机上的标准目录：在开头而且后面还有别的时去掉 */
const STANDARD_TOP = new Set(['dcim', 'pictures', 'download', 'downloads', 'documents', 'movies', 'android']);
/** 泛称：在哪都去掉（只剩它们时还是用它们） */
const GENERIC = new Set([
  '图片收藏',
  '图片',
  '收藏',
  '相册',
  '保存',
  'images',
  'image',
  'img',
  'photos',
  'photo',
  'pictures',
  'saved',
  'save',
  'media',
]);

/** 一段能不能当电脑上的文件夹名：Windows 不能有的字符换掉、不以点或 $ 开头（扫描器不进这种文件夹） */
function folderSegment(s: string): string | null {
  const cleaned = safeName(s, '').replace(/^[.$]+/, '');
  if (!cleaned) return null;
  try {
    return normalizeSubdir(cleaned) || null;
  } catch {
    return null;
  }
}

/**
 * 没有老图时新图放的文件夹名：手机路径里有意义的部分。
 * 'Download/QQBrowser/1700284633722/图片收藏' → 'QQBrowser'；'DCIM/tieba' → 'tieba'；'Download' → 'Download'；'考研/报名' → '考研/报名'
 */
export function albumFolderName(albumPath: string): string {
  const segs = albumPath.split('/').filter(Boolean);
  const meaningful = segs.filter((s, i) => {
    const l = s.toLowerCase();
    if (i === 0 && segs.length > 1 && STANDARD_TOP.has(l)) return false;
    if (/^\d{4,}$/.test(s)) return false; // 编号：账号、时间戳
    if (/^[a-z]\w*(\.\w+){2,}$/i.test(s)) return false; // 包名：com.tencent.mm
    return !GENERIC.has(l);
  });
  const picked = meaningful.length ? meaningful : [segs.find((s) => !/^\d+$/.test(s)) ?? segs[segs.length - 1] ?? ''];
  const parts = picked.map(folderSegment).filter((p): p is string => !!p);
  return parts.join('/') || '相册';
}

const CAMERA_DIR = /^(camera|opencamera|camera360|\d{3}[a-z_]{5})$/i; // 100ANDRO、101MSDCF 这类相机的编号文件夹
const SCREENSHOT_DIR = /^(screenshots?|screen ?shots?|screencapture|screenrecorder|截屏|截图|屏幕截图|录屏)$/i;
const CACHE_DIR = /^(\..*|cache|caches|thumbs?|thumbnails?|tmp|temp|splash|logs?)$/i;
const CACHE_TOP = new Set(['miui', 'tencent', 'mob']);
const CHAT_DIR =
  /^(qq|qq_?images|qqfile_recv|tim|weixin|wechat|wxwork|wework|whatsapp( images)?|line|kakaotalk|messenger|dingtalk|钉钉|飞书|lark|feishu)$/i;
const APPS_DIR =
  /^(taobao|tmall|jd|jdimage|pindd|pinduoduo|dianping|meituan|ctrip|trip_image|alipay|cainiao|eleme|xianyu|idlefish|amap|autonavi|baidumap|百度地图|高德地图|didi|scanner|camscanner)$/i;
/** 只有这一段时是散图（Download 不算：浏览器下载的图都在这） */
const LOOSE_TOP = new Set(['pictures', 'dcim', 'documents', 'movies']);

/**
 * 相册是哪一类（按手机上的路径认）。两台真机（小米平板 6 Pro、REDMI K80 Pro）的相册清单验证过：
 * 按 normal + 至少 10 张 + 半年内有新图建议的，K80 上正好是用户自己选的 4 个（DCIM/tieba、Pictures/bili、Download、Pictures/知乎）
 */
export function albumCategory(albumPath: string): AlbumCategory {
  const segs = albumPath.split('/').filter(Boolean);
  const low = segs.map((s) => s.toLowerCase());
  if (segs.some((s) => SCREENSHOT_DIR.test(s))) return 'screenshot';
  if (low[0] === 'dcim' && segs.slice(1).some((s) => CAMERA_DIR.test(s))) return 'camera';
  // Android/media/<包名>/… 是 App 存给人看的图（微信 8.0 起存在这），Android/data 是 App 自己用的
  if (CACHE_TOP.has(low[0] ?? '') || (low[0] === 'android' && low[1] !== 'media') || segs.some((s) => CACHE_DIR.test(s))) return 'cache';
  if (segs.some((s) => CHAT_DIR.test(s))) return 'chat';
  if (segs.some((s) => APPS_DIR.test(s))) return 'apps';
  if (segs.length === 1 && LOOSE_TOP.has(low[0]!)) return 'generic';
  return 'normal';
}

const CATEGORY_HINT: Record<Exclude<AlbumCategory, 'normal' | 'generic'>, string> = {
  camera: '相机拍的照片',
  screenshot: '截图、录屏',
  chat: '聊天软件存的图',
  apps: '购物、出行、工具类 App 存的图',
  cache: '缓存、App 自己用的图',
};

/** 最新一张离现在几天；没有是 null */
function idleDays(latestAt: string | null, now: number): number | null {
  if (!latestAt) return null;
  const t = Date.parse(latestAt);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / DAY_MS));
}

interface AlbumRow {
  device_id: string;
  path: string;
  name: string;
  count: number;
  bytes: number;
  latest_at: string | null;
  seen_at: string;
  gone_at: string | null;
  inv_total: number | null;
  inv_have: number | null;
  inv_in_target: number | null;
  inv_deleted: number | null;
  inv_new: number | null;
  inv_new_bytes: number | null;
  inv_folder: string | null;
  inv_folder_root: number | null;
  inv_folder_count: number | null;
  inventoried_at: string | null;
  sync: number;
  dir: string | null;
  dir_root: number | null;
  dir_reason: AlbumDirReason | null;
  pending: number | null;
  rejected: number | null;
  synced_at: string | null;
}

interface SyncRow {
  device_id: string;
  wifi_only: number;
  charging_only: number;
  running: 'inventory' | 'sync' | null;
  done: number | null;
  total: number | null;
  error: string | null;
  summary: string | null;
  summary_at: string | null;
  reported_at: string | null;
  inventoried_at: string | null;
  inventory_requested_at: string | null;
  synced_at: string | null;
}

/** 同步着的在前，然后按最新一张从新到旧 */
const rowsOf = (ctx: SqliteContext, deviceId: string) =>
  ctx.db
    .prepare('SELECT * FROM device_albums WHERE device_id = ? ORDER BY sync DESC, latest_at IS NULL, latest_at DESC, path')
    .all(deviceId) as AlbumRow[];

/** 建议同步：App 存图的文件夹、至少 10 张、最近半年还有新图（手机上还在往里存） */
export function suggests(r: Pick<AlbumRow, 'path' | 'count' | 'latest_at' | 'gone_at'>, now: number): boolean {
  const idle = idleDays(r.latest_at, now);
  return r.gone_at === null && albumCategory(r.path) === 'normal' && r.count >= SUGGEST_MIN_COUNT && idle !== null && idle <= ACTIVE_DAYS;
}

/** 为什么建议、为什么不建议 */
function hintOf(r: AlbumRow, now: number): string {
  const c = albumCategory(r.path);
  if (c === 'generic') return `直接放在 ${r.path} 下的散图`;
  if (c !== 'normal') return CATEGORY_HINT[c];
  const idle = idleDays(r.latest_at, now);
  if (idle === null) return '不知道最近有没有新图';
  if (idle > ACTIVE_DAYS) return idle >= 365 ? `${Math.floor(idle / 365)} 年多没有新图` : `${Math.floor(idle / 30)} 个月没有新图`;
  if (r.count < SUGGEST_MIN_COUNT) return `只有 ${r.count} 张`;
  return idle === 0 ? '今天还有新图' : `${idle} 天前还有新图`;
}

/** 能放图的图库文件夹（在用、自动识别的）：id → 路径 */
function placeRoots(ctx: SqliteContext): Map<number, string> {
  const rows = ctx.db.prepare(`SELECT id, path FROM library_roots WHERE ${ROOT_ACTIVE('')} AND content_mode = 'auto'`).all() as {
    id: number;
    path: string;
  }[];
  return new Map(rows.map((r) => [r.id, r.path]));
}

/** 这个文件夹能不能放传上来的图：图库文件夹在用、自动识别，不在「按漫画导入」的范围里 */
function placeable(ctx: SqliteContext, roots: Map<number, string>, rootId: number, dir: string): boolean {
  return roots.has(rootId) && !ComicAreas.load(ctx.db).of(rootId, [dir, 'x.jpg'].filter(Boolean).join('/'));
}

interface Auto {
  dir: string;
  /** dir 相对哪个图库文件夹；null 是相对「上传到」 */
  root: number | null;
  reason: AlbumDirReason;
  note: string;
}

/** 还没定下来时，新图会放到哪（跟着老图走 → 按路径取名、和同名的相册放一起） */
function autoDir(ctx: SqliteContext, roots: Map<number, string>, r: AlbumRow, rows: AlbumRow[]): Auto {
  const folderCount = r.inv_folder_count ?? 0;
  // 看整个图库报的（App 0.8.0 起）：过半是对电脑上有的；旧的 App 只数了「上传到」里的
  const base = r.inv_folder_root === null ? (r.inv_in_target ?? 0) : (r.inv_have ?? 0);
  if (r.inv_folder !== null && folderCount >= MIN_EVIDENCE && folderCount * 2 > base) {
    try {
      const dir = normalizeSubdir(r.inv_folder);
      if (r.inv_folder_root === null || placeable(ctx, roots, r.inv_folder_root, dir))
        return { dir, root: r.inv_folder_root, reason: 'history', note: `以前的 ${folderCount} 张都在这里` };
    } catch {
      // 文件夹名不合法（不该发生）：按名字
    }
  }
  const name = albumFolderName(r.path);
  const sibling = rows.find((o) => o.path !== r.path && o.dir !== null && albumFolderName(o.path).toLowerCase() === name.toLowerCase());
  if (sibling?.dir != null) return { dir: sibling.dir, root: sibling.dir_root, reason: 'name', note: `和「${sibling.path}」放在一起` };
  return { dir: name, root: null, reason: 'name', note: '按相册路径取的名字' };
}

function fixedNote(r: AlbumRow): string {
  if (r.dir_reason === 'manual') return '你改的';
  if (r.dir_reason === 'history')
    return r.inv_folder === r.dir && r.inv_folder_root === r.dir_root && r.inv_folder_count
      ? `以前的 ${r.inv_folder_count} 张都在这里`
      : '跟着老图';
  return '按相册路径取的名字';
}

const joinDir = (...parts: string[]) => parts.filter(Boolean).join('/');

/** 放到电脑上的哪里：相对「上传到」的接到「上传到」后面；放不了（没有能放图的图库文件夹、记下的图库文件夹不能用了）是 null */
function placeOf(
  ctx: SqliteContext,
  roots: Map<number, string>,
  target: UploadTarget,
  dir: string,
  root: number | null,
): DeviceAlbum['place'] {
  if (root === null) {
    if (target.rootId === null || target.rootPath === null) return null;
    return { rootId: target.rootId, rootPath: target.rootPath, dir: joinDir(target.dir, dir), inTarget: true };
  }
  if (!placeable(ctx, roots, root, dir)) return null;
  const inTarget =
    target.rootId === String(root) &&
    (!target.dir || dir.toLowerCase() === target.dir.toLowerCase() || dir.toLowerCase().startsWith(`${target.dir.toLowerCase()}/`));
  return { rootId: String(root), rootPath: roots.get(root)!, dir, inTarget };
}

function toAlbum(ctx: SqliteContext, roots: Map<number, string>, target: UploadTarget, r: AlbumRow, rows: AlbumRow[]): DeviceAlbum {
  const fixed = r.dir !== null && r.dir_reason !== null;
  const auto = fixed ? null : autoDir(ctx, roots, r, rows);
  const dir = auto ? auto.dir : (r.dir as string);
  const root = auto ? auto.root : r.dir_root;
  const place = placeOf(ctx, roots, target, dir, root);
  const now = ctx.clock();
  return {
    path: r.path,
    name: r.name,
    count: r.count,
    bytes: r.bytes,
    latestAt: r.latest_at,
    gone: r.gone_at !== null,
    inventory:
      r.inventoried_at === null
        ? null
        : {
            total: r.inv_total ?? 0,
            have: r.inv_have ?? 0,
            inTarget: r.inv_in_target ?? 0,
            deleted: r.inv_deleted ?? 0,
            new: r.inv_new ?? 0,
            newBytes: r.inv_new_bytes ?? 0,
            folder: r.inv_folder,
            folderRoot: r.inv_folder_root === null ? null : String(r.inv_folder_root),
            folderCount: r.inv_folder_count ?? 0,
            at: r.inventoried_at,
          },
    sync: r.sync === 1,
    category: albumCategory(r.path),
    // 在「上传到」里的相对「上传到」（和以前一样）；外面的相对它的图库文件夹
    dir: root === null || !place?.inTarget || !target.dir ? dir : dir.length > target.dir.length ? dir.slice(target.dir.length + 1) : '',
    place,
    dirReason: auto ? auto.reason : (r.dir_reason as AlbumDirReason),
    dirFixed: fixed,
    dirNote: auto ? auto.note : fixedNote(r),
    suggested: suggests(r, now),
    hint: hintOf(r, now),
    pending: r.pending,
    rejected: r.rejected,
    syncedAt: r.synced_at,
  };
}

function syncRow(ctx: SqliteContext, deviceId: string): SyncRow {
  ctx.db.prepare('INSERT OR IGNORE INTO device_sync (device_id) VALUES (?)').run(deviceId);
  return ctx.db.prepare('SELECT * FROM device_sync WHERE device_id = ?').get(deviceId) as SyncRow;
}

/** 电脑上点了「让手机盘点」、手机还没盘点 */
const inventoryPending = (s: SyncRow) =>
  s.inventory_requested_at !== null && (s.inventoried_at === null || s.inventoried_at < s.inventory_requested_at);

function stateOf(ctx: SqliteContext, s: SyncRow): AlbumSyncState {
  // App 被系统杀掉了，「正在同步」就一直停在那：太久没报就不算在跑了
  const alive = s.reported_at !== null && ctx.clock() - Date.parse(s.reported_at) < STALE_RUNNING_MS;
  return {
    running: alive ? s.running : null,
    done: alive && s.running ? s.done : null,
    total: alive && s.running ? s.total : null,
    error: s.error,
    summary: s.summary,
    summaryAt: s.summary_at,
    reportedAt: s.reported_at,
    inventoriedAt: s.inventoried_at,
    inventoryRequestedAt: inventoryPending(s) ? s.inventory_requested_at : null,
    syncedAt: s.synced_at,
  };
}

/** 一台设备的同步相册（电脑上和手机上的「同步相册」页面） */
export function albumInfo(ctx: SqliteContext, device: Device): AlbumSyncInfo {
  const rows = rowsOf(ctx, device.id);
  const s = syncRow(ctx, device.id);
  const target = uploadTarget(ctx, device);
  const roots = placeRoots(ctx);
  return {
    deviceId: device.id,
    deviceName: device.name,
    target,
    wifiOnly: s.wifi_only === 1,
    chargingOnly: s.charging_only === 1,
    state: stateOf(ctx, s),
    albums: rows.map((r) => toAlbum(ctx, roots, target, r, rows)),
  };
}

/** App 按它同步：哪些相册、什么条件下 */
export function albumConfig(ctx: SqliteContext, deviceId: string): AlbumSyncConfig {
  const s = syncRow(ctx, deviceId);
  const rows = ctx.db
    .prepare('SELECT path, sync FROM device_albums WHERE device_id = ? AND gone_at IS NULL ORDER BY path')
    .all(deviceId) as {
    path: string;
    sync: number;
  }[];
  return {
    wifiOnly: s.wifi_only === 1,
    chargingOnly: s.charging_only === 1,
    albums: rows.map((r) => ({ path: r.path, sync: r.sync === 1 })),
    inventory: inventoryPending(s),
  };
}

export interface AlbumReport {
  albums: {
    path: string;
    name: string;
    count: number;
    bytes: number;
    latestAt?: string;
    inventory?: {
      total: number;
      have: number;
      inTarget: number;
      deleted: number;
      new: number;
      newBytes: number;
      folder: string | null;
      /** folder 在哪个图库文件夹里（App 0.8.0 起）；不给是相对「上传到」 */
      folderRoot?: string | null;
      folderCount: number;
    };
    pending?: number;
    rejected?: number;
  }[];
  full: boolean;
  state?: { running: 'inventory' | 'sync' | null; done?: number; total?: number; error?: string | null; summary?: string | null };
}

/**
 * App 报相册：有就更新张数、大小，没有就新建；full（这是手机上全部的相册）时没列出的标成「手机上没有了」，
 * 其中没打开同步的直接删掉。带盘点的记下盘点结果；带 pending 的是同步完了。state 是 App 现在在做什么
 */
export function reportAlbums(ctx: SqliteContext, deviceId: string, input: AlbumReport): void {
  const at = now(ctx);
  ctx.db.transaction(() => {
    const upsert = ctx.db.prepare(
      `INSERT INTO device_albums (device_id, path, name, count, bytes, latest_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id, path) DO UPDATE SET name = excluded.name, count = excluded.count, bytes = excluded.bytes,
         latest_at = excluded.latest_at, seen_at = excluded.seen_at, gone_at = NULL`,
    );
    const inventory = ctx.db.prepare(
      `UPDATE device_albums SET inv_total = ?, inv_have = ?, inv_in_target = ?, inv_deleted = ?, inv_new = ?, inv_new_bytes = ?,
         inv_folder = ?, inv_folder_root = ?, inv_folder_count = ?, inventoried_at = ? WHERE device_id = ? AND path = ?`,
    );
    const pending = ctx.db.prepare('UPDATE device_albums SET pending = ?, rejected = ?, synced_at = ? WHERE device_id = ? AND path = ?');
    const scopes = ctx.db.prepare('SELECT scopes FROM devices WHERE id = ?').pluck().get(deviceId) as string | undefined;
    const seesLibrary = !!scopes && (JSON.parse(scopes) as string[]).includes('read');
    // 这个文件夹（不含子文件夹）里有在图库里的图；'' 是图库文件夹本身
    const hasImages = ctx.db.prepare(
      `SELECT 1 FROM images i JOIN library_roots r ON r.id = i.root_id WHERE i.root_id = @root AND ${VISIBLE}
         AND (CASE WHEN @folder = '' THEN instr(i.rel_path, '/') = 0
              ELSE lower(substr(i.rel_path, 1, length(@folder) + 1)) = lower(@folder || '/')
                AND instr(substr(i.rel_path, length(@folder) + 2), '/') = 0 END)
       LIMIT 1`,
    );
    const paths: string[] = [];
    let inventoried = false;
    let synced = false;
    for (const a of input.albums) {
      const p = normalizeAlbumPath(a.path);
      paths.push(p);
      upsert.run(deviceId, p, a.name.trim() || p, a.count, a.bytes, a.latestAt ?? null, at);
      if (a.inventory) {
        const i = a.inventory;
        let folder: string | null = null;
        if (i.folder !== null)
          try {
            folder = normalizeSubdir(i.folder);
          } catch {
            folder = null;
          }
        // 看整个图库的（App 0.8.0 起）：图库文件夹的 id。只认看得到图库的设备报的、而且那个文件夹里真有图
        // （新图会跟着放过去：设备不能借此把图放到图库里随便一个地方）
        const root = i.folderRoot == null ? null : Number(i.folderRoot);
        const folderRoot =
          root !== null && Number.isSafeInteger(root) && root > 0 && seesLibrary && folder !== null && hasImages.get({ root, folder })
            ? root
            : null;
        if (i.folderRoot != null && folderRoot === null) folder = null;
        inventory.run(
          i.total,
          i.have,
          i.inTarget,
          i.deleted,
          i.new,
          i.newBytes,
          folder,
          folder === null ? null : folderRoot,
          folder === null ? 0 : i.folderCount,
          at,
          deviceId,
          p,
        );
        inventoried = true;
      }
      if (a.pending !== undefined) {
        pending.run(a.pending, a.rejected ?? 0, at, deviceId, p);
        synced = true;
      }
    }
    if (input.full) {
      const list = JSON.stringify(paths);
      ctx.db
        .prepare('DELETE FROM device_albums WHERE device_id = ? AND sync = 0 AND path NOT IN (SELECT value FROM json_each(?))')
        .run(deviceId, list);
      ctx.db
        .prepare(
          'UPDATE device_albums SET gone_at = ? WHERE device_id = ? AND gone_at IS NULL AND path NOT IN (SELECT value FROM json_each(?))',
        )
        .run(at, deviceId, list);
    }
    syncRow(ctx, deviceId);
    const st = input.state;
    if (st)
      ctx.db
        .prepare(
          `UPDATE device_sync SET running = @running, done = @done, total = @total, error = @error, summary = COALESCE(@summary, summary),
             summary_at = CASE WHEN @summary IS NULL THEN summary_at ELSE @at END, reported_at = @at WHERE device_id = @id`,
        )
        .run({
          running: st.running,
          done: st.done ?? null,
          total: st.total ?? null,
          error: st.error ?? null,
          summary: st.summary ?? null,
          at,
          id: deviceId,
        });
    else ctx.db.prepare('UPDATE device_sync SET reported_at = ? WHERE device_id = ?').run(at, deviceId);
    if (inventoried && input.full) ctx.db.prepare('UPDATE device_sync SET inventoried_at = ? WHERE device_id = ?').run(at, deviceId);
    if (synced) ctx.db.prepare('UPDATE device_sync SET synced_at = ? WHERE device_id = ?').run(at, deviceId);
  })();
}

export interface AlbumChanges {
  albums: { path: string; sync?: boolean; dir?: string | null }[];
  wifiOnly?: boolean;
  chargingOnly?: boolean;
  /** 电脑上「让手机盘点」 */
  requestInventory?: boolean;
}

/**
 * 改同步设置。打开同步时新图放到哪定下来（autoDir）；dir 给字符串是用户改的（相对「上传到」），给 null 恢复自动
 * （同步开着就马上重新定）。改的文件夹不能在「按漫画导入」的范围里。requestInventory：App 下次和电脑说话时盘点。
 * 返回改了几个相册
 */
export function setAlbums(
  ctx: SqliteContext,
  device: Device,
  input: AlbumChanges,
): { enabled: number; disabled: number; moved: number; requested: boolean } {
  const target = uploadTarget(ctx, device);
  const roots = placeRoots(ctx);
  const counts = { enabled: 0, disabled: 0, moved: 0, requested: false };
  ctx.db.transaction(() => {
    syncRow(ctx, device.id);
    if (input.requestInventory) {
      ctx.db.prepare('UPDATE device_sync SET inventory_requested_at = ? WHERE device_id = ?').run(now(ctx), device.id);
      counts.requested = true;
    }
    if (input.wifiOnly !== undefined)
      ctx.db.prepare('UPDATE device_sync SET wifi_only = ? WHERE device_id = ?').run(input.wifiOnly ? 1 : 0, device.id);
    if (input.chargingOnly !== undefined)
      ctx.db.prepare('UPDATE device_sync SET charging_only = ? WHERE device_id = ?').run(input.chargingOnly ? 1 : 0, device.id);
    const fix = ctx.db.prepare('UPDATE device_albums SET dir = ?, dir_root = ?, dir_reason = ? WHERE device_id = ? AND path = ?');
    // 先改文件夹、再开关：同一次里打开好几个同名的相册，后面的跟着前面定下来的
    for (const a of input.albums) {
      const p = normalizeAlbumPath(a.path);
      const row = ctx.db.prepare('SELECT * FROM device_albums WHERE device_id = ? AND path = ?').get(device.id, p) as AlbumRow | undefined;
      if (!row) throw new NotFoundError(`相册「${p}」`);
      if (a.dir !== undefined) {
        if (a.dir === null) fix.run(null, null, null, device.id, p);
        else {
          const dir = normalizeSubdir(a.dir);
          if (
            target.rootId !== null &&
            ComicAreas.load(ctx.db).of(Number(target.rootId), [target.dir, dir, 'x.jpg'].filter(Boolean).join('/'))
          )
            throw new BadRequestError(`「${dir}」在「按漫画导入」的范围里，传上来的图会被当成漫画页，换一个文件夹`);
          fix.run(dir, null, 'manual', device.id, p);
        }
        counts.moved++;
      }
      if (a.sync !== undefined && a.sync !== (row.sync === 1)) {
        ctx.db.prepare('UPDATE device_albums SET sync = ? WHERE device_id = ? AND path = ?').run(a.sync ? 1 : 0, device.id, p);
        if (a.sync) counts.enabled++;
        else counts.disabled++;
      }
    }
    // 开着同步、文件夹还没定的：现在定下来（之后不再自动变）
    for (;;) {
      const rows = rowsOf(ctx, device.id);
      const open = rows.find((r) => r.sync === 1 && (r.dir === null || r.dir_reason === null));
      if (!open) break;
      const auto = autoDir(ctx, roots, open, rows);
      fix.run(auto.dir, auto.root, auto.reason, device.id, open.path);
    }
  })();
  return counts;
}

/**
 * 这个相册传上来的图放到哪个图库文件夹的哪个文件夹；还没定下来（没打开同步就传了）的现在定下来。
 * 跟着老图定在「上传到」外面的，那个图库文件夹不能用了（停用、移除、改成按漫画导入）：这次放到「上传到」下按名字取的文件夹
 * （不改定下来的，图库文件夹回来了照旧）。没有能放图的图库文件夹是 null
 */
export function albumPlace(ctx: SqliteContext, device: Device, albumPath: string): { rootId: number; dir: string } | null {
  const p = normalizeAlbumPath(albumPath);
  const target = uploadTarget(ctx, device);
  const roots = placeRoots(ctx);
  const inTarget = (dir: string) => (target.rootId === null ? null : { rootId: Number(target.rootId), dir: joinDir(target.dir, dir) });
  const rows = rowsOf(ctx, device.id);
  const row = rows.find((r) => r.path === p);
  if (!row) return inTarget(albumFolderName(p));
  let dir = row.dir;
  let root = row.dir_root;
  if (dir === null || row.dir_reason === null) {
    const auto = autoDir(ctx, roots, row, rows);
    ctx.db
      .prepare('UPDATE device_albums SET dir = ?, dir_root = ?, dir_reason = ? WHERE device_id = ? AND path = ?')
      .run(auto.dir, auto.root, auto.reason, device.id, p);
    dir = auto.dir;
    root = auto.root;
  }
  if (root === null) return inTarget(dir);
  return placeable(ctx, roots, root, dir) ? { rootId: root, dir } : inTarget(albumFolderName(p));
}
