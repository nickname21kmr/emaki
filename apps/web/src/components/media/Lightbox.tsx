import type { ContentKind, ID, ImageDetail } from '@emaki/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Pause, PanelRight, Play, Shapes, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Dialog as D } from 'radix-ui';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router';
import { Slot, useEntryHotkey } from '@/blocks/Slot';
import { shortcutOf } from '@/blocks/slots';
import { api, imageUrl } from '@/lib/api';
import { blurLabel, blurReason } from '@/lib/blur';
import { formatCount } from '@/lib/format';
import { isTypingTarget, modKeyLabel, useHotkey } from '@/lib/hotkeys';
import { qk } from '@/lib/queries';
import { useBlurPrefs, useLightbox } from '@/lib/stores';
import { findCachedImage, preloadAhead, preloadNeighbors, preloadSettled, settleTimer, whenDecoded } from './lightbox/cache';
import { useCachedImage, useCachedImages } from './lightbox/useCachedImages';
import { Filmstrip } from './lightbox/Filmstrip';
import { entryKey, isLightboxEntry, markLightboxEntry, popAction, setLightboxPopHandler } from './lightbox/history';
import { InfoPanel } from './lightbox/InfoPanel';
import { InfoSheet } from './lightbox/InfoSheet';
import { KEYS_BELONG_TO, ownsPageKey } from './lightbox/keys';
import { KindMenu } from './KindMenu';
import { LbButton } from './lightbox/LbButton';
import { cn } from '@/lib/cn';
import { PANEL_W, SIDE_BY_SIDE_MIN, useLightboxPrefs } from './lightbox/prefs';
import { Stage, type StageSlide } from './lightbox/Stage';
import { useImageActions } from './lightbox/useImageActions';
import { useZoomPan } from '@/lib/pager/zoom';
import { EASE_OUT } from '@/lib/motion';
import { AssistantDarkroomSlot, AssistantLightboxButton } from '@/features/assistant/AssistantLauncher';
import { PluginLightboxButtons } from '@/features/plugins/PluginLinks';
import { closeAssistant, useAssistantDock, useViewportWidth } from '@/features/assistant/dock';
import { isNarrow, useViewport } from '@/lib/viewport';

const EASE = EASE_OUT;
/** 翻页键的注册方式：默认行为由处理函数自己决定拦不拦（见 lightbox/keys.ts），按住连着翻 */
const PAGE_KEY = { preventDefault: false, repeat: true } as const;

/**
 * 全局看图器（挂在 AppShell 里）。任何地方调用 useLightbox.getState().show(ids, index) 打开。
 *
 * 布局：深色 scrim 上左边是舞台（图片居中、可缩放），右边一张可折叠的信息「纸」（I 切换）。
 * 不论亮暗主题，看图器本身都是深色的 —— 让图片说话；信息面板仍跟随主题。
 *
 * 快捷键：← → 切换（空格 / PageDown 下一张，Shift+空格 / PageUp 上一张，Home / End 首尾）· I 信息面板 · F 收藏 · E 排除 ·
 * Delete 移到回收站 · + - 0 缩放 · Esc 先还原缩放再关闭
 *
 * 加载：先缩略图。换了一张以后 200 ms 没再换才算停稳（useSettled），停稳了才拿原图和详情，
 * 按住方向键快翻时路过的图只放缩略图；哪几格挂原图见 lightbox/cache.ts 的 wantsFull。
 *
 * 助手（开启后）：附页进暗房，排在信息面板右边；窄于 1280 时两者只放一个。焦点在附页里时 Esc 只收起附页。
 *
 * 放映（SEL-16）：show(..., { autoplay: 6000 }) 打开。每张停 6 秒，新旧图交叉淡化；
 * 底部朱色引信烧完就换下一张（放到最后绕回开头），Space 暂停 / 继续；鼠标 2 秒不动，顶栏和信息面板淡出。
 */
export function Lightbox() {
  const open = useLightbox((s) => s.open);
  const ids = useLightbox((s) => s.ids);
  const index = useLightbox((s) => s.index);
  const close = useLightbox((s) => s.close);
  const putBack = useLightbox((s) => s.putBack);
  const returning = useLightbox((s) => !!s.returning);
  const contentRef = useRef<HTMLDivElement>(null);
  const escapeRef = useRef<() => boolean>(() => false);
  const openerRef = useRef<Element | null>(null);
  // 关掉的那一刻焦点在不在助手附页里（附页随后就卸了，到 onCloseAutoFocus 时已经看不出来）
  const closedFromSheet = useRef(false);
  useEffect(
    () =>
      useLightbox.subscribe((s, p) => {
        if (p.open && !s.open) closedFromSheet.current = !!document.activeElement?.closest('[data-assistant-sheet]');
      }),
    [],
  );

  // 列表被清空（比如最后一张也被排除了）就关掉
  useEffect(() => {
    if (open && ids.length === 0) close();
  }, [open, ids.length, close]);

  useLightboxHistory(open);

  const id = ids[index];

  return (
    <D.Root open={open} onOpenChange={(v) => !v && putBack()}>
      <D.Portal>
        {/* 暗房：不透明的底，不用全屏背景模糊（缩放拖动时每帧重算，纯成本）。
            不用 D.Overlay：它带着滚动锁，打开时往 head 插样式表、改 body，整页样式重算一遍，正压在拿起动画前面。
            文档本身不滚、看图器铺满全屏，那把锁用不上；淡出仍由 Portal 的 Presence 按 data-state 等动画放完 */}
        <div
          data-state={open ? 'open' : 'closed'}
          data-lb-backdrop
          className={cn(
            'fixed inset-0 z-50 bg-stage transition-opacity duration-300 data-[state=closed]:animate-[fade-in_180ms_ease-in_reverse_both] data-[state=open]:animate-fade-in',
            returning && 'opacity-0',
          )}
        />
        <D.Content
          ref={contentRef}
          tabIndex={-1}
          // 助手在暗房里收起时，焦点还给这里
          data-lightbox-root
          onOpenAutoFocus={(e) => {
            // 记下打开前的焦点（Radix 关闭时会还给它）
            openerRef.current = document.activeElement;
            // 不把焦点放到第一个按钮上（会出现焦点环），直接聚焦整个看图器
            e.preventDefault();
            contentRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            // 打开前焦点在助手附页里：那张纸进暗房时已经换掉了，Radix 还不回去会落到 body。
            // 助手还开着就交给它，等页面上的附页挂好后把焦点放进输入框
            const opener = openerRef.current;
            openerRef.current = null;
            const lost = !(opener instanceof HTMLElement) || !opener.isConnected || opener === document.body;
            const fromSheet = closedFromSheet.current;
            closedFromSheet.current = false;
            const dock = useAssistantDock.getState();
            if (dock.open && (lost || fromSheet || opener.closest('[data-assistant-sheet]'))) {
              e.preventDefault();
              // 页面上的附页可能已经挂好了（看图器淡出比附页换纸慢），那就直接放进去；否则等它挂上时接走
              const composer = dock.composer;
              if (composer?.isConnected && !composer.closest('[data-lightbox-root]')) composer.focus({ preventScroll: true });
              else useAssistantDock.setState({ wantsFocus: true });
              return;
            }
            // 没有 D.Trigger，Radix 默认会还给空的 trigger，焦点落到 body：自己还给打开它的那个元素
            e.preventDefault();
            if (!lost) opener.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(e) => {
            // 焦点在助手附页里：Esc 交给附页自己收起，不关看图器
            if ((e.target as Element | null)?.closest?.('[data-assistant-sheet]')) {
              e.preventDefault();
              return;
            }
            // 焦点在看图器里的输入框（来源表单）时，Esc 交给输入框自己处理，不关看图器，免得填了一半的内容没了。
            // Radix 在 document 捕获阶段就处理 Esc，输入框的 onKeyDown 拦不住，只能在这里拦
            if (isTypingTarget(e.target)) {
              e.preventDefault();
              return;
            }
            // 放大状态下 Esc 先还原缩放
            if (escapeRef.current()) e.preventDefault();
          }}
          className="fixed inset-0 z-50 flex outline-none data-[state=closed]:animate-[fade-in_180ms_ease-in_reverse_both] data-[state=open]:animate-fade-in"
        >
          <D.Title className="sr-only">看图</D.Title>
          <D.Description className="sr-only">
            左右方向键或空格切换，Home 回到第一张，I 显示信息，F 收藏，E 排除，Delete 移到回收站，Esc 关闭
          </D.Description>
          {/* 关闭时内容保留到淡出结束，快捷键里再判断 open */}
          {id && <LightboxView id={id} ids={ids} index={index} escapeRef={escapeRef} />}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

// 模块级：StrictMode 下挂载 effect 会跑两次，连着两次 back() 会退两条
let reloadChecked = false;

/**
 * 看图器和浏览器历史：打开时推一条同地址的记录，浏览器后退只关看图器，页面、筛选和滚动位置都不动；
 * Esc、×、点背景关掉时把这条退掉；换了页面（点链接、命令面板跳转）就直接关掉。
 * popstate 在路由之前接住（见 lightbox/history.ts），看图器那条和前面那条之间来回不让路由知道。
 */
function useLightboxHistory(open: boolean) {
  const { key, pathname } = useLocation();
  const navType = useNavigationType();
  const lastPath = useRef(pathname);
  // 路由当前显示的那条记录的 key
  const routerKey = useRef(key);
  const opened = useRef(false);

  useEffect(() => {
    setLightboxPopHandler((e) => {
      const state = window.history.state;
      const s = useLightbox.getState();
      const nav = (window as { navigation?: { canGoForward?: boolean } }).navigation;
      const act = popAction(routerKey.current, state, s.open, nav?.canGoForward);
      if (act.kind === 'pass') {
        routerKey.current = entryKey(state);
        return;
      }
      e.stopImmediatePropagation();
      if (act.kind === 'skip') window.history.go(act.step);
      else if (act.putBack) s.putBack(); // 后退：只关看图器（飞回原来那一格）
    });
    // 刷新 / 跨文档回到看图器那条记录：看图器已经没了，退回前面那条同地址同 key 的记录，免得多按一次后退
    if (!reloadChecked) {
      reloadChecked = true;
      if (isLightboxEntry(window.history.state) && !useLightbox.getState().open) window.history.back();
    }
    return () => setLightboxPopHandler(null);
  }, []);

  useEffect(() => {
    if (!open) return;
    opened.current = true;
    // 不经过路由：地址和 key 都照抄，路由和滚动位置的记录都把它当成同一页
    if (!isLightboxEntry(window.history.state)) window.history.pushState(markLightboxEntry(window.history.state), '');
  }, [open]);

  useEffect(() => {
    if (open || !opened.current) return;
    // 晚一拍再看：关掉的同时跳去了别的页面（点标签、点角色），路由已经换掉了当前记录，就不用退
    const t = window.setTimeout(() => {
      if (!useLightbox.getState().open && isLightboxEntry(window.history.state)) window.history.back();
    }, 0);
    return () => window.clearTimeout(t);
  }, [open]);

  // 换了页面就关掉，不然看图器会浮在新页面上继续翻旧列表。
  // 同一页里只是 replace 了查询参数（页面刚打开时把类型、收拢偏好补进地址，A1 在平板上点得快时撞上过）：不关，
  // 路由换掉的正是看图器推的那条记录，重新标成看图器那条，关的时候照旧退掉它
  useEffect(() => {
    routerKey.current = key;
    const samePage = navType === 'REPLACE' && pathname === lastPath.current;
    lastPath.current = pathname;
    const s = useLightbox.getState();
    if (!s.open) return;
    if (samePage) {
      if (!isLightboxEntry(window.history.state)) window.history.replaceState(markLightboxEntry(window.history.state), '');
      return;
    }
    s.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在换页时执行
  }, [key]);
}

function LightboxView({
  id,
  ids,
  index,
  escapeRef,
}: {
  id: ID;
  ids: ID[];
  index: number;
  escapeRef: RefObject<() => boolean>;
}) {
  const client = useQueryClient();
  const total = useLightbox((s) => s.total);
  const hasMore = useLightbox((s) => s.hasMore);
  const pendingNext = useLightbox((s) => s.pendingNext);
  const originRect = useLightbox((s) => s.originRect);
  const navigate = useNavigate();
  const go = useLightbox((s) => s.go);
  const close = useLightbox((s) => s.close);
  const putBack = useLightbox((s) => s.putBack);
  const returning = useLightbox((s) => s.returning);
  const panelOpen = useLightboxPrefs((s) => s.panelOpen);
  const togglePanel = useLightboxPrefs((s) => s.togglePanel);
  // 窄窗里助手开着时信息面板暂时让开（偏好不改）；这时按 I 或点「显示信息」换回信息面板、收起助手
  const assistantOpen = useAssistantDock((s) => s.open);
  const viewportWidth = useViewportWidth();
  const crowded = assistantOpen && viewportWidth < SIDE_BY_SIDE_MIN;
  const infoShown = panelOpen && !crowded;
  const toggleInfo = () => {
    if (!crowded) return togglePanel();
    closeAssistant();
    if (!panelOpen) togglePanel();
  };
  const blurPrefs = useBlurPrefs();
  const open = useLightbox((s) => s.open);
  const autoplay = useLightbox((s) => s.autoplay);
  const slideshow = autoplay !== null;
  const reduce = useReducedMotion();
  const [paused, setPaused] = useState(false);
  const idle = useIdle(slideshow && open, 2000);
  const pageHidden = usePageHidden();
  // 触屏（A1）：单击图片切换界面（顶栏、信息面板）；窄屏的信息面板是底部面板（InfoSheet），平时只露出一排操作
  const [chromeHidden, setChromeHidden] = useState(false);
  const hideChrome = idle || chromeHidden;
  const sheetMode = isNarrow(useViewport());
  const [sheetExpanded, setSheetExpanded] = useState(false);
  const toggleSheet = () => {
    setChromeHidden(false);
    setSheetExpanded((v) => !v);
  };
  const rootRef = useRef<HTMLDivElement>(null);
  // 下滑关闭的过程中背景、柔光和界面跟着变淡；null = 复原（直接写 style，不重渲染）
  const fade = (p: number | null) => {
    const o = p === null ? '' : String(1 - p);
    const backdrop = document.querySelector<HTMLElement>('[data-lb-backdrop]');
    if (backdrop) backdrop.style.opacity = o;
    const root = rootRef.current;
    if (!root) return;
    root.style.backgroundColor = p === null ? '' : 'transparent';
    root.querySelectorAll<HTMLElement>('[data-lb-chrome]').forEach((el) => (el.style.opacity = o));
    root.querySelectorAll<HTMLElement>('[data-lb-glow]').forEach((el) => (el.style.opacity = String(0.2 * (1 - (p ?? 0)))));
  };

  const cached = useCachedImage(id);
  const settled = useSettled(id);
  // 详情：基本信息已经在列表缓存里的，等停稳再去拿（缓存里有现成的照常用）；不在的要靠它才知道尺寸，马上拿
  const detailQuery = useQuery({ queryKey: qk.image(id), queryFn: () => api.image(id), enabled: settled || !cached });
  const detail = detailQuery.data?.id === id ? detailQuery.data : undefined;
  const base = cached ?? detail;

  // 「显示」只对点过的那几张生效，关掉看图器就忘掉
  const [revealed, setRevealed] = useState<ReadonlySet<ID>>(() => new Set());
  const zoomApi = useZoomPan(id);
  const actions = useImageActions(
    base
      ? {
          id,
          favorite: base.favorite,
          original: !!base.original,
          ai: detail?.ai?.ai,
          rating: base.rating,
          kind: base.kind,
          characterIds: base.characterIds,
        }
      : undefined,
  );

  // 记录切换方向，给入场动画用
  const prevIndex = useRef(index);
  const direction = Math.sign(index - prevIndex.current);
  useEffect(() => {
    prevIndex.current = index;
  }, [index]);
  // 停稳以后先预载哪一边：最近一次翻的方向；那边没有图了（第一张、已载入的最后一张）就是另一边
  const heading = useTravel(id, index);
  const travel = ids[index + heading] ? heading : -heading;

  useEffect(() => {
    preloadNeighbors(client, ids, index);
    if (slideshow) preloadAhead(client, ids, index);
  }, [client, ids, index, slideshow, base?.modifiedAt]);
  useEffect(() => {
    if (settled) preloadSettled(client, ids, index, travel);
  }, [client, ids, index, travel, settled, base?.modifiedAt]);

  escapeRef.current = () => {
    if (!zoomApi.zoomed) return false;
    zoomApi.reset();
    return true;
  };

  // 焦点在菜单 / 弹出框或助手附页里时，方向键和字母键留给它们；淡出过程中也不再响应
  const guard = (fn: () => void) => (e: KeyboardEvent) => {
    if (!useLightbox.getState().open) return;
    if (e.target instanceof Element && e.target.closest(KEYS_BELONG_TO)) return;
    fn();
  };
  useHotkey('arrowleft', guard(() => go(-1)), { repeat: true });
  useHotkey('arrowright', guard(() => go(1)), { repeat: true });
  // 按钮的快捷键登记在按钮的条目上（blocks/slots.ts 的 key）：按钮上的提示、按键一处定，条目不画时按键也不响应
  useEntryHotkey('lightbox.info', guard(sheetMode ? toggleSheet : toggleInfo));
  // 改动的快捷键和信息面板的按钮一样按这台设备的能力（IMAGE_ACTION_NEEDS）
  useEntryHotkey('lightbox.favorite', guard(actions.toggleFavorite), { enabled: actions.allow.favorite });
  useEntryHotkey('lightbox.exclude', guard(actions.exclude), { enabled: actions.allow.exclude });
  useEntryHotkey('lightbox.original', guard(actions.toggleOriginal), { enabled: actions.allow.original });
  // 和信息面板的「回收站」按钮是同一个动作：原地停一下再换下一张，Ctrl+Z 撤销，按住不连删
  useHotkey('delete', guard(actions.trash), { enabled: actions.allow.trash });
  const [kindOpen, setKindOpen] = useState(false);
  useEntryHotkey('lightbox.kind', guard(() => setKindOpen(true)), { enabled: !!base && !kindOpen && actions.allow.kind });

  // 翻页键（和阅读器同一组）。这些键在控件上本来有用，确定归看图器（ownsPageKey）才拦默认行为；held = 按住时连着触发
  const tabbing = useTabbing();
  // 按住产生的自动重复只认在看图器里按下的那一下：在「未识别」按空格打开看图器，手还没松开时不能接着往后翻
  const pressedHere = useRef<string | null>(null);
  const pageKey = (fn: () => void, held = true) => (e: KeyboardEvent) => {
    if (!useLightbox.getState().open || !ownsPageKey(e, tabbing.current)) return;
    e.preventDefault();
    if (!e.repeat) pressedHere.current = e.key;
    else if (!held || pressedHere.current !== e.key) return;
    fn();
  };
  // 跳到别处：之前在等下一页时按的「下一张」作废，不然下一页到了会被往后挪一张
  const jump = (i: number) => useLightbox.setState({ index: i, originRect: null, pendingNext: false });
  useHotkey('pagedown', pageKey(() => go(1)), PAGE_KEY);
  useHotkey(['pageup', 'shift+space'], pageKey(() => go(-1)), PAGE_KEY);
  // 空格登记在「暂停 / 继续放映」这一条上（blocks/slots.ts）：放映时暂停 / 继续，平时是下一张（和阅读器一样）
  useEntryHotkey('lightbox.slideshow', slideshow ? pageKey(() => setPaused((p) => !p), false) : pageKey(() => go(1)), PAGE_KEY);
  useHotkey('home', pageKey(() => jump(0), false), PAGE_KEY);
  // End 只在整个列表都载入了才有：后面还有没载入的页时，「最后一张」只能是已载入的最后一张，和顶栏的总数对不上
  useHotkey('end', pageKey(() => jump(useLightbox.getState().ids.length - 1), false), { ...PAGE_KEY, enabled: !hasMore });

  // 引信烧完：等下一张的 960 缩略图解码好再前进，最后一张之后绕回开头
  const advance = () => {
    const s = useLightbox.getState();
    if (!s.open || s.returning || s.ids.length < 2) return;
    const next = (s.index + 1) % s.ids.length;
    void whenDecoded(imageUrl.thumb(s.ids[next]!, 960, findCachedImage(client,s.ids[next]!)?.fileVersion)).then(() => {
      const t = useLightbox.getState();
      // 等的时候被手动翻页或关掉了，就不再自动前进
      if (t.open && !t.returning && t.ids === s.ids && t.index === s.index) useLightbox.setState({ index: next, originRect: null });
    });
  };
  // 放大看细节、切到后台、正在关闭时，引信也停住；助手开着时也停，免得正在问的那张被换走
  const halted = paused || assistantOpen || zoomApi.zoomed || pageHidden || !open || !!returning;

  const rating = actions.rating ?? base?.rating;
  const reason = rating && !revealed.has(id) ? blurReason({ rating, kind: base?.kind }, blurPrefs) : null;
  const blurred = reason !== null;

  // 轨道上的前后一张（lib/pager）：信息用缓存里现成的（网格、列表已经拉过），没有就先空着，翻过去时再拿
  const prevId = ids[index - 1];
  const nextId = ids[index + 1];
  const neighborIds = useMemo(() => [prevId, nextId].filter((x): x is ID => !!x), [prevId, nextId]);
  const neighborMeta = useCachedImages(neighborIds);
  const slideAt = (i: number): StageSlide | undefined => {
    const sid = ids[i];
    if (!sid) return undefined;
    if (i === index)
      return {
        id,
        meta: base,
        blurred,
        blurLabel: reason && rating ? blurLabel(reason, rating) : '',
        onReveal: () => setRevealed((s) => new Set(s).add(id)),
      };
    if (i !== index - 1 && i !== index + 1) return undefined;
    const m = neighborMeta[neighborIds.indexOf(sid)];
    const r = m && !revealed.has(sid) ? blurReason({ rating: m.rating, kind: m.kind }, blurPrefs) : null;
    return {
      id: sid,
      meta: m,
      blurred: r !== null,
      blurLabel: r && m ? blurLabel(r, m.rating) : '',
      onReveal: () => setRevealed((s) => new Set(s).add(sid)),
    };
  };

  const leave = () => putBack();
  const searchTag = (tag: string) => {
    close();
    navigate(`/gallery?q=${encodeURIComponent(tag)}&kind=all`); // 标签跳转看全部类型（BI-10）
  };

  return (
    // 再叠一层黑，亮色主题下也足够暗（看图器始终是深色的）
    <div
      ref={rootRef}
      className={cn('group/lb relative flex size-full transition-colors duration-300', returning ? 'bg-transparent' : 'bg-black/30')}
      data-returning={returning ? '' : undefined}
      data-slideshow={slideshow ? (halted ? 'paused' : 'playing') : undefined}
    >
      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* 背后一团图片主色的柔光，让深色背景不死板 */}
        {base && (
          <div
            key={id}
            aria-hidden
            data-lb-glow
            className="pointer-events-none absolute inset-0 animate-fade-in transition-opacity duration-300 group-data-returning/lb:opacity-0!"
            style={{
              background: `radial-gradient(52% 58% at 50% 50%, ${base.dominantColor} 0%, transparent 72%)`,
              opacity: 0.2,
            }}
          />
        )}

        <TopBar
          index={index}
          total={total ?? ids.length}
          fileName={base?.fileName}
          panelOpen={sheetMode ? sheetExpanded : infoShown}
          onTogglePanel={sheetMode ? toggleSheet : toggleInfo}
          sheet={sheetMode}
          onClose={leave}
          idle={hideChrome}
          playing={slideshow ? !paused : undefined}
          onTogglePlay={() => setPaused((p) => !p)}
          // 顶栏的「归入…」也要 curate：没有时不画
          kind={base && actions.allow.kind ? (actions.kind ?? base.kind) : undefined}
          kindOpen={kindOpen}
          onKindOpenChange={setKindOpen}
          onSetKind={actions.setKind}
          detail={detail}
        />

        <Stage
          index={index}
          count={ids.length}
          slide={slideAt}
          zoomApi={zoomApi}
          direction={direction}
          settled={settled}
          travel={travel}
          hasPrev={index > 0}
          hasNext={index < ids.length - 1 || hasMore}
          loadingNext={pendingNext}
          originRect={originRect}
          returnRect={returning}
          onPrev={() => go(-1)}
          onNext={() => go(1)}
          onBackdropClick={leave}
          slideshow={slideshow ? { crossfade: reduce ? 0.15 : 0.8, idle } : null}
          onTap={() => setChromeHidden((v) => !v)}
          onDismiss={leave}
          onDismissDrag={fade}
          onSwipeUp={
            sheetMode
              ? () => {
                  setChromeHidden(false);
                  setSheetExpanded(true);
                }
              : undefined
          }
        />

        {/* 刚排除 / 移到回收站：原地变暗停一下再换下一张（减少动态时不渐变） */}
        <AnimatePresence>
          {actions.leaving?.id === id && (
            <motion.div
              key="leaving"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduce ? 0 : 0.18 }}
              className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/55"
            >
              <span role="status" className="flex h-9 items-center rounded-full bg-black/60 px-4 text-[13px] text-white ring-1 ring-white/10 backdrop-blur-md">
                {actions.leaving.kind === 'exclude' ? '已排除' : '已移到回收站'} · {modKeyLabel === '⌘' ? '⌘Z' : 'Ctrl+Z'} 撤销
              </span>
            </motion.div>
          )}
        </AnimatePresence>

        <Filmstrip
          ids={ids}
          index={index}
          // 放大时整块画面都要拖动、滚轮缩放，底边也不能让给胶片条；窄屏的底边是信息面板
          hidden={slideshow || !!returning || zoomApi.zoomed || sheetMode}
          onPick={jump}
        />

        {slideshow && ids.length > 1 && (
          <>
            {/* 底部 2px 朱色引信：和 toast 的引信同一个 fuse 动画，烧完换下一张 */}
            <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 z-20 h-[2px]">
              <div
                key={id}
                // 动画写成 class：@theme 里的 keyframes 只有被 animate-[…] 引用到才会输出。
                // 时长按 autoplay 用行内 important 覆盖 —— reduced-motion 的全局规则会把时长压成 0.01ms，否则会连续跳图
                ref={(el) => el?.style.setProperty('animation-duration', `${autoplay}ms`, 'important')}
                className="fuse h-full origin-left animate-[fuse_6s_linear_forwards] bg-shu"
                style={{ animationPlayState: halted ? 'paused' : 'running' }}
                onAnimationEnd={advance}
              />
            </div>
            <AnimatePresence>
              {paused && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  className="pointer-events-none absolute right-6 bottom-5 z-20 flex h-7 items-center gap-1.5 rounded-full bg-black/45 px-3 text-[11.5px] text-white/80 ring-1 ring-white/10 backdrop-blur-md"
                >
                  <Pause className="size-3" />
                  已暂停 · 空格继续
                </motion.div>
              )}
            </AnimatePresence>
          </>
        )}
        {sheetMode && (
          <InfoSheet expanded={sheetExpanded} onExpandedChange={setSheetExpanded} hidden={hideChrome || !!returning}>
            <InfoPanel
              variant="sheet"
              expanded={sheetExpanded}
              base={base}
              detail={detail}
              error={detailQuery.isError ? detailQuery.error : null}
              onRetry={() => void detailQuery.refetch()}
              actions={actions}
              onNavigate={leave}
              onTagClick={searchTag}
            />
          </InfoSheet>
        )}
      </div>

      <AnimatePresence initial={false}>
        {infoShown && !sheetMode && (
          <motion.aside
            key="panel"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: PANEL_W, opacity: 1 }}
            exit={{ width: 0, opacity: 0 }}
            transition={{ duration: 0.34, ease: EASE }}
            className="relative shrink-0 overflow-hidden transition-opacity duration-200 group-data-returning/lb:opacity-0"
            aria-label="图片信息"
          >
            <div
              data-lb-chrome
              className={cn('absolute inset-y-3 right-3 w-[320px] transition-opacity duration-300', hideChrome && 'pointer-events-none opacity-0')}
            >
              <InfoPanel
                base={base}
                detail={detail}
                error={detailQuery.isError ? detailQuery.error : null}
                onRetry={() => void detailQuery.refetch()}
                actions={actions}
                onNavigate={leave}
                onTagClick={searchTag}
              />
            </div>
          </motion.aside>
        )}
      </AnimatePresence>

      {/* 助手附页的插槽：「图 | 信息 | 助手」，助手始终在最右。指针停在附页上时放映的顶栏不淡出 */}
      <div data-lb-chrome className="contents">
        <AssistantDarkroomSlot />
      </div>
    </div>
  );
}

function TopBar({
  index,
  total,
  fileName,
  panelOpen,
  onTogglePanel,
  sheet,
  onClose,
  idle,
  playing,
  onTogglePlay,
  kind,
  kindOpen,
  onKindOpenChange,
  onSetKind,
  detail,
}: {
  index: number;
  total: number;
  fileName: string | undefined;
  panelOpen: boolean;
  onTogglePanel: () => void;
  /** 窄屏：信息是底部面板，按钮是展开 / 收起它 */
  sheet?: boolean;
  onClose: () => void;
  /** 放映时鼠标 2 秒不动、触屏单击图片：淡出 300ms */
  idle?: boolean;
  /** 放映中：true 在放 / false 暂停；undefined = 不是放映 */
  playing?: boolean;
  onTogglePlay?: () => void;
  /** 当前类型；undefined = 详情还没到，不显示「归入」 */
  kind?: ContentKind;
  kindOpen: boolean;
  onKindOpenChange: (open: boolean) => void;
  onSetKind: (kind: ContentKind | 'auto') => void;
  /** 这张图的详情（装的插件的按钮看来源；还没到时不画它们） */
  detail: ImageDetail | undefined;
}) {
  return (
    <div
      data-lb-chrome
      className={cn(
        'pointer-events-none absolute inset-x-0 top-0 z-20 flex h-16 items-center justify-between gap-6 bg-linear-to-b from-black/30 to-transparent pr-4 pl-6 transition-opacity group-data-returning/lb:opacity-0',
        // 触屏让出状态栏；手机竖屏收窄、不写文件名（信息面板里有）
        'touch:box-content touch:pt-[env(safe-area-inset-top)] compact:gap-2 compact:pr-2 compact:pl-4',
        idle ? 'opacity-0 duration-300 [&_*]:pointer-events-none!' : 'duration-200',
      )}
    >
      <div className="pointer-events-auto flex min-w-0 items-baseline gap-4 text-white">
        <span className="flex shrink-0 items-baseline gap-1.5">
          <span className="numeral text-[30px] leading-none tabular compact:text-[26px]">{index + 1}</span>
          <span className="text-[13px] text-white/40 tabular">/ {formatCount(total)}</span>
        </span>
        {fileName && <span className="truncate text-[13px] text-white/55 compact:hidden">{fileName}</span>}
      </div>
      <div className="pointer-events-auto flex shrink-0 items-center gap-1">
        {/* 按钮按登记的顺序（blocks/slots.ts 的 lightbox.toolbar） */}
        <Slot
          id="lightbox.toolbar"
          plugins={<PluginLightboxButtons detail={detail} />}
          render={{
            'lightbox.slideshow': () =>
              playing !== undefined && (
                <LbButton label={playing ? '暂停放映' : '继续放映'} shortcut={shortcutOf('lightbox.slideshow')} onClick={onTogglePlay}>
                  {playing ? <Pause /> : <Play />}
                </LbButton>
              ),
            'lightbox.kind': () =>
              kind && (
                <KindMenu
                  label="把这张归入"
                  current={kind}
                  align="end"
                  open={kindOpen}
                  onOpenChange={onKindOpenChange}
                  onSelect={onSetKind}
                  trigger={
                    <LbButton label="归入…" shortcut={shortcutOf('lightbox.kind')} active={kindOpen}>
                      <Shapes />
                    </LbButton>
                  }
                />
              ),
            'lightbox.assistant': () => <AssistantLightboxButton />,
            'lightbox.info': () => (
              <LbButton
                label={sheet ? (panelOpen ? '收起信息' : '展开信息') : panelOpen ? '收起信息' : '显示信息'}
                shortcut={shortcutOf('lightbox.info')}
                active={panelOpen}
                onClick={onTogglePanel}
              >
                <PanelRight />
              </LbButton>
            ),
            'lightbox.close': () => (
              <LbButton label="关闭" shortcut={shortcutOf('lightbox.close')} onClick={onClose}>
                <X />
              </LbButton>
            ),
          }}
        />
      </div>
    </div>
  );
}

/** 放映时鼠标停了 ms 毫秒就算「闲」；指针停在顶栏 / 信息面板上时不算 */
function useIdle(on: boolean, ms: number) {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    setIdle(false);
    if (!on) return;
    let timer = 0;
    const wake = (e?: Event) => {
      setIdle(false);
      window.clearTimeout(timer);
      if (e?.target instanceof Element && e.target.closest('[data-lb-chrome]')) return;
      timer = window.setTimeout(() => setIdle(true), ms);
    };
    wake();
    window.addEventListener('pointermove', wake);
    window.addEventListener('pointerdown', wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointermove', wake);
      window.removeEventListener('pointerdown', wake);
    };
  }, [on, ms]);
  return idle;
}

function usePageHidden() {
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const on = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return hidden;
}

/**
 * 「停稳」：当前这张换了以后 SETTLE_MS 没再换。刚打开时就是停稳的（打开的那张马上拿原图）；
 * 翻回刚才停稳过的那张也算（它的原图还挂着）。
 */
function useSettled(id: ID): boolean {
  const [settledId, setSettledId] = useState(id);
  const [timer] = useState(() => settleTimer(setSettledId));
  useEffect(() => {
    if (id === settledId) timer.stop();
    else timer.move(id);
  }, [id, settledId, timer]);
  useEffect(() => timer.stop, [timer]);
  return id === settledId;
}

/** 最近一次是往哪边翻的（1 往后 / -1 往前，还没翻过当作往后）。当前这张没换、只是下标跟着列表变了的不算 */
function useTravel(id: ID, index: number): number {
  const last = useRef({ id, index, travel: 1 });
  const s = last.current;
  if (s.id !== id) last.current = { id, index, travel: Math.sign(index - s.index) || s.travel };
  else s.index = index;
  return last.current.travel;
}

/** 最近一次动焦点用的是 Tab（true）还是鼠标 / 触摸（false）：给 ownsPageKey 判断键盘焦点是不是正停在某个控件上 */
function useTabbing() {
  const tabbing = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') tabbing.current = true;
    };
    const onPointer = () => {
      tabbing.current = false;
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPointer, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointer, true);
    };
  }, []);
  return tabbing;
}
