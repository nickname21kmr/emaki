import { pluginLabel, type PluginView } from '@emaki/shared';
import { Puzzle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { PageBody, PageHeader } from '@/components/layout/PageHeader';
import { Button, EmptyState, Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { useCan } from '@/lib/capabilities';
import { appBridge } from '@/lib/deviceAuth';
import { usePlugins } from '@/lib/plugins';
import { errorMessage, useMutate } from '@/lib/queries';
import { ViewFrame } from './ViewFrame';

/**
 * 插件自己画的一页（/p/:plugin/:page，docs/plugins.md 第 5 节）：页头和别的页面一样，下面整块是插件的视图（ViewFrame）。
 * 标题按你改的名字（9.6）；停用了显示「这一页已停用」和「启用」，和内置的页面停用时一样（9.4）。
 */
export function PluginViewPage() {
  const { plugin = '', page = '' } = useParams();
  const navigate = useNavigate();
  // 从插件接管的链接打开的（link@1，12.7）：交给视图
  const [params] = useSearchParams();
  const raw = params.get('link');
  const link = raw && raw.length <= 2000 && /^https?:\/\//i.test(raw) ? raw : null;
  const { state, ready } = usePlugins();
  const can = useCan('plugins');
  const enable = useMutate((id: string) => api.setPluginEnabled(id, true));
  const info = state.plugins.find((p) => p.id === plugin);
  const enabled = !!info?.enabled;
  const view = useView(plugin, page, enabled ? `${info?.version}|${info?.displayName ?? ''}` : null);
  const name = info ? pluginLabel(info) : '插件';
  // 页面对应的网站（site@1），App 能打开时才算
  const siteId = info?.contributes['page@1']?.find((p) => p.id === page)?.site;
  const bridge = appBridge();
  const site = enabled && siteId && bridge?.openSite ? info?.contributes['site@1']?.find((x) => x.id === siteId) : undefined;
  // 打开网站本身（站内浏览），这一页自己退回进来之前的那一页：从网站回到 Emaki 还在原来的地方，
  // 不停在一页「在 App 里打开了」上（2026-12-03）
  // 开发时 StrictMode 会把 effect 跑两遍：只开一次、只退一步
  const left = useRef(false);
  useEffect(() => {
    if (!site || left.current) return;
    left.current = true;
    bridge?.openSite?.(plugin, site.id);
    const to = leaveTo(window.history.state);
    if (to === -1) void navigate(-1);
    else void navigate(to, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugin, site?.id]);

  if (!ready) return <PageHeader title="插件" />;
  if (!info || (enabled && view.error && !view.data))
    return (
      <>
        <PageHeader title={name} />
        <PageBody>
          <EmptyState
            glyph="无"
            title={info ? '这一页打不开' : '没有这个插件'}
            description={info ? errorMessage(view.error) : `「${plugin}」不在了：可能已经删掉或卸载了。`}
            action={
              <Button variant="secondary" size="sm" icon={<Puzzle />} onClick={() => navigate('/plugins')}>
                去插件页
              </Button>
            }
          />
        </PageBody>
      </>
    );
  if (!enabled)
    return (
      <>
        <PageHeader title={name} />
        <PageBody>
          <EmptyState
            glyph="停"
            title="这一页已停用"
            description={info.disabledReason ?? `「${name}」这个插件停用着。`}
            action={
              can && !info.problems.length ? (
                <Button variant="secondary" size="sm" icon={<Puzzle />} loading={enable.isPending} onClick={() => enable.mutate(info.id)}>
                  启用
                </Button>
              ) : (
                <Button variant="secondary" size="sm" icon={<Puzzle />} onClick={() => navigate(`/plugins/${encodeURIComponent(info.id)}`)}>
                  去插件页
                </Button>
              )
            }
          />
        </PageBody>
      </>
    );
  // 这一页对应插件的一个外部网站，又在 App 里：打开了网站，马上退回去，这里什么都不画
  if (site) return null;
  return (
    <div className="flex h-full flex-col">
      <PageHeader title={view.data?.title ?? name} />
      <div className="min-h-0 flex-1 px-8 pb-6 narrow:px-5 compact:px-4 compact:pb-4">
        {view.data ? (
          <ViewFrame view={view.data} label={view.data.title} link={link} />
        ) : (
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Spinner />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * App 里打开了网站以后这一页退到哪：有上一页（在 Emaki 里点进来的）就退一步；直接打开的这个地址（没有上一页）去首页。
 * state 是 window.history.state（react-router 在里面记着这是第几页，idx 从 0 数）
 */
export function leaveTo(state: unknown): -1 | '/' {
  const idx = (state as { idx?: unknown } | null)?.idx;
  return typeof idx === 'number' && idx > 0 ? -1 : '/';
}

/**
 * 取一页视图。不放进查询缓存：图库一变网页会让缓存整个重取，重取一次就是重新发图片令牌、重新载入 iframe（视图里的状态全丢）。
 * 只在插件的版本、改的名字变了时重取（HTML、标题、授权都可能变）；key 为 null 是停用着，不取
 */
function useView(plugin: string, page: string, key: string | null): { data: PluginView | null; error: unknown } {
  const [s, set] = useState<{ for: string; data: PluginView | null; error: unknown }>({ for: '', data: null, error: null });
  const want = key === null ? null : `${plugin}/${page}|${key}`;
  useEffect(() => {
    if (want === null) return;
    let alive = true;
    api.pluginView(plugin, page).then(
      (data) => alive && set({ for: want, data, error: null }),
      (error: unknown) => alive && set({ for: want, data: null, error }),
    );
    return () => {
      alive = false;
    };
  }, [want, plugin, page]);
  return s.for === want ? s : { data: null, error: null };
}
