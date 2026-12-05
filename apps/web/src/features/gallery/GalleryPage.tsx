import type { ContentKind, ImageItem, LibrarySummary } from '@emaki/shared';
import { ArrowRight, FolderPlus, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { PageBody, PageHeader } from '@/components/layout/PageHeader';
import { useScrollContainer } from '@/components/layout/ScrollContainer';
import { ImageGrid, ImageGridSkeleton, SelectButton } from '@/components/media/ImageGrid';
import { SendToComputerButton, SendToComputerTip } from './components/SendToComputer';
import { KindBadge } from '@/components/media/KindBadge';
import { KIND_LABEL, kindTotal } from '@/lib/kinds';
import { KindIndex } from '@/features/annex/KindIndex';
import { Button, EmptyState, ErrorState, Skeleton } from '@/components/ui';
import { cn } from '@/lib/cn';
import { formatBytes, formatCount } from '@/lib/format';
import { useArtists, useImagesInfinite, useSettings, useSummary } from '@/lib/queries';
import { useCanVisit } from '@/pages';
import { usePrefs, useSelection } from '@/lib/stores';
import { ArtistMenu } from './components/ArtistMenu';
import { GalleryToolbar, GalleryViewControls } from './components/GalleryToolbar';
import { GridFooter } from './components/GridStates';
import { SelectionBar } from './components/SelectionBar';
import { useGalleryParams } from './useGalleryParams';
import { usePoseEnabled, usePoseSimilarInfinite, usePoseWearLow } from '@/features/pose/client';
import { PoseEntryLazy, PoseLowMark, PoseWearEntryLazy } from '@/features/pose/lazy';
import { Slot } from '@/blocks/Slot';

const SCOPE = 'gallery';

/**
 * 图库：浏览插画、批量整理。默认只看插画（D2），截图、漫画等在「别册」；类型在工具条最前面切换。
 * 筛选状态在 URL 里（见 useGalleryParams），多选状态在 useSelection（scope = gallery）。
 */
export function GalleryPage() {
  const { filters, query, update, hasFilters, clearFilters, customThemes } = useGalleryParams();
  // 按画师看时标题用显示名（日文名），列表里没有就用标签
  const artistsQ = useArtists(!!filters.artist);
  // 地址里的标签可能已经不是谁的代表了（恢复自动合并、撤销拆开、Danbooru 同步后重新归组）：按它现在所在的人显示，并改地址
  const exact = filters.artist ? artistsQ.data?.find((a) => a.tag === filters.artist) : undefined;
  const owner = filters.artist && !exact ? artistsQ.data?.find((a) => a.tags.includes(filters.artist!)) : undefined;
  const artist = exact ?? owner;
  const artistName = artist?.name;
  useEffect(() => {
    if (owner && !artistsQ.isPlaceholderData) update({ artist: owner.tag });
  }, [owner, artistsQ.isPlaceholderData, update]);
  // 张数读汇总接口（别册张数由服务端算，附录 #28）
  const counts = useSummary().data?.images;
  const { data: settings } = useSettings();
  const canVisit = useCanVisit();
  const rowHeight = usePrefs((s) => s.gridRowHeight);
  // 「找同姿势的图」：列表换成姿势相近的那一串（同一类里按和那张图的骨架距离排）
  const poseOn = usePoseEnabled();
  const liked = usePoseSimilarInfinite(filters.poseLike);
  // 按 PoseWear 姿势找图：低置信的格子做个小记号
  const lowIds = usePoseWearLow(filters.pwPose);
  const plain = useImagesInfinite(query, !filters.poseLike);
  const list = filters.poseLike ? liked : plain;
  const images = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const total = list.data?.pages[0]?.total ?? 0;
  const scrollRef = useScrollContainer();
  const navigate = useNavigate();

  // 换筛选：回到顶部，并清空多选（选中的图可能已经不在当前结果里了）
  const queryKey = JSON.stringify([query, filters.poseLike]);
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    scrollRef.current?.scrollTo({ top: 0 });
    clearGallerySelection();
  }, [queryKey, scrollRef]);

  // 离开图库时不留下「幽灵选择」
  useEffect(() => clearGallerySelection, []);

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const libraryEmpty = counts?.total === 0 && !hasFilters;
  // 文件夹都在，只是全停用了：别再叫人「添加文件夹」
  const roots = settings?.libraryRoots ?? [];
  const allRootsDisabled = roots.length > 0 && roots.every((r) => !r.enabled);
  const onlyIllust = Array.isArray(filters.kind) && filters.kind.length === 1 && filters.kind[0] === 'illustration';
  // 混着看好几类时，非插画带类型小标记
  const showKind = !onlyIllust && !(Array.isArray(filters.kind) && filters.kind.length === 1);
  // 格子是 memo 的：函数引用不变，翻下一页、收藏后列表更新时不用整屏重渲染
  const renderBadges = useMemo(
    () =>
      showKind || lowIds.size
        ? (img: ImageItem) => (
            <>
              {showKind && <KindBadge kind={img.kind} />}
              {lowIds.has(img.id) && <PoseLowMark />}
            </>
          )
        : undefined,
    [showKind, lowIds],
  );

  let body: ReactNode;
  if (list.isError && images.length === 0) {
    body = <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  } else if (list.isPending) {
    body = <ImageGridSkeleton rows={Math.max(3, Math.ceil(900 / rowHeight))} rowHeight={rowHeight} />;
  } else if (images.length === 0) {
    body = libraryEmpty && allRootsDisabled ? (
      <EmptyState
        glyph="停"
        title="图库文件夹都停用了"
        description="停用的文件夹不参与浏览、统计和扫描。到设置里重新启用，原来的图和整理结果都还在。"
        action={
          canVisit('/settings#library') && (
            <Button variant="primary" onClick={() => navigate('/settings#library')}>
              去启用
            </Button>
          )
        }
      />
    ) : libraryEmpty ? (
      <EmptyState
        glyph="画"
        title="图库还是空的"
        description="添加一个存放插画的文件夹，Emaki 会在本地扫描、识别角色并整理它们。这些本机任务不上传图片。"
        action={
          canVisit('/settings') && (
            <Button variant="primary" icon={<FolderPlus className="size-4" />} onClick={() => navigate('/settings')}>
              添加图片文件夹
            </Button>
          )
        }
      />
    ) : (
      <EmptyState
        glyph="无"
        title={filters.q ? `没有找到「${filters.q}」` : `没有符合条件的${kindNoun(filters.kind)}`}
        description={
          filters.poseLike
            ? '那张图还没有能比的姿势（没提取过，或者没找到人物）。'
            : filters.q
            ? '可以搜文件名，或 Danbooru 风格的标签，比如 long_hair、smile。'
            : filters.poseClass || filters.pwPose
            ? '这个姿势在当前筛选下没有图片，放宽一些条件或换一个试试。'
            : '当前的分级、方向、动图或收藏筛选下没有图片，放宽一些条件试试。'
        }
        action={
          <Button variant="outline" onClick={clearFilters}>
            清除筛选
          </Button>
        }
      />
    );
  } else {
    body = (
      <>
        <div
          className={cn(
            'transition-opacity duration-300 ease-[var(--ease-out-soft)]',
            // 换筛选时旧结果先留着，淡一点表示「正在更新」
            list.isPlaceholderData && 'pointer-events-none opacity-45',
          )}
        >
          <ImageGrid
            images={images}
            selectionScope={SCOPE}
            hasMore={hasNextPage}
            total={total}
            loadingMore={isFetchingNextPage}
            onLoadMore={loadMore}
            rowHeight={rowHeight}
            renderBadges={renderBadges}
          />
        </div>
        <GridFooter loadingMore={isFetchingNextPage} done={!hasNextPage} total={total} />
        {onlyIllust && !hasNextPage && (counts?.annex ?? 0) > 0 && canVisit('/annex') && (
          <p className="pb-6 text-center text-[12.5px] text-fg-muted">
            另有 {formatCount((counts?.annex ?? 0))} 张截图、漫画等在{' '}
            <Link to="/annex" className="font-medium text-fg hover:underline">
              别册 →
            </Link>
          </p>
        )}
      </>
    );
  }

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        sticky
        // 从合集页的「画师」点进来：标题换成画师名，上面一行可以回到全部图库
        kicker={
          filters.artist ? (
            <>
              <Link to="/collections?kind=artist" className="font-semibold text-shu-fg hover:underline">
                画师
              </Link>
              <button type="button" className="ml-3 hover:text-fg" onClick={() => update({ artist: undefined })}>
                看全部图库
              </button>
            </>
          ) : undefined
        }
        title={filters.artist ? (artistName ?? filters.artist.replace(/_/g, ' ')) : '图库'}
        actions={
          <Slot
            id="page.gallery"
            render={{
              'gallery.artist': () => artist && <ArtistMenu artist={artist} onMoved={(tag) => update({ artist: tag })} />,
              'gallery.sendToComputer': () => <SendToComputerButton />,
              'gallery.select': () => images.length > 0 && <SelectButton scope={SCOPE} />,
            }}
          />
        }
        subtitle={
          <Subtitle
            counts={counts}
            kind={filters.kind}
            filtered={hasFilters}
            total={list.isPlaceholderData || list.isPending ? null : total}
          />
        }
      >
        <KindIndex
          current={filters.kind === 'all' ? 'all' : onlyIllust ? 'illustration' : null}
          onGallery={(k) => update({ kind: k === 'all' ? 'all' : ['illustration'] })}
          trailing={<GalleryViewControls filters={filters} update={update} collapsed={list.data?.pages[0]?.collapsed} />}
        />
        <div className="mt-3">
          <GalleryToolbar
            filters={filters}
            query={query}
            update={update}
            hasFilters={hasFilters}
            onClearFilters={clearFilters}
            customThemes={customThemes}
            leading={
              poseOn ? (
                <>
                  <PoseWearEntryLazy pose={filters.pwPose} onPick={(id) => update({ pwPose: id })} onClear={() => update({ pwPose: undefined })} />
                  {/* 51 类：设置里另开才有 */}
                  <PoseEntryLazy
                    poseClass={filters.poseClass}
                    liked={!!filters.poseLike}
                    onPick={(id) => update({ poseClass: id })}
                    onClear={() => update({ poseClass: undefined })}
                  />
                </>
              ) : undefined
            }
            sheetTop={<GalleryViewControls filters={filters} update={update} collapsed={list.data?.pages[0]?.collapsed} layout="sheet" />}
          />
        </div>
        {onlyIllust && <KindTip annex={(counts?.annex ?? 0)} />}
        <SendToComputerTip />
      </PageHeader>

      <PageBody className="flex-1 pt-2">{body}</PageBody>

      <SelectionBar images={images} scope={SCOPE} artist={filters.artist ? (artist ?? { tag: filters.artist, name: filters.artist, tags: [filters.artist] }) : undefined} />
    </div>
  );
}

const kindNoun = (kind: ContentKind[] | 'all') => (kind === 'all' || kind.length !== 1 ? '图片' : KIND_LABEL[kind[0]!]);

/** 首次提示：图库现在只显示插画（D2）。关掉后不再出现 */
function KindTip({ annex }: { annex: number }) {
  const annexOn = useCanVisit()('/annex');
  const seen = usePrefs((s) => s.galleryKindTipSeen);
  const dismiss = usePrefs((s) => s.dismissGalleryKindTip);
  if (seen || annex === 0) return null;
  return (
    <div className="mt-3 flex animate-fade-in items-center gap-3 rounded-[10px] bg-sunken/70 px-3.5 py-2 text-[12.5px] text-fg-muted">
      <span className="flex-1">
        图库现在只显示插画。截图、漫画、照片等 {formatCount(annex)} 张收在「别册」里：不删除，只是不计入角色、不进未识别。
      </span>
      {annexOn && (
        <Link to="/annex" className="inline-flex shrink-0 items-center gap-1 font-medium text-fg hover:underline">
          去别册看看 <ArrowRight className="size-3.5" />
        </Link>
      )}
      <button type="button" onClick={dismiss} aria-label="知道了" className="shrink-0 rounded-full p-1 hover:bg-hover hover:text-fg">
        <X className="size-3.5" />
      </button>
    </div>
  );
}

function Subtitle({
  counts,
  kind,
  filtered,
  total,
}: {
  counts: LibrarySummary['images'] | undefined;
  kind: ContentKind[] | 'all';
  filtered: boolean;
  /** null = 还在加载 */
  total: number | null;
}) {
  const annexOn = useCanVisit()('/annex');
  if (!counts) return <Skeleton className="mt-1.5 h-3 w-36 rounded-full" />;
  // 分母跟着当前看的类型走：只看插画时是插画总数，不是连别册一起的全库
  const n = kindTotal(counts.byKind, counts.total, kind);
  const noun = kind !== 'all' && kind.length === 1 ? KIND_LABEL[kind[0]!] : '';
  if (filtered) {
    return (
      <span className="animate-fade-in">
        {total === null ? (
          '正在筛选…'
        ) : (
          <>
            筛选出 <span className="font-medium text-fg">{formatCount(total)}</span> 张
          </>
        )}
        <span className="text-fg-subtle"> · 共 {formatCount(n)} 张{noun}</span>
      </span>
    );
  }
  if (kind === 'all') {
    return (
      <span>
        全部 {formatCount(counts.total)} 张 · {formatBytes(counts.bytes)}
      </span>
    );
  }
  const annex = counts.annex;
  const onlyIllust = kind.length === 1 && kind[0] === 'illustration';
  return (
    <span>
      {formatCount(n)} 张{noun}
      {onlyIllust && annex > 0 && annexOn && (
        <>
          {' · '}
          <Link to="/annex" className="text-fg-subtle transition-colors hover:text-fg">
            另有 {formatCount(annex)} 张在别册 →
          </Link>
        </>
      )}
    </span>
  );
}

function clearGallerySelection() {
  const sel = useSelection.getState();
  if (sel.scope === SCOPE && (sel.ids.size || sel.on)) sel.clear();
}
