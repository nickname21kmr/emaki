import { cn } from '@/lib/cn';
import { Thumb } from '@/components/media/Thumb';
import type { ImageItem, UnrecognizedItem } from '@emaki/shared';
import { Ban, CheckCheck, ChevronLeft, ChevronRight, ExternalLink, Feather, Shapes } from 'lucide-react';
import { KindMenu } from '@/components/media/KindMenu';
import { ANIMATED_LABEL } from '@/lib/kinds';
import type { ReactNode, RefObject } from 'react';
import { Badge, Button, Kbd } from '@/components/ui';
import {
  formatBytes,
  formatConfidence,
  formatCount,
  suggestionEvidence,
  formatDimensions,
  formatRelative,
  isSensitive,
  RATING_LABEL,
} from '@/lib/format';
import type { Triage } from '../useTriage';
import { CharacterSearch } from './CharacterSearch';
import { ActionKey, PanelSection, SuggestionRow } from './PanelParts';
import { RunTaggerButton } from './RunTaggerButton';
import { SourceLink } from '@/features/plugins/PluginLinks';
import { useUnrecognizedSummary } from '@/lib/queries';
import { useTagJob } from '../useTagJob';

const SITE_LABEL: Record<NonNullable<ImageItem['source']>['site'], string> = {
  pixiv: 'pixiv',
  twitter: 'X / Twitter',
  danbooru: 'Danbooru',
  fanbox: 'FANBOX',
  other: '其他来源',
};

/**
 * 右侧决策面板（单张）：这张图是什么 → tagger 怎么说 → 或者自己搜 → 跳过 / 排除。
 */
export function DecisionPanel({
  triage,
  item,
  searchRef,
}: {
  triage: Triage;
  item: UnrecognizedItem;
  searchRef: RefObject<HTMLInputElement | null>;
}) {
  const { suggestions, tagged } = item;
  // 两条以上才给勾选框：只有一条时点它就是采纳
  const multi = suggestions.length > 1;
  const nChecked = suggestions.filter((s) => triage.checked.has(s.danbooruTag)).length;

  return (
    <PanelShell
      footer={
        <>
          {/* 都不是、是画师的原创角色：归到「原创」作品，离开未识别 */}
          <div className="mb-2 grid">
            <ActionKey icon={<Feather />} label="原创角色，归为原创" keys={['O']} onClick={triage.markOriginal} />
          </div>
          <div className="grid grid-cols-4 gap-2">
            <ActionKey icon={<ChevronLeft />} label="上一张" keys={['K', '←']} onClick={triage.prev} disabled={triage.index <= 0} />
            <ActionKey icon={<ChevronRight />} label="跳过" keys={['J', '→']} onClick={triage.next} />
            <KindMenu
              align="end"
              label="这张其实是"
              includeIllustration={false}
              open={triage.kindMenuOpen}
              onOpenChange={triage.setKindMenuOpen}
              onSelect={triage.markKind}
              trigger={
                <div className="grid">
                  <ActionKey icon={<Shapes />} label="不是插画" keys={['N']} onClick={() => triage.setKindMenuOpen(true)} />
                </div>
              }
            />
            <ActionKey icon={<Ban />} label="排除" keys={['E']} onClick={triage.exclude} tone="danger" />
          </div>
          <SessionNote count={triage.doneCount} />
        </>
      }
    >
      {/* 换图时整块淡入，眼睛知道「内容变了」 */}
      <div key={item.image.id} className="animate-fade-in">
        <ImageMeta image={item.image} position={triage.index + 1} total={triage.total} />

        <PanelSection title="角色建议" hint={suggestions.length ? (multi ? '数字键采纳 · ⇧+数字 勾选' : '按数字键直接采纳') : undefined}>
          {suggestions.length ? (
            <div className="space-y-2">
              {/* 只给前 9 条编号，正好对应数字键 */}
              {suggestions.slice(0, 9).map((s, i) => (
                <SuggestionRow
                  key={s.danbooruTag}
                  n={i + 1}
                  name={s.name}
                  workName={s.workName}
                  value={s.score}
                  valueLabel={s.source === 'tagger' && s.score > 0 ? formatConfidence(s.score).slice(0, -1) : s.source !== 'tagger' ? suggestionEvidence(s).value : null}
                  valueUnit={s.source === 'tagger' && s.score > 0 ? '%' : undefined}
                  sourceLabel={suggestionEvidence(s).source}
                  bar={s.source === 'tagger'}
                  isNew={!s.characterId}
                  title={`${s.danbooruTag} · 按 ${i + 1} 采纳`}
                  onPick={() => triage.acceptSuggestion(s)}
                  checked={multi ? triage.checked.has(s.danbooruTag) : undefined}
                  onToggleCheck={multi ? () => triage.toggleCheck(s) : undefined}
                />
              ))}
              {nChecked > 0 && (
                <Button
                  variant="primary"
                  className="w-full animate-fade-in"
                  icon={<CheckCheck />}
                  trailing={<Kbd tone="inverse">↵</Kbd>}
                  onClick={triage.acceptChecked}
                >
                  采纳勾选的 {nChecked} 位
                </Button>
              )}
            </div>
          ) : (
            <NoSuggestion tagged={tagged} />
          )}
          {triage.sameTop.length > 1 && (
          <button
            type="button"
            onClick={triage.selectSameTop}
            className="mt-2.5 flex h-10 w-full items-center gap-2.5 rounded-[12px] bg-sunken px-3 text-left text-[12.5px] text-fg-muted transition-colors duration-150 hover:bg-hover hover:text-fg"
          >
            <span className="flex shrink-0">
              {triage.sameTop.slice(0, 3).map((it, k) => (
                <Thumb key={it.image.id} image={it.image} width={240} className={cn('size-6 rounded-[5px] ring-2 ring-sunken', k > 0 && '-ml-2')} />
              ))}
            </span>
            <span className="flex-1 truncate">
              队列里还有 <b className="font-semibold text-fg tabular">{triage.sameTop.length - 1}</b> 张也像 {item.suggestions[0]?.name}
            </span>
            <Kbd>A</Kbd>
          </button>
        )}
        </PanelSection>
      </div>

      <PanelSection title="归到其他角色" hint="↑↓ 选择 · ↵ 归入">
        <CharacterSearch inputRef={searchRef} recent={triage.recent} onPick={triage.assign} />
      </PanelSection>
    </PanelShell>
  );
}

/** 面板外壳：内容区独立滚动，操作键固定在底部 */
export function PanelShell({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  return (
    // 窄屏（A1）：在大图下面，宽度跟着网格。平板竖屏高度由网格给（内容区自己滚）；手机内容多长就多高（整页滚），
    // 手机横屏占满第二行（队列只在第一行）
    <section className="flex min-h-0 w-[300px] shrink-0 flex-col xl:w-[340px] 2xl:w-[380px] narrow:w-auto short:col-span-2 short:w-auto compact:order-2">
      {/* 左右各留 12px：卡片描边、hover 阴影和输入框的焦点光圈不会被滚动容器裁掉 */}
      <div className="-mx-3 min-h-0 flex-1 overflow-y-auto px-3 pt-1 pb-6 scrollbar-thin">{children}</div>
      <div className="shrink-0 border-t border-line pt-4">{footer}</div>
    </section>
  );
}

function ImageMeta({ image, position, total }: { image: ImageItem; position: number; total: number }) {
  const source = image.source;
  return (
    <div>
      <div className="flex items-end justify-between gap-3">
        <div className="flex items-baseline gap-1.5">
          {/* 窄屏（平板竖屏）上决策面板和大图上下分一列的高度，序号小一点，把地方留给建议 */}
          <span className="numeral text-[48px] text-fg narrow:text-[34px]">{formatCount(position)}</span>
          <span className="text-[13px] text-fg-subtle tabular">/ {formatCount(total)}</span>
        </div>
        {image.rating !== 'general' && (
          <Badge tone={isSensitive(image.rating) ? 'warn' : 'neutral'} className="mb-1.5">
            {RATING_LABEL[image.rating]}
          </Badge>
        )}
      </div>

      <div className="mt-4 truncate text-[14.5px] font-semibold tracking-tight narrow:mt-2" title={image.relPath}>
        {image.fileName}
      </div>
      <div className="mt-1 text-[12.5px] text-fg-muted tabular">
        {formatDimensions(image.width, image.height)} · {image.format.toUpperCase()} · {formatBytes(image.bytes)}
        {/* 动图（D5）：预览是首帧，按空格看大图才会动 */}
        {image.animated && <span className="text-fg"> · {ANIMATED_LABEL}</span>}
      </div>
      <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[12.5px] text-fg-subtle">
        {source ? (
          source.url ? (
            <SourceLink
              href={source.url}
              className="inline-flex min-w-0 items-center gap-1 underline-offset-4 transition-colors hover:text-fg-muted hover:underline"
            >
              <span className="truncate">
                {SITE_LABEL[source.site]}
                {source.artist && ` · ${source.artist}`}
              </span>
              <ExternalLink className="size-3 shrink-0" />
            </SourceLink>
          ) : (
            <span className="truncate">
              {SITE_LABEL[source.site]}
              {source.artist && ` · ${source.artist}`}
            </span>
          )
        ) : (
          <span>来源未知</span>
        )}
        <span className="shrink-0">· {formatRelative(image.addedAt)}入库</span>
      </div>
    </div>
  );
}

/** 没有建议：分清「tagger 没把握」和「还没跑过识别」 */
function NoSuggestion({ tagged }: { tagged: boolean }) {
  const { running, job } = useTagJob();
  const { data: summary } = useUnrecognizedSummary();
  if (!tagged && running) {
    return (
      <div className="rounded-[14px] border border-dashed border-line-strong px-4 py-4">
        <div className="text-[13px] font-medium">识别中 · 这张会自动处理</div>
        {job?.message && <p className="mt-1 text-[12px] text-fg-muted tabular">{job.message}</p>}
        <p className="mt-2 text-[12.5px] leading-relaxed text-fg-muted">认得出的会直接归到角色，拿不准的会进入「有建议」，一般不必手动处理这里。</p>
      </div>
    );
  }
  if (!tagged) {
    const n = summary?.art.untagged ?? 0;
    return (
      <div className="rounded-[14px] border border-dashed border-line-strong px-4 py-4">
        <div className="text-[13px] font-medium">这张还没跑过识别</div>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg-muted">运行识别后，tagger 的建议会出现在这里。</p>
        <RunTaggerButton size="sm" variant="primary" label={n > 0 ? `继续识别 ${formatCount(n)} 张` : undefined} className="mt-3" />
      </div>
    );
  }
  return (
    <div className="rounded-[14px] border border-dashed border-line-strong px-4 py-4">
      <div className="text-[13px] font-medium">{tagged ? 'tagger 没认出熟悉的角色' : '这张还没跑过识别'}</div>
      <p className="mt-1 text-[12.5px] leading-relaxed text-fg-muted">
        {tagged ? (
          <>
            可以在下面搜索角色手动归类，或者<span className="touch:hidden">按 J </span>先跳过。
          </>
        ) : (
          '运行识别后，tagger 的建议会出现在这里。'
        )}
      </p>
      {!tagged && <RunTaggerButton size="sm" className="mt-3" />}
    </div>
  );
}

/**
 * 本次会话的小计：给一点「在推进」的感觉。还没处理过时显示操作提示：idle 是键盘的（触屏上不显示），
 * touchIdle 是触屏上的（A1）
 */
export function SessionNote({
  count,
  idle = '数字键采纳 · / 搜索 · X 多选',
  touchIdle = '左右滑大图换一张 · 长按队列多选',
}: {
  count: number;
  idle?: ReactNode;
  touchIdle?: ReactNode;
}) {
  return (
    <div className="mt-3 flex h-4 items-center justify-center gap-1.5 text-[11.5px] text-fg-subtle tabular">
      {count > 0 ? (
        <>
          <span className="size-1.5 rounded-full bg-shu" />
          本次已处理 {formatCount(count)} 张
        </>
      ) : (
        <>
          <span className="touch:hidden">{idle}</span>
          <span className="hidden touch:inline">{touchIdle}</span>
        </>
      )}
    </div>
  );
}
