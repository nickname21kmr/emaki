/**
 * 这次 Emaki 是怎么跑起来的、怎么从设置里重启和退出（设置 →「开机启动」，用户 2026-11-29）。
 *
 * 是谁起的后端：
 * - scripts/start.mjs（启动器）：接上了启动器（system/launcher.ts 的 connectLauncher，index.ts 调 setStartedByLauncher）。
 *   后端以 RESTART_CODE 退出时它重新放上启动页、准备（依赖、前端）再拉起来；0 就跟着退出。
 *   --background（开机启动）再加 EMAKI_BACKGROUND=1 和 EMAKI_LOG_FILE：没有窗口，输出写到这个文件。
 * - apps/server/scripts/dev-watch.mjs（npm run dev）：EMAKI_DEV_WATCH=1，走 IPC——emaki:restart 只重启后端，
 *   emaki:quit 让整个 npm run dev 退出（concurrently -k 带着前端一起退）。在后台跑的 npm run dev 也带 EMAKI_BACKGROUND。
 *   不用启动器的 EMAKI_LAUNCHER：那个是启动器的记号，后端接上以后就删掉（免得往下起的进程把它当成启动器）。
 * 都没有（直接跑 src/index.ts）时只能退出，不能重启。
 */
import type { LaunchInfo } from '@emaki/shared';
import { BadRequestError } from '../../http/errors.ts';

/** 后端要 start.mjs 重新拉起它时的退出码（start.mjs 里有同一个数） */
export const RESTART_CODE = 75;

let byLauncher = false;

/** index.ts：接上了启动器（是 scripts/start.mjs 起的） */
export function setStartedByLauncher(on: boolean): void {
  byLauncher = on;
}

export function launchInfo(env: NodeJS.ProcessEnv = process.env, ipc = typeof process.send === 'function', launcher = byLauncher): LaunchInfo {
  const background = env.EMAKI_BACKGROUND === '1';
  const dev = !launcher && env.EMAKI_DEV_WATCH === '1';
  return {
    background,
    dev,
    canRestart: launcher || (dev && ipc),
    logFile: background ? (env.EMAKI_LOG_FILE ?? null) : null,
  };
}

let exitHandler: ((code: number) => void) | null = null;

/** index.ts 登记优雅退出（关 HTTP、插件、数据库），以这个退出码结束进程 */
export function onExitRequest(fn: (code: number) => void): void {
  exitHandler = fn;
}

/**
 * 设置里点了「重启」「退出」：先把这次请求的响应发出去，稍后再退。
 * npm run dev 下交给 dev-watch.mjs（它重启后端、或者整个退出）；其余的自己优雅退出，退出码告诉 start.mjs 要不要再拉起来。
 */
export function requestExit(
  kind: 'quit' | 'restart',
  o: { env?: NodeJS.ProcessEnv; send?: (m: unknown) => void; delayMs?: number; launcher?: boolean } = {},
): void {
  const send = o.send ?? (process.send ? (m: unknown) => process.send!(m) : undefined);
  const launch = launchInfo(o.env, send !== undefined, o.launcher);
  if (kind === 'restart' && !launch.canRestart)
    throw new BadRequestError('这次不是用 start.bat、npm start 或 npm run dev 启动的，没法从这里重启；请退出以后重新启动');
  setTimeout(() => {
    if (launch.dev && send) send({ type: kind === 'quit' ? 'emaki:quit' : 'emaki:restart' });
    else exitHandler?.(kind === 'restart' ? RESTART_CODE : 0);
  }, o.delayMs ?? 300);
}
