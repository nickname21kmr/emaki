/**
 * 设置 →「开机启动」静态渲染：开关下面那句跟着启动方式和现状说；在后台跑的才有重启、退出，不能重启的只有退出。
 */
import type { AutostartStatus, LaunchInfo } from '@emaki/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/ui';
import { StartupBody } from './StartupSection';

const render = (node: ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>{node}</TooltipProvider>
    </QueryClientProvider>,
  );

const launch = (o: Partial<LaunchInfo> = {}): LaunchInfo => ({ background: false, dev: false, canRestart: true, logFile: null, ...o });
const status = (o: Partial<AutostartStatus> = {}): AutostartStatus => ({
  supported: true,
  reason: null,
  enabled: false,
  disabledInTaskManager: false,
  other: null,
  mode: 'start',
  shortcut: 'C:\\Startup\\Emaki.lnk',
  launch: launch(),
  ...o,
});

describe('设置 →「开机启动」', () => {
  it('关着、在窗口里跑：只有开关，没有重启、退出', () => {
    const html = render(<StartupBody status={status()} />);
    expect(html).toContain('登录 Windows 后在后台启动');
    expect(html).toContain('要用时照常从桌面图标或浏览器打开');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('现在在后台运行');
    expect(html).not.toContain('退出');
  });

  it('开发模式开着、在后台跑：说开机后跑 npm run dev，有重启、退出和日志的位置', () => {
    const html = render(<StartupBody status={status({ enabled: true, mode: 'dev', launch: launch({ background: true, dev: true, logFile: 'D:\\data\\logs\\emaki.log' }) })} />);
    expect(html).toContain('开机后跑 npm run dev');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('现在在后台运行');
    expect(html).toContain('重启');
    expect(html).toContain('退出');
    expect(html).toContain('D:\\data\\logs\\emaki.log');
  });

  it('在后台跑、但重启不了：只有退出', () => {
    const html = render(<StartupBody status={status({ launch: launch({ background: true, canRestart: false }) })} />);
    expect(html).toContain('退出');
    expect(html).not.toContain('重启');
  });

  it('任务管理器里禁用了、登记的是另一份、不支持：如实说，不支持时开关灰掉', () => {
    expect(render(<StartupBody status={status({ disabledInTaskManager: true })} />)).toContain('在任务管理器的「启动应用」里被禁用了');
    expect(render(<StartupBody status={status({ other: '"C:\\node.exe" "D:\\old\\scripts\\start.mjs" --background' })} />)).toContain(
      '开机时启动的是另一份 Emaki',
    );
    const html = render(<StartupBody status={status({ supported: false, reason: '目前只支持 Windows', shortcut: null })} />);
    expect(html).toContain('目前只支持 Windows。');
    expect(html).toMatch(/<button[^>]*role="switch"[^>]*disabled=""/);
  });
});
