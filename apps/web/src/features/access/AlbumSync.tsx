/**
 * 同步相册（B2，docs/mobile.md 5.5）：一台设备上的相册、盘点结果（电脑上已有几张、没有几张）、哪些在同步、新图放到哪、
 * 只在 Wi-Fi 下同步。App 开着时才同步（打开时同步一次，开着时有新图 10 秒后同步），关掉后不在后台同步。
 * - 电脑上：设置 →「手机访问」每台设备的「同步相册」（给 deviceId）；手机还没盘点过可以「让手机盘点」，App 下次和电脑说话时开始；
 * - 手机上（App 0.3.0 起）：图库页头的「传到电脑」，看、改自己的，还能让 App 盘点、马上同步
 *   （window.EmakiApp.syncAlbums）。第一次打开（没盘点过）、电脑上请求了盘点时自动开始盘点。
 * 分组（2026-12-03 起）：正在同步的、建议同步的（电脑按相册是哪一类、多少张、最近有没有新图定）、相机和截图（默认不同步）、
 * 其他（收起来，按最新一张从新到旧，每个写为什么不建议）。
 * 新图放到哪由电脑定（跟着老图走，看整个图库；没有老图按相册路径取名放「上传到」下），第一次打开同步时定下来，之后可以改。
 */
import type { AlbumSyncInfo, DeviceAlbum } from '@emaki/shared';
import { ChevronDown, FolderInput, RefreshCw, ScanSearch } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Badge, Button, Dialog, DialogFooter, Input, Skeleton, Spinner, Switch } from '@/components/ui';
import { cn } from '@/lib/cn';
import { appBridge } from '@/lib/deviceAuth';
import { formatBytes, formatCount, formatDateTime, formatRelative } from '@/lib/format';
import { errorMessage, useAlbumSync } from '@/lib/queries';
import { useSetAlbums } from './hooks';
import { displayPath } from './UploadTarget';

/** 「正在盘点相册：3,000 / 12,363」「同步 3 个相册 · 上次 5 分钟前 · 同步了 12 张」 */
export function syncStatusText(info: Pick<AlbumSyncInfo, 'state' | 'albums'>, now = Date.now()): string {
  const s = info.state;
  const progress = s.total ? `：${formatCount(s.done ?? 0)} / ${formatCount(s.total)}` : '…';
  if (s.running === 'inventory') return `正在盘点相册${progress}`;
  if (s.running === 'sync') return `正在同步${progress}`;
  const on = info.albums.filter((a) => a.sync).length;
  if (!on) return s.inventoriedAt ? `${formatRelative(s.inventoriedAt, now)}盘点过，还没有同步的相册` : '还没盘点过';
  return [`同步 ${on} 个相册`, s.syncedAt ? `上次 ${formatRelative(s.syncedAt, now)}` : '还没同步过'].join(' · ');
}

/** 「最近：同步了 12 张（1小时前）」：最近一次有结果的同步、盘点（没有新图的那几次不算） */
export function lastResultText(state: Pick<AlbumSyncInfo['state'], 'summary' | 'summaryAt'>, now = Date.now()): string | null {
  if (!state.summary) return null;
  return `最近：${state.summary}` + (state.summaryAt ? `（${formatRelative(state.summaryAt, now)}）` : '');
}

/** 「8,725 张 · 13.2 GB · 电脑上已有 8,571 张 · 没有的 152 张（194 MB）」；同步过的写还有几张没传上来 */
export function albumCountsText(a: DeviceAlbum): string {
  const head = `${formatCount(a.count)} 张 · ${formatBytes(a.bytes)}`;
  if (a.sync && a.syncedAt && a.pending !== null) {
    const rest = [
      a.pending && `还有 ${formatCount(a.pending)} 张没传上来`,
      a.rejected && `${formatCount(a.rejected)} 张电脑读不了（格式不支持），不传`,
    ].filter(Boolean);
    return [head, ...(rest.length ? rest : ['都传上来了'])].join(' · ');
  }
  const inv = a.inventory;
  if (!inv) return `${head} · 没盘点过`;
  if (!inv.have && !inv.deleted) return `${head} · 电脑上一张都没有`;
  if (!inv.new && !inv.deleted) return `${head} · 都在电脑上`;
  return [
    head,
    inv.have && `电脑上已有 ${formatCount(inv.have)} 张`,
    inv.new && `没有的 ${formatCount(inv.new)} 张（${formatBytes(inv.newBytes)}）`,
    inv.deleted && `删过的 ${formatCount(inv.deleted)} 张不再传`,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function AlbumSyncDialog({
  deviceId,
  deviceName,
  open,
  onOpenChange,
}: {
  deviceId?: string;
  deviceName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={deviceName ? `同步相册 · ${deviceName}` : '同步相册'} width={720}>
      {open && <AlbumSyncPanel deviceId={deviceId} />}
    </Dialog>
  );
}

/** 相机拍的、截图：单独一组，默认不同步 */
const isPhotos = (a: DeviceAlbum) => a.category === 'camera' || a.category === 'screenshot';

export function AlbumSyncPanel({ deviceId }: { deviceId?: string }) {
  const bridge = appBridge();
  // 在 App 里看自己的：能让 App 盘点、马上同步
  const inApp = !deviceId && typeof bridge?.syncAlbums === 'function';
  const [kickedAt, setKickedAt] = useState<number | null>(null);
  // 刚让 App 开始：App 报上来之前也每 3 秒取一次（最多 3 分钟）
  const q = useAlbumSync(deviceId, { poll: kickedAt !== null && Date.now() - kickedAt < 180_000 });
  const kick = (mode: 'inventory' | 'sync') => {
    bridge?.syncAlbums?.(mode);
    setKickedAt(Date.now());
  };
  const { save, isPending } = useSetAlbums(deviceId, inApp ? () => kick('sync') : undefined);
  const [editing, setEditing] = useState<DeviceAlbum | null>(null);
  const [showOthers, setShowOthers] = useState(false);

  // App 里第一次打开（没盘点过）、电脑上请求了盘点：自动开始（没有读照片的权限时 App 先问）；打开一次只开始一次
  const autoKicked = useRef(false);
  const st = q.data?.state;
  const wantInventory = !!st && st.running === null && (st.inventoriedAt === null || st.inventoryRequestedAt !== null);
  useEffect(() => {
    if (!inApp || !wantInventory || autoKicked.current) return;
    autoKicked.current = true;
    bridge?.syncAlbums?.('inventory');
    setKickedAt(Date.now());
  }, [inApp, wantInventory, bridge]);

  if (q.isPending) return <Skeleton className="h-28 w-full rounded-lg" />;
  if (q.isError) return <p className="text-[13px] text-danger">{errorMessage(q.error)}</p>;
  const info = q.data;
  const running = info.state.running !== null;
  const inventoried = info.state.inventoriedAt !== null;
  const requested = info.state.inventoryRequestedAt !== null;
  // 分组：同步着的、建议的、相机和截图、其他（服务端已经按最新一张从新到旧排好）
  const on = info.albums.filter((a) => a.sync);
  const suggestedOff = info.albums.filter((a) => !a.sync && a.suggested);
  const photos = info.albums.filter((a) => !a.sync && !a.suggested && isPhotos(a));
  const others = info.albums.filter((a) => !a.sync && !a.suggested && !isPhotos(a));
  const noneOn = !on.length;
  const toggle = (a: DeviceAlbum, sync: boolean) => save({ albums: [{ path: a.path, sync }] });
  const row = (a: DeviceAlbum, where: boolean) => (
    <AlbumRow key={a.path} album={a} showWhere={where} busy={isPending} onToggle={(v) => toggle(a, v)} onEditDir={() => setEditing(a)} />
  );
  const requestButton = !inApp && (
    <Button
      size="sm"
      variant="ghost"
      icon={<ScanSearch />}
      disabled={running || requested || isPending}
      onClick={() => save({ requestInventory: true })}
    >
      {requested ? '已请求盘点' : inventoried ? '让手机重新盘点' : '让手机盘点'}
    </Button>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex items-center gap-2 text-sm font-medium">
            {running && <Spinner className="size-3.5 text-fg-subtle" />}
            <span className="tabular">{syncStatusText(info)}</span>
          </div>
          {info.state.error && <p className="mt-1 text-[12.5px] leading-relaxed text-warn">{info.state.error}</p>}
          {!running && lastResultText(info.state) && (
            <div
              className="mt-0.5 text-[12.5px] text-fg-muted"
              title={info.state.summaryAt ? formatDateTime(info.state.summaryAt) : undefined}
            >
              {lastResultText(info.state)}
            </div>
          )}
          {info.state.reportedAt && (
            <div className="mt-0.5 text-[12px] text-fg-subtle" title={formatDateTime(info.state.reportedAt)}>
              App 上次报告：{formatRelative(info.state.reportedAt)}
            </div>
          )}
        </div>
        {inApp ? (
          <div className="flex shrink-0 gap-2">
            <Button size="sm" variant="ghost" icon={<ScanSearch />} disabled={running} onClick={() => kick('inventory')}>
              {inventoried ? '重新盘点' : '盘点相册'}
            </Button>
            {!noneOn && (
              <Button size="sm" icon={<RefreshCw />} disabled={running} onClick={() => kick('sync')}>
                现在同步
              </Button>
            )}
          </div>
        ) : (
          info.albums.length > 0 && <div className="shrink-0">{requestButton}</div>
        )}
      </div>

      {!info.albums.length ? (
        <div className="space-y-3 rounded-xl px-5 py-4 text-[13px] leading-relaxed text-fg-muted ring-1 ring-line ring-inset">
          <p>
            {running
              ? '第一次盘点要把每张图读一遍，几千张要一两分钟，上万张要几分钟。可以先关掉这里，进度在通知栏。'
              : inApp
                ? '盘点会读这台设备上所有相册里的图，算出每张图的指纹问电脑有没有（只问，不上传），然后建议同步哪些相册。第一次要允许读照片。'
                : requested
                  ? `已请求：「${info.deviceName}」上打开 Emaki 时开始盘点（App 0.8.0 起；更早的版本在图库页头的「传到电脑」里开始）。`
                  : `「${info.deviceName}」还没盘点过相册。点「让手机盘点」，手机上打开 Emaki 时开始；也可以在手机上打开 Emaki，点图库页头的「传到电脑」。`}
          </p>
          {requestButton && !requested && !running && <div>{requestButton}</div>}
        </div>
      ) : (
        <>
          {!inventoried && !running && (
            <p className="rounded-xl bg-sunken px-4 py-3 text-[13px] leading-relaxed text-fg-muted">
              还没盘点过：盘点后才知道哪些图电脑上已经有了、以前放在哪（新图跟着放过去）。先盘点再打开同步。
            </p>
          )}
          {inventoried && noneOn && suggestedOff.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-xl bg-ok-soft px-4 py-3">
              <p className="min-w-0 flex-1 basis-72 text-[13px] leading-relaxed">
                建议同步这 {suggestedOff.length} 个相册：手机上最近还在往里存图的 App 文件夹。电脑上没有的会传上来，以后的新图也会。
                相机、截图、聊天软件存的默认不同步，要的话在下面打开。
              </p>
              <Button
                size="sm"
                variant="primary"
                loading={isPending}
                onClick={() => save({ albums: suggestedOff.map((a) => ({ path: a.path, sync: true })) })}
              >
                按建议同步
              </Button>
            </div>
          )}
          {on.length > 0 && <Group title="正在同步">{on.map((a) => row(a, true))}</Group>}
          {suggestedOff.length > 0 && <Group title="建议同步">{suggestedOff.map((a) => row(a, true))}</Group>}
          {photos.length > 0 && (
            <Group title="相机和截图" note="默认不同步">
              {photos.map((a) => row(a, true))}
            </Group>
          )}
          {others.length > 0 && (
            <div>
              <button
                type="button"
                onClick={() => setShowOthers((v) => !v)}
                className="flex items-center gap-1 text-[13px] font-medium text-fg-muted touch-hit hover:text-fg"
              >
                <ChevronDown className={cn('size-4 transition-transform', !showOthers && '-rotate-90')} />
                {on.length || suggestedOff.length || photos.length ? '其他相册' : '相册'}{' '}
                <span className="text-fg-subtle tabular">{others.length}</span>
              </button>
              {showOthers && <ul className="mt-1 divide-y divide-line">{others.map((a) => row(a, false))}</ul>}
            </div>
          )}
        </>
      )}

      <div className="space-y-2.5 border-t border-line pt-4">
        <SettingRow
          label="只在 Wi-Fi 下同步"
          hint="用流量时不传（连得上电脑的话）。"
          checked={info.wifiOnly}
          disabled={isPending}
          onChange={(wifiOnly) => save({ wifiOnly })}
        />
      </div>

      <p className="text-[12px] leading-relaxed text-fg-subtle">
        {info.target.rootPath ? '' : '电脑上还没有能放图的图库文件夹。'}
        App 开着时才同步：打开时同步一次，开着时有新图 10 秒后同步；关掉 App 后正在传的会传完，不在后台同步。
        只增不减：手机上删了图，电脑上不删；电脑上删掉的图不会再被同步回来。
        {inApp ? '' : `在电脑上改的，「${info.deviceName}」下次打开 Emaki 时生效。`}
      </p>

      <DirDialog
        key={editing?.path ?? 'none'}
        album={editing}
        info={info}
        busy={isPending}
        onSave={(dir, done) => editing && save({ albums: [{ path: editing.path, dir }] }, done)}
        onClose={() => setEditing(null)}
      />
    </div>
  );
}

function Group({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-[13px] font-medium text-fg-muted">
        {title}
        {note && <span className="ml-2 font-normal text-fg-subtle">{note}</span>}
      </h3>
      <ul className="mt-1 divide-y divide-line">{children}</ul>
    </section>
  );
}

/** 路径拆成前面（窄屏放不下时省略）和最后一层文件夹（总显示） */
const lastSep = (p: string) => Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
export const whereHead = (p: string) => p.slice(0, lastSep(p) + 1);
export const whereTail = (p: string) => p.slice(lastSep(p) + 1);

/** 新图放到电脑上的哪里：完整路径（D:\Pictures\下载图片\平板导入\下载）；放不了时写相对的 */
export function whereText(a: DeviceAlbum): string {
  if (a.place) return displayPath(a.place.rootPath, a.place.dir);
  return a.dir || '「上传到」本身';
}

function AlbumRow({
  album: a,
  showWhere,
  busy,
  onToggle,
  onEditDir,
}: {
  album: DeviceAlbum;
  /** 写新图放到哪（同步着的、建议的、相机和截图） */
  showWhere: boolean;
  busy: boolean;
  onToggle: (sync: boolean) => void;
  onEditDir: () => void;
}) {
  const where = whereText(a);
  return (
    <li className={cn('flex items-start gap-3 py-3', a.gone && 'opacity-60')}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm font-semibold tracking-tight" title={a.path}>
            {a.path}
          </span>
          {a.gone && <Badge className="shrink-0">手机上没有这个文件夹了</Badge>}
        </div>
        <div className="mt-0.5 text-[12.5px] text-fg-muted tabular">
          {albumCountsText(a)}
          {!a.sync && <span className="text-fg-subtle"> · {a.hint}</span>}
        </div>
        {showWhere && (
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] text-fg-muted">
            <FolderInput className="size-3.5 shrink-0" />
            <span className="shrink-0">放到</span>
            {/* 窄屏放不下时省略前面的，最后一层文件夹（tieba、手机导入）总在 */}
            <span className="flex min-w-0 font-mono text-[12px] text-fg" title={where}>
              <span className="truncate">{whereHead(where)}</span>
              <span className="shrink-0">{whereTail(where)}</span>
            </span>
            <span className="shrink-0 text-fg-subtle compact:hidden">（{a.dirNote}）</span>
            <button
              type="button"
              onClick={onEditDir}
              className="shrink-0 text-fg-subtle underline-offset-4 touch-hit hover:text-fg hover:underline"
            >
              改
            </button>
          </div>
        )}
      </div>
      <div className="shrink-0 pt-0.5">
        <Switch checked={a.sync} onCheckedChange={onToggle} disabled={busy} label={`同步「${a.path}」`} />
      </div>
    </li>
  );
}

function SettingRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-4">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{label}</div>
        <div className="text-[12px] text-fg-subtle">{hint}</div>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} label={label} />
    </div>
  );
}

function DirDialog({
  album,
  info,
  busy,
  onSave,
  onClose,
}: {
  album: DeviceAlbum | null;
  info: AlbumSyncInfo;
  busy: boolean;
  onSave: (dir: string | null, done: () => void) => void;
  onClose: () => void;
}) {
  // 跟着老图放在「上传到」外面的：改的时候从「上传到」本身开始填
  const [dir, setDir] = useState(album && album.place?.inTarget !== false ? album.dir : '');
  const cleaned = dir
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSave(cleaned, onClose);
  };
  return (
    <Dialog
      open={!!album}
      onOpenChange={(o) => !o && onClose()}
      title={`「${album?.path ?? ''}」的新图放到`}
      description="相对这台设备的「上传到」。只影响之后传上来的，已经传上来的不搬。"
      width={520}
    >
      <form onSubmit={submit}>
        {album?.place && !album.place.inTarget && (
          <p className="mb-3 text-[12.5px] leading-relaxed text-fg-muted">
            现在跟着老图放在 <span className="font-mono break-all text-fg">{whereText(album)}</span>（「上传到」外面）。
          </p>
        )}
        <Input
          value={dir}
          maxLength={400}
          placeholder="例如 下载；留空就是「上传到」本身"
          onChange={(e) => setDir(e.target.value)}
          autoComplete="off"
        />
        {info.target.rootPath && (
          <p className="mt-3 flex items-start gap-1.5 text-[12.5px] leading-relaxed text-fg-muted">
            <FolderInput className="mt-0.5 size-3.5 shrink-0" />
            <span className="font-mono break-all text-fg">{displayPath(info.target.rootPath, info.target.dir, cleaned)}</span>
          </p>
        )}
        <DialogFooter>
          {album?.dirReason === 'manual' && (
            <Button type="button" variant="ghost" className="mr-auto" disabled={busy} onClick={() => onSave(null, onClose)}>
              恢复自动
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            保存
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
