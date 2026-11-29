// 一键启动（T23）：检查 Node → 按需安装依赖 → 按需构建前端 → 启动后端（同时托管前端）→ 就绪后打开浏览器。
// 已在运行时只打开浏览器。只用 Node 内置模块，不需要 tsx。
// 用法：node scripts/start.mjs [--rebuild] [--demo] [--no-open] [--app] [--background [--dev]]；Windows 上双击仓库根目录的 start.bat。
// --app：用 Edge / Chrome 的应用窗口打开（像桌面程序，没有地址栏），关掉这个窗口后端也跟着退出。桌面快捷方式用的就是它。
// --background：开机启动用（设置 →「开机启动」在「启动」文件夹里放的快捷方式就是它，apps/server/src/services/system/autostart.ts）。
//   不开浏览器、不留窗口：马上在后台再起一份没有控制台窗口的自己，这一份随即退出；后台那份照常准备、启动后端，
//   输出写到数据目录的 logs/emaki.log。后端跑过 1 分钟以后崩了，3 秒后再拉起来；在设置里点「退出」就跟着退出。
//   --dev：后台跑 npm run dev（开发时用，前端在 5173，和手动跑的一样），不另外准备依赖和前端。
// 后端以 RESTART_CODE 退出（设置里点了「重启」）时重新准备依赖、前端，再拉起来（窗口、后台都一样）。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = new Set(process.argv.slice(2));
/** 和 apps/server/src/services/system/lifecycle.ts 的同名常量一样 */
const RESTART_CODE = 75;

// 和后端一样读仓库根目录的 .env（已有的环境变量优先）
try {
  process.loadEnvFile(path.join(root, '.env'));
} catch {}

// ---------------------------------------------------------------- 开机启动：先把自己放到后台
// detached：Windows 上是没有控制台的进程（不会弹窗口，也不随这个窗口关掉），别的系统上是新的会话。
// 后台那份起的子进程都用管道接输出、windowsHide：它们拿到的是没有窗口的控制台，再往下起的进程（识别、插件、npm）跟着它，也不弹窗口
const background = args.has('--background');
// 后台那份的记号只给它自己看，马上删掉：不传给后端和后端起的进程（AI 助手的 agent 在里面再跑 start.mjs 也是新的一轮）
const hidden = background && process.env.EMAKI_START_HIDDEN === '1';
delete process.env.EMAKI_START_HIDDEN;
if (background && !hidden) {
  spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2)], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, EMAKI_START_HIDDEN: '1' },
  }).unref();
  process.exit(0);
}

// 后台跑时的日志：数据目录的 logs/emaki.log（和后端一样按仓库根目录解析 EMAKI_DATA_DIR），启动时超过 10 MB 就换成 emaki.1.log
const logFile = hidden ? path.join(path.resolve(root, process.env.EMAKI_DATA_DIR ?? 'data'), 'logs', 'emaki.log') : null;
let out = null;
if (logFile) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  try {
    if (statSync(logFile).size > 10 * 1024 * 1024) renameSync(logFile, logFile.replace(/\.log$/, '.1.log'));
  } catch {}
  out = createWriteStream(logFile, { flags: 'a' });
}
const log = (msg) => {
  if (logFile) appendFileSync(logFile, `[Emaki] ${new Date().toISOString()} ${msg}\n`);
  else console.log(`[Emaki] ${msg}`);
};

// ---------------------------------------------------------------- Node 版本
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  log(`需要 Node.js 22 或更新的版本（推荐 24 LTS），当前是 ${process.versions.node}。请到 https://nodejs.org/ 安装后再运行。`);
  process.exit(1);
}

const port = Number(process.env.EMAKI_PORT ?? 5174);
const url = `http://127.0.0.1:${port}`;

/** 后台跑时：子进程的输出接到日志里，不要窗口 */
function spawnQuiet(cmd, cmdArgs, opts) {
  if (!out) return spawn(cmd, cmdArgs, { ...opts, stdio: 'inherit' });
  const child = spawn(cmd, cmdArgs, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  return child;
}

/** npm 在 Windows 上是 npm.cmd，spawn 必须 shell: true */
function run(cmd, cmdArgs, env = process.env) {
  return new Promise((resolve) => {
    const child = spawnQuiet(cmd, cmdArgs, { cwd: root, shell: true, env });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

/** 应用窗口用的浏览器：Edge 优先（Windows 自带），其次 Chrome */
function findAppBrowser() {
  if (process.platform !== 'win32') return null;
  const dirs = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const rel of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
    for (const d of dirs) {
      const p = path.join(d, rel);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/**
 * 应用窗口：单独的浏览器配置目录（data/app-window），这样启动的就是一个独立的浏览器进程，
 * 窗口关掉进程就结束，返回的 promise 随之完成。找不到 Edge / Chrome 时返回 null，调用方改用普通浏览器。
 */
function openAppWindow() {
  const browser = findAppBrowser();
  if (!browser) return null;
  const child = spawn(
    browser,
    [
      `--app=${url}`,
      `--user-data-dir=${path.join(root, 'data', 'app-window')}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode',
      '--window-size=1440,920',
    ],
    { stdio: 'ignore' },
  );
  return new Promise((resolve) => {
    child.on('exit', resolve);
    child.on('error', resolve);
  });
}

function openBrowser() {
  if (args.has('--no-open') || hidden) return;
  if (args.has('--app')) {
    const closed = openAppWindow();
    if (closed) return closed;
  }
  // 不用 `start "" url`：网址里有 & 时会被 cmd 截断。explorer 的退出码是 1，忽略
  const [cmd, a] =
    process.platform === 'win32' ? ['explorer.exe', [url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, a, { detached: true, stdio: 'ignore' }).unref();
}

async function healthy() {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 已在运行
if (await healthy()) {
  log(`Emaki 已经在运行：${url}`);
  openBrowser();
  process.exit(0);
}

// ---------------------------------------------------------------- 后台跑 npm run dev（开发时的开机启动）
if (hidden && args.has('--dev')) {
  log('在后台运行 npm run dev');
  // 一路传到后端（dev-watch.mjs 再加 EMAKI_LAUNCHER=dev）：设置里知道这次在后台、日志在哪
  const code = await run('npm', ['run', 'dev'], { ...process.env, EMAKI_BACKGROUND: '1', EMAKI_LOG_FILE: logFile });
  log(`npm run dev 退出了（${code}）`);
  process.exit(code);
}

// 免安装版（scripts/pack-portable.mjs 打的包）：依赖和前端都已经装好、构建好，也没有 npm
const portable = existsSync(path.join(root, 'portable.json'));

/** 目录（或文件）里最新的修改时间 */
function newest(p) {
  if (!existsSync(p)) return 0;
  const st = statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = 0;
  for (const e of readdirSync(p, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    max = Math.max(max, newest(path.join(p, e.name)));
  }
  return max;
}

/** 依赖、前端构建：按需做；失败返回 false（原因已经写出来了） */
async function prepare(rebuild) {
  // ---------------------------------------------------------------- 依赖
  const lockHash = createHash('sha256').update(readFileSync(path.join(root, 'package-lock.json'))).digest('hex');
  const hashFile = path.join(root, 'node_modules/.emaki-install-hash');
  if (!portable && (!existsSync(hashFile) || readFileSync(hashFile, 'utf8').trim() !== lockHash)) {
    log('正在安装依赖（第一次会比较久）…');
    const code = await run('npm', ['install']);
    if (code !== 0) {
      log('依赖安装失败。国内网络可以先运行：npm config set registry https://registry.npmmirror.com');
      return false;
    }
    writeFileSync(hashFile, lockHash);
  }

  // ---------------------------------------------------------------- 前端构建
  const built = path.join(root, 'apps/web/dist/index.html');
  const sources = ['apps/web/src', 'apps/web/index.html', 'apps/web/vite.config.ts', 'apps/web/public', 'packages/shared/src'];
  const srcTime = Math.max(...sources.map((p) => newest(path.join(root, p))));
  if (!portable && (rebuild || !existsSync(built) || statSync(built).mtimeMs < srcTime)) {
    log('正在构建前端…');
    const code = await run('npm', ['run', 'build']);
    if (code !== 0) {
      log('前端构建失败，上面是错误信息。');
      return false;
    }
  }
  return true;
}

if (!(await prepare(args.has('--rebuild')))) process.exit(1);

// ---------------------------------------------------------------- 端口被别的程序占用
const occupied = await fetch(url, { signal: AbortSignal.timeout(800) }).then(
  () => true,
  (e) => e?.cause?.code !== 'ECONNREFUSED',
);
if (occupied) {
  log(`端口 ${port} 被别的程序占用了。可以在仓库根目录的 .env 里写一行 EMAKI_PORT=5184 换一个端口。`);
  process.exit(1);
}

// ---------------------------------------------------------------- 启动后端
// 直接用当前的 node 加 tsx loader 启动，不走 npm：
// - 免安装版里没有 npm；
// - loader 要出现在 execArgv 里，识别子进程（services/tagger/client.ts）才能继承它跑 .ts
let server = null;
function startServer() {
  server = spawnQuiet(process.execPath, ['--import', 'tsx', path.join('apps', 'server', 'src', 'index.ts')], {
    cwd: root,
    env: {
      ...process.env,
      EMAKI_DATA_SOURCE: args.has('--demo') || args.has('--mock') ? 'demo' : (process.env.EMAKI_DATA_SOURCE ?? 'sqlite'),
      // sharp 和文件读写共用 libuv 线程池（见 T04）
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? '8',
      // 后端据此知道重启、退出找谁、在不在后台、日志在哪（services/system/lifecycle.ts）；不在后台时去掉从外面带进来的
      EMAKI_LAUNCHER: 'start',
      EMAKI_BACKGROUND: hidden ? '1' : undefined,
      EMAKI_LOG_FILE: logFile ?? undefined,
    },
  });
  const me = server;
  return new Promise((resolve) => {
    me.on('exit', (code) => resolve(code ?? 1));
    me.on('error', () => resolve(1));
  });
}

// 应用窗口关掉后是我们主动结束的后端：正常退出（start.bat 遇到非 0 会停下来等按键）
let closing = false;
// Windows 上连整棵进程树一起结束：AI 助手拉起的 agent 和它跑的命令是后端的子进程，只结束后端会留下孤儿进程
const stopServer = (sig) => {
  if (!server) return;
  if (process.platform === 'win32' && server.pid && server.exitCode === null) {
    spawnSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(server.pid)], { stdio: 'ignore', timeout: 5000 });
  } else server.kill(sig);
};
// SIGHUP：直接关掉这个黑色窗口
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    closing = true;
    stopServer(sig);
  });
}

/** 等后端就绪（每 300ms 探测一次，最长 60 秒）；第一次就绪时打开浏览器 */
async function whenReady(first) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await healthy()) {
      const closed = first ? openBrowser() : undefined;
      if (closed) {
        log(`Emaki 已启动：${url}（关掉 Emaki 窗口即退出）`);
        // 应用窗口关了：后端一起退出（识别等任务下次启动会接着做）
        void closed.then(() => {
          log('Emaki 窗口已关闭，正在退出…');
          closing = true;
          stopServer();
        });
      } else if (hidden) {
        log(`Emaki 已在后台启动：${url}（在 设置 → 开机启动 里可以重启、退出）`);
      } else {
        log(`Emaki 已启动：${url}（关闭这个窗口即退出）`);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  log('后端 60 秒内没有就绪，请查看上面的日志。');
}

for (let first = true; ; first = false) {
  const started = Date.now();
  const exited = startServer();
  void whenReady(first);
  const code = await exited;
  if (closing || code === 0) process.exit(0);
  if (code === RESTART_CODE) {
    log('正在重启 Emaki…');
    if (!(await prepare(false))) process.exit(1);
    continue;
  }
  // 后台没有人看着：跑稳过的崩了就再拉起来；一启动就崩的（库打不开、端口被占）不重试，免得一直循环
  if (hidden && Date.now() - started >= 60_000) {
    log(`后端退出了（${code}），3 秒后重新启动`);
    await new Promise((r) => setTimeout(r, 3000));
    continue;
  }
  if (hidden) log(`后端退出了（${code}），没有再启动。请查看上面的日志。`);
  process.exit(code);
}
