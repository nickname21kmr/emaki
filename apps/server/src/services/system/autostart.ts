/**
 * 开机启动（设置 →「开机启动」，用户 2026-11-29）：登录 Windows 后在后台启动 Emaki——手机、平板随时连得上，
 * 也不会因为随手关掉一个黑色窗口就停了。
 *
 * 登记在「启动」文件夹里的快捷方式 Emaki.lnk（不写注册表的 Run）：
 * - 它指向 node scripts/start.mjs --background：start.mjs 在后台再起一份没有窗口的自己，马上退出（scripts/start.mjs）；
 *   快捷方式设成最小化运行，登录时那一下只在任务栏上闪一下（Run 里登记的控制台程序会弹出黑色窗口）。
 * - 资源管理器里看得到、删得掉；任务管理器「启动应用」里的禁用记在 StartupApproved\StartupFolder，这里读出来如实显示，
 *   在这里重新打开时一起解除禁用。
 * - 跟着这次的启动方式：npm run dev 起的（dev-watch.mjs 设 EMAKI_LAUNCHER=dev）登记 --background --dev，开机后照样跑 npm run dev。
 * 快捷方式走 PowerShell 读写：Add-Type 编译 ShellLink.cs（IShellLinkW，全程 Unicode）；不用 WScript.Shell 的 CreateShortcut，
 * 它按系统的 ANSI 代码页转路径和参数，装不下的字保存时报错或者悄悄变成「?」（英文系统的 CI 上撞到过）。输出设成 UTF-8。只做 Windows。
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AutostartStatus, LaunchInfo } from '@emaki/shared';
import { config } from '../../config.ts';
import { BadRequestError } from '../../http/errors.ts';
import { psErrorLine } from '../../system/pickFolder.ts';
import { launchInfo } from './lifecycle.ts';

export const SHORTCUT_NAME = 'Emaki.lnk';

export interface Shortcut {
  target: string;
  args: string;
  cwd: string;
}

/** PowerShell 报回来的快捷方式现状 */
export interface Found {
  path: string;
  exists: boolean;
  target?: string;
  args?: string;
  /** 任务管理器里禁用了 */
  disabled: boolean;
}

export interface AutostartOptions {
  platform?: NodeJS.Platform;
  demo?: boolean;
  node?: string;
  root?: string;
  /** 这次是怎么启动的（测试注入；平时看环境变量） */
  launch?: LaunchInfo;
  /** 测试注入：跑一段 PowerShell，返回它的输出 */
  ps?: (script: string) => Promise<string>;
  /** 测试用：换掉「启动」文件夹和快捷方式的名字（任务管理器的禁用记录按名字找，换了名字就碰不到真的那条） */
  where?: Where;
}

export interface Where {
  dir?: string;
  name?: string;
}

/** 开机时要跑的命令：这里的 node、这里的 start.mjs；开发模式加 --dev */
export function expectedShortcut(o: { node: string; root: string; dev: boolean }): Shortcut {
  return { target: o.node, args: `"${path.win32.join(o.root, 'scripts', 'start.mjs')}" --background${o.dev ? ' --dev' : ''}`, cwd: o.root };
}

const samePath = (a: string, b: string) => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

/** 现状 → 开关：指向这里（同一个 node、同样的参数）才算开着；指向别处的报出它的命令行 */
export function judge(found: Found, want: Shortcut): Pick<AutostartStatus, 'enabled' | 'disabledInTaskManager' | 'other'> {
  if (!found.exists) return { enabled: false, disabledInTaskManager: false, other: null };
  const target = found.target ?? '';
  const args = (found.args ?? '').trim();
  if (!samePath(target, want.target) || args !== want.args)
    return { enabled: false, disabledInTaskManager: false, other: `${target.includes(' ') ? `"${target}"` : target} ${args}`.trim() };
  return { enabled: !found.disabled, disabledInTaskManager: found.disabled, other: null };
}

type Action = { action: 'status' } | { action: 'enable'; shortcut: Shortcut; icon: string } | { action: 'disable' };

/** 一段 PowerShell：先按 action 改，再报现状（JSON） */
export function shortcutScript(a: Action, where: Where = {}): string {
  const cfg = JSON.stringify({
    cs: fileURLToPath(new URL('./ShellLink.cs', import.meta.url)),
    name: where.name ?? SHORTCUT_NAME,
    dir: where.dir ?? null,
    action: a.action,
    ...(a.action === 'enable' && {
      target: a.shortcut.target,
      args: a.shortcut.args,
      cwd: a.shortcut.cwd,
      icon: a.icon,
      description: 'Emaki 絵巻：登录后在后台启动（在 Emaki 的 设置 → 开机启动 里关）',
    }),
  });
  return [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    // 单引号字符串里只有 ' 要写两遍
    `$c = ConvertFrom-Json '${cfg.replace(/'/g, "''")}'`,
    "$dir = if ($c.dir) { $c.dir } else { [Environment]::GetFolderPath('Startup') }",
    '$path = Join-Path $dir $c.name',
    "$approved = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder'",
    'Add-Type -LiteralPath $c.cs',
    "if ($c.action -eq 'enable') {",
    // 7：最小化运行
    '  [EmakiShellLink]::Save($path, $c.target, $c.args, $c.cwd, $c.icon, $c.description, 7)',
    // 任务管理器里禁用过：在这里重新打开就是要它启动
    '  Remove-ItemProperty -LiteralPath $approved -Name $c.name -ErrorAction SilentlyContinue',
    "} elseif ($c.action -eq 'disable') {",
    '  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }',
    '  Remove-ItemProperty -LiteralPath $approved -Name $c.name -ErrorAction SilentlyContinue',
    '}',
    '$r = @{ path = $path; exists = [bool](Test-Path -LiteralPath $path); disabled = $false }',
    'if ($r.exists) { $l = [EmakiShellLink]::Read($path); $r.target = $l[0]; $r.args = $l[1] }',
    // 第一个字节的最低位是 1：禁用了（02 开着，03 禁用）
    '$v = (Get-ItemProperty -LiteralPath $approved -Name $c.name -ErrorAction SilentlyContinue).($c.name)',
    'if ($v -and $v.Length -gt 0) { $r.disabled = (($v[0] -band 1) -eq 1) }',
    '[Console]::Out.Write(($r | ConvertTo-Json -Compress))',
  ].join('\n');
}

async function runPowerShell(script: string): Promise<string> {
  // -EncodedCommand 要 UTF-16LE 的 Base64：中文和引号都不用转义
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
    });
    return stdout;
  } catch (err) {
    const e = err as { code?: unknown; stderr?: string };
    const detail = psErrorLine(e.stderr ?? '') || (e.code === 'ENOENT' ? '找不到 powershell.exe' : '');
    throw new Error(`读写「启动」文件夹里的快捷方式失败${detail ? `：${detail}` : ''}`, { cause: err });
  }
}

function setup(o: AutostartOptions) {
  const launch = o.launch ?? launchInfo();
  const root = o.root ?? config.repoRoot;
  const want = expectedShortcut({ node: o.node ?? process.execPath, root, dev: launch.dev });
  const base = { mode: launch.dev ? ('dev' as const) : ('start' as const), launch, enabled: false, disabledInTaskManager: false, other: null, shortcut: null };
  const platform = o.platform ?? process.platform;
  const reason = platform !== 'win32' ? '目前只支持 Windows' : (o.demo ?? config.dataSource === 'demo') ? '演示数据不设开机启动' : null;
  return { root, want, base, reason, ps: o.ps ?? runPowerShell, where: o.where ?? {} };
}

async function apply(a: Action, o: AutostartOptions): Promise<AutostartStatus> {
  const { want, base, reason, ps, where } = setup(o);
  if (reason) {
    if (a.action !== 'status') throw new BadRequestError(`没法设开机启动：${reason}`);
    return { ...base, supported: false, reason };
  }
  const found = JSON.parse(await ps(shortcutScript(a, where))) as Found;
  return { ...base, supported: true, reason: null, shortcut: found.path, ...judge(found, want) };
}

export const autostartStatus = (o: AutostartOptions = {}) => apply({ action: 'status' }, o);

export function setAutostart(enabled: boolean, o: AutostartOptions = {}): Promise<AutostartStatus> {
  if (!enabled) return apply({ action: 'disable' }, o);
  const { want, root } = setup(o);
  return apply({ action: 'enable', shortcut: want, icon: path.win32.join(root, 'scripts', 'emaki.ico') }, o);
}
