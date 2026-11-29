/**
 * 设置 →「开机启动」（用户 2026-11-29）：登录 Windows 后在后台启动 Emaki——「启动」文件夹里的快捷方式，
 * 跟着这次的启动方式（服务端 services/system/autostart.ts）。这次是在后台跑的（没有窗口）时，重启、退出也在这里。
 * 只在这台电脑上（desktop）。状态读一次要跑一下 PowerShell，所以只在打开设置页时读，开关的响应里带回新的状态。
 */
import type { AutostartStatus, MutationResult } from '@emaki/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Power, RotateCw } from 'lucide-react';
import { useState } from 'react';
import { Button, Dialog, DialogFooter, Field, Skeleton, Spinner, Switch } from '@/components/ui';
import { api, withMeta } from '@/lib/api';
import { errorMessage, qk, useAutostart, useMutate } from '@/lib/queries';
import { SettingsCard, SettingsSection } from './SettingsSection';

const done = (r: { message: string }): MutationResult => withMeta({ ok: true, message: r.message, undoToken: null }, r);

export function StartupSection() {
  const status = useAutostart();
  return (
    <SettingsSection id="startup" description="登录 Windows 以后 Emaki 自己在后台启动，不开窗口，手机、平板随时连得上。">
      {status.isPending ? (
        <SettingsCard className="py-4">
          <Skeleton className="h-10 w-full rounded-lg" />
        </SettingsCard>
      ) : status.isError ? (
        <SettingsCard>
          <Field label="读不到开机启动的状态" hint={errorMessage(status.error)}>
            <Button size="sm" onClick={() => void status.refetch()}>
              重试
            </Button>
          </Field>
        </SettingsCard>
      ) : (
        <StartupBody status={status.data} />
      )}
    </SettingsSection>
  );
}

export function StartupBody({ status }: { status: AutostartStatus }) {
  const client = useQueryClient();
  const refetch = () => void client.invalidateQueries({ queryKey: qk.autostart });
  const toggle = useMutate(
    (enabled: boolean) =>
      api.setAutostart(enabled).then((r) => {
        client.setQueryData<AutostartStatus>(qk.autostart, r.status);
        return done(r);
      }),
    { undo: false },
  );
  const [asking, setAsking] = useState<'restart' | 'quit' | null>(null);
  const exit = useMutate((kind: 'restart' | 'quit') => (kind === 'restart' ? api.restartEmaki() : api.quitEmaki()).then(done), { undo: false });
  const { launch } = status;

  return (
    <>
      <SettingsCard>
        <Field label="登录 Windows 后在后台启动" hint={<AutostartHint status={status} />}>
          <div className="flex items-center gap-2.5">
            {toggle.isPending && <Spinner className="size-3.5 text-fg-subtle" />}
            <Switch
              checked={status.enabled}
              disabled={!status.supported || toggle.isPending}
              onCheckedChange={(enabled) => {
                // 开关不等网络（要跑一下 PowerShell）；失败了以服务端为准
                client.setQueryData<AutostartStatus>(qk.autostart, (s) => (s ? { ...s, enabled } : s));
                toggle.mutate(enabled, { onError: refetch });
              }}
              label="登录 Windows 后在后台启动"
            />
          </div>
        </Field>

        {launch.background && (
          <Field
            label="现在在后台运行"
            hint={
              <>
                这次是在后台启动的，没有窗口。{launch.canRestart ? '更新了 Emaki 以后点「重启」；' : ''}
                退出以后手机连不上，要用时从桌面图标或 start.bat 打开。
                {launch.logFile && (
                  <span className="mt-1 block break-words">
                    输出记在 <code className="font-mono text-[11.5px]">{launch.logFile}</code>
                  </span>
                )}
              </>
            }
          >
            <div className="flex shrink-0 gap-2">
              {launch.canRestart && (
                <Button size="sm" icon={<RotateCw />} onClick={() => setAsking('restart')}>
                  重启
                </Button>
              )}
              <Button size="sm" icon={<Power />} onClick={() => setAsking('quit')}>
                退出
              </Button>
            </div>
          </Field>
        )}
      </SettingsCard>

      <Dialog
        open={asking !== null}
        onOpenChange={(o) => {
          if (!o && !exit.isPending) setAsking(null);
        }}
        title={asking === 'restart' ? '重启 Emaki？' : '退出 Emaki？'}
        width={420}
      >
        <p className="text-[13px] leading-relaxed text-fg-muted">
          {asking === 'restart'
            ? '正在跑的后台任务会中断，识别、生成缩略图下次接着做。几秒以后这个页面自己连回来。'
            : '正在跑的后台任务会中断。退出以后手机、平板连不上，这个页面也用不了；要用时从桌面图标或 start.bat 重新打开，下次登录 Windows 也会照常启动。'}
        </p>
        <DialogFooter>
          <Button variant="ghost" disabled={exit.isPending} onClick={() => setAsking(null)}>
            取消
          </Button>
          <Button
            variant={asking === 'quit' ? 'danger' : 'primary'}
            loading={exit.isPending}
            onClick={() => {
              if (asking) exit.mutate(asking, { onSettled: () => setAsking(null) });
            }}
          >
            {asking === 'restart' ? '重启' : '退出'}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

/** 开关下面那句：怎么启动、为什么开不了、被谁关了 */
function AutostartHint({ status }: { status: AutostartStatus }) {
  if (!status.supported) return <>{status.reason}。</>;
  const how =
    status.mode === 'dev'
      ? '开机后跑 npm run dev，和现在一样（开发模式，网页在 5173）。'
      : '要用时照常从桌面图标或浏览器打开。';
  return (
    <>
      {how}
      {status.disabledInTaskManager && (
        <span className="mt-1 block text-warn">在任务管理器的「启动应用」里被禁用了，打开开关会重新启用。</span>
      )}
      {status.other && (
        <span className="mt-1 block break-words text-warn">
          开机时启动的是另一份 Emaki：<code className="font-mono text-[11.5px]">{status.other}</code>。打开开关会换成这一份。
        </span>
      )}
    </>
  );
}
