import { SCOPES, type AlbumSyncInfo, type DeviceAlbum, type Me, type Scope } from '@emaki/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { qk } from '@/lib/queries';
import { albumCountsText, AlbumSyncPanel, lastResultText, syncStatusText, whereHead, whereTail, whereText } from './AlbumSync';

const g = globalThis as { EmakiApp?: unknown };
afterEach(() => {
  delete g.EmakiApp;
});

const NOW = Date.parse('2026-11-20T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

const album = (over: Partial<DeviceAlbum> = {}): DeviceAlbum => ({
  path: 'Download',
  name: 'Download',
  count: 8725,
  bytes: 13499 * 1048576,
  latestAt: null,
  gone: false,
  inventory: {
    total: 8725,
    have: 8571,
    inTarget: 8556,
    deleted: 2,
    new: 152,
    newBytes: 194 * 1048576,
    folder: '下载',
    folderRoot: null,
    folderCount: 8556,
    at: ago(5),
  },
  sync: false,
  category: 'normal',
  dir: '下载',
  place: { rootId: '2', rootPath: 'D:/Pictures', dir: '下载图片/平板导入/下载', inTarget: true },
  dirReason: 'history',
  dirFixed: false,
  dirNote: '以前的 8556 张都在这里',
  suggested: true,
  hint: '2 天前还有新图',
  pending: null,
  rejected: null,
  syncedAt: null,
  ...over,
});

const info = (over: Partial<AlbumSyncInfo> = {}): AlbumSyncInfo => ({
  deviceId: 'pad',
  deviceName: '小米平板',
  target: { deviceId: 'pad', rootId: '2', rootPath: 'D:/Pictures', dir: '下载图片/平板导入', isDefault: false },
  wifiOnly: true,
  chargingOnly: false,
  state: {
    running: null,
    done: null,
    total: null,
    error: null,
    summary: null,
    summaryAt: null,
    reportedAt: null,
    inventoriedAt: null,
    inventoryRequestedAt: null,
    syncedAt: null,
  },
  albums: [],
  ...over,
});

function html(data: AlbumSyncInfo, deviceId?: string) {
  const client = new QueryClient();
  const me: Me = deviceId
    ? { kind: 'local', scopes: Object.keys(SCOPES) as Scope[] }
    : { kind: 'device', deviceId: 'pad', name: '小米平板', scopes: ['read', 'upload'] };
  client.setQueryData(qk.me, me);
  client.setQueryData(qk.albumSync(deviceId), data);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AlbumSyncPanel deviceId={deviceId} />
    </QueryClientProvider>,
  );
}

describe('同步相册的说法（docs/mobile.md 5.5）', () => {
  it('状态：盘点、同步的进度；没盘点过；盘点过没同步；同步着的', () => {
    const s = info().state;
    expect(syncStatusText(info({ state: { ...s, running: 'inventory', done: 3000, total: 12363 } }), NOW)).toBe(
      '正在盘点相册：3,000 / 12,363',
    );
    expect(syncStatusText(info({ state: { ...s, running: 'sync' } }), NOW)).toBe('正在同步…');
    expect(syncStatusText(info(), NOW)).toBe('还没盘点过');
    expect(syncStatusText(info({ state: { ...s, inventoriedAt: ago(5) }, albums: [album()] }), NOW)).toBe(
      '5分钟前盘点过，还没有同步的相册',
    );
    // 上次同步和最近的结果分开写：没有新图的同步不会盖掉「同步了 12 张」
    const synced = info({
      state: { ...s, syncedAt: ago(3), summary: '同步了 12 张', summaryAt: ago(60) },
      albums: [album({ sync: true })],
    });
    expect(syncStatusText(synced, NOW)).toBe('同步 1 个相册 · 上次 3分钟前');
    expect(lastResultText(synced.state, NOW)).toBe('最近：同步了 12 张（1小时前）');
    expect(lastResultText({ summary: null, summaryAt: null }, NOW)).toBeNull();
  });

  it('相册的张数：盘点结果；都在电脑上；一张都没有；没盘点过；同步过的写还有几张没传', () => {
    expect(albumCountsText(album())).toBe('8,725 张 · 13.2 GB · 电脑上已有 8,571 张 · 没有的 152 张（194 MB） · 删过的 2 张不再传');
    const inv = album().inventory!;
    expect(albumCountsText(album({ count: 3, bytes: 300, inventory: { ...inv, have: 3, new: 0, deleted: 0 } }))).toBe(
      '3 张 · 300 B · 都在电脑上',
    );
    expect(albumCountsText(album({ count: 2, bytes: 300, inventory: { ...inv, have: 0, new: 2, deleted: 0 } }))).toBe(
      '2 张 · 300 B · 电脑上一张都没有',
    );
    expect(albumCountsText(album({ count: 1, bytes: 1, inventory: null }))).toBe('1 张 · 1 B · 没盘点过');
    expect(albumCountsText(album({ count: 1, bytes: 1, sync: true, syncedAt: ago(1), pending: 0 }))).toBe('1 张 · 1 B · 都传上来了');
    expect(albumCountsText(album({ count: 21, bytes: 1, sync: true, syncedAt: ago(1), pending: 0, rejected: 13 }))).toBe(
      '21 张 · 1 B · 13 张电脑读不了（格式不支持），不传',
    );
  });
});

describe('同步相册面板', () => {
  it('电脑上：建议的相册和「按建议同步」、放到哪和为什么；相机和截图单独一组；其余的收起来；让手机重新盘点', () => {
    const out = html(
      info({
        state: { ...info().state, inventoriedAt: ago(5) },
        albums: [
          album(),
          album({
            path: 'DCIM/Screenshots',
            name: 'Screenshots',
            category: 'screenshot',
            suggested: false,
            hint: '截图、录屏',
            dir: '拍摄/截图',
            place: { rootId: '3', rootPath: 'E:/Photos', dir: '拍摄/截图', inTarget: false },
            dirNote: '以前的 3164 张都在这里',
          }),
          album({ path: 'Pictures/QQ', name: 'QQ', category: 'chat', suggested: false, hint: '聊天软件存的图' }),
        ],
      }),
      'pad',
    );
    expect(out).toContain('按建议同步');
    expect(out).toContain('建议同步这 1 个相册');
    expect(out).toContain('以前的 8556 张都在这里');
    expect(out).toContain('2 天前还有新图');
    // 相机和截图：看得到、写放到哪（跟着老图在别的图库文件夹）、默认不同步
    expect(out).toContain('相机和截图');
    expect(out).toContain('默认不同步');
    expect(out).toContain('DCIM/Screenshots');
    expect(out).toContain('E:\\Photos\\拍摄\\截图');
    // 聊天软件的收起来
    expect(out).toContain('其他相册');
    expect(out).not.toContain('Pictures/QQ');
    expect(out).not.toContain('盘点相册');
    expect(out).toContain('让手机重新盘点');
    // 每个相册写电脑上的完整路径；不再有「只在充电时」
    expect(out).toContain('D:\\Pictures\\下载图片\\平板导入\\下载');
    expect(out).toContain('App 开着时才同步');
    expect(out).toContain('在电脑上改的，「小米平板」下次打开 Emaki 时生效');
    expect(out).not.toContain('只在充电时');
  });

  it('报了相册但还没盘点过：不出「按建议同步」，先盘点', () => {
    const out = html(info({ albums: [album({ inventory: null })] }), 'pad');
    expect(out).toContain('还没盘点过：盘点后才知道哪些图电脑上已经有了');
    expect(out).not.toContain('按建议同步');
    expect(out).toContain('让手机盘点');
  });

  it('新图放到哪：完整路径；放不了时写相对「上传到」的；窄屏时最后一层文件夹总在', () => {
    expect(whereText(album())).toBe('D:\\Pictures\\下载图片\\平板导入\\下载');
    expect([whereHead('D:\\Pictures\\手机导入'), whereTail('D:\\Pictures\\手机导入')]).toEqual(['D:\\Pictures\\', '手机导入']);
    expect([whereHead('/tmp/lib/收件箱/手机/K80/tieba'), whereTail('/tmp/lib/收件箱/手机/K80/tieba')]).toEqual([
      '/tmp/lib/收件箱/手机/K80/',
      'tieba',
    ]);
    expect([whereHead('下载'), whereTail('下载')]).toEqual(['', '下载']);
    expect(whereText(album({ place: null }))).toBe('下载');
    expect(whereText(album({ place: null, dir: '' }))).toBe('「上传到」本身');
  });

  it('电脑上还没盘点过：「让手机盘点」，请求了写已请求；App 里有「盘点相册」', () => {
    const fresh = html(info(), 'pad');
    expect(fresh).toContain('「小米平板」还没盘点过相册');
    expect(fresh).toContain('让手机盘点');
    const asked = html(info({ state: { ...info().state, inventoryRequestedAt: ago(1) } }), 'pad');
    expect(asked).toContain('已请求：「小米平板」上打开 Emaki 时开始盘点');
    g.EmakiApp = { unpaired: () => {}, pickImages: () => {}, syncAlbums: () => {} };
    const inApp = html(info());
    expect(inApp).toContain('盘点相册');
    expect(inApp).toContain('只问，不上传');
    // 盘点中：说要多久，不再重复「还没盘点过」
    const busy = html(info({ state: { ...info().state, running: 'inventory', done: 10, total: 100 } }));
    expect(busy).toContain('正在盘点相册：10 / 100');
    expect(busy).toContain('进度在通知栏');
  });

  it('同步着了：不再出「按建议同步」；App 里有「现在同步」', () => {
    g.EmakiApp = { unpaired: () => {}, pickImages: () => {}, syncAlbums: () => {} };
    const out = html(info({ albums: [album({ sync: true, dirFixed: true }), album({ path: 'Pictures/bili', name: 'bili' })] }));
    expect(out).not.toContain('按建议同步');
    expect(out).toContain('现在同步');
    expect(out).toContain('盘点相册');
  });
});
