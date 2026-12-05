import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchInfo, onExitRequest, requestExit, RESTART_CODE } from './lifecycle.ts';

afterEach(() => {
  vi.useRealTimers();
  onExitRequest(() => {});
});

describe('这次是怎么启动的', () => {
  it('启动器（start.mjs）起的能重启；npm run dev 要有 IPC 才能；直接跑的不能；后台的报日志文件', () => {
    expect(launchInfo({}, true, true)).toEqual({ background: false, dev: false, canRestart: true, logFile: null });
    expect(launchInfo({ EMAKI_DEV_WATCH: '1' }, true, false)).toMatchObject({ dev: true, canRestart: true });
    expect(launchInfo({ EMAKI_DEV_WATCH: '1' }, false, false)).toMatchObject({ dev: true, canRestart: false });
    expect(launchInfo({}, true, false)).toMatchObject({ dev: false, canRestart: false });
    // 启动器的记号（EMAKI_LAUNCHER）后端接上以后就删了，不靠它
    expect(launchInfo({ EMAKI_LAUNCHER: '1' }, true, false)).toMatchObject({ canRestart: false });
    expect(launchInfo({ EMAKI_BACKGROUND: '1', EMAKI_LOG_FILE: 'D:\\data\\logs\\emaki.log' }, true, true)).toMatchObject({
      background: true,
      logFile: 'D:\\data\\logs\\emaki.log',
    });
    // 不在后台时日志文件不报（外面带进来的不算）
    expect(launchInfo({ EMAKI_LOG_FILE: 'x' }, true, true).logFile).toBeNull();
  });
});

describe('重启、退出', () => {
  it('启动器起的：先回请求，稍后以 0（退出）或 RESTART_CODE（重启）优雅退出', () => {
    vi.useFakeTimers();
    const codes: number[] = [];
    onExitRequest((c) => codes.push(c));
    requestExit('quit', { env: {}, launcher: true, send: () => {} });
    expect(codes).toEqual([]);
    vi.advanceTimersByTime(300);
    requestExit('restart', { env: {}, launcher: true, send: () => {} });
    vi.advanceTimersByTime(300);
    expect(codes).toEqual([0, RESTART_CODE]);
  });

  it('npm run dev：交给 dev-watch.mjs（IPC），自己不退', () => {
    vi.useFakeTimers();
    const codes: number[] = [];
    const sent: unknown[] = [];
    onExitRequest((c) => codes.push(c));
    requestExit('restart', { env: { EMAKI_DEV_WATCH: '1' }, launcher: false, send: (m) => sent.push(m) });
    requestExit('quit', { env: { EMAKI_DEV_WATCH: '1' }, launcher: false, send: (m) => sent.push(m) });
    vi.advanceTimersByTime(300);
    expect(sent).toEqual([{ type: 'emaki:restart' }, { type: 'emaki:quit' }]);
    expect(codes).toEqual([]);
  });

  it('直接跑的后端：能退出，重启报 400', () => {
    vi.useFakeTimers();
    const codes: number[] = [];
    onExitRequest((c) => codes.push(c));
    expect(() => requestExit('restart', { env: {}, launcher: false })).toThrow(/没法从这里重启/);
    requestExit('quit', { env: {}, launcher: false });
    vi.advanceTimersByTime(300);
    expect(codes).toEqual([0]);
  });
});
