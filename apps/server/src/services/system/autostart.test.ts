import { mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LaunchInfo } from '@emaki/shared';
import { describe, expect, it } from 'vitest';
import { autostartStatus, expectedShortcut, judge, setAutostart, shortcutScript, type Found } from './autostart.ts';

const ROOT = 'D:\\Apps\\Emaki 絵巻';
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const want = expectedShortcut({ node: NODE, root: ROOT, dev: false });
const launch = (o: Partial<LaunchInfo> = {}): LaunchInfo => ({ background: false, dev: false, canRestart: true, logFile: null, ...o });
const found = (o: Partial<Found> = {}): Found => ({ path: 'X:\\Startup\\Emaki.lnk', exists: true, target: NODE, args: want.args, disabled: false, ...o });

describe('开机启动：登记什么', () => {
  it('这里的 node 跑这里的 start.mjs --background（路径带引号）；开发模式加 --dev', () => {
    expect(want).toEqual({ target: NODE, args: '"D:\\Apps\\Emaki 絵巻\\scripts\\start.mjs" --background', cwd: ROOT });
    expect(expectedShortcut({ node: NODE, root: ROOT, dev: true }).args).toBe('"D:\\Apps\\Emaki 絵巻\\scripts\\start.mjs" --background --dev');
  });

  it('指向这里才算开着；任务管理器里禁用了如实报；指向别处的报出它的命令行', () => {
    expect(judge({ path: 'x', exists: false, disabled: false }, want)).toEqual({ enabled: false, disabledInTaskManager: false, other: null });
    expect(judge(found(), want)).toEqual({ enabled: true, disabledInTaskManager: false, other: null });
    // 路径大小写、分隔符不同也是同一个 node
    expect(judge(found({ target: 'c:/program files/NODEJS/node.exe' }), want).enabled).toBe(true);
    expect(judge(found({ disabled: true }), want)).toEqual({ enabled: false, disabledInTaskManager: true, other: null });
    expect(judge(found({ args: '"E:\\old\\scripts\\start.mjs" --background' }), want)).toEqual({
      enabled: false,
      disabledInTaskManager: false,
      other: `"${NODE}" "E:\\old\\scripts\\start.mjs" --background`,
    });
    // 同一份、换了启动方式（开发模式登记的）也算别的
    expect(judge(found({ args: `${want.args} --dev` }), want).other).toContain('--dev');
  });

  it('PowerShell 脚本：参数整个是 JSON，单引号写两遍；用 ShellLink.cs 读写（不用 WScript.Shell），最小化运行、解除任务管理器里的禁用', () => {
    const s = shortcutScript({ action: 'enable', shortcut: { ...want, cwd: "D:\\it's" }, icon: 'D:\\x.ico' });
    expect(s).toContain(`"cwd":"D:\\\\it''s"`);
    expect(s).toContain('ShellLink.cs');
    expect(s).toContain('[EmakiShellLink]::Save($path, $c.target, $c.args, $c.cwd, $c.icon, $c.description, 7)');
    expect(s).not.toContain('WScript.Shell');
    expect(s).toContain('Remove-ItemProperty -LiteralPath $approved -Name $c.name');
    expect(shortcutScript({ action: 'status' })).toContain('"name":"Emaki.lnk","dir":null,"action":"status"');
    expect(shortcutScript({ action: 'status' })).toContain('[EmakiShellLink]::Read($path)');
  });
});

describe('开机启动：状态', () => {
  it('不是 Windows、演示数据：不支持，不碰 PowerShell；要打开时报 400', async () => {
    const ps = async () => {
      throw new Error('不该跑');
    };
    expect(await autostartStatus({ platform: 'linux', ps, launch: launch() })).toMatchObject({ supported: false, reason: '目前只支持 Windows', enabled: false, mode: 'start' });
    expect(await autostartStatus({ platform: 'win32', demo: true, ps, launch: launch() })).toMatchObject({ supported: false, reason: '演示数据不设开机启动' });
    await expect(setAutostart(true, { platform: 'linux', ps, launch: launch() })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('跟着这次的启动方式：npm run dev 起的登记 --dev；PowerShell 报的现状换成开关', async () => {
    const scripts: string[] = [];
    const ps = async (s: string) => {
      scripts.push(s);
      return JSON.stringify(found({ args: expectedShortcut({ node: NODE, root: ROOT, dev: true }).args }));
    };
    const o = { platform: 'win32' as const, demo: false, node: NODE, root: ROOT, ps, launch: launch({ dev: true, background: true, logFile: 'L' }) };
    const st = await setAutostart(true, o);
    expect(st).toMatchObject({ supported: true, enabled: true, mode: 'dev', shortcut: 'X:\\Startup\\Emaki.lnk', launch: { background: true, logFile: 'L' } });
    expect(scripts[0]).toContain('"action":"enable"');
    expect(scripts[0]).toContain('start.mjs\\" --background --dev"');
    expect(scripts[0]).toContain('emaki.ico');
    await setAutostart(false, o);
    expect(scripts[1]).toContain('"action":"disable"');
  });
});

// 真的建一个快捷方式、读回来（换了文件夹和名字：碰不到真的「启动」文件夹和任务管理器里的记录）
describe.runIf(process.platform === 'win32')('开机启动：Windows 上真的读写快捷方式', () => {
  it('打开 → 指向这里、最小化；关掉 → 删掉；系统代码页装不下的字、空格、单引号的路径照样', async () => {
    // 한：中文系统的 ANSI 代码页（GBK）里没有；开机：英文系统的里没有（WScript.Shell 在这两种情况下都存不对）
    const dir = path.join(os.tmpdir(), `emaki 开机 한 it's ${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      const o = { platform: 'win32' as const, demo: false, root: dir, launch: launch(), where: { dir, name: `EmakiTest-${process.pid}.lnk` } };
      expect(await autostartStatus(o)).toMatchObject({ supported: true, enabled: false, other: null });
      const on = await setAutostart(true, o);
      expect(on).toMatchObject({ enabled: true, disabledInTaskManager: false, other: null, shortcut: path.join(dir, o.where.name) });
      expect(await autostartStatus(o)).toMatchObject({ enabled: true });
      // 别的位置的 Emaki 来看：不算开着，报出登记的命令行
      expect((await autostartStatus({ ...o, root: 'D:\\别处' })).other).toContain(path.join(dir, 'scripts', 'start.mjs'));
      expect(await setAutostart(false, o)).toMatchObject({ enabled: false, other: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
