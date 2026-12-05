import type { Character } from '@emaki/shared';
import { CornerDownLeft, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Chip, ChipAvatar, Kbd, SearchInput, Spinner } from '@/components/ui';
import { NewCharacterDialog } from '@/features/characters/overview/NewCharacterDialog';
import { cn } from '@/lib/cn';
import { formatCount } from '@/lib/format';
import { useImeComposing } from '@/lib/ime';
import { useSearch } from '@/lib/queries';
import { useDebounced } from '@/lib/useDebounced';
import type { AssignTarget } from '../types';
import { useCountUnit } from '@/lib/countUnit';

/**
 * 「搜索其他角色」：按 / 聚焦，↑↓ 选择，回车归入。
 * 结果直接在面板里展开（面板本身会滚动，浮层反而会被裁掉）。
 * 输入为空时列出本次会话用过的角色——整理时常常是连着好几张同一个人。
 */
export function CharacterSearch({
  inputRef,
  recent,
  onPick,
  onCreate,
  createdCharacter,
  placeholder = '搜索其他角色…',
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  recent: AssignTarget[];
  onPick: (t: AssignTarget) => void;
  /** 可由外部承接新建弹窗；未传时直接在此新建。 */
  onCreate?: (name: string) => void;
  createdCharacter?: Character | null;
  placeholder?: string;
}) {
  const unit = useCountUnit();
  const [q, setQ] = useState('');
  const [createName, setCreateName] = useState<string | null>(null);
  const createCharacter = onCreate ?? setCreateName;
  const listRef = useRef<HTMLDivElement>(null);
  const returningFromCreate = useRef(false);
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(0);
  useEffect(() => {
    if (!createdCharacter) return;
    returningFromCreate.current = true;
    setQ(createdCharacter.name);
  }, [createdCharacter]);
  const term = useDebounced(q.trim(), 150);
  const search = useSearch(term, true);

  const results = useMemo<AssignTarget[]>(() => {
    if (!term || search.isPlaceholderData || term !== q.trim()) return [];
    return (search.data ?? []).flatMap<AssignTarget>((hit) =>
      hit.type === 'character'
        ? [
            {
              id: hit.character.id,
              name: hit.character.name,
              workName: hit.workName,
              coverImageId: hit.character.coverImageId,
              coverRating: hit.character.coverRating,
              imageCount: hit.character.imageCount,
            },
          ]
        : hit.type === 'characterCandidate' ? [{
          id: `candidate:${hit.danbooruTag}`,
          candidateTag: hit.danbooruTag,
          name: hit.name,
          matchedName: hit.matchedName,
          workName: hit.workName,
          coverImageId: null,
        }] : [],
    ).slice(0, 6);
  }, [term, q, search.data, search.isPlaceholderData]);

  const typing = q.trim().length > 0;
  const list = typing ? results : recent;
  // 拼音还没上屏：框里是字母，term 停在上一次的值（lib/useDebounced.ts），这时算「还在输入」
  const composing = useImeComposing();
  const searching = typing && (term !== q.trim() || search.isFetching) && !results.length;
  // 结果回来之后才出现，免得手快回车误开新建（RV-T-14 ③）；组合中也不出现，不然会冒出「新建角色『fu'ning'na』」
  const canCreate = typing && !composing && !searching && term === q.trim() && !search.isError
    && !results.some((r) => r.name === term || r.matchedName === term);
  const count = list.length + (canCreate ? 1 : 0);
  const activeIndex = Math.min(active, Math.max(0, count - 1));
  useEffect(() => {
    if (focused && returningFromCreate.current && !searching && count > 0 && listRef.current) {
      listRef.current.scrollIntoView({ block: 'nearest' });
      returningFromCreate.current = false;
    }
  }, [focused, searching, count]);

  // 换了一批结果就回到第一条
  useEffect(() => setActive(0), [term, focused]);

  const pick = (t: AssignTarget | undefined) => {
    if (!t) return;
    onPick(t);
    setQ('');
    // 失焦后数字键 / J / K 这些快捷键才会重新生效
    inputRef.current?.blur();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!count) return;
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setActive((activeIndex + d + count) % count);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.nativeEvent.isComposing) return;
      if (canCreate && activeIndex === list.length) create();
      else pick(list[activeIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (q) setQ('');
      else inputRef.current?.blur();
    }
  };

  const create = () => {
    const name = q.trim();
    createCharacter(name);
  };
  const showList = focused && (typing || recent.length > 0);

  // 列表在面板的滚动区里往下展开：出现、变长时滚进视野，↑↓ 选到的那条也跟着露出来
  useEffect(() => {
    if (showList) listRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [showList, count, searching]);
  useEffect(() => {
    if (showList) listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [showList, activeIndex, count]);

  return (
    <div>
      <SearchInput
        ref={inputRef}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onClear={() => setQ('')}
        onKeyDown={onKeyDown}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        aria-label="搜索角色"
        role="combobox"
        aria-expanded={showList}
        aria-autocomplete="list"
        size="lg"
        trailing={!focused && !q ? <Kbd>/</Kbd> : undefined}
      />

      {showList && (
        <div
          ref={listRef}
          role="listbox"
          aria-label={typing ? '搜索结果' : '本次用过的角色'}
          className="mt-2 animate-fade-in overflow-hidden rounded-[14px] bg-raised py-1.5 shadow-[0_0_0_1px_var(--c-line),var(--shadow-card)]"
        >
          <div className="px-3.5 pt-1 pb-1.5 text-[11px] font-semibold text-fg-subtle">
            {typing ? '搜索结果' : '本次用过的角色'}
          </div>
          {list.map((t, i) => (
            <button
              key={t.id}
              role="option"
              aria-selected={i === activeIndex}
              // 保持焦点在输入框里，否则点击前就失焦把列表收起来了
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(t)}
              className={cn(
                'flex w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors duration-100',
                i === activeIndex && 'bg-hover',
              )}
            >
              <ChipAvatar image={t.coverImageId ? { id: t.coverImageId, rating: t.coverRating ?? 'general' } : null} label={t.name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium">{t.name}{t.matchedName && `（${t.matchedName}）`}</span>
                <span className="block truncate text-[11.5px] text-fg-muted tabular">
                  {t.workName ?? '未知作品'}
                  {t.imageCount !== undefined && ` · ${formatCount(t.imageCount)} ${unit}`}
                  {t.candidateTag && ' · 新角色'}
                </span>
              </span>
              {i === activeIndex && <CornerDownLeft className="size-3.5 shrink-0 text-fg-subtle" />}
            </button>
          ))}
          {searching && (
            <div className="flex items-center gap-2 px-3.5 py-2.5 text-[12.5px] text-fg-subtle">
              <Spinner className="size-3.5" />
              搜索中…
            </div>
          )}
          {typing && !searching && !results.length && !canCreate && (
            <div className="px-3.5 py-2.5 text-[12.5px] text-fg-muted">没有找到「{q.trim()}」</div>
          )}
          {canCreate && (
            <button
              type="button"
              role="option"
              aria-selected={activeIndex === list.length}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(list.length)}
              onClick={create}
              className={cn(
                'flex h-10 w-full items-center gap-2.5 rounded-[12px] px-3.5 text-left text-[12.5px] text-fg-muted transition-colors hover:bg-hover hover:text-fg',
                activeIndex === list.length && 'bg-hover text-fg',
              )}
            >
              <Plus className="size-4" />
              新建角色「{q.trim()}」
            </button>
          )}
        </div>
      )}

      {/* 没聚焦时，用过的角色摊成一排 chip，鼠标一点就归入 */}
      {!showList && recent.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {recent.map((t) => (
            <Chip
              key={t.id}
              size="sm"
              leading={
                <ChipAvatar image={t.coverImageId ? { id: t.coverImageId, rating: t.coverRating ?? 'general' } : null} label={t.name} />
              }
              onClick={() => onPick(t)}
              className="max-w-full [&_span]:truncate"
            >
              {t.name}
            </Chip>
          ))}
        </div>
      )}
      <NewCharacterDialog
        open={createName !== null}
        onOpenChange={(v) => { if (!v) setCreateName(null); }}
        initialName={createName ?? ''}
        onCreated={(c) => setQ(c.name)}
        onReturn={() => { returningFromCreate.current = true; inputRef.current?.focus(); }}
      />
    </div>
  );
}
