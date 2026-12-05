import { LanEntry } from './access/lan.ts';
import { buildApp } from './app.ts';
import { killAgentTreesSync } from './assistant/rpc.ts';
import { config } from './config.ts';
import { EventBus } from './core/events.ts';
import type { Settings } from '@emaki/shared';
import type { SqliteDataSource } from './datasource/sqlite/SqliteDataSource.ts';
import { InternalPlugins } from './services/plugins/internal.ts';
import { PluginRuntime } from './services/plugins/runtime/host.ts';
import { KeepAwake } from './services/system/keepAwake.ts';
import { onExitRequest, setStartedByLauncher } from './services/system/lifecycle.ts';
import { connectLauncher, listenWhenFree } from './system/launcher.ts';
import path from 'node:path';

/** 演示模式也跑真实引擎（docs/core-architecture.md 第 8 节）：换成演示数据和假部件，数据库在 data/demo（每次启动重建） */
async function openEngine(bus: EventBus): Promise<SqliteDataSource> {
  if (config.dataSource === 'demo') {
    const started = performance.now();
    const { openDemoEngine } = await import('./demo/engine.ts');
    const { ds } = await openDemoEngine(bus, { dir: config.libraryDir });
    console.log(`演示数据已就绪：${config.libraryDir}（${Math.round(performance.now() - started)} ms）`);
    return ds;
  }
  const { SqliteDataSource } = await import('./datasource/sqlite/SqliteDataSource.ts');
  return SqliteDataSource.open(bus, config.libraryDir);
}

// 由 scripts/start.mjs 启动时接上它（system/launcher.ts）；npm run dev、直接起后端时是 null。
// 应用窗口在启动途中就关了：库还没开好，没有要收尾的，直接退出
const launcher = connectLauncher();
// 设置 →「开机启动」里的「重启」：启动器起的才能重启（以 RESTART_CODE 退出，它再拉起来）
setStartedByLauncher(launcher !== null);
let quit = (): void => process.exit(0);
launcher?.onShutdown(() => quit());

const bus = new EventBus();
const ds = await openEngine(bus);
const app = await buildApp(ds, bus);
// 局域网入口（手机访问，docs/mobile.md 第 2 节）：默认关，设置里打开后立即生效；本机入口关掉时一起关
const lan = new LanEntry(ds, bus, { log: (m) => app.log.info(m) });
app.addHook('onClose', () => lan.close());
// 页面开着的事件连接（SSE）不会自己结束，app.close() 会一直等它，后面的数据库就关不成：停止接新连接之前先全部断开
app.addHook('preClose', async () => app.server.closeAllConnections());
// 插件的服务端逻辑的子进程（listen 以后才起）
const plugins = new PluginRuntime(ds, { log: (m) => app.log.info(m) });
// 改内部的插件（docs/plugins.md 第 7 节）：在这个进程里加载，给登记过名字的内部点打补丁。
// 连着几次启动没跑稳（崩了、被强杀）就不加载、自动停用（第 8 节）：记在图库的数据目录里，演示数据不记
const internals = new InternalPlugins(ds, {
  log: (m) => app.log.info(m),
  ...(config.dataSource === 'sqlite' && { bootFile: path.join(ds.ctx.dataDir, 'plugins', 'internal-boot.json') }),
});
// 后台任务运行时不让电脑休眠（设置 → 识别里可关）；演示数据不需要
const awake =
  config.dataSource === 'sqlite'
    ? new KeepAwake(bus, { enabled: async () => (await ds.registry.query<Settings>('settings.get', {}, { actor: 'system:keepAwake' })).tagger.keepAwake, log: (m) => app.log.info(m) })
    : null;

/**
 * 优雅退出：关掉 HTTP 再关数据库（WAL 落盘）。信号、启动器的通知、npm run dev 重启时的消息走的都是这一段。
 * hurry：约 5 秒后就会被强杀的两种情况，先同步结束 agent 跑的脚本——
 * 关黑色窗口（Windows 发 SIGHUP，后端比 start.mjs 先收到）、应用窗口关掉后启动器要求退出。
 */
let exiting = false;
/** code：设置里点「重启」时是 RESTART_CODE，启动器看到它再拉起来（services/system/lifecycle.ts） */
async function shutdown(hurry: boolean, code = 0): Promise<void> {
  if (exiting) return;
  exiting = true;
  if (hurry) killAgentTreesSync();
  // 正常退出：先擦掉改内部的插件的启动记录（同步的，免得后面没做完就被强杀、下次当成崩了）
  internals.close();
  awake?.close();
  await app.close();
  await plugins.close();
  await ds.close();
  process.exit(code);
}

try {
  if (launcher) {
    // 启动器的启动页还占着这个端口：请它让出来；刚让出来的那一瞬可能还占不上，重试一小会儿
    await launcher.releasePort();
    await listenWhenFree(() => app.listen({ host: config.host, port: config.port }));
  } else await app.listen({ host: config.host, port: config.port });
  app.log.info(`Emaki 后端已启动：http://${config.host}:${config.port}（数据源：${config.dataSource}）`);
  const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGTERM'];
  for (const sig of signals) process.once(sig, () => void shutdown(sig === 'SIGHUP'));
  quit = () => void shutdown(true);
  // Windows 上没有信号：npm run dev 的 dev-watch.mjs 改了代码要重启时发这条消息，让后端正常退出（不然只能强杀）。
  // 由启动器起的后端已经由 launcher.onShutdown 接着，这里再收到一次也只收尾一次
  if (!launcher)
    process.on('message', (m) => {
      if ((m as { type?: string } | null)?.type === 'emaki:shutdown') void shutdown(false);
    });
  // 设置 →「开机启动」里的重启、退出
  onExitRequest((code) => void shutdown(false, code));
  // 打不开（端口被占用等）不影响本机入口，原因记在「手机访问」的状态里。
  // 不等它：建 https 应用加 mDNS 广播要 130–160 ms，正好压在首页第一批请求上；它自己排队、出错不抛，关的时候也会等它
  void lan.start();
  // 改内部的插件先加载（补丁加上以后派生的数强刷新、网页重新取）；它改的点变了就不加载、自动停用。安全模式下不加载
  void internals.start();
  // 插件的服务端逻辑（docs/plugins.md 第 6 节）：每个插件一个子进程，插件变了自己起停；安全模式下不起
  plugins.start();
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
