import { performance } from 'node:perf_hooks';
/**
 * 未识别（T15 → T34a 契约 v3）：两个大类（插画和漫画 / 照片、文字等）、四个分段、「没认出」按主题分组，以及采纳建议。
 * 用键集分页：用户一边翻一边处理，偏移分页会跳过同样数量的图。计数全部来自缓存的汇总（summary），不每页重算（RV-T-9）。
 */
import {
  AUTO_COLLAPSE_MIN,
  UNRECOGNIZED_ANNEX_KINDS,
  UNRECOGNIZED_ART_KINDS,
  UNRECOGNIZED_THEMES,
  type ListUnrecognizedQuery,
  type ListUnrecognizedResponse,
  type UnrecognizedAnnexKind,
  type UnrecognizedArtCounts,
  type UnrecognizedArtKind,
  type UnrecognizedSummary,
  type UnrecognizedTheme,
} from '@emaki/shared';
import { CharacterCatalog } from '../../domain/catalog/characterCatalog.ts';
import { markRetag } from '../../domain/evidence/retag.ts';
import type { SqliteContext } from './context.ts';
import { loadImageItems } from './hydrate.ts';
import {
  ANNEX_KINDS_SQL,
  ANNEX_QUEUE,
  ART_KINDS_SQL,
  ART_QUEUE_SCOPE,
  ILLUSTRATION,
  QUEUE,
  themeExpr,
  UNRECOGNIZED,
} from '../../readmodel/terms.ts';
import { decodeCursor, encodeCursor } from './sql.ts';
import { loadSuggestions } from './suggestions.ts';

/**
 * 每行的排序键：a 入库时间、tg 识别时间、sh 放下时间、c 是否漫画、t 最高建议分（没有 = -1）、
 * s 像插画的程度（没识别 = -999）、th 主题（查询时叠加漫画 / AI 图 / 不像插画 / 敏感）。ai：「AI 图」插件启用着
 */
const COLS = (ai: boolean) => `i.id, i.added_at AS a, i.tagged_at AS tg, i.shelved_at AS sh, (i.content_kind = 'comic') AS c,
    COALESCE((SELECT MAX(s.score) FROM v_character_suggestions s WHERE s.image_id = i.id), -1) AS t,
    COALESCE(i.art_score, -999) AS s, ${themeExpr(ai)} AS th`;
/** 「插画 · 漫画」队列的范围里没认出的（漫画页看设置；合集里的页整本处理、漫画区不找角色，都不在这里），放下的也在这里（由分段区分） */
const ROW_ART = (ai: boolean) => `SELECT ${COLS(ai)} FROM v_counted_images i WHERE ${ART_QUEUE_SCOPE} AND ${UNRECOGNIZED}`;
/** 「照片 · 文字等」队列 */
const ROW_ANNEX = `SELECT ${COLS(false)} FROM v_counted_images i WHERE ${ANNEX_QUEUE}`;
/** 「用主模型重新识别」的范围：队列里识别过、没认出角色的插画（漫画按本处理，放下的是用户自己的决定，都不动） */
const RETAGGABLE = `FROM v_counted_images i WHERE ${QUEUE} AND i.tagged_at IS NOT NULL AND ${ILLUSTRATION}`;

/** 分段条件（作用在 ROW 结果上）。漫画不等识别，直接算「没认出」（RV-T-1 ②） */
const BUCKET_WHERE = {
  all: 'sh IS NULL',
  suggested: 'sh IS NULL AND t >= 0',
  unsure: 'sh IS NULL AND t < 0 AND (tg IS NOT NULL OR c = 1)',
  untagged: 'sh IS NULL AND t < 0 AND tg IS NULL AND c = 0',
  shelved: 'sh IS NOT NULL',
} as const;

/**
 * 排序模式：
 * - triage（有建议 / 待识别 / 不分段）：插画在漫画前，最高建议分倒序，再按入库时间倒序（TR-2）
 * - art（没认出）：插画在漫画前，越像插画越靠前
 * - shelf（放下的）：最近放下的在前
 * - annex（照片、文字等）：最新入库在前
 */
type Mode = 'triage' | 'art' | 'shelf' | 'annex';
const ORDER: Record<Mode, { order: string; after: string; ok: (c: Record<string, unknown>) => boolean }> = {
  triage: {
    order: 'c ASC, t DESC, a DESC, id DESC',
    after: '@c IS NULL OR c > @c OR (c = @c AND (t < @t OR (t = @t AND (a < @a OR (a = @a AND id < @i)))))',
    ok: (c) => (c.c === 0 || c.c === 1) && typeof c.t === 'number' && typeof c.a === 'string',
  },
  art: {
    order: 'c ASC, s DESC, id DESC',
    after: '@c IS NULL OR c > @c OR (c = @c AND (s < @s OR (s = @s AND id < @i)))',
    ok: (c) => (c.c === 0 || c.c === 1) && typeof c.s === 'number',
  },
  shelf: {
    order: 'sh DESC, id DESC',
    after: '@a IS NULL OR sh < @a OR (sh = @a AND id < @i)',
    ok: (c) => typeof c.a === 'string',
  },
  annex: {
    order: 'a DESC, id DESC',
    after: '@a IS NULL OR a < @a OR (a = @a AND id < @i)',
    ok: (c) => typeof c.a === 'string',
  },
};

interface Row {
  id: number;
  a: string;
  tg: string | null;
  sh: string | null;
  c: 0 | 1;
  t: number;
  s: number;
  th: UnrecognizedTheme;
}

const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/** 汇总缓存：按「类型|分组」计的张数（分组见 summary 里的 CASE），加上重新识别的范围；ai 是算的时候「AI 图」插件启用没有 */
interface Counts {
  got: Map<string, number>;
  retaggable: number;
  ai: boolean;
}

export class UnrecognizedQueries {
  private cached: Counts | null = null;

  constructor(
    private readonly ctx: SqliteContext,
    private readonly catalog: () => CharacterCatalog,
    private readonly softMs = 0,
    /** 「AI 图」插件启用着（AI 图在「没认出」里单独一组，docs/plugins.md 12.13） */
    private readonly aiOn: () => boolean = () => false,
  ) {}

  /** 写操作、扫描、识别之后清缓存（SqliteDataSource 接 onInvalidate，由变更传播的提交后反应调用） */
  invalidate(soft = false): void {
    // 软失效：汇总最多晚 SOFT_MS 更新（识别期间侧栏数字不必每 5 秒重算一遍）
    if (soft && this.cached) this.softAt ??= performance.now();
    else {
      this.cached = null;
      this.softAt = null;
    }
  }
  private softAt: number | null = null;

  /** 按类型和分组的张数，一条语句算完并缓存 */
  private counts(): Counts {
    const ai = this.aiOn();
    if (this.cached && this.cached.ai === ai && (this.softAt === null || performance.now() - this.softAt < this.softMs)) return this.cached;
    this.softAt = null;
    const rows = this.ctx
      .stmt(
        `SELECT i.content_kind AS ck, CASE
            WHEN NOT ${ART_KINDS_SQL} THEN i.content_kind
            WHEN i.shelved_at IS NOT NULL THEN 'shelved'
            WHEN EXISTS (SELECT 1 FROM v_character_suggestions s WHERE s.image_id = i.id) THEN 'suggested'
            WHEN i.content_kind = 'comic' THEN 'comic'
            WHEN i.tagged_at IS NULL THEN 'untagged'
            ELSE ${themeExpr(ai)} END AS k, COUNT(*) AS n
         FROM v_counted_images i
         WHERE ${UNRECOGNIZED} AND (${ANNEX_KINDS_SQL} OR (${ART_QUEUE_SCOPE}))
         GROUP BY 1, 2`,
      )
      .all() as { ck: string; k: string; n: number }[];
    const retaggable = (this.ctx.stmt(`SELECT COUNT(*) AS n ${RETAGGABLE}`).get() as { n: number }).n;
    this.cached = { got: new Map(rows.map((r) => [`${r.ck}|${r.k}`, r.n])), retaggable, ai };
    return this.cached;
  }

  /** 两个大类、四个分段、十个主题、四类别册的张数；artKind 只算插画或漫画（retaggable、art.kinds、annex 不变） */
  summary(artKind?: UnrecognizedArtKind): UnrecognizedSummary {
    const { got, retaggable } = this.counts();
    const n = (cks: readonly string[], k: string) => cks.reduce((sum, ck) => sum + (got.get(`${ck}|${k}`) ?? 0), 0);
    const artOf = (cks: readonly string[]) => {
      const themes = zeros(UNRECOGNIZED_THEMES);
      for (const t of UNRECOGNIZED_THEMES) themes[t] = n(cks, t);
      const unsure = UNRECOGNIZED_THEMES.reduce((sum, t) => sum + themes[t], 0);
      const c = { suggested: n(cks, 'suggested'), unsure, untagged: n(cks, 'untagged'), shelved: n(cks, 'shelved') };
      return { counts: { total: c.suggested + c.unsure + c.untagged, ...c } satisfies UnrecognizedArtCounts, themes };
    };
    const kinds = zeros(UNRECOGNIZED_ANNEX_KINDS);
    for (const k of UNRECOGNIZED_ANNEX_KINDS) kinds[k] = n([k], k);
    const artKinds = Object.fromEntries(UNRECOGNIZED_ART_KINDS.map((k) => [k, artOf([k]).counts])) as Record<UnrecognizedArtKind, UnrecognizedArtCounts>;
    const art = artOf(artKind ? [artKind] : UNRECOGNIZED_ART_KINDS);
    return {
      art: { ...art.counts, themes: art.themes, retaggable, kinds: artKinds },
      annex: { total: UNRECOGNIZED_ANNEX_KINDS.reduce((sum, k) => sum + kinds[k], 0), kinds },
    };
  }

  /** 把「用主模型重新识别」范围里的图标记为 retag = 1（证据模块），返回张数；识别任务写库时清零 */
  markRetag(): number {
    return markRetag(this.ctx.db, this.ctx.stmt(`SELECT i.id ${RETAGGABLE}`).pluck().all() as number[]);
  }

  list(q: ListUnrecognizedQuery): ListUnrecognizedResponse {
    const limit = Math.min(Math.max(q.limit ?? 60, 1), 200);
    const annex = q.area === 'annex';
    // 参数和大类不匹配时一律忽略（theme 只在 art + unsure 时生效，RV-T-8）
    const artKind = annex ? null : (q.artKind ?? null);
    const sum = this.summary(artKind ?? undefined);
    const bucket = annex ? null : (q.bucket ?? null);
    const theme = !annex && bucket === 'unsure' ? (q.theme ?? null) : null;
    const kind: UnrecognizedAnnexKind | null = annex ? (q.kind ?? null) : null;
    const mode: Mode = annex ? 'annex' : bucket === 'shelved' ? 'shelf' : bucket === 'unsure' ? 'art' : 'triage';
    const m = ORDER[mode];
    const c = decodeCursor(q.cursor, (x): x is Record<string, unknown> => {
      const v = x as Record<string, unknown>;
      return typeof x === 'object' && x !== null && v.m === mode && Number.isInteger(v.i) && (v.i as number) > 0 && m.ok(v);
    });

    const total = annex
      ? kind
        ? sum.annex.kinds[kind]
        : sum.annex.total
      : theme
        ? sum.art.themes[theme]
        : bucket
          ? sum.art[bucket]
          : sum.art.total;

    // 'auto'：第一页看张数，翻页沿用第一页的决定（游标里的 g）
    const collapse =
      q.collapseCollections === 'auto' ? (c ? c.g === 1 : total > AUTO_COLLAPSE_MIN) : !!q.collapseCollections;
    const rowArt = ROW_ART(this.aiOn());
    const where = annex
      ? kind
        ? 'i.content_kind = @kind'
        : '1'
      : `${BUCKET_WHERE[bucket ?? 'all']}${theme ? ' AND th = @theme' : ''}`;
    const flatSql = annex
      ? `SELECT * FROM (${ROW_ANNEX} AND ${where}) WHERE ${m.after} ORDER BY ${m.order} LIMIT @take`
      : `SELECT * FROM (${rowArt}${artKind ? ' AND i.content_kind = @artKind' : ''}) WHERE ${where} AND (${m.after}) ORDER BY ${m.order} LIMIT @take`;
    const base = annex ? `${ROW_ANNEX} AND ${where}` : `SELECT * FROM (${rowArt}${artKind ? ' AND i.content_kind = @artKind' : ''}) WHERE ${where}`;
    const partition = 'COALESCE(-g.id, pool.id)';
    const rankedOrder = m.order.replace(/\b(c|t|a|id|s|sh)\b/g, 'pool.$1');
    const grouped = `WITH ranked AS (SELECT pool.*, g.id AS group_id, g.title AS group_title, g.kind AS group_kind,
      (SELECT COUNT(*) FROM v_counted_images v WHERE v.collection_id = g.id) AS group_total,
      COUNT(*) OVER (PARTITION BY ${partition}) AS group_count,
      MIN(meta.favorite) OVER (PARTITION BY ${partition}) AS group_favorite,
      json_group_array(pool.id) OVER (PARTITION BY ${partition} ORDER BY pool.id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS member_ids,
      ROW_NUMBER() OVER (PARTITION BY ${partition} ORDER BY ${rankedOrder}) AS rn
      FROM (${base}) pool JOIN images meta ON meta.id = pool.id
      LEFT JOIN collections g ON g.id = meta.collection_id AND g.state = 'active' AND g.kind = 'group')`;
    const sql = collapse ? `${grouped} SELECT * FROM ranked WHERE rn = 1 AND (${m.after}) ORDER BY ${m.order} LIMIT @take` : flatSql;
    const displayTotal = collapse ? (this.ctx.db.prepare(`${grouped} SELECT COUNT(*) n FROM ranked WHERE rn = 1`).get({ kind, artKind, theme }) as { n: number }).n : undefined;
    const rows = this.ctx.stmt(sql).all({
      kind,
      artKind,
      theme,
      c: c?.c ?? null,
      t: c?.t ?? null,
      s: c?.s ?? null,
      a: c?.a ?? null,
      i: c?.i ?? null,
      take: limit + 1,
    }) as (Row & { group_id?: number; group_title: string | null; group_kind: 'group' | 'doujin' | 'artbook'; group_count: number; group_total: number; group_favorite: number; member_ids: string })[];
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();

    const ids = rows.map((r) => r.id);
    const items = loadImageItems(this.ctx.db, ids);
    const suggestions = loadSuggestions(this.ctx, ids, this.catalog());
    const last = rows.at(-1);
    const g = collapse ? { g: 1 } : {};
    const cursorOf = (r: Row) =>
      mode === 'triage'
        ? { m: mode, c: r.c, t: r.t, a: r.a, i: r.id, ...g }
        : mode === 'art'
          ? { m: mode, c: r.c, s: r.s, i: r.id, ...g }
          : { m: mode, a: mode === 'shelf' ? r.sh : r.a, i: r.id, ...g };
    return {
      items: items.map((image, k) => ({
        image: rows[k]!.group_id && rows[k]!.group_total > 1 ? { ...image, collectionGroup: {
          id: String(rows[k]!.group_id), title: rows[k]!.group_title, kind: rows[k]!.group_kind,
          count: rows[k]!.group_count, total: rows[k]!.group_total, allFavorite: rows[k]!.group_favorite === 1,
          memberIds: (JSON.parse(rows[k]!.member_ids) as number[]).map(String),
        } } : image,
        suggestions: suggestions.get(ids[k]!) ?? [],
        tagged: rows[k]!.tg !== null,
      })),
      ...(collapse ? { displayTotal, collapsed: true } : {}),
      nextCursor: hasMore && last ? encodeCursor(cursorOf(last)) : null,
      total,
      suggestedCount: sum.art.suggested,
      unsureCount: sum.art.unsure,
      untaggedCount: sum.art.untagged,
      annexCount: sum.annex.total,
    };
  }
}
