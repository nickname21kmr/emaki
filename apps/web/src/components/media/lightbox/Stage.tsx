import type { ID, ImageItem } from '@emaki/shared';
import { ChevronLeft, ChevronRight, Eye, EyeOff, ImageOff } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Spinner, Tooltip } from '@/components/ui';
import { imageUrl } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useImageRetry } from '@/lib/connection';
import { GESTURE, dismissVisual, dragDecision } from '@/lib/gestures';
import { isTypingTarget } from '@/lib/hotkeys';
import { EASE_OUT } from '@/lib/motion';
import { PagerTrack } from '@/lib/pager/PagerTrack';
import { usePager } from '@/lib/pager/usePager';
import { useTouchZoom } from '@/lib/pager/useTouchZoom';
import { clampPan, zoomAround, type Zoom, type ZoomApi, type ZoomBounds } from '@/lib/pager/zoom';
import type { LightboxRect } from '@/lib/stores';
import { stagePadding, useViewport } from '@/lib/viewport';
import { wantsFull } from './cache';
import { patchable } from '@/lib/points';

export type StageMeta = Pick<ImageItem, 'width' | 'height' | 'rating' | 'dominantColor' | 'fileName'> & Partial<Pick<ImageItem, 'modifiedAt' | 'fileVersion'>>;

/** 轨道上的一张：当前这张和前后各一张（前后的用缓存里现成的信息，没有就先空着） */
export interface StageSlide {
  id: ID;
  meta: StageMeta | undefined;
  /** 是否模糊（敏感分级 + 偏好 + 没点过「显示」） */
  blurred: boolean;
  /** 模糊原因：分级名 / 照片 / 文字 */
  blurLabel: string;
  onReveal: () => void;
}

const EASE = EASE_OUT;
/** 从格子里拿起到居中的时长（秒） */
const LIFT_S = 0.46;
/** 刚打开的这段时间里（毫秒），双击的第二下不算数：Windows 的双击间隔默认 500，慢一点的双击也要挡住 */
const OPEN_GUARD_MS = 600;
/**
 * 原图显出来的时长，按它解码好的那一刻定（三个值依次是 imgClass 里 transition 的 opacity、filter、scale，揭开模糊的时长不动）：
 * 拿起途中就好了的，落定时淡入短一点（它已经在后面等了一阵）；摆在旁边、看不见的直接换上，滑进来时已经是清晰的；
 * 其余（翻到以后才好的、放映）照常 500 ms
 */
const FULL_FADE = { lifted: '180ms, 500ms, 500ms', aside: '0ms, 500ms, 500ms' } as const;
const plateTransform = ({ x, y, scale }: { x: number; y: number; scale: number }) =>
  `translate3d(${x}px, ${y}px, 0) scale(${scale})`;

/** 「适应窗口」的尺寸：不放大小图（最多 1:1） */
function fitBox(meta: StageMeta | undefined, availW: number, availH: number) {
  const fit = meta && availW > 0 && availH > 0 ? Math.min(availW / meta.width, availH / meta.height, 1) : 0;
  return { fit, boxW: meta ? Math.round(meta.width * fit) : 0, boxH: meta ? Math.round(meta.height * fit) : 0 };
}

/**
 * 看图器的舞台：居中显示图片，先缩略图再换原图；滚轮 / 双击缩放，放大后拖动平移。
 * 点击图片外的空白处关闭（按下、松开都在空白处才算）。
 * 翻页和触屏缩放和阅读器是同一份（lib/pager）：前后一张摆在轨道上，←→、箭头、拖动、触控板左右滑都是轨道滑一格，胶片条跳页直接换；
 * 捏合 / 双击缩放、放大后拖动平移、单击切换界面（useTouchZoom）。看图器自己的：下滑关闭（跟手缩小变淡，过阈值放回网格）、
 * 上滑展开信息（窄屏的底部面板）、从格子里拿起和放回、放映时交叉淡化（这时不摆前后张）、鼠标滚轮缩放和拖动平移。
 * 图片四周的留白按窗口和输入方式定（lib/viewport.ts 的 stagePadding：电脑上左右给箭头留 84、上下 68，触屏窄屏铺满宽度）。
 * 原图按「停没停稳」挂（settled，见 cache.ts 的 wantsFull）：停稳以后当前张和前进方向的那一张才挂，挂上就留着；
 * 按住方向键快翻时每一格只有缩略图（垫一层网格里现成的 480，再叠 960）。
 */
/** 看图器的大图是内部点 component:lightbox.Stage（第 3 层插件能改，lib/points.tsx） */
export const Stage = patchable('component:lightbox.Stage', StageView);

function StageView({
  index,
  count,
  slide,
  zoomApi,
  direction,
  settled,
  travel,
  hasPrev,
  hasNext,
  loadingNext,
  originRect,
  returnRect,
  onPrev,
  onNext,
  onBackdropClick,
  slideshow,
  onTap,
  onDismiss,
  onDismissDrag,
  onSwipeUp,
}: {
  /** 当前是第几张、一共几张（轨道的格子） */
  index: number;
  count: number;
  /** 第 i 张：当前这张一定有，前后的没有就先空着 */
  slide: (i: number) => StageSlide | undefined;
  zoomApi: ZoomApi;
  /** 切换方向（-1 / 0 / 1）：前后张没摆在轨道上时（跳页、信息还没到），新图从哪边进来 */
  direction: number;
  /** 停稳了（换图以后一小会儿没再换）：这时才挂原图 */
  settled: boolean;
  /** 最近一次往哪边翻的（-1 / 1）：停稳后前进方向的那一张也先挂上原图 */
  travel: number;
  hasPrev: boolean;
  hasNext: boolean;
  /** 在已加载的最后一张往后翻，正在等下一页 */
  loadingNext?: boolean;
  /** 打开时点中的格子位置：从那里放大出来（SEL-12）；切换后为 null */
  originRect?: LightboxRect | null;
  /** 正在放回：缩回这一格 */
  returnRect?: LightboxRect | null;
  onPrev: () => void;
  onNext: () => void;
  onBackdropClick: () => void;
  /** 放映中（SEL-16）：新旧图交叉淡化 crossfade 秒；idle = 鼠标停了，箭头和光标一起藏起来 */
  slideshow?: { crossfade: number; idle: boolean } | null;
  /** 触屏单击：切换界面（顶栏、信息面板） */
  onTap?: () => void;
  /** 触屏下滑过了阈值：关闭 */
  onDismiss?: () => void;
  /** 触屏下滑过程中的进度（0–1），null = 复原 */
  onDismissDrag?: (progress: number | null) => void;
  /** 触屏 1 倍时上滑 */
  onSwipeUp?: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  // 下滑关闭时跟手往下缩小的那一层（只包着当前这张）
  const dismissRef = useRef<HTMLDivElement | null>(null);
  const size = useElementSize(stageRef);
  const { zoom, setZoom, reset, zoomed } = zoomApi;
  const pad = stagePadding(useViewport());
  const current = slide(index);
  const meta = current?.meta;

  const availW = Math.max(0, size.w - pad.x * 2);
  const availH = Math.max(0, size.h - pad.y * 2);
  const { fit, boxW, boxH } = fitBox(meta, availW, availH);
  // 至少能放到 4 倍，大图至少能看到原始像素的 200%
  const maxScale = fit > 0 ? Math.max(4, 2 / fit) : 4;
  const bounds: ZoomBounds = { boxW, boxH, stageW: size.w, stageH: size.h, maxScale };
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;

  // 相对舞台中心的坐标
  const toStage = (clientX: number, clientY: number) => {
    const rect = stageRef.current!.getBoundingClientRect();
    return { px: clientX - rect.left - rect.width / 2, py: clientY - rect.top - rect.height / 2 };
  };

  // 下滑关闭（看图器自己的）：方向锁定和翻页是同一处（useSwipePager 的 vertical）
  const setDismiss = (transform: string, ms = 0) => {
    const el = dismissRef.current;
    if (!el) return;
    el.style.transition = ms ? `transform ${ms}ms var(--ease-out-soft)` : 'none';
    el.style.transform = transform;
  };
  const pager = usePager({
    pos: index,
    hasPrev,
    hasNext,
    disabled: zoomed || !!returnRect || !!slideshow,
    onForward: onNext,
    onBack: onPrev,
    vertical: {
      move: (dx, dy) => {
        if (dy <= 0) return;
        const v = dismissVisual(dy, boundsRef.current.stageH);
        setDismiss(`translate3d(${dx * 0.5}px, ${dy}px, 0) scale(${v.scale})`);
        onDismissDrag?.(v.progress);
      },
      end: (dy, vy) => {
        if (dy > 0 && dragDecision(dy, vy, boundsRef.current.stageH)) {
          // 跟手层缩回原位的同时，图片飞回网格（putBack）；背景保持淡着，交给关闭时的淡出
          setDismiss('', 300);
          onDismiss?.();
        } else if (dy > 0) {
          setDismiss('', 220);
          onDismissDrag?.(null);
        } else if (dy < -GESTURE.dismissMax / 2) onSwipeUp?.();
      },
      cancel: () => {
        setDismiss('', 220);
        onDismissDrag?.(null);
      },
    },
  });

  // 双击放到原始像素 100%（小图至少 2.5 倍），放大着就还原
  const zoomToggle = (px: number, py: number) => {
    if (!fit) return;
    if (zoomed) return reset();
    setZoom((z: Zoom) => zoomAround(z, Math.max(2.5, 1 / fit), px, py, boundsRef.current, true));
  };
  const touchZoom = useTouchZoom({
    zoom: zoomApi,
    stageRef,
    bounds: () => (boundsRef.current.boxW ? boundsRef.current : null),
    onTap: () => onTap?.(),
    onDoubleTap: (p) => zoomToggle(p.x, p.y),
    onPinchStart: pager.cancel,
  });
  /** 最近一次触摸的时间：随后浏览器补发的 click / dblclick 不当成鼠标点击 */
  const touchedAt = useRef(0);
  const fromTouch = () => performance.now() - touchedAt.current < 700;

  // 滚轮：触控板左右滑是翻页（和阅读器同一份），其余是缩放。要 non-passive 监听才能阻止页面默认行为
  const wheelPage = useRef(pager.onWheel);
  wheelPage.current = zoomed ? () => false : pager.onWheel;
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (wheelPage.current(e)) return;
      const b = boundsRef.current;
      if (!b.boxW) return;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left - rect.width / 2;
      const py = e.clientY - rect.top - rect.height / 2;
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      setZoom((z: Zoom) => zoomAround(z, z.scale * Math.exp(-delta * 0.0022), px, py, b, false));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setZoom]);

  // + / - / 0：以中心缩放 / 还原（'+' 是组合键分隔符，useHotkey 表达不了，这里自己监听）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      const b = boundsRef.current;
      if (e.key === '+' || e.key === '=') setZoom((z: Zoom) => zoomAround(z, z.scale * 1.4, 0, 0, b, true));
      else if (e.key === '-' || e.key === '_') setZoom((z: Zoom) => zoomAround(z, z.scale / 1.4, 0, 0, b, true));
      else if (e.key === '0') reset();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setZoom, reset]);

  // 鼠标拖动平移（放大时）
  const drag = useRef<{ sx: number; sy: number; x0: number; y0: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState(false);
  // 鼠标这一下是在哪按下的：按下、松开都在空白处（没拖走）才算点背景。
  // 在图上按下、拖到图外松开，click 会派发到两处的共同祖先（舞台）上，只看 click 的 target 分不出来
  const pressed = useRef<{ x: number; y: number; onBackdrop: boolean } | null>(null);
  // 打开的时刻。双击格子打开时，第二下落在刚飞出来的图版上（dblclick）或者背景上（detail 是 2 的 click），都不算数。
  // 比的是第二下按下的时刻（事件自带的 timeStamp）：打开那一下主线程忙着挂载，第二下排队等到处理时可能已经过了 600 ms
  const openedAt = useRef(performance.now());
  const lastPressAt = useRef(-Infinity);
  const justOpened = () => lastPressAt.current - openedAt.current < OPEN_GUARD_MS;

  const onMouseDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !zoomed) return;
    if ((e.target as Element).closest('button')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { sx: e.clientX, sy: e.clientY, x0: zoom.x, y0: zoom.y, moved: false };
    setDragging(true);
  };
  const onMouseMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) > 3) d.moved = true;
    setZoom((z: Zoom) => clampPan({ ...z, x: d.x0 + dx, y: d.y0 + dy, smooth: false }, boundsRef.current));
  };
  const endDrag = () => {
    if (!drag.current) return;
    suppressClick.current = drag.current.moved;
    drag.current = null;
    setDragging(false);
  };
  const onDoubleClick = (e: React.MouseEvent) => {
    // 触屏的双击由手势处理，浏览器补发的 dblclick 不再算一次；双击打开的第二下也不是要放大
    if (fromTouch() || justOpened()) return;
    const { px, py } = toStage(e.clientX, e.clientY);
    zoomToggle(px, py);
  };
  /** 触屏先给缩放（捏合、放大后的拖动、点按），剩下的一根手指的滑动给翻页和下滑关闭；鼠标走上面的拖动平移 */
  const route = (e: React.PointerEvent<HTMLDivElement>, touch: () => void, mouse: () => void) => {
    if (e.pointerType !== 'touch') return mouse();
    touchedAt.current = performance.now();
    touch();
  };

  const percent = Math.round(zoom.scale * fit * 100);

  // 从格子里「拿起」：第一张从格子的位置和大小放大到居中（SEL-12）
  const stageRect = stageRef.current?.getBoundingClientRect();
  const toRect = (r: LightboxRect) =>
    stageRect && boxW > 0
      ? {
          x: r.left + r.width / 2 - (stageRect.left + size.w / 2),
          y: r.top + r.height / 2 - (stageRect.top + size.h / 2),
          scale: Math.max(r.width / boxW, r.height / boxH),
        }
      : null;
  const from = originRect ? toRect(originRect) : null;
  const back = returnRect ? toRect(returnRect) : null;
  // 拿起的动画等第一帧画出来再起跑：打开那一下主线程要挂上整个看图器（几十毫秒），
  // 动画若在那时就开始计时，第一帧已经走掉一截，看起来是从格子里「跳」出来的。
  // 落定之前原图先不换上去：大图第一次上屏要传一整张纹理给 GPU，放在动画中间就是一顿
  const [liftedFor, setLiftedFor] = useState<LightboxRect | null>(null);
  const [landedFor, setLandedFor] = useState<LightboxRect | null>(null);
  useEffect(() => {
    if (!originRect) return;
    openedAt.current = performance.now();
    let timer = 0;
    const frame = requestAnimationFrame(() => {
      setLiftedFor(originRect);
      timer = window.setTimeout(() => setLandedFor(originRect), LIFT_S * 1000);
    });
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [originRect]);
  const holding = !!from && liftedFor !== originRect;
  const lifting = !!originRect && landedFor !== originRect;
  const idle = !!slideshow?.idle;

  // 垫在图版最下面的缩略图，960 和原图到之前先有画面。从网格点开的那一张用网格那一档（已经解码好，拿起时不会白一下），
  // 之后按 id 认它：翻走、翻回来都不换地址。别的图版垫 480（全库都有，网格里多半已经在内存）。
  // 放映时不垫：换片前 960 已经解码好了
  const lifted = useRef<{ id: ID; thumb: 240 | 480 | 960 } | null>(null);
  if (originRect?.thumb && current) lifted.current = { id: current.id, thumb: originRect.thumb };
  const underlayOf = (id: ID) => (lifted.current?.id === id ? lifted.current.thumb : slideshow ? undefined : 480);

  /** 第 i 张的图版。当前这张接拿起 / 放回、缩放、双击；前后张只是摆着（滑进来时还是同一个元素，不重新加载） */
  const plate = (i: number, isCurrent: boolean) => {
    const sl = slide(i);
    if (!sl?.meta) return null;
    const box = isCurrent ? { fit, boxW, boxH } : fitBox(sl.meta, availW, availH);
    if (!(box.fit > 0)) return null;
    // 挂上来时就是当前这张（打开、跳页、前后张没摆上）：从格子里拿起，或者从切换的方向淡入；作为前后张挂上来的直接在位
    const initial = !isCurrent
      ? { opacity: 1, x: 0, y: 0, scale: 1 }
      : from
        ? { opacity: 1, ...from }
        : slideshow
          ? { opacity: 0, x: 0, y: 0, scale: 1 }
          : { opacity: 0, x: direction * 28, y: 0, scale: direction ? 1 : 0.985 };
    const target = isCurrent ? (back ?? { x: 0, y: 0, scale: returnRect ? 0.96 : 1 }) : { x: 0, y: 0, scale: 1 };
    const hold = isCurrent && holding;
    return (
      <motion.div
        key={sl.id}
        // A single transform lets Motion use the browser's compositor animation.
        // Separate x/y/scale values require JS frames and stall when detail UI mounts.
        initial={{ opacity: initial.opacity, transform: plateTransform(initial) }}
        animate={{ opacity: hold ? initial.opacity : isCurrent && returnRect && !back ? 0 : 1, transform: plateTransform(hold ? initial : target) }}
        exit={{ opacity: 0 }}
        transition={{ duration: isCurrent && returnRect ? 0.3 : isCurrent && originRect ? LIFT_S : (slideshow?.crossfade ?? 0.42), ease: slideshow ? 'linear' : EASE }}
        className="pointer-events-auto absolute"
        style={{ left: (size.w - box.boxW) / 2, top: (size.h - box.boxH) / 2, width: box.boxW, height: box.boxH }}
      >
        <div
          className={cn('size-full', isCurrent && !zoomed && !idle && 'cursor-zoom-in')}
          onDoubleClick={isCurrent ? onDoubleClick : undefined}
          style={
            isCurrent
              ? {
                  transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})`,
                  transition: zoom.smooth ? 'transform 320ms var(--ease-out-soft)' : 'none',
                  willChange: 'transform',
                }
              : undefined
          }
        >
          <StageImage
            key={`${sl.id}:${sl.meta.modifiedAt ?? ''}`}
            id={sl.id}
            meta={sl.meta}
            blurred={sl.blurred}
            blurLabel={sl.blurLabel}
            onReveal={sl.onReveal}
            underlay={underlayOf(sl.id)}
            flat={isCurrent && !!returnRect}
            slide={!!slideshow}
            holdFull={isCurrent && lifting}
            // 放映时只有当前这一张，照旧一挂上就拿原图
            loadFull={!!slideshow || wantsFull({ settled, offset: i - index, travel, pixels: sl.meta.width * sl.meta.height })}
            priority={isCurrent ? 'high' : 'low'}
          />
        </div>
      </motion.div>
    );
  };

  return (
    <div
      ref={stageRef}
      className={cn(
        'group/stage relative min-h-0 min-w-0 flex-1 touch-none overflow-hidden select-none',
        zoomed ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : idle && 'cursor-none',
      )}
      onPointerDown={(e) => {
        if (e.pointerType !== 'touch') {
          pressed.current = { x: e.clientX, y: e.clientY, onBackdrop: e.target === e.currentTarget };
          lastPressAt.current = e.timeStamp;
        }
        route(e, () => void (touchZoom.handlers.onPointerDown(e) || pager.handlers.onPointerDown(e)), () => onMouseDown(e));
      }}
      onPointerMove={(e) => route(e, () => void (touchZoom.handlers.onPointerMove(e) || pager.handlers.onPointerMove(e)), () => onMouseMove(e))}
      onPointerUp={(e) => route(e, () => void (touchZoom.handlers.onPointerUp(e) || pager.handlers.onPointerUp(e)), endDrag)}
      onPointerCancel={(e) => route(e, () => void (touchZoom.handlers.onPointerCancel(e) || pager.handlers.onPointerCancel()), endDrag)}
      onClick={(e) => {
        // 触屏的点按由手势处理（单击切换界面，不关闭）
        if (fromTouch()) return;
        const press = pressed.current;
        pressed.current = null;
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        if (e.target !== e.currentTarget || zoomed) return;
        // 不是在空白处按下的，或者按下以后拖走了：不算点背景（Esc 和 × 还在）
        if (!press?.onBackdrop || Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 5) return;
        // 双击格子打开时，图版已经从鼠标底下飞走，第二下落在背景上
        if (e.detail > 1 && justOpened()) return;
        onBackdropClick();
      }}
      onDoubleClick={(e) => {
        // 放大着时鼠标一按下就被舞台抓住（拖动平移），dblclick 派发在舞台上、到不了图版：在这里还原
        if (zoomed && e.target === e.currentTarget && !fromTouch()) reset();
      }}
    >
      {/* 放映时旧图留在原位淡出，新图同时淡入（交叉淡化），不摆前后张；平时是轨道（lib/pager）。
          轨道和每一格自己不接点击（点空白处还是点在舞台上），图版接 */}
      {slideshow ? (
        <div className="pointer-events-none absolute inset-0">
          <AnimatePresence>{plate(index, true)}</AnimatePresence>
        </div>
      ) : (
        <PagerTrack
          pager={pager}
          pos={index}
          count={count}
          keyOf={(i) => slide(i)?.id ?? `#${i}`}
          className="pointer-events-none"
          render={(i, isCurrent) => (
            // 下滑关闭跟手的那一层：每一格都包一层（结构一样，滑到当前时还是同一个元素），只有当前这格接 ref
            <div ref={isCurrent ? dismissRef : undefined} className="pointer-events-none absolute inset-0">
              {plate(i, isCurrent)}
            </div>
          )}
        />
      )}
      {!(meta && fit > 0) && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <Spinner className="size-5 text-white/50" />
        </div>
      )}

      <NavArrow dir={-1} hidden={!hasPrev || !!returnRect} idle={idle} onClick={onPrev} />
      <NavArrow dir={1} hidden={!hasNext || !!returnRect} idle={idle} onClick={onNext} loading={loadingNext} />

      <AnimatePresence>
        {zoomed ? (
          <motion.button
            key="zoom"
            type="button"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.25, ease: EASE }}
            onClick={reset}
            className="absolute bottom-5 left-1/2 z-10 flex h-8 -translate-x-1/2 items-center gap-2 rounded-full bg-black/45 px-3.5 text-xs text-white/85 ring-1 ring-white/10 backdrop-blur-md transition-colors hover:bg-black/60"
          >
            <span className="font-medium tabular">{percent}%</span>
            <span className="text-white/45 touch:hidden">点击或按 0 还原</span>
            <span className="hidden text-white/45 touch:inline">点这里或双击还原</span>
          </motion.button>
        ) : (
          <motion.div
            key="hint"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className={cn(
              'pointer-events-none absolute bottom-6 left-1/2 z-10 -translate-x-1/2 text-[11px] whitespace-nowrap text-white/0 transition-colors duration-500',
              !idle && 'group-hover/stage:text-white/35',
            )}
          >
            {slideshow ? '放映中 · 空格暂停 · ← → 切换 · Esc 退出' : '滚轮缩放 · 双击放大 · ← → 或空格切换 · I 信息'}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * 下载完先 decode() 再显示：直接换上去的话，大 JPEG 的解码落在合成器光栅化里（几十到上百毫秒），
 * 正赶上拿起动画就卡一下。decode() 在后台解完，换上去时已经是现成的位图；解不了也照样显示。
 */
function showDecoded(img: HTMLImageElement, show: () => void) {
  void img
    .decode()
    .catch(() => {})
    .then(show);
}

/**
 * 一张图：主色占位 → 垫底的缩略图 → 960 缩略图 → 原图淡入。按 id 重新挂载，加载状态天然隔离。
 * 原图等 loadFull 才挂，挂上就留着：翻走再翻回来还是现成的，不重新加载。
 */
function StageImage({
  id,
  meta,
  blurred,
  blurLabel,
  onReveal,
  underlay,
  flat,
  slide,
  holdFull,
  loadFull,
  priority,
}: {
  id: ID;
  meta: StageMeta;
  blurred: boolean;
  blurLabel: string;
  onReveal: () => void;
  /** 垫在最下面的缩略图宽度：从网格拿起的是网格里那一档，别的是 480 */
  underlay?: 240 | 480 | 960;
  /** 放回时去掉投影 */
  flat?: boolean;
  /** 放映中：外层已经在交叉淡化，缩略图（已预先解码）直接出现，不再叠一层淡入 */
  slide?: boolean;
  /** 拿起动画还没落定：原图下好了也先不换上去 */
  holdFull?: boolean;
  /** 现在可以挂原图了（停稳以后的当前张和前进方向的那一张） */
  loadFull: boolean;
  /** 正在看的这张 high：网格里几十张缩略图同时在下载时，它不用排队；前后摆着的 low，不和它抢 */
  priority: 'high' | 'low';
}) {
  const [underlayLoaded, setUnderlayLoaded] = useState(false);
  const [thumbLoaded, setThumbLoaded] = useState(false);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [fullMounted, setFullMounted] = useState(loadFull);
  if (loadFull && !fullMounted) setFullMounted(true);
  // 图解码好的那一刻它在哪（摆在旁边、还在拿起途中）决定怎么显出来，见 FULL_FADE
  const live = useRef({ holdFull, priority });
  live.current = { holdFull, priority };
  const [thumbAside, setThumbAside] = useState(false);
  const [fullFade, setFullFade] = useState<string>();
  // 电脑断开那一会儿加载失败的，重新连上后换个地址重新加载（lib/connection.ts）
  const thumb = useImageRetry(imageUrl.thumb(id, 960, meta.fileVersion));
  const full = useImageRetry(imageUrl.file(id, meta.modifiedAt));
  const [failedFull, setFailedFull] = useState<string | null>(null);
  const fullFailed = failedFull === full.src;
  const fullShown = fullLoaded && !holdFull;
  // 网格刚显示过的缩略图挂上时就是 complete，onLoad 可能来不及接：挂载时看一眼，主色底就不用闪那一帧
  const underlayRef = useCallback((el: HTMLImageElement | null) => {
    if (el?.complete && el.naturalWidth > 0) setUnderlayLoaded(true);
  }, []);

  const imgClass = cn(
    'absolute inset-0 size-full object-contain transition-[opacity,filter,scale] duration-500 ease-[var(--ease-out-soft)]',
    blurred && 'scale-110 blur-3xl saturate-150',
  );

  return (
    <div
      className={cn(
        'relative size-full overflow-hidden rounded-[3px] transition-shadow duration-300',
        !flat && 'shadow-[0_40px_120px_-30px_rgb(0_0_0/0.8)]',
      )}
      style={{ backgroundColor: underlayLoaded || thumbLoaded || fullShown ? undefined : meta.dominantColor }}
    >
      {underlay && !fullShown && (
        <img
          ref={underlayRef}
          src={imageUrl.thumb(id, underlay, meta.fileVersion)}
          alt=""
          draggable={false}
          // 很小、后端有现成的：不管在哪一格都先拿，快翻时至少有它
          fetchPriority="high"
          onLoad={() => setUnderlayLoaded(true)}
          className={imgClass}
        />
      )}
      <img
        src={thumb.src}
        alt=""
        draggable={false}
        fetchPriority={priority}
        onLoad={(e) =>
          showDecoded(e.currentTarget, () => {
            setThumbAside(live.current.priority === 'low');
            setThumbLoaded(true);
          })
        }
        onError={thumb.onError}
        className={cn(
          imgClass,
          // 原图淡入完成后再隐藏缩略图，避免透明 PNG 叠出重影
          thumbLoaded && !fullShown ? 'opacity-100' : 'opacity-0',
          fullShown && 'delay-300',
        )}
        style={fullShown ? undefined : slide ? { transitionDuration: '0ms' } : thumbAside ? { transitionDuration: FULL_FADE.aside } : undefined}
      />
      {fullMounted && !fullFailed && (
        <img
          src={full.src}
          alt={meta.fileName}
          draggable={false}
          decoding="async"
          fetchPriority={priority}
          onLoad={(e) =>
            showDecoded(e.currentTarget, () => {
              setFullFade(live.current.priority === 'low' ? FULL_FADE.aside : live.current.holdFull ? FULL_FADE.lifted : undefined);
              setFullLoaded(true);
            })
          }
          onError={() => {
            setFailedFull(full.src);
            full.onError();
          }}
          className={cn(imgClass, fullShown ? 'opacity-100' : 'opacity-0')}
          style={fullFade ? { transitionDuration: fullFade } : undefined}
        />
      )}

      {fullMounted && !fullLoaded && !fullFailed && (
        <div className="pointer-events-none absolute right-3 bottom-3 animate-[fade-in_0.3s_0.6s_both]">
          <Spinner className="size-4 text-white/70 drop-shadow" />
        </div>
      )}
      {fullFailed && (
        <div className="pointer-events-none absolute top-3 left-3 flex h-6 items-center gap-1.5 rounded-full bg-black/45 px-2.5 text-[11px] text-white/85 backdrop-blur-md">
          <ImageOff className="size-3.5" />
          原图读取失败，显示的是缩略图
        </div>
      )}

      <AnimatePresence>
        {blurred && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3 }}
            className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-white"
          >
            <span className="flex size-12 items-center justify-center rounded-full bg-black/25 ring-1 ring-white/20 backdrop-blur-md">
              <EyeOff className="size-5" />
            </span>
            <div className="text-center">
              <div className="text-sm font-medium drop-shadow">{blurLabel} · 已模糊</div>
              <div className="mt-1 text-xs text-white/65 drop-shadow">只对这一张生效，关掉看图器后恢复</div>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onReveal();
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              className="flex h-9 items-center gap-2 rounded-full bg-white/18 px-4 text-[13px] font-medium ring-1 ring-white/30 backdrop-blur-md transition-colors hover:bg-white/28"
            >
              <Eye className="size-4" />
              显示
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function NavArrow({
  dir,
  hidden,
  idle,
  onClick,
  loading,
}: {
  dir: -1 | 1;
  hidden: boolean;
  /** 放映时鼠标停了：连悬停也不显示 */
  idle?: boolean;
  onClick: () => void;
  loading?: boolean;
}) {
  if (hidden) return null;
  const label = dir < 0 ? '上一张' : '下一张';
  return (
    <Tooltip content={label} shortcut={dir < 0 ? '←' : '→'} side={dir < 0 ? 'right' : 'left'}>
      <button
        type="button"
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className={cn(
          // 触屏上左右滑切换，不放悬停才出现的箭头（透明的箭头也会挡住点按）
          'absolute top-1/2 z-10 flex size-11 -translate-y-1/2 items-center justify-center rounded-full touch:hidden',
          'bg-white/8 text-white/80 ring-1 ring-white/10 backdrop-blur-md transition-[opacity,background-color,color,scale] duration-200',
          loading
            ? 'opacity-100'
            : idle
              ? 'pointer-events-none opacity-0'
              : 'opacity-0 group-hover/stage:opacity-100 hover:bg-white/16 hover:text-white focus-visible:opacity-100 active:scale-95',
          dir < 0 ? 'left-5' : 'right-5',
        )}
      >
        {loading ? <Spinner className="size-4" /> : dir < 0 ? <ChevronLeft className="size-5" /> : <ChevronRight className="size-5" />}
      </button>
    </Tooltip>
  );
}

function useElementSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}
