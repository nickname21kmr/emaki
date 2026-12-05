import { searchKey } from '@emaki/shared';
import type { Db, Statement } from '../../db/connection.ts';
import type { CharacterCatalog } from '../../domain/catalog/characterCatalog.ts';
import type { CopyrightSource } from '../catalog/copyrights.ts';
import { identityKey as fullKey } from '../catalog/offlineCharacters.ts';
import { creatorQualifiedNames, verifiedCharacterNames, verifiedWorkNames, verifiedWorkParents } from '../catalog/verifiedNames.ts';
import { hasOriginalTag, type PixivArtwork } from './client.ts';

type Index = Map<string, Set<string>>;
const qualified = (name: string) => /\(([^()]+)\)$/.exec(name.normalize('NFKC'))?.[1];
// 井ノ上 / 井の上 / 井上这类连接字写法；只省略两个汉字之间的「の」。
const nameVariantKey = (key: string) => key.replace(/(\p{Script=Han})の(?=\p{Script=Han})/gu, '$1');
// 只为完整姓名增加免作品标签的通道：分词姓名，或至少四字、含两个汉字的姓名。
// 短名仍走原来的作品校验；限定词不能被搜索归一化丢掉后当作完整姓名。
function isFullName(name: string): boolean {
  const value = name.normalize('NFKC').trim();
  if (/[()]/.test(value)) return false;
  const words = value.split(/[\s_=\-·・]+/);
  return (words.length >= 2 && words.every(w => /^\p{L}{2,}$/u.test(w)))
    || (/^\p{L}{4,}$/u.test(value) && (value.match(/\p{Script=Han}/gu)?.length ?? 0) >= 2);
}
function add(index: Index, name: string, tag: string) {
  const key = searchKey(name);
  if (!key) return;
  const tags = index.get(key) ?? new Set<string>();
  tags.add(tag);
  index.set(key, tags);
}

const CUSTOM = 'emaki:character:';
const SQL = `
    SELECT k.search_key AS name, k.tag, COALESCE(d.category, t.category) AS category
    FROM tag_name_keys k LEFT JOIN danbooru_tags d ON d.name=k.tag LEFT JOIN tag_i18n t ON t.tag=k.tag
    WHERE COALESCE(d.category, t.category) IN (0,3,4)
    UNION SELECT name, COALESCE(danbooru_tag, 'emaki:character:' || id), 4 FROM characters
    UNION SELECT a.alias, COALESCE(c.danbooru_tag, 'emaki:character:' || c.id), 4 FROM aliases a JOIN characters c ON c.id=a.owner_id
      WHERE a.owner_type='character'
    UNION SELECT name, COALESCE(danbooru_tag, 'emaki:work:' || id), 3 FROM works
    UNION SELECT a.alias, COALESCE(w.danbooru_tag, 'emaki:work:' || w.id), 3 FROM aliases a JOIN works w ON w.id=a.owner_id
      WHERE a.owner_type='work'
    UNION SELECT tag, tag, category FROM tag_i18n WHERE category IN (0,3,4)
    UNION SELECT name, name, category FROM danbooru_tags WHERE category IN (0,3,4) AND not_found=0
    UNION SELECT name, name, 0 FROM tags WHERE category='general'
  `;
// search_key 已经丢掉括号和分词信息，完整姓名的证据必须从原始名称读取。
const RAW_NAMES_SQL = `
    SELECT name, COALESCE(danbooru_tag, 'emaki:character:' || id) AS tag FROM characters
    UNION SELECT a.alias, COALESCE(c.danbooru_tag, 'emaki:character:' || c.id)
      FROM aliases a JOIN characters c ON c.id=a.owner_id WHERE a.owner_type='character'
    UNION SELECT tag, tag FROM tag_i18n WHERE category=4
    UNION SELECT zh, tag FROM tag_i18n WHERE category=4 AND zh IS NOT NULL
    UNION SELECT j.value, t.tag FROM tag_i18n t, json_each(CASE WHEN json_valid(t.aliases) THEN t.aliases ELSE '[]' END) j
      WHERE t.category=4 AND j.type='text'
    UNION SELECT name, name FROM danbooru_tags WHERE category=4 AND not_found=0
    UNION SELECT j.value, d.name FROM danbooru_tags d, json_each(CASE WHEN json_valid(d.other_names) THEN d.other_names ELSE '[]' END) j
      WHERE d.category=4 AND d.not_found=0 AND j.type='text'
  `;
const RAW_WORK_NAMES_SQL = `
    SELECT j.value AS name,t.tag,3 AS category FROM tag_i18n t,json_each(CASE WHEN json_valid(t.aliases) THEN t.aliases ELSE '[]' END) j
      WHERE t.category=3 AND j.type='text'
    UNION SELECT zh,tag,3 FROM tag_i18n WHERE category=3 AND zh IS NOT NULL
    UNION SELECT j.value,d.name,3 FROM danbooru_tags d,json_each(CASE WHEN json_valid(d.other_names) THEN d.other_names ELSE '[]' END) j
      WHERE d.category=3 AND d.not_found=0 AND j.type='text'
  `;
type Row = { name: string; tag: string; category: number };
type PixivMatch = {
  tags: string[];
  automatic: boolean;
  /** 多页投稿里另一个候选的形态（Danbooru implication 指向它）：本体自动关联，形态只当候选 */
  forms?: string[];
  original?: true;
  needsEnglishTranslation?: true;
};

export type PixivMatcher = ((artwork: PixivArtwork, checkMissingEnglish?: boolean) => PixivMatch) & {
  /** discovery 新写入的标签：只按这些标签补进索引，不全量重建（全量一次一两秒，卡住主线程） */
  refresh(tags: string[]): void;
  /** 这个角色的各种全名写法（身份键，去掉了作品限定）：本地词库、核验过的、离线索引里的 */
  names(tag: string): string[];
};

/** 标题、说明里的名字至少这么长（身份键的字数）才算：短名太容易撞上普通词 */
const MENTION_MIN = 3;

/**
 * 只给了候选时，标题或作者说明里写了其中恰好一个候选的全名，就是它（2026-12-05：投稿 89578493 的候选是楠栞桜，标题就写着「楠栞桜」）。
 * 只在 Pixiv 自己给的候选里挑，不凭标题凭空认角色；写了两个以上候选的不认
 */
export function mentionedCandidate(matcher: Pick<PixivMatcher, 'names'>, artwork: PixivArtwork, tags: readonly string[]): string | null {
  const raw = `${artwork.illustTitle ?? ''} ${artwork.illustComment ?? ''}`.replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  const text = fullKey(raw);
  if (!text) return null;
  const hits = tags.filter(tag => matcher.names(tag).some(key => key.length >= MENTION_MIN && text.includes(key)));
  return hits.length === 1 ? hits[0]! : null;
}

/** 优先精确匹配名称/别名，作品内补充连接字变体；不按包含关系猜角色，同名时用作品消歧。 */
export function createPixivMatcher(db: Db, catalog: CharacterCatalog, copyrights: CopyrightSource): PixivMatcher {
  const snapshot = copyrights.offlineCharacters;
  const characters: Index = new Map();
  const characterKeys = new Map<string, Set<string>>();
  const fullNames: Index = new Map();
  const nameVariants: Index = new Map();
  const fullNameKeys = new Map<string, Set<string>>();
  const works: Index = new Map();
  const general = new Set<string>();
  const qualifiedGeneral = new Set<string>();
  const normalized = new Map<string, string>();
  const normalizeTag = (tag: string) => {
    const value = normalized.get(tag) ?? (tag.startsWith(CUSTOM) ? tag : catalog.normalizeTag(tag));
    normalized.set(tag, value);
    return value;
  };
  const ingest = (rows: Row[]) => {
    for (const r of rows) {
      if (r.category === 0) {
        qualifiedGeneral.add(fullKey(r.tag));
        // cosplay 的搜索键已经丢失限定词，不能拿它否定角色本名。
        if (!r.tag.endsWith('_(cosplay)')) general.add(searchKey(r.name));
        continue;
      }
      let tag = r.tag;
      if (r.category === 4) {
        tag = normalizeTag(r.tag);
      }
      if (r.category === 4) {
        const key = searchKey(r.name);
        if (!key) continue;
        add(characters, r.name, tag);
        const keys = characterKeys.get(tag) ?? new Set<string>();
        keys.add(key);
        characterKeys.set(tag, keys);
      }
      else {
        const key = fullKey(r.name);
        const tags = works.get(key) ?? new Set<string>();
        tags.add(tag); works.set(key,tags);
      }
    }
  };
  ingest(db.prepare(SQL).all() as Row[]);
  ingest(db.prepare(RAW_WORK_NAMES_SQL).all() as Row[]);
  const workExists = (tag: string) => works.get(fullKey(tag))?.has(tag);
  ingest(Object.entries(verifiedWorkNames).flatMap(([tag, names]) =>
    workExists(tag) ? names.map(name => ({ name, tag, category: 3 })) : []));
  const localWorks = db.prepare(`
    SELECT COALESCE(w.danbooru_tag, 'emaki:work:' || w.id)
    FROM character_works cw JOIN works w ON w.id=cw.work_id
    WHERE cw.character_id=? ORDER BY cw.position
  `).pluck();
  const assignedWorks = db.prepare(`
    SELECT COALESCE(w.danbooru_tag, 'emaki:work:' || w.id)
    FROM characters c JOIN character_works cw ON cw.character_id=c.id JOIN works w ON w.id=cw.work_id
    WHERE c.danbooru_tag=? AND c.works_locked=1 ORDER BY cw.position
  `).pluck();
  const ingestFullNames = (rows: { name: string; tag: string }[]) => {
    for (const row of rows) {
      const key = fullKey(row.name);
      const tags = fullNames.get(key) ?? new Set<string>();
      tags.add(row.tag);
      fullNames.set(key, tags);
      const variant = nameVariantKey(key);
      if (variant !== key && isFullName(row.name)) {
        const variants = nameVariants.get(variant) ?? new Set<string>();
        variants.add(row.tag);
        nameVariants.set(variant, variants);
      }
      const keys = fullNameKeys.get(row.tag) ?? new Set<string>();
      keys.add(key);
      fullNameKeys.set(row.tag, keys);
    }
  };
  ingestFullNames(db.prepare(RAW_NAMES_SQL).all() as { name: string; tag: string }[]);
  const confirmedNames = db.prepare(`
    SELECT name, tag, 4 AS category FROM character_verified_names
    UNION SELECT j.value, v.tag, 4 FROM character_verified_names v, json_each(v.aliases) j
    UNION SELECT j.value, v.tag, 4 FROM character_verified_forms v, json_each(v.aliases) j
  `).all() as Row[];
  ingest(confirmedNames);
  ingestFullNames(confirmedNames);
  const verifiedNames = Object.entries(verifiedCharacterNames).flatMap(([tag, names]) =>
    fullNames.get(fullKey(tag))?.has(tag) ? names.map(name => ({ name, tag, category: 4 })) : []);
  ingest(verifiedNames);
  ingestFullNames(verifiedNames);
  // 按标签过滤的同一条查询，SQLite 会把条件下推到每个分支
  let scoped: Statement | undefined;
  let scopedFullNames: Statement | undefined;
  let scopedWorkNames: Statement | undefined;
  const identities = (name: string) => new Set([...(fullNames.get(fullKey(name)) ?? [])].map(normalizeTag));
  const wikiNames = db.prepare(`SELECT j.value FROM danbooru_tags d,
    json_each(CASE WHEN json_valid(d.other_names) THEN d.other_names ELSE '[]' END) j
    WHERE d.name=? AND d.category=4 AND d.not_found=0 AND j.type='text'`).pluck();
  const verifiedName = db.prepare('SELECT name FROM character_verified_names WHERE tag=?').pluck();
  const combinedIdentities = (name: string, local: ReadonlySet<string>) => {
    if (!snapshot) return local;
    const offline = snapshot.exactCandidates(name);
    return offline && new Set([...local, ...offline.map(tag => normalizeTag(snapshot.costumeBase(tag)))]);
  };
  const hasCatalogName = (original: string, tag: string) => {
    const key = fullKey(original);
    const primary = verifiedName.get(tag) as string | undefined;
    return (
      (wikiNames.all(tag) as string[]).some(name => fullKey(name) === key)
      || snapshot?.character(tag)?.names.some(name => fullKey(name) === key)
      || (verifiedCharacterNames[tag] ?? []).some(name => fullKey(name) === key)
      || (primary !== undefined && fullKey(primary) === key)
    );
  };
  // 作品的子系列、歌曲等可确认父作品，但不反向展开成所有子作品。
  const expandWorks = (tags: Iterable<string>): Set<string> => {
    const out = new Set(tags);
    let frontier = [...out];
    for (let depth=0;depth<5 && frontier.length;depth++) {
      const next: string[] = [];
      for (const tag of frontier) {
        const qualifier = /_\(([^()]+)\)$/.exec(tag)?.[1];
        const parents = [...(copyrights.impliesClosure?.(tag) ?? []), ...(verifiedWorkParents[tag] ?? []), ...(qualifier ? works.get(fullKey(qualifier)) ?? [] : [])];
        for (const parent of parents) if (!out.has(parent) && workExists(parent)) {
          out.add(parent); next.push(parent);
        }
      }
      frontier = next;
    }
    return out;
  };
  const match = (artwork: PixivArtwork, checkMissingEnglish = false): PixivMatch => {
    const workByCharacter = new Map<string, string[]>();
    const worksFor = (tag: string): string[] => {
      let assigned = workByCharacter.get(tag);
      if (!assigned) {
        assigned = (tag.startsWith(CUSTOM) ? localWorks.all(Number(tag.slice(CUSTOM.length))) : assignedWorks.all(tag)) as string[];
        if (!assigned.length && !tag.startsWith(CUSTOM)) assigned = copyrights.copyrights(tag);
        workByCharacter.set(tag, assigned);
      }
      return assigned;
    };
    const originalTag = hasOriginalTag(artwork);
    const names = artwork.tags.tags.map((t) => [t.tag, ...Object.values(t.translation ?? {})]);
    const workNames = (name: string) => works.get(fullKey(name)) ?? snapshot?.workTags(name) ?? [];
    const scopeOf = (qualifier: string) => expandWorks(workNames(qualifier));
    const workTags = expandWorks(names.flatMap(group => {
      const raw = group[0]!;
      const direct = works.get(fullKey(raw));
      if (direct?.size && !qualifiedGeneral.has(fullKey(raw))) return [...direct];
      if (general.has(searchKey(raw))) return [];
      if (characters.has(searchKey(raw))) return [];
      const offlineWork = snapshot?.workTags(raw);
      if (offlineWork?.length && !snapshot?.candidates(raw).length) return offlineWork;
      // 译名同时是角色短名时，不把它凭空变成作品上下文。
      return group.slice(1).filter(n => !characters.has(searchKey(n))).flatMap(n => [...(works.get(fullKey(n)) ?? [])]);
    }));
    workTags.delete('original');
    const matched = new Set<string>();
    const exactNames = new Set<string>();
    const qualifiedNames = new Set<string>();
    const missingEnglish = new Set<string>();
    const postNames = new Set(names.map(group => fullKey(group[0]!)));
    let ambiguous = false;
    let unresolved = false;
    for (const [index, group] of names.entries()) {
      const original = group[0]!;
      // 原文明示普通词或 cosplay 时不认角色；普通译名不能否定明确的原文角色名。
      if (/^(?:R-18G?|AI(?:生成|イラスト)?)$/i.test(original.normalize('NFKC'))
        || works.has(fullKey(original)) || qualifiedGeneral.has(fullKey(original))
        || /\((?:cosplay|コスプレ)\)/i.test(original.normalize('NFKC'))) continue;
      const qualifier = qualified(original);
      const scope = qualifier ? scopeOf(qualifier) : workTags;
      const strict = identities(original);
      let unresolvedName = false;
      const compatible = (tag: string) => {
        const works = worksFor(tag);
        return works.some(w => scope.has(w)) || (!qualifier && tag.startsWith(CUSTOM) && !works.length);
      };
      const byCreator = creatorQualifiedNames.find(entry => fullKey(entry.name) === fullKey(original)
        && postNames.has(fullKey(entry.creator)) && identities(entry.tag).has(entry.tag));
      if (byCreator) {
        matched.add(byCreator.tag);
        qualifiedNames.add(byCreator.tag);
        continue;
      }
      const rawKey = searchKey(original);
      // 未限定的普通词保持原义。作品限定的标签可以和普通词同名。
      if (general.has(rawKey) && !qualifier) continue;
      let raw = strict.size ? strict : characters.get(rawKey);
      const english = artwork.tags.tags[index]?.translation?.en?.trim();
      let bilingualTag: string | undefined;
      let untranslatedTag: string | undefined;
      // 原名精确对应词库中的角色，且同一 Pixiv 标签的英文译名与规范标签一致。
      // 只在没有作品上下文时补充身份依据，作品限定和同名仍走原有消歧。
      if (!qualifier && !scope.size && (english || checkMissingEnglish)) {
        const owners = combinedIdentities(original, strict);
        if (owners?.size === 1) {
          const [tag] = owners;
          if (tag && !tag.startsWith(CUSTOM) && hasCatalogName(original, tag)) {
            if (english) {
              if (fullKey(english) === fullKey(tag) && !general.has(searchKey(english)) && !qualifiedGeneral.has(fullKey(english))) {
                const englishOwners = combinedIdentities(english, identities(english));
                if (englishOwners && [...englishOwners].every(owner => owner === tag)) bilingualTag = tag;
              }
            } else if (!isFullName(original) || !strict.size) {
              untranslatedTag = tag;
            }
          }
        }
      }
      if (bilingualTag && !strict.size) raw = new Set([bilingualTag]);
      if (qualifier && !strict.size && !scope.size) {
        // 括号里的作品写法本地不认识（「フラン(転剣)」的「転剣」是简称）：离线索引里连括号一起的原名是 Danbooru 记的别名，
        // 精确对上唯一一个角色就当身份依据（和作品限定的名字一样）；投稿里有作品标签时作品还要吻合。
        const exact = [...new Set((snapshot?.exactCandidates(original) ?? []).map(tag => normalizeTag(snapshot!.costumeBase(tag))))];
        const [only] = exact;
        if (exact.length === 1 && only && (!workTags.size || worksFor(only).some(w => workTags.has(w)))) {
          matched.add(only);
          qualifiedNames.add(only);
          continue;
        }
        if (raw?.size || group.slice(1).some(n => characters.has(searchKey(n)))) unresolved = true;
        continue;
      }
      // 例如「ビンタ」译为 slap：没有相应作品依据时，它是普通动作，不是同名角色。
      if (group.slice(1).some(n => !qualified(n) && general.has(searchKey(n))) && !isFullName(original)
        && ![...(raw ?? [])].some(compatible)) continue;
      // 精确原文未命中时，才在同一作品内找完整姓名的连接字变体。
      // 不以译名、任意编辑距离或同投稿其他图片的角色替代原文身份依据。
      if (!raw?.size && workTags.size && isFullName(group[0]!)) {
        const key = fullKey(group[0]!);
        const variant = nameVariantKey(key);
        const alternatives = new Set([
          ...(nameVariants.get(variant) ?? []),
          ...(variant !== key ? fullNames.get(variant) ?? [] : []),
        ].map(normalizeTag).filter(tag => worksFor(tag).some(work => workTags.has(work))));
        if (alternatives.size) raw = alternatives;
      }
      const translations = group.slice(1).filter((n) => !general.has(searchKey(n)) && !qualifiedGeneral.has(fullKey(n)));
      const fallback = new Set(translations.flatMap((n) => [...(characters.get(searchKey(n)) ?? [])]));
      if (qualifier && scope.size) {
        const narrowed = [...(general.has(rawKey) ? strict : raw ?? [])].filter(compatible);
        // 译名和原文须指向同一部作品。保留限定词后再找精确角色名，避免短名撞上其他作品。
        if (!narrowed.length && !strict.size) {
          for (const name of group.slice(1)) {
            const work = qualified(name);
            if (!work || qualifiedGeneral.has(fullKey(name)) || ![...scopeOf(work)].some(w => scope.has(w))) continue;
            const exact = identities(name);
            const byName = exact.size ? exact : general.has(searchKey(name)) ? [] : characters.get(searchKey(name)) ?? [];
            for (const tag of byName) {
              if (!tag.startsWith(CUSTOM) && compatible(tag)) narrowed.push(tag);
            }
          }
        }
        if (!narrowed.length && (raw?.size || fallback.size)) unresolvedName = true;
        raw = new Set(narrowed);
      }
      let candidates = new Set(raw?.size || qualifier ? raw : fallback);
      // 原文同名时，用同一个 Pixiv 标签的译名交叉确认；不同标签仍各自解析。
      if (raw && candidates.size > 1) {
        for (const translated of translations) {
          const translatedTags = characters.get(searchKey(translated));
          if (!translatedTags?.size) continue;
          const narrowed = [...candidates].filter((tag) => translatedTags.has(tag));
          if (narrowed.length) candidates = new Set(narrowed);
        }
      }
      if (!qualifier && scope.size) {
        const narrowed = [...candidates].filter(compatible);
        // 完整原文姓名可以是跨作品图集中的另一人物；短名、译名和丢掉限定词的命中须符合上下文。
        if (narrowed.length || !(strict.size === 1 && raw?.size === 1 && !qualifier)) {
          if (!narrowed.length && candidates.size && raw?.size === 1) unresolvedName = true;
          candidates = new Set(narrowed);
        }
      }
      // 普通描述的译名同时命中多个角色，没有原文身份或作品依据时不展开同名目录。
      if (!raw?.size && !scope.size && candidates.size > 1) continue;
      // 本地同名的角色都在别的作品里（「フラン」：东方、火焰纹章）时，照样按投稿的作品去离线索引里找（同名用作品消歧）；
      // 找到作品对得上的就用它，找不到才留着本地那个跨作品的候选。
      if (snapshot && scope.size && ![...candidates].some(compatible) && ![...strict].some(compatible)) {
        const compatibleSnapshot = (name: string, exact = true) => snapshot.candidates(name, exact)
          .map(tag => normalizeTag(snapshot.costumeBase(tag)))
          .filter(compatible);
        let indexed = compatibleSnapshot(original);
        // Loose keys drop the work qualifier. Only use them when the original
        // explicitly named the work and the canonical candidate agrees.
        if (!indexed.length && qualifier && !general.has(rawKey)) indexed = compatibleSnapshot(original, false);
        if (!indexed.length) {
          indexed = group.slice(1).flatMap(name => {
            if (qualifiedGeneral.has(fullKey(name)) || general.has(searchKey(name))) return [];
            const translatedWork = qualified(name);
            if (translatedWork) {
              return [...scopeOf(translatedWork)].some(work => scope.has(work)) ? compatibleSnapshot(name) : [];
            }
            return !qualifier && isFullName(name) ? compatibleSnapshot(name) : [];
          });
        }
        if (indexed.length) {
          candidates = new Set(indexed);
          unresolvedName = false;
        }
      }
      if (unresolvedName) unresolved = true;
      if (candidates.size > 1) ambiguous = true;
      if (candidates.size === 1) {
        const tag = [...candidates][0]!;
        if (tag === bilingualTag || (strict.size === 1 && strict.has(tag) && isFullName(original) && isFullName(tag))) exactNames.add(tag);
        if (strict.size === 1 && strict.has(tag) && qualifier) qualifiedNames.add(tag);
        if (tag === untranslatedTag) missingEnglish.add(tag);
      } else if (!candidates.size && untranslatedTag) {
        // 仅在离线索引里的精确原名，补取译名后也可交叉确认。
        missingEnglish.add(untranslatedTag);
      }
      if (qualifier && scope.size && candidates.size === 1) {
        qualifiedNames.add([...candidates][0]!);
      }
      for (const tag of candidates) matched.add(tag);
    }
    // 没有作品标签时，只有确认过的姓名可用，且角色本身仍需有作品资料。
    // 自建角色是用户自己起的名字，不用作品确认。
    const confirmed = (tag: string, knownWorks: string[]) =>
      knownWorks.some(w => workTags.has(w))
      || (knownWorks.length > 0 && qualifiedNames.has(tag))
      || (!workTags.size && knownWorks.length > 0 && exactNames.has(tag));

    const tags = [...matched];
    const confirmedCharacters = new Set<string>();
    let hasNonOriginalCharacter = false;
    for (const tag of tags) {
      const knownWorks = worksFor(tag);
      if (!confirmed(tag, knownWorks)) continue;
      confirmedCharacters.add(tag);
      if (knownWorks.some(work => work !== 'original')) hasNonOriginalCharacter = true;
    }
    // 只有经角色名确认的非原创人物才覆盖原创信号；短名碰撞不能否定原创。
    const original = (originalTag || artwork.isOriginal === true) && !hasNonOriginalCharacter;
    // 同一投稿里一个候选是另一个的形态（Danbooru 的 implication：每张 ヴェールヌイ 也是 響）：算一个角色。
    // 多页投稿照样按「只有一个角色」自动关联，关联的是本体，形态只当候选（页上是哪种形态模型认得出来的已经关联了）。
    // 不把两个角色合并：normalizeTag 不变，名字不同的变体（Saber Alter）照样是另一个角色（用户 2026-09-28）。
    let forms = tags.filter(tag => !tag.startsWith(CUSTOM)
      && (copyrights.impliesClosure?.(tag) ?? []).some(base => base !== tag && tags.includes(normalizeTag(base))));
    if (forms.length === tags.length) forms = [];
    // 两种原创信号都只参与兜底。确认到非原创角色时沿用正常的自动关联条件。
    const automatic = tags.length > 0 && !ambiguous && !unresolved
      && (artwork.pageCount === 1 || tags.length - forms.length === 1)
      && tags.every(tag => tag.startsWith(CUSTOM) || (confirmedCharacters.has(tag) && (!original || worksFor(tag).every(w => w === 'original'))));
    const needsEnglishTranslation = !automatic && !original && !ambiguous && !unresolved && tags.length < 2
      && missingEnglish.size === 1 && [...missingEnglish].some(tag => (!tags.length || tags.includes(tag)) && worksFor(tag).length > 0);
    const onlyCandidates = automatic && artwork.pageCount !== 1 && forms.length ? { forms } : {};
    return { tags, automatic, ...onlyCandidates, ...(original ? { original: true } : {}), ...(needsEnglishTranslation ? { needsEnglishTranslation: true } : {}) };
  };
  return Object.assign(match, {
    names(tag: string): string[] {
      const unqualified = (key: string) => key.replace(/\([^()]*\)$/, '');
      const raw = [...normalized].filter(([, canonical]) => canonical === tag).map(([t]) => t);
      const keys = new Set([tag, ...raw].flatMap(t => [...(fullNameKeys.get(t) ?? [])]));
      for (const name of snapshot?.character(tag)?.names ?? []) keys.add(fullKey(name));
      if (!tag.startsWith(CUSTOM)) keys.add(fullKey(tag.replace(/_\([^()]*\)$/, '')));
      return [...new Set([...keys].map(unqualified))].filter(Boolean);
    },
    refresh(tags: string[]) {
      if (!tags.length) return;
      // Remove old search keys as well as exact names. Tags that normalize to
      // the same identity share entries, so reload all of their contributors.
      const identities = new Set(tags.flatMap(t => [normalizeTag(t), t.startsWith(CUSTOM) ? t : catalog.normalizeTag(t)]));
      const affected = new Set([...tags, ...identities]);
      for (const [raw, canonical] of normalized) if (identities.has(canonical)) affected.add(raw);
      for (const tag of identities) {
        for (const key of characterKeys.get(tag) ?? []) {
          const values = characters.get(key)!;
          values.delete(tag);
          if (!values.size) characters.delete(key);
        }
        characterKeys.delete(tag);
      }
      for (const t of affected) {
        normalized.delete(t);
        for (const key of fullNameKeys.get(t) ?? []) {
          const values = fullNames.get(key)!;
          values.delete(t);
          if (!values.size) fullNames.delete(key);
          const variant = nameVariantKey(key);
          const variants = nameVariants.get(variant);
          variants?.delete(t);
          if (!variants?.size) nameVariants.delete(variant);
        }
        fullNameKeys.delete(t);
      }
      const json = JSON.stringify([...affected]);
      scoped ??= db.prepare(`SELECT * FROM (${SQL}) WHERE tag IN (SELECT value FROM json_each(?))`);
      ingest(scoped.all(json) as Row[]);
      scopedWorkNames ??= db.prepare(`SELECT * FROM (${RAW_WORK_NAMES_SQL}) WHERE tag IN (SELECT value FROM json_each(?))`);
      ingest(scopedWorkNames.all(json) as Row[]);
      scopedFullNames ??= db.prepare(`SELECT * FROM (${RAW_NAMES_SQL}) WHERE tag IN (SELECT value FROM json_each(?))`);
      ingestFullNames(scopedFullNames.all(json) as { name: string; tag: string }[]);
      const restored = [...verifiedNames, ...confirmedNames].filter(row => affected.has(row.tag));
      ingest(restored);
      ingestFullNames(restored);
    },
  });
}
