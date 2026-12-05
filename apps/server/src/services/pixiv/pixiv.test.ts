import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchKey } from '@emaki/shared';
import { openDatabase, type Db } from '../../db/connection.ts';
import { migrate } from '../../db/migrate.ts';
import { EventBus } from '../../core/events.ts';
import { JobQueue, type JobContext } from '../../core/jobs.ts';
import { UndoStack } from '../../core/undo.ts';
import { createContext } from '../../datasource/sqlite/context.ts';
import { CharacterCatalog } from '../../domain/catalog/characterCatalog.ts';
import { CopyrightResolver } from '../catalog/copyrights.ts';
import { OfflineCharacterIndex, identityKey } from '../catalog/offlineCharacters.ts';
import { DanbooruCatalog } from '../danbooru/catalog.ts';
import { TagResultWriter } from '../../domain/evidence/tagger.ts';
import { reevaluateAutoReaction } from '../../domain/curation/reevaluate.ts';
import { PixivAccessError, PixivClient, type PixivArtwork } from './client.ts';
import { createPixivMatcher, mentionedCandidate } from './match.ts';
import { clearPendingPixivCache, pendingPixivCount, queuePixivImages, queueUnseenPixivAnimations, resetPixivBackoff, syncPixivCharacters } from './sync.ts';
import { cacheArtwork } from './cache.ts';
import { corroboratedCandidate, pixivCandidates } from '../../domain/evidence/pixiv.ts';

let db: Db;
let ctx: ReturnType<typeof createContext>;
let controller: AbortController;
let job: JobContext;
const A = 'alice_(game_a)', B = 'bob_(game_b)';
const makeCatalog = () => {
  const copyrights = new CopyrightResolver(db, { [A]: ['game_a'], [B]: ['game_b'] });
  return { catalog: new CharacterCatalog(db, { copyrights }), copyrights };
};
// 默认带上两部作品的标签：自动关联要靠投稿里的作品标签确认角色
const art = (pageCount: number, names: string[], id = '123', works = ['ゲームA', 'ゲームB']): PixivArtwork =>
  ({ id, pageCount, tags: { tags: [...names, ...works].map((tag) => ({ tag })) } });
const links = () => db.prepare('SELECT image_id, character_id FROM image_characters ORDER BY image_id,character_id').all();
function name(tag: string, value: string, category = 4) {
  db.prepare('INSERT OR IGNORE INTO tag_i18n(tag,category) VALUES (?,?)').run(tag, category);
  db.prepare("UPDATE tag_i18n SET aliases=json_insert(COALESCE(aliases,'[]'),'$[#]',?) WHERE tag=?").run(value,tag);
  db.prepare("INSERT OR IGNORE INTO tag_name_keys(search_key,tag,kind,source) VALUES (?,?,'alias','dict')").run(searchKey(value), tag);
}
beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  db.exec("INSERT INTO library_roots(id,path) VALUES (1,'D:/Pictures')");
  for (let id = 1; id <= 2; id++) db.prepare(`INSERT INTO images
    (id,root_id,rel_path,file_name,width,height,bytes,format,sha256,added_at,modified_at,content_kind,source_site,source_post_id)
    VALUES (?,1,?,?,1,1,1,'png',?,'x','x','illustration','pixiv','123')`).run(id, `123_p${id-1}.png`, `123_p${id-1}.png`, `s${id}`);
  const bus = new EventBus();
  ctx = createContext({ db, bus, dataDir: '.', clock: () => 0, undo: new UndoStack(), jobs: new JobQueue(bus, () => async () => {}) });
  // P3b：Pixiv 补充只写证据，关联、原创由反应 reevaluateAuto 决定（引擎里也是这样接的）
  ctx.propagation.register(reevaluateAutoReaction({ catalog: () => makeCatalog().catalog }));
  controller = new AbortController();
  job = { signal: controller.signal, setTotal: vi.fn(), advance: vi.fn(), setMessage: vi.fn(), shouldYield: () => false, requeue: vi.fn(), yielded: false };
  name(A, 'アリス'); name(A, 'Alice'); name(B, 'ボブ'); name('game_a', 'ゲームA', 3); name('game_b', 'ゲームB', 3);
  resetPixivBackoff();
  queuePixivImages(ctx);
});
afterEach(() => db.close());

it.each(['html','gif','webp'])('动的插画也能自动登记与手动补跑 Pixiv，保持类型和是否动图（%s，D5）',async format=>{
  db.exec('DELETE FROM pixiv_character_checks');
  db.prepare("UPDATE images SET format=?,frame_count=4,animated=1,content_kind='illustration' WHERE id=1").run(format);
  db.exec("UPDATE images SET content_kind='photo' WHERE id=2");
  queuePixivImages(ctx,[1,2]);
  expect(pendingPixivCount(ctx)).toBe(1);
  db.exec('DELETE FROM pixiv_character_checks');
  queuePixivImages(ctx);
  expect(pendingPixivCount(ctx)).toBe(1);
  const client={artwork:vi.fn().mockResolvedValue(art(1,['アリス']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(links()).toHaveLength(1);
  expect(db.prepare('SELECT content_kind,animated FROM images WHERE id=1').get()).toEqual({content_kind:'illustration',animated:1});
  queuePixivImages(ctx,[1]);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
});

it('启动补登遗漏动图，不重置已完成、主动撤销或还没识别的记录',()=>{
  db.exec("DELETE FROM pixiv_character_checks; UPDATE images SET animated=1,tagged_at='before'");
  queueUnseenPixivAnimations(ctx);
  expect(pendingPixivCount(ctx)).toBe(2);
  db.exec("UPDATE pixiv_character_checks SET checked_at='done',result='dismissed'; DELETE FROM pixiv_character_checks WHERE image_id=2; UPDATE images SET tagged_at=NULL WHERE id=2");
  queueUnseenPixivAnimations(ctx);
  expect(db.prepare('SELECT image_id,result,checked_at FROM pixiv_character_checks').all()).toEqual([{image_id:1,result:'dismissed',checked_at:'done'}]);
});

it('动的表情不查 Pixiv：资格按类型，是否动图不影响（D5）',()=>{
  db.exec("DELETE FROM pixiv_character_checks; UPDATE images SET animated=1,tagged_at='before'; UPDATE images SET content_kind='meme' WHERE id=2");
  queueUnseenPixivAnimations(ctx);
  queuePixivImages(ctx);
  expect(db.prepare('SELECT image_id FROM pixiv_character_checks ORDER BY image_id').pluck().all()).toEqual([1]);
});

it('指定范围补标签只处理选定图片，同投稿其他待查图片保留',async()=>{
  const client={artwork:vi.fn().mockResolvedValue(art(1,['アリス']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0,undefined,{imageIds:[1]});
  expect(links()).toHaveLength(1);expect(links()[0]).toMatchObject({image_id:1});
  expect(pendingPixivCount(ctx)).toBe(1);
  expect(db.prepare('SELECT checked_at FROM pixiv_character_checks WHERE image_id=2').pluck().get()).toBeNull();
  await syncPixivCharacters(ctx,job,makeCatalog,client,0,undefined,{imageIds:[]});
  expect(pendingPixivCount(ctx)).toBe(1);expect(client.artwork).toHaveBeenCalledTimes(1);
});

it('文件内容相同时，修改时间更新不丢待查项，也不重查已经撤销的项', async () => {
  db.exec("UPDATE pixiv_character_checks SET checked_at='done',result='dismissed' WHERE image_id=2");
  db.exec("UPDATE images SET modified_at='changed-before-request'");
  queuePixivImages(ctx,[1,2]);
  expect(pendingPixivCount(ctx)).toBe(1);
  const client={artwork:async()=>{
    db.exec("UPDATE images SET modified_at='changed-during-request' WHERE id=1");
    return art(1,['アリス']);
  }};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(links()).toHaveLength(1);
  expect(links()[0]).toMatchObject({image_id:1});
  expect(db.prepare('SELECT checked_at,result FROM pixiv_character_checks WHERE image_id=2').get())
    .toEqual({checked_at:'done',result:'dismissed'});
  expect(pendingPixivCount(ctx)).toBe(0);
});

it('同投稿后加入的图片和文件变化复用原始标签；未匹配也不重复联网', async () => {
  const client={artwork:vi.fn().mockResolvedValue(art(1,['不认识的名字']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  addImage(3,'123');
  db.exec("UPDATE images SET sha256='new-content' WHERE id=1");
  queuePixivImages(ctx);
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(summary).toContain('复用缓存 1 个投稿 · 联网查询 0 个投稿');
  expect(db.prepare('SELECT COUNT(*) FROM pixiv_artwork_cache').pluck().get()).toBe(1);
});

it('显式刷新只清除待补投稿的缓存；成功后重新填入并采用网页的新标签', async () => {
  const client={artwork:vi.fn().mockResolvedValue(art(1,['不认识的名字']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  cacheArtwork(db,art(1,['アリス'],'456'),'before');
  cacheArtwork(db,art(1,['アリス'],'789'),'before');
  db.exec("INSERT INTO pixiv_unavailable_posts(post_id,checked_at) VALUES ('789','before')");
  queuePixivImages(ctx);
  clearPendingPixivCache(ctx);
  expect(db.prepare('SELECT post_id FROM pixiv_artwork_cache ORDER BY post_id').pluck().all()).toEqual(['456','789']);
  client.artwork.mockResolvedValue(art(1,['アリス']));
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(2);
  expect(links()).toHaveLength(2);
});

it('获取失败不写缓存，重试成功后再保存；取消后的响应也不写入', async () => {
  const client={artwork:vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(art(1,['アリス']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(db.prepare('SELECT COUNT(*) FROM pixiv_artwork_cache').pluck().get()).toBe(0);
  resetPixivBackoff();
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(2);
  expect(db.prepare('SELECT COUNT(*) FROM pixiv_artwork_cache').pluck().get()).toBe(1);
  addImage(3,'456'); queuePixivImages(ctx,[3]);
  await expect(syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>{
    controller.abort(); return art(1,['アリス'],'456');
  }},0)).rejects.toThrow();
  expect(db.prepare("SELECT COUNT(*) FROM pixiv_artwork_cache WHERE post_id='456'").pluck().get()).toBe(0);
});

it('404 按投稿持久记忆，补跑和同投稿新图片不重复联网，换投稿仍可检查', async () => {
  const client={artwork:vi.fn().mockResolvedValue(null)};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(db.prepare('SELECT post_id FROM pixiv_unavailable_posts').pluck().all()).toEqual(['123']);
  queuePixivImages(ctx);
  db.exec('DELETE FROM pixiv_character_checks WHERE image_id=2');
  queuePixivImages(ctx,[2]);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(pendingPixivCount(ctx)).toBe(0);
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  queuePixivImages(ctx,[2]);
  client.artwork.mockResolvedValue(art(1,['アリス'],'456'));
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(2);
  expect(links()).toHaveLength(1);
});

it('连接失败不记为投稿不存在，补跑可以恢复', async () => {
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>{throw new Error('timeout');}},0);
  expect(db.prepare('SELECT COUNT(*) FROM pixiv_unavailable_posts').pluck().get()).toBe(0);
  // 退避期内自动补充不再挑它；手动补跑清掉退避后仍是待补
  expect(pendingPixivCount(ctx)).toBe(0);
  resetPixivBackoff();
  expect(pendingPixivCount(ctx)).toBe(2);
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(1,['アリス'])},0);
  expect(links()).toHaveLength(2);
});

it('首次模型低置信度候选自动登记，页面角色不同仍可关联；重复打标不重复联网', async () => {
  db.exec('DELETE FROM pixiv_character_checks');
  const {catalog,copyrights} = makeCatalog();
  const writer = new TagResultWriter(db,catalog,copyrights,{
    repo:'test',generalThreshold:0.35,
    afterBatchInTx:(ids)=>queuePixivImages(ctx,ids),
  });
  writer.writeBatch([{id:1,ok:true,rating:null,general:[['1girl',0.9]],character:[[A,0.79]]}]);
  expect(pendingPixivCount(ctx)).toBe(1);
  const client={artwork:vi.fn().mockResolvedValue(art(1,['ボブ']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(links()).toHaveLength(1);
  expect(pendingPixivCount(ctx)).toBe(0);
  queuePixivImages(ctx,[1]);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  // 没有匹配的投稿也只自动查询一次，手动补跑可重新登记。
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  queuePixivImages(ctx,[2]);
  client.artwork.mockResolvedValue(art(1,['不存在的标签'],'456'));
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  queuePixivImages(ctx,[2]);
  expect(pendingPixivCount(ctx)).toBe(0);
  queuePixivImages(ctx);
  expect(pendingPixivCount(ctx)).toBe(1);
});

it('网络返回前改成手动角色、或文件改变，不会应用过期的自动结果', async () => {
  const client={artwork:async()=>{
    const id=makeCatalog().catalog.ensureCharacter(A,'now').id;
    db.prepare("INSERT INTO image_characters(image_id,character_id,decision,actor,added_at) VALUES (1,?,'manual','user','now')").run(id);
    db.exec("UPDATE images SET sha256='new-content' WHERE id=2");
    queuePixivImages(ctx,[2]);
    return art(1,['ボブ']);
  }};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(links()).toHaveLength(1);
  expect(db.prepare('SELECT * FROM v_character_suggestions').all()).toHaveLength(0);
  expect(pendingPixivCount(ctx)).toBe(1);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(links()).toHaveLength(2);
  expect(pendingPixivCount(ctx)).toBe(0);
});

it.each([
  [1, ['アリス'], true, 2],
  [1, ['アリス', 'ボブ'], true, 4],
  [3, ['アリス', 'Alice'], true, 2],
  [3, ['アリス', 'ボブ'], false, 4],
])('页数 %i 标签 %j 的关联规则', async (pages, tags, automatic, count) => {
  const client = { artwork: vi.fn().mockResolvedValue(art(pages, tags)) };
  await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(links()).toHaveLength(automatic ? count : 0);
  expect(db.prepare('SELECT * FROM v_character_suggestions').all()).toHaveLength(automatic ? 0 : count);
  await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
  expect(links()).toHaveLength(automatic ? count : 0);
  expect(db.prepare('SELECT * FROM v_character_suggestions').all()).toHaveLength(automatic ? 0 : count);
});

it('只有一张本地图片也按投稿总页数生成多角色建议', async () => {
  db.exec('DELETE FROM images WHERE id=2');
  await syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => art(8, ['アリス', 'ボブ']) }, 0);
  expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM v_character_suggestions').all()).toHaveLength(2);
});

it('翻译里的服饰普通词与角色同名时不会误关联；原文匹配优先于翻译', () => {
  name('kneesocks_(psg)', 'kneesocks');
  name('kneehighs', 'kneesocks', 0);
  const {catalog,copyrights} = makeCatalog();
  const match=createPixivMatcher(db,catalog,copyrights);
  expect(match({id:'123',pageCount:1,tags:{tags:[{tag:'ニーソ',translation:{en:'kneesocks'}},{tag:'アリス',translation:{en:'ボブ'}},{tag:'ゲームA'}]}}))
    .toEqual({tags:[A],automatic:true});
});

it('有歧义只建议，作品标签可消歧，普通标签/局部名称不会匹配', () => {
  name(B, 'Alice');
  const { catalog, copyrights } = makeCatalog();
  const match = createPixivMatcher(db, catalog, copyrights);
  expect(match(art(1, ['Alice'], '123', []))).toEqual({ tags: [A, B], automatic: false });
  expect(match(art(1, ['Alice', 'ゲームA'], '123', []))).toEqual({ tags: [A], automatic: true });
  expect(match(art(1, ['白髪', 'アリス誕生日'])) .tags).toEqual([]);
});

it('写入前重查队列，忽略截图、已处理和请求期间用户改动的图片', async () => {
  db.exec("UPDATE images SET content_kind='screenshot' WHERE id=2");
  const client = { artwork: async () => {
    db.exec("UPDATE images SET original_at='now' WHERE id=1");
    return art(1, ['アリス']);
  } };
  await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
  expect(links()).toHaveLength(0);
});

it('取消请求后不再写入，访问受限报告失败', async () => {
  await expect(syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => {
    controller.abort(); return art(1, ['アリス']);
  } }, 0)).rejects.toThrow();
  expect(links()).toHaveLength(0);
});

it('访问受限保留待补队列，恢复后无需重新登记即可续跑', async () => {
  await expect(syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => {
    throw new PixivAccessError('429');
  } }, 0)).rejects.toThrow('429');
  expect(pendingPixivCount(ctx)).toBe(2);
  await syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => art(1, ['アリス']) }, 0);
  expect(links()).toHaveLength(2);
  expect(pendingPixivCount(ctx)).toBe(0);
});

it('同一标签的译名可消除原文别名歧义，不把真正的多角色合并', () => {
  name(B, 'アリス');
  const {catalog,copyrights} = makeCatalog();
  const match=createPixivMatcher(db,catalog,copyrights);
  const artwork: PixivArtwork = {id:'123',pageCount:19,tags:{tags:[{tag:'アリス',translation:{en:'Alice'}},{tag:'ゲームA'}]}};
  expect(match(artwork)).toEqual({tags:[A],automatic:true});
  artwork.tags.tags.push({tag:'ボブ'});
  expect(match(artwork)).toEqual({tags:[A,B],automatic:false});
});

it('重新识别仍保留 Pixiv 来源候选', async () => {
  await syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => art(2, ['アリス','ボブ']) }, 0);
  const { catalog, copyrights } = makeCatalog();
  const writer = new TagResultWriter(db, catalog, copyrights, { repo:'test', generalThreshold:0 });
  writer.writeBatch([{id:1,ok:true,rating:null,general:[],character:[]}]);
  expect(db.prepare("SELECT * FROM v_character_suggestions WHERE source='pixiv'").all()).toHaveLength(4);
});

it('解析 Pixiv 响应、校验 ID；404 跳过，403 不重试', async () => {
  const fetchImpl = vi.fn().mockResolvedValue({ status:200, text:async () => JSON.stringify({error:false,body:art(2,['アリス'])}),headers:{get:()=>null} });
  const client = new PixivClient(fetchImpl);
  expect((await client.artwork('123',controller.signal))?.pageCount).toBe(2);
  expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://www.pixiv.net/ajax/illust/123?lang=en');
  await expect(client.artwork('456',controller.signal)).rejects.toThrow('ID');
  // 只有 Pixiv 自己的 {error:true} 才算作品不存在（原来空响应体的 404 也算，现在按失败处理）
  fetchImpl.mockResolvedValue({status:404,text:async()=>JSON.stringify({error:true,message:'x',body:[]}),headers:{get:()=>null}});
  expect(await client.artwork('123',controller.signal)).toBeNull();
  fetchImpl.mockResolvedValue({status:403,text:async()=>'',headers:{get:()=>null}});
  await expect(client.artwork('123',controller.signal)).rejects.toBeInstanceOf(PixivAccessError);
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});


it('cosplay 普通标签不会屏蔽角色本名，实际 cosplay 标签仍不认角色', () => {
  name('alice_(game_a)_(cosplay)', 'Alice', 0);
  const {catalog,copyrights}=makeCatalog();const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(1,['Alice'])).tags).toEqual([A]);
  expect(match(art(1,['alice_(game_a)_(cosplay)'])).tags).toEqual([]);
  expect(match(art(1,['アリス(コスプレ)'])).tags).toEqual([]);
});

it('明确的原文角色名不会被普通译名屏蔽，单独的普通词仍不认角色', () => {
  name('iris_(flower)','Iris',0); name(A,'Iris');
  const {catalog,copyrights}=makeCatalog();const match=createPixivMatcher(db,catalog,copyrights);
  expect(match({id:'123',pageCount:2,tags:{tags:[{tag:'アリス',translation:{en:'Iris'}},{tag:'ゲームA'}]}})).toEqual({tags:[A],automatic:true});
  expect(match(art(1,['Iris'])).tags).toEqual([]);
});

// 附录 #2（P3b）：以前模型候选分数到 0.8 就不查 Pixiv（写死的 0.8）。现在模型没自动关联的图都查，和分数落在哪一档无关
it.each([0.79,0.8,0.84])('模型候选分数 %f（没到自动阈值、没自动关联）不挡 Pixiv，页面角色照常关联', async score => {
  db.exec('DELETE FROM pixiv_character_checks');
  db.prepare("INSERT INTO character_evidence(image_id,tag,score,provider) VALUES (1,?,?,'tagger')").run(A,score);
  queuePixivImages(ctx,[1]);
  const client={artwork:vi.fn().mockResolvedValue(art(3,['ボブ']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(links()).toHaveLength(1);
  expect(db.prepare('SELECT c.danbooru_tag FROM image_characters ic JOIN characters c ON c.id=ic.character_id WHERE ic.image_id=1').pluck().get()).toBe(B);
});

it('已有模型关联不登记，联网期间新增模型关联也不追加', async () => {
  const id=makeCatalog().catalog.ensureCharacter(A,'now').id;
  db.prepare("INSERT INTO image_characters(image_id,character_id,decision,actor,rule,evidence_provider,evidence_score,added_at) VALUES (1,?,'auto','job:tag','auto-accept@1','tagger',0.9,'now')").run(id);
  expect(pendingPixivCount(ctx)).toBe(1);
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>{
    db.prepare("INSERT INTO image_characters(image_id,character_id,decision,actor,rule,evidence_provider,evidence_score,added_at) VALUES (2,?,'auto','job:tag','auto-accept@1','tagger',0.9,'now')").run(id);
    return art(1,['ボブ']);
  }},0);
  expect(links()).toHaveLength(2);
  expect(db.prepare('SELECT COUNT(DISTINCT character_id) FROM image_characters').pluck().get()).toBe(1);
});


it('复用 wiki 别名同步后能匹配新日文名，已获取的条目不重复请求', async () => {
  const {refreshPixivAliases}=await import('./aliases.ts');
  const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  db.prepare("INSERT INTO danbooru_tags(name,category,post_count,fetched_at) VALUES (?,4,1,'now')").run(A);
  const catalog=new DanbooruCatalog(db,makeCatalog().copyrights);
  const client={wikiByTitles:vi.fn().mockResolvedValue([{title:A,other_names:['新しい別名'],is_deleted:false}])};
  await refreshPixivAliases(db,catalog,client,job);
  await refreshPixivAliases(db,catalog,client,job);
  expect(client.wikiByTitles).toHaveBeenCalledTimes(1);
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(2,['新しい別名'])},0);
  expect(links()).toHaveLength(2);
});

it('wiki 请求取消不写入完成标记，失败后可以再次补全', async () => {
  const {refreshPixivAliases}=await import('./aliases.ts');
  const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  db.prepare("INSERT INTO danbooru_tags(name,category,post_count,fetched_at) VALUES (?,4,1,'now')").run(A);
  const catalog=new DanbooruCatalog(db,makeCatalog().copyrights);
  await expect(refreshPixivAliases(db,catalog,{wikiByTitles:async()=>{controller.abort();return [];}},job)).rejects.toThrow();
  expect(db.prepare('SELECT wiki_fetched_at FROM danbooru_tags WHERE name=?').pluck().get(A)).toBeNull();
});

it('在线精确确认的新角色可建档并关联，普通标签和模糊结果不采纳', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts');
  const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const dan=new DanbooruCatalog(db,makeCatalog().copyrights);
  // 括号里是已知作品，投稿里的作品标签能确认它
  const tag='new_character_(game_a)';
  const client={autocomplete:vi.fn().mockImplementation(async(q:string)=>q==='未知角色名'?[{type:'tag',category:4,value:tag,antecedent:q}]:[{type:'tag',category:0,value:'ordinary_word',antecedent:q}]),
    tagsByNames:vi.fn().mockResolvedValue([{name:tag,category:4,post_count:1,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]}]),
    wikiByTitles:vi.fn().mockResolvedValue([{title:tag,other_names:['未知角色名'],is_deleted:false}])};
  const discover=createPixivDiscovery(db,dan,client);
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(3,['未知角色名','普通描述'])},0,discover);
  expect(links()).toHaveLength(2);
  expect(db.prepare('SELECT danbooru_tag FROM characters').pluck().all()).toEqual([tag]);
});

it('在线未确认名称不造角色，也不把未知标签列为建议', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts');const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const client={autocomplete:vi.fn().mockResolvedValue([{type:'tag',category:4,value:'different_name'}]),
    tagsByNames:vi.fn().mockResolvedValue([{name:'different_name',category:4,post_count:1,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]}]),
    wikiByTitles:vi.fn().mockResolvedValue([{title:'different_name',other_names:['另一个名字'],is_deleted:false}])};
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(1,['未知名字'])},0,createPixivDiscovery(db,new DanbooruCatalog(db,makeCatalog().copyrights),client));
  expect(summary).toContain('未匹配角色 1');expect(links()).toHaveLength(0);expect(client.wikiByTitles).toHaveBeenCalled();
  expect(db.prepare('SELECT COUNT(*) FROM characters').pluck().get()).toBe(0);
  const {loadSuggestions}=await import('../../datasource/sqlite/suggestions.ts');
  expect(loadSuggestions(ctx,[1],makeCatalog().catalog).get(1)).toBeUndefined();
});

it('明确原创字段映射到原创状态和作品，重复运行不重复写入', async () => {
  const client={artwork:vi.fn().mockResolvedValue({...art(2,['普通标签']),isOriginal:true})};
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(summary).toContain('原创 2 张');
  expect(db.prepare('SELECT COUNT(*) FROM images WHERE original_at IS NOT NULL').pluck().get()).toBe(2);
  // 原创作品由 original_at 派生（迁移 035）；来历是自动 / Pixiv（D8）
  expect(db.prepare("SELECT COUNT(*) FROM v_image_works x JOIN works w ON w.id=x.work_id WHERE w.danbooru_tag='original'").pluck().get()).toBe(2);
  expect(db.prepare("SELECT DISTINCT original_decision, original_evidence_provider, original_rule FROM images").all())
    .toEqual([{ original_decision: 'auto', original_evidence_provider: 'pixiv', original_rule: 'auto-original@1' }]);
  expect(links()).toHaveLength(0);
  queuePixivImages(ctx);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
});

it.each([false,undefined])('原创字段 %s 不会设置原创状态', async isOriginal => {
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>({...art(2,[]),isOriginal})},0);
  expect(db.prepare('SELECT COUNT(*) FROM images WHERE original_at IS NOT NULL').pluck().get()).toBe(0);
});

// 附录 #2（P3b）：以前「80% 以上的模型候选」也挡住原创标记（写死的 0.8）。现在只有已有角色挡住；没到自动阈值、没自动关联的模型候选不挡
it.each([true,false])('原创字段/标签仍保护已有角色；没到自动阈值的模型候选不挡（字段 %s）', async isOriginal => {
  const character=makeCatalog().catalog.ensureCharacter(A,'now');
  db.prepare("INSERT INTO image_characters(image_id,character_id,decision,actor,added_at) VALUES (1,?,'manual','user','now')").run(character.id);
  db.prepare("INSERT INTO character_evidence(image_id,tag,score,provider) VALUES (2,?,0.8,'tagger')").run(B);
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>({...art(2,['オリジナル']),isOriginal})},0);
  expect(db.prepare('SELECT id FROM images WHERE original_at IS NOT NULL').pluck().all()).toEqual([2]);
});

it('陌生名称在线查询失败时保留队列，不写半成品建议', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts');const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const discover=createPixivDiscovery(db,new DanbooruCatalog(db,makeCatalog().copyrights),{
    autocomplete:async()=>{throw new Error('offline');},tagsByNames:vi.fn(),wikiByTitles:vi.fn(),
  });
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(1,['未知名字'])},0,discover);
  expect(summary).toContain('失败 1');
  resetPixivBackoff();
  expect(pendingPixivCount(ctx)).toBe(2);
  expect(db.prepare('SELECT COUNT(*) FROM v_character_suggestions').pluck().get()).toBe(0);
});

it('自定义原创角色可按名字关联，多角色投稿的建议显示真实名字', async () => {
  const ids=['原创角色甲','原创角色乙'].map(n=>Number(db.prepare("INSERT INTO characters(name,source,created_at) VALUES (?,'custom','now')").run(n).lastInsertRowid));
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(3,['原创角色甲','原创角色乙'])},0);
  expect(links()).toHaveLength(0);
  const {loadSuggestions}=await import('../../datasource/sqlite/suggestions.ts');
  expect(loadSuggestions(ctx,[1],makeCatalog().catalog).get(1)?.map(s=>s.name)).toEqual(['原创角色甲','原创角色乙']);
  // 自建角色的建议带真外键
  expect(db.prepare("SELECT danbooru_tag,character_id FROM v_character_suggestions WHERE image_id=1 ORDER BY character_id").all())
    .toEqual(ids.map((id)=>({danbooru_tag:`emaki:character:${id}`,character_id:id})));
  // 自动识别不重复查；保留着的自建角色建议也可以显式补跑。
  queuePixivImages(ctx,[1,2]);
  expect(pendingPixivCount(ctx)).toBe(0);
  queuePixivImages(ctx);
  expect(pendingPixivCount(ctx)).toBe(2);
  clearPendingPixivCache(ctx); // 显式重新获取：网页的角色标签已经改变。
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(3,['原创角色甲'])},0);
  expect(links()).toEqual([{image_id:1,character_id:ids[0]},{image_id:2,character_id:ids[0]}]);
  expect(db.prepare('SELECT COUNT(*) FROM characters').pluck().get()).toBe(2);
});

it('只含普通词或含原创字样的复合标签不会自动归为原创', async () => {
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(2,['オリジナルキャラクター','少女','皮鞋'])},0);
  expect(summary).toContain('未匹配角色 1');expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT COUNT(*) FROM images WHERE original_at IS NOT NULL').pluck().get()).toBe(0);
});

it.each([false,undefined])('明确原创标签补足字段 %s，重试历史未匹配投稿并且不调用角色发现', async isOriginal => {
  db.exec("UPDATE pixiv_character_checks SET result='unmatched',checked_at='before'");
  queuePixivImages(ctx);
  const discover = vi.fn();
  const client = {artwork: vi.fn(async()=>({...art(2,['オリジナル','練習'],'123',[]),isOriginal}))};
  const summary = await syncPixivCharacters(ctx,job,makeCatalog,client,0,discover);
  expect(summary).toContain('原创 2 张');
  expect(discover).not.toHaveBeenCalled();
  expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT COUNT(*) FROM images WHERE original_at IS NOT NULL').pluck().get()).toBe(2);
  expect(db.prepare("SELECT COUNT(*) FROM pixiv_character_checks WHERE result='original'").pluck().get()).toBe(2);
  queuePixivImages(ctx);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
});

it('在线补充同角色不同别名时保留此前已确认的名称', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts');
  const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const catalog=new DanbooruCatalog(db,makeCatalog().copyrights);
  const tag='new_character_(test)';
  const discover=createPixivDiscovery(db,catalog,{
    autocomplete:async query=>[{type:'tag',category:4,value:tag,antecedent:query}],
    tagsByNames:async()=>[{name:tag,category:4,post_count:1,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]}],
    wikiByTitles:async()=>[],
  });
  await discover(art(1,['新名甲']),controller.signal);
  await discover(art(1,['新名乙']),controller.signal);
  expect(catalog.get(tag)?.otherNames).toEqual(['新名甲','新名乙']);
});

it('投稿查询部分失败后，后续投稿仍能使用已写入的角色索引', async () => {
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  addImage(3,'100'); // 最先查，把索引建起来
  queuePixivImages(ctx);
  const discover=vi.fn().mockResolvedValueOnce({changed:false})
    .mockImplementationOnce(async(_a:PixivArtwork,_s:AbortSignal,onAdded?:(tags:string[])=>void)=>{
      name(A,'新别名'); onAdded?.([A]);
      throw new Error('later request failed');
    }).mockResolvedValue({changed:false});
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async id=>art(1,[id==='100'?'アリス':'新别名'],id)},0,discover);
  expect(summary).toContain('失败 1');
  expect(links()).toMatchObject([{image_id:2},{image_id:3}]);
  resetPixivBackoff();
  expect(pendingPixivCount(ctx)).toBe(1);
});

it('同道有更急的任务时一开始就让出：不发请求，待补保留', async () => {
  const client={artwork:vi.fn()};
  const summary=await syncPixivCharacters(ctx,{...job,shouldYield:()=>true},makeCatalog,client,0);
  expect(job.requeue).toHaveBeenCalledTimes(1);
  expect(client.artwork).not.toHaveBeenCalled();
  expect(summary).toContain('已让出');
  expect(pendingPixivCount(ctx)).toBe(2);
});

it('查完一个投稿后让出，让出前先等够间隔，续跑只查剩下的', async () => {
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  queuePixivImages(ctx);
  let requestedAt=0, checkedAt=0;
  const client={artwork:vi.fn().mockImplementation(async(id:string)=>{requestedAt=performance.now();return art(1,['アリス'],id);})};
  const shouldYield=vi.fn().mockReturnValueOnce(false).mockImplementation(()=>{checkedAt=performance.now();return true;});
  await syncPixivCharacters(ctx,{...job,shouldYield},makeCatalog,client,50);
  expect(client.artwork.mock.calls.map(c=>c[0])).toEqual(['123']);
  expect(checkedAt-requestedAt).toBeGreaterThanOrEqual(40);
  expect(job.requeue).toHaveBeenCalledTimes(1);
  expect(pendingPixivCount(ctx)).toBe(1);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork.mock.calls.map(c=>c[0])).toEqual(['123','456']);
  expect(pendingPixivCount(ctx)).toBe(0);
});

it('补别名时有更急的任务就让出，没补的留到下一轮', async () => {
  const {refreshPixivAliases}=await import('./aliases.ts');
  const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const insert=db.prepare("INSERT INTO danbooru_tags(name,category,post_count,fetched_at) VALUES (?,4,1,'now')");
  for(let n=0;n<150;n++) insert.run(`c${String(n).padStart(3,'0')}_(game_a)`);
  const client={wikiByTitles:vi.fn().mockResolvedValue([])};
  await refreshPixivAliases(db,new DanbooruCatalog(db,makeCatalog().copyrights),client,{...job,shouldYield:vi.fn().mockReturnValueOnce(false).mockReturnValue(true)});
  expect(client.wikiByTitles).toHaveBeenCalledTimes(1);
  expect(job.requeue).toHaveBeenCalledTimes(1);
  expect(db.prepare('SELECT COUNT(*) FROM danbooru_tags WHERE wiki_fetched_at IS NULL').pluck().get()).toBe(50);
});

it('短名仍由投稿里的作品标签确认；自建角色不用确认', () => {
  const custom=Number(db.prepare("INSERT INTO characters(name,source,created_at) VALUES ('ミドリ','custom','now')").run().lastInsertRowid);
  const {catalog,copyrights}=makeCatalog();const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(1,['アリス'],'1',[]))).toEqual({tags:[A],automatic:false});
  expect(match(art(1,['アリス'],'1',['ゲームB']))).toEqual({tags:[A],automatic:false});
  expect(match(art(1,['アリス'],'1',['ゲームA']))).toEqual({tags:[A],automatic:true});
  // 一个确认了、一个没确认：整篇只给建议
  expect(match(art(1,['アリス','ボブ'],'1',['ゲームA'])).automatic).toBe(false);
  // 两种原创信号都不会降低已确认角色的匹配结果。
  expect(match({...art(1,['アリス'],'1',['ゲームA']),isOriginal:true})).toEqual({tags:[A],automatic:true});
  expect(match({...art(1,['アリス','オリジナル'],'1',['ゲームA']),isOriginal:false})).toEqual({tags:[A],automatic:true});
  expect(match({...art(1,['ミドリ'],'1',[]),isOriginal:true})).toEqual({tags:[`emaki:character:${custom}`],automatic:true,original:true});
});

const SEREN = 'azuma_seren';
const serenArtwork = (english?: string): PixivArtwork => ({
  id: '123',
  pageCount: 6,
  tags: { tags: [{ tag: '東雪蓮', ...(english && { translation: { en: english } }) }] },
});

function wikiName(tag: string, original: string) {
  db.prepare("INSERT INTO danbooru_tags(name,category,copyrights,other_names,fetched_at) VALUES (?,4,?,?, 'now')")
    .run(tag, JSON.stringify(['game_a']), JSON.stringify([original]));
}

it('Pixiv 原名和同一标签的译名一起确认角色，不按汉字长度判断', () => {
  wikiName(SEREN, '東雪蓮');
  wikiName('twin_tail_(ultra_series)', 'ツインテール');
  const { catalog, copyrights } = makeCatalog();
  const match = createPixivMatcher(db, catalog, copyrights);

  expect(match(serenArtwork('Azuma Seren'))).toEqual({ tags: [SEREN], automatic: true });
  expect(match(serenArtwork())).toEqual({ tags: [SEREN], automatic: false });
  expect(match(serenArtwork('Another Character'))).toEqual({ tags: [SEREN], automatic: false });
  expect(match({ ...serenArtwork(), tags: { tags: [{ tag: '東雪蓮' }, { tag: '別人', translation: { en: 'Azuma Seren' } }] } }).automatic).toBe(false);
  const conflictingWork = serenArtwork('Azuma Seren');
  conflictingWork.tags.tags.push({ tag: 'ゲームB' });
  expect(match(conflictingWork).automatic).toBe(false);
  const multiCharacter = serenArtwork('Azuma Seren');
  multiCharacter.tags.tags.push({ tag: 'ボブ' });
  expect(match(multiCharacter).automatic).toBe(false);
  const hair = { tag: 'ツインテール', translation: { en: 'twin ponytails' } };
  expect(match({ ...serenArtwork(), tags: { tags: [hair] } })).toEqual({ tags: ['twin_tail_(ultra_series)'], automatic: false });
});

it('离线原名可参与译名确认，离线同名冲突会阻止自动采纳', () => {
  const indexDb = openDatabase(':memory:');
  indexDb.exec(`
    PRAGMA user_version=1;
    CREATE TABLE character(tag TEXT PRIMARY KEY, works TEXT, names TEXT);
    CREATE TABLE name(identity_key TEXT, search_key TEXT, tag TEXT);
    CREATE TABLE work(identity_key TEXT, tag TEXT);
  `);
  const index = new OfflineCharacterIndex(indexDb);
  try {
    const original = '東雪蓮';
    indexDb.prepare('INSERT INTO character VALUES (?,?,?)').run(SEREN, '["game_a"]', JSON.stringify([original]));
    const add = indexDb.prepare('INSERT INTO name VALUES (?,?,?)');
    add.run(identityKey(original), searchKey(original), SEREN);
    const copyrights = new DanbooruCatalog(db, makeCatalog().copyrights, index);
    const catalog = new CharacterCatalog(db, { copyrights });
    const match = createPixivMatcher(db, catalog, copyrights);
    expect(match(serenArtwork('Azuma Seren'))).toEqual({ tags: [SEREN], automatic: true });

    wikiName(SEREN, original);
    add.run(identityKey(original), searchKey(original), B);
    expect(createPixivMatcher(db, catalog, copyrights)(serenArtwork('Azuma Seren'))).toEqual({ tags: [SEREN], automatic: false });
  } finally {
    index.close();
  }
});

it('用已有译名复算选定图片，缺译名的旧缓存按投稿补取且只请求一次', async () => {
  wikiName(SEREN, '東雪蓮');
  cacheArtwork(db, serenArtwork('Azuma Seren'), 'before');
  const client = { artwork: vi.fn().mockResolvedValue(serenArtwork()) };

  await syncPixivCharacters(ctx, job, makeCatalog, client, 0, undefined, { imageIds: [1], recheckCached: true });
  expect(client.artwork).not.toHaveBeenCalled();
  expect(links()).toEqual([{ image_id: 1, character_id: expect.any(Number) }]);

  cacheArtwork(db, serenArtwork(), 'before');
  await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT result FROM pixiv_character_checks WHERE image_id=2").pluck().get()).toBe('suggested');
  queuePixivImages(ctx);
  await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(links()).toHaveLength(1);
});

function takina() {
  const tag = 'inoue_takina';
  name(tag, '井ノ上たきな'); name(tag, 'たきな'); name(tag, '井上泷奈');
  db.prepare("UPDATE tag_i18n SET zh='井上泷奈',aliases=? WHERE tag=?").run(JSON.stringify(['井上泷奈','たきな']),tag);
  db.prepare("INSERT INTO danbooru_tags(name,category,copyrights,other_names,fetched_at) VALUES (?,4,?,?, 'now')")
    .run(tag, JSON.stringify(['game_a']), JSON.stringify(['井ノ上たきな','たきな']));
  return tag;
}

it.each(['井ノ上たきな','井上泷奈','Inoue Takina','inoue_takina'])('完整原文姓名 %s 唯一命中时不要求重复写作品标签', raw => {
  const tag=takina(); const {catalog,copyrights}=makeCatalog();
  expect(createPixivMatcher(db,catalog,copyrights)(art(1,[raw],'123',[]))).toEqual({tags:[tag],automatic:true});
});

it('完整姓名仍保留短名、译名、限定词、作品冲突、原创和多图多角色的限制', () => {
  const tag=takina(); const {catalog,copyrights}=makeCatalog(); const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(1,['たきな'],'123',[]))).toEqual({tags:[tag],automatic:false});
  expect(match({id:'123',pageCount:1,tags:{tags:[{tag:'別の人物',translation:{en:'Inoue Takina'}}]}}).automatic).toBe(false);
  expect(match(art(1,['井ノ上たきな(別作品)'],'123',[])).automatic).toBe(false);
  expect(match(art(1,['井ノ上たきな'],'123',['ゲームB'])).automatic).toBe(false);
  expect(match({...art(1,['井ノ上たきな'],'123',[]),isOriginal:true}).automatic).toBe(true);
  expect(match(art(1,['井ノ上たきな','オリジナル'],'123',[]))).toEqual({tags:[tag],automatic:true});
  expect(match(art(6,['井ノ上たきな'],'123',[])).automatic).toBe(true);
  expect(match(art(6,['井ノ上たきな','ボブ'],'123',['ゲームB'])).automatic).toBe(false);
});

it('完整姓名同名、普通词、缺少角色作品资料时仍不直接关联', () => {
  const tag=takina();
  name(B,'井ノ上たきな');
  db.prepare("UPDATE tag_i18n SET aliases=? WHERE tag=?").run(JSON.stringify(['井ノ上たきな']),B);
  let c=makeCatalog();
  expect(createPixivMatcher(db,c.catalog,c.copyrights)(art(1,['井ノ上たきな'],'123',[])).automatic).toBe(false);
  name('inoue_takina_(cosplay)','井ノ上たきな',0);
  c=makeCatalog();
  expect(createPixivMatcher(db,c.catalog,c.copyrights)(art(1,['井ノ上たきな(コスプレ)'],'123',[])).tags).toEqual([]);
  db.prepare("UPDATE danbooru_tags SET copyrights='[]' WHERE name=?").run(tag);
  db.prepare('DELETE FROM tag_name_keys WHERE tag=?').run(B);
  db.prepare("UPDATE tag_i18n SET aliases='[]' WHERE tag=?").run(B);
  c=makeCatalog();
  expect(createPixivMatcher(db,c.catalog,c.copyrights)(art(1,['井ノ上たきな'],'123',[])).automatic).toBe(false);
});

it('新发现的完整姓名增量刷新后可以直接关联，精确索引不会只在启动时建立', () => {
  const {catalog,copyrights}=makeCatalog(); const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(1,['井ノ上たきな'],'123',[])).tags).toEqual([]);
  const tag=takina(); match.refresh([tag]);
  expect(match(art(1,['井ノ上たきな'],'123',[]))).toEqual({tags:[tag],automatic:true});
  db.prepare("UPDATE danbooru_tags SET other_names='[]' WHERE name=?").run(tag);
  match.refresh([tag]);
  expect(match(art(1,['井ノ上たきな'],'123',[])).automatic).toBe(false);
});

it('刷新被移除的别名后，有作品上下文也不再使用旧搜索索引', () => {
  const tag=takina(); const {catalog,copyrights}=makeCatalog();
  const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(1,['井ノ上たきな']))).toEqual({tags:[tag],automatic:true});
  db.prepare('DELETE FROM tag_name_keys WHERE tag=? AND search_key=?').run(tag,searchKey('井ノ上たきな'));
  db.prepare("UPDATE danbooru_tags SET other_names='[]' WHERE name=?").run(tag);
  match.refresh([tag]);
  expect(match(art(1,['井ノ上たきな']))).toEqual({tags:[],automatic:false});
});

it('刷新一个同名角色不会清掉另一个角色的名称', () => {
  name(A,'共用名称'); name(B,'共用名称');
  const {catalog,copyrights}=makeCatalog(); const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(1,['共用名称'],'123',[])).tags).toEqual([A,B]);
  db.prepare('DELETE FROM tag_name_keys WHERE tag=? AND search_key=?').run(A,searchKey('共用名称'));
  db.prepare("UPDATE tag_i18n SET aliases='[]' WHERE tag=?").run(A);
  match.refresh([A]);
  expect(match(art(1,['共用名称'],'123',['ゲームB']))).toEqual({tags:[B],automatic:true});
});

it('刷新服装变体保留同一身份的其他名称，移除变体的过期别名', () => {
  const variant='alice_(costume)'; name(variant,'衣装アリス');
  const {copyrights}=makeCatalog();
  const catalog=new CharacterCatalog(db,{copyrights,normalizeTag:t=>t===variant?A:t});
  const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(1,['衣装アリス']))).toEqual({tags:[A],automatic:true});
  db.prepare('DELETE FROM tag_name_keys WHERE tag=? AND search_key=?').run(variant,searchKey('衣装アリス'));
  db.prepare("UPDATE tag_i18n SET aliases='[]' WHERE tag=?").run(variant);
  match.refresh([variant]);
  expect(match(art(1,['衣装アリス']))).toEqual({tags:[],automatic:false});
  expect(match(art(1,['アリス']))).toEqual({tags:[A],automatic:true});
  expect(match(art(1,[variant]))).toEqual({tags:[A],automatic:true});
});

it('完整姓名与低分模型一致时直接写入角色并移除旧建议', async () => {
  const tag=takina();
  db.prepare("INSERT INTO character_evidence(image_id,tag,score,provider) VALUES (1,?,0.7549,'tagger')").run(tag);
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(1,['井ノ上たきな'],'123',[])},0);
  expect(summary).toContain('关联 2 张');
  expect(links()).toHaveLength(2);
  expect(db.prepare("SELECT COUNT(*) FROM v_character_suggestions WHERE danbooru_tag=?").pluck().get(tag)).toBe(0);
});

it.each(['井上たきな','井の上たきな','井ノ上たきな'])('有作品标签时可匹配姓名中连接字的有无：%s', raw => {
  const tag=takina(); const {catalog,copyrights}=makeCatalog();
  expect(createPixivMatcher(db,catalog,copyrights)(art(5,[raw]))).toEqual({tags:[tag],automatic:true});
});

it('姓名变体不能绕过作品、原创、限定词和多图多角色规则，也不做任意错字匹配', () => {
  const tag=takina(); const {catalog,copyrights}=makeCatalog(); const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(5,['井上たきな'],'123',[])).tags).toEqual([]);
  expect(match(art(5,['井上たきな'],'123',['ゲームB'])).tags).toEqual([]);
  expect(match({...art(5,['井上たきな']),isOriginal:true})).toEqual({tags:[tag],automatic:true});
  expect(match(art(5,['井上たきな(別作品)'])).tags).toEqual([]);
  expect(match(art(5,['井上たきな(コスプレ)'])).tags).toEqual([]);
  expect(match(art(5,['井下たきな'])).tags).toEqual([]);
  expect(match(art(5,['井上たきな誕生日'])).tags).toEqual([]);
  expect(match(art(5,['井上'])).tags).toEqual([]);
  expect(match(art(5,['井上たきな','ボブ']))).toEqual({tags:[tag,B],automatic:false});
});

it('不同角色的姓名变体撞名时保留歧义，作品可以排除其他作品的候选', () => {
  const tag=takina(), other='inoue_takina_other';
  name(other,'井の上たきな');
  db.prepare("INSERT INTO danbooru_tags(name,category,copyrights,other_names,fetched_at) VALUES (?,4,?,?, 'now')")
    .run(other,JSON.stringify(['game_a']),JSON.stringify(['井の上たきな']));
  let c=makeCatalog(); let match=createPixivMatcher(db,c.catalog,c.copyrights);
  const ambiguous=match(art(5,['井上たきな'],'123',['ゲームA']));
  expect(ambiguous.automatic).toBe(false);
  expect(ambiguous.tags.sort()).toEqual([tag,other].sort());
  db.prepare('UPDATE danbooru_tags SET copyrights=? WHERE name=?').run(JSON.stringify(['game_b']),other);
  c=makeCatalog(); match=createPixivMatcher(db,c.catalog,c.copyrights);
  expect(match(art(5,['井上たきな'],'123',['ゲームA']))).toEqual({tags:[tag],automatic:true});
});

it('连接字变体支持反向匹配，刷新别名后移除过期变体', () => {
  const tag=takina();
  db.prepare('DELETE FROM tag_name_keys WHERE tag=? AND search_key=?').run(tag,searchKey('井ノ上たきな'));
  db.prepare('UPDATE danbooru_tags SET other_names=? WHERE name=?').run(JSON.stringify(['井上たきな']),tag);
  const {catalog,copyrights}=makeCatalog(); const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(5,['井の上たきな']))).toEqual({tags:[tag],automatic:true});
  db.prepare('UPDATE danbooru_tags SET other_names=? WHERE name=?').run(JSON.stringify(['井ノ上たきな']),tag);
  match.refresh([tag]);
  expect(match(art(5,['井上たきな']))).toEqual({tags:[tag],automatic:true});
  db.prepare("UPDATE danbooru_tags SET other_names='[]' WHERE name=?").run(tag);
  match.refresh([tag]);
  expect(match(art(5,['井上たきな'])).tags).toEqual([]);
});

it('历史未匹配的多页单角色投稿可按姓名变体补充，已有角色和高分模型结果保留', async () => {
  const tag=takina();
  addImage(3,'123'); addImage(4,'123');
  const ch=makeCatalog().catalog.ensureCharacter(A,'now');
  db.prepare("INSERT INTO image_characters(image_id,character_id,decision,actor,added_at) VALUES (3,?,'manual','user','now')").run(ch.id);
  db.prepare("INSERT INTO character_evidence(image_id,tag,score,provider) VALUES (1,?,0.7971,'tagger'),(4,?,0.9,'tagger')").run(tag,B);
  // 高分模型结果：识别时就自动关联了（P3b 起由 reevaluateAuto 关联，这里直接放好关联），有角色的图不再查 Pixiv
  const bob=makeCatalog().catalog.ensureCharacter(B,'now');
  db.prepare("INSERT INTO image_characters(image_id,character_id,decision,actor,rule,evidence_provider,evidence_tag,evidence_score,added_at) VALUES (4,?,'auto','job:tag','auto-accept@2','tagger',?,0.9,'now')").run(bob.id,B);
  db.exec("UPDATE pixiv_character_checks SET result='unmatched',checked_at='before'");
  queuePixivImages(ctx);
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(5,['井上たきな'])},0);
  expect(summary).toContain('关联 2 张');
  expect(db.prepare('SELECT c.danbooru_tag FROM image_characters ic JOIN characters c ON c.id=ic.character_id WHERE image_id=1').pluck().get()).toBe(tag);
  expect(db.prepare('SELECT character_id FROM image_characters WHERE image_id=3').pluck().get()).toBe(ch.id);
  expect(db.prepare('SELECT character_id FROM image_characters WHERE image_id=4').pluck().all()).toEqual([bob.id]);
});

it('只有原创字段和同名短标签时，仍归为原创', async () => {
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>({...art(1,['アリス'],'123',[]),isOriginal:true})},0);
  expect(summary).toContain('原创 2 张');
  expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT COUNT(*) FROM characters').pluck().get()).toBe(0);
  expect(db.prepare("SELECT danbooru_tag,character_id FROM v_character_suggestions WHERE source='pixiv' AND image_id=1").all())
    .toEqual([{danbooru_tag:A,character_id:null}]);
});

it.each(['field', 'tag', 'both'] as const)('角色标签自带作品限定时，按正常条件关联（原创信号：%s）', async originalSignal => {
  name(A, 'アリス(ゲームA)');
  const tags = originalSignal === 'field' ? ['アリス(ゲームA)'] : ['アリス(ゲームA)', 'オリジナル'];
  const artwork = { ...art(2, tags, '123', []), isOriginal: originalSignal !== 'tag' };
  await syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => artwork }, 0);

  expect(db.prepare('SELECT COUNT(*) FROM images WHERE original_at IS NOT NULL').pluck().get()).toBe(0);
  expect(links()).toHaveLength(2);
  expect(db.prepare("SELECT danbooru_tag FROM v_character_suggestions WHERE source='pixiv'").pluck().all()).toEqual([]);
  expect(db.prepare('SELECT DISTINCT result FROM pixiv_character_checks').pluck().all()).toEqual(['linked']);
});

it.each([false, true])('多个非原创角色的多图投稿仍给建议（含原创标签：%s）', async originalTag => {
  const tags = originalTag ? ['アリス', 'ボブ', 'オリジナル'] : ['アリス', 'ボブ'];
  const artwork = { ...art(2, tags), isOriginal: true };
  await syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => artwork }, 0);

  expect(db.prepare('SELECT COUNT(*) FROM images WHERE original_at IS NOT NULL').pluck().get()).toBe(0);
  expect(links()).toHaveLength(0);
  expect(db.prepare("SELECT DISTINCT danbooru_tag FROM v_character_suggestions WHERE source='pixiv' ORDER BY danbooru_tag").pluck().all())
    .toEqual([A, B]);
  expect(db.prepare('SELECT DISTINCT result FROM pixiv_character_checks').pluck().all()).toEqual(['suggested']);
});

it('用户撤掉的 Pixiv 关联和原创不再写回；未匹配的投稿复用缓存重算', async () => {
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  addImage(3,'789');
  queuePixivImages(ctx);
  const client={artwork:vi.fn().mockImplementation(async(id:string)=>
    id==='123'?art(1,['アリス'],id):id==='456'?{...art(1,[],id),isOriginal:true}:art(1,['不认识的名字'],id))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(links()).toMatchObject([{image_id:1}]);
  expect(db.prepare('SELECT image_id,result FROM pixiv_character_checks ORDER BY image_id').all())
    .toEqual([{image_id:1,result:'linked'},{image_id:2,result:'original'},{image_id:3,result:'unmatched'}]);
  // 从角色移除、移出原创
  db.exec('DELETE FROM image_characters; UPDATE images SET original_at=NULL WHERE id=2; DELETE FROM image_copyrights WHERE image_id=2');
  queuePixivImages(ctx);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork.mock.calls.map(c=>c[0])).toEqual(['123','456','789']);
  expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT COUNT(*) FROM images WHERE original_at IS NOT NULL').pluck().get()).toBe(0);
});

it.each(['pixiv','tagger'])('手动补跑按新词库重算旧建议（来源 %s），不重复请求 Pixiv', async source => {
  if(source==='tagger') for(const id of [1,2]) {
    db.prepare("INSERT INTO character_evidence(image_id,tag,score,provider) VALUES (?,?,0.75,'tagger')").run(id,A);
  }
  const client={artwork:vi.fn().mockResolvedValue(art(1,['アリス'],'123',['新ゲーム名']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT DISTINCT result FROM pixiv_character_checks').pluck().all()).toEqual(['suggested']);
  // 迁移 035 之前两个来源的建议共用一个主键，Pixiv 的写不进去（附录 #9）；现在各来源各有一份证据
  expect(db.prepare('SELECT DISTINCT source FROM v_character_suggestions ORDER BY source').pluck().all()).toEqual(source === 'tagger' ? ['pixiv', 'tagger'] : ['pixiv']);
  queuePixivImages(ctx,[1,2]);
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  queuePixivImages(ctx);
  expect(pendingPixivCount(ctx)).toBe(2);
  name('game_a','新ゲーム名',3); // 新词库能确认作品，直接复用首次获取的标签。
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(links()).toHaveLength(2);
  expect(db.prepare('SELECT COUNT(*) FROM v_character_suggestions').pluck().get()).toBe(0);
});

it('旧建议已经清空、或实际移除过角色时不因手动补跑写回', async () => {
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(1,['アリス'],'123',[])},0);
  db.exec("DELETE FROM character_evidence WHERE image_id=1; UPDATE pixiv_character_checks SET result='dismissed' WHERE image_id=2");
  queuePixivImages(ctx);
  expect(pendingPixivCount(ctx)).toBe(0);
  const client={artwork:vi.fn().mockResolvedValue(art(1,['アリス']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).not.toHaveBeenCalled();
});

it('作品标题的译名与角色短名同名时，不会扩出另一个角色', () => {
  name('game_a','咲-Saki-',3); name(A,'原村和'); name(B,'Saki');
  const {catalog,copyrights}=makeCatalog();
  const artwork:PixivArtwork={id:'123',pageCount:20,tags:{tags:[{tag:'原村和'},{tag:'咲-Saki-',translation:{en:'Saki'}}]}};
  expect(createPixivMatcher(db,catalog,copyrights)(artwork)).toEqual({tags:[A],automatic:true});
});

it('歌曲括号里的已知父作品能消歧短名；普通动作的译名不变成同名角色', () => {
  name(A,'Miku');name(B,'Miku');name(B,'ビンタ');name('slapping','slap',0);
  name('song_(game_a)','ラビットホール',3);name('game_a','game_a',3);
  const {catalog,copyrights}=makeCatalog();
  const artwork:PixivArtwork={id:'123',pageCount:49,tags:{tags:[{tag:'Miku'},{tag:'ラビットホール'},{tag:'ビンタ',translation:{en:'slap'}}]}};
  expect(createPixivMatcher(db,catalog,copyrights)(artwork)).toEqual({tags:[A],automatic:true});
});

it('子作品的 implication 能确认父系列角色，AI 同名候选不会跨作品混入', () => {
  name('game_child','子作品',3);name('game_a','game_a',3);name(B,'AI');name('other_ai_(game_c)','AI');
  const c=makeCatalog();const copyrights={copyrights:(tag:string)=>c.copyrights.copyrights(tag),impliesClosure:(tag:string)=>tag==='game_child'?['game_a']:[]};
  expect(createPixivMatcher(db,c.catalog,copyrights)(art(1,['アリス','AI'],'123',['子作品']))).toEqual({tags:[A],automatic:true});
});

it('原文带作品限定时保留限定；尚未解析的角色标签不会被当成单角色投稿', () => {
  name(A,'シエスタ(作品A)');name(B,'シエスタ(作品B)');
  const {catalog,copyrights}=makeCatalog();const match=createPixivMatcher(db,catalog,copyrights);
  expect(match(art(5,['シエスタ(作品A)'],'123',[]))).toEqual({tags:[A],automatic:true});
  const artwork:PixivArtwork={id:'123',pageCount:5,tags:{tags:[{tag:'アリス'},{tag:'未確認(別作品)',translation:{en:'Bob (Another Work)'}},{tag:'ゲームA'}]}};
  expect(match(artwork)).toEqual({tags:[A],automatic:false});
});

it('带括号的角色不能被同名频道当成作品跳过，缺少其正确别名时不自动关联整篇', () => {
  name('other_channel','ユニ',3); name(B,'ユニ(作品B)'); name('game_a','作品A',3);
  const {catalog,copyrights}=makeCatalog();
  const artwork:PixivArtwork={id:'123',pageCount:2,tags:{tags:[{tag:'アリス'},{tag:'ユニ(作品A)',translation:{en:'Bob (Game A)'}},{tag:'ゲームA'}]}};
  expect(createPixivMatcher(db,catalog,copyrights)(artwork)).toEqual({tags:[A],automatic:false});
});

it('分级标签及无身份依据的普通译名，不展开成同名角色列表', () => {
  name(B,'R-18G');name(A,'little sister');name(B,'little sister');
  const {catalog,copyrights}=makeCatalog();
  expect(createPixivMatcher(db,catalog,copyrights)({id:'123',pageCount:10,tags:{tags:[{tag:'R-18G'},{tag:'妹',translation:{en:'little sister'}}]}}))
    .toEqual({tags:[],automatic:false});
});

it('用同作品的限定译名兜底，同时保留原文精确身份和普通词保护', () => {
  name('game_a','作品A',3); name('game_b','作品B',3);
  name(B,'ジェーン'); name(A,'Jane'); name(A,'火花(作品A)'); name('sparks','火花',0);
  const {catalog,copyrights}=makeCatalog();
  const match=createPixivMatcher(db,catalog,copyrights);
  const translated=(tag:string,en:string) => match({id:'123',pageCount:5,tags:{tags:[{tag,translation:{en}}]}});
  expect(translated('ジェーン(作品A)','Jane (Game A)')).toEqual({tags:[A],automatic:true});
  expect(translated('ジェーン(作品A)','Jane (Game B)')).toEqual({tags:[],automatic:false});
  expect(translated('ジェーン(作品A)','Jane')).toEqual({tags:[],automatic:false});
  expect(match(art(5,['火花(作品A)'],'123',[]))).toEqual({tags:[A],automatic:true});
  expect(match(art(5,['火花'],'123',['作品A']))).toEqual({tags:[],automatic:false});
  expect(match(art(5,['火花(作品A)','ボブ'],'123',['作品B']))).toEqual({tags:[A,B],automatic:false});
});

it('缓存复算只修正 Pixiv 加过的原创标记，并保留多角色投稿的建议', async () => {
  const artwork={...art(5,['アリス','ボブ'],'123',[]),isOriginal:true};
  const client={artwork:vi.fn().mockResolvedValue(artwork)};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  // 用户后来手动重标了第 2 张（手动的原创决定，D8）
  db.prepare("UPDATE images SET original_at='manual',original_decision='manual',original_actor='user',original_rule=NULL,original_evidence_provider=NULL WHERE id=2").run();
  cacheArtwork(db,{...artwork,tags:art(5,['アリス','ボブ']).tags},'updated');
  const updated={...ctx,clock:()=>1000};
  await syncPixivCharacters(updated,job,makeCatalog,client,0,undefined,{imageIds:[1,2],recheckCached:true});
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(links()).toHaveLength(0);
  expect(db.prepare("SELECT image_id FROM pixiv_character_checks WHERE result='suggested'").pluck().all()).toEqual([1]);
  expect(db.prepare('SELECT original_at FROM images ORDER BY id').pluck().all()).toEqual([null,'manual']);
  // 原创作品由 original_at 派生
  expect(db.prepare("SELECT x.image_id FROM v_image_works x JOIN works w ON w.id=x.work_id WHERE w.danbooru_tag='original' ORDER BY x.image_id").pluck().all()).toEqual([2]);
  // 撤回自动标的原创记进审计（D2 / D8），设置里能撤回
  expect(db.prepare("SELECT kind FROM change_log WHERE kind='auto-retract'").pluck().all()).toEqual(['auto-retract']);
});

it('离线扩展库按作品查同名角色，已知名称无需请求 Danbooru', async () => {
  const indexDb = openDatabase(':memory:');
  indexDb.exec(`
    PRAGMA user_version=1;
    CREATE TABLE character(tag TEXT PRIMARY KEY, works TEXT, names TEXT);
    CREATE TABLE name(identity_key TEXT, search_key TEXT, tag TEXT);
    CREATE TABLE work(identity_key TEXT, tag TEXT);
  `);
  const add = indexDb.prepare('INSERT INTO name VALUES (?,?,?)');
  for (const [tag, work] of [['rare_alice_(game_a)','game_a'],['rare_alice_(game_b)','game_b']]) {
    indexDb.prepare('INSERT INTO character VALUES (?,?,?)').run(tag, JSON.stringify([work]), '["珍しいアリス"]');
    add.run(identityKey('珍しいアリス'), searchKey('珍しいアリス'), tag);
  }
  const index = new OfflineCharacterIndex(indexDb);
  try {
    const { createPixivDiscovery } = await import('./discovery.ts');
    const copyrights = new DanbooruCatalog(db, makeCatalog().copyrights, index);
    const catalog = new CharacterCatalog(db, { copyrights });
    const match = createPixivMatcher(db, catalog, copyrights);
    const artwork = art(5, ['珍しいアリス'], '123', ['ゲームA']);
    expect(match(artwork)).toEqual({tags:['rare_alice_(game_a)'],automatic:true});
    expect(match(art(5, ['珍しいアリス'], '123', ['ゲームB']))).toEqual({tags:['rare_alice_(game_b)'],automatic:true});
    expect(match(art(5, ['珍しいアリス'], '123', []))).toEqual({tags:[],automatic:false});
    const client = { autocomplete: vi.fn().mockResolvedValue([]), tagsByNames: vi.fn(), wikiByTitles: vi.fn() };
    await createPixivDiscovery(db, copyrights, client)(artwork, job.signal);
    expect(client.autocomplete).not.toHaveBeenCalled();
  } finally {
    index.close();
  }
});

it('补跑成功后替换旧 Pixiv 建议，保留模型原分数；请求失败时保留原建议', async () => {
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(2,['アリス','ボブ'])},0);
  // 模型也给了第 1 张 A（0.75，没到自动阈值）：各来源各有一份证据
  db.prepare("INSERT INTO character_evidence(image_id,tag,score,provider) VALUES (1,?,0.75,'tagger')").run(A);
  queuePixivImages(ctx);
  clearPendingPixivCache(ctx);
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>{throw new Error('offline');}},0);
  expect(db.prepare("SELECT COUNT(*) FROM v_character_suggestions WHERE source='pixiv'").pluck().get()).toBe(4);
  resetPixivBackoff();
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>art(2,[])},0);
  expect(summary).toContain('未匹配角色 1');
  expect(db.prepare('SELECT image_id,danbooru_tag,score,source FROM v_character_suggestions').all()).toEqual([{image_id:1,danbooru_tag:A,score:0.75,source:'tagger'}]);
});

it('移除标记不阻止换投稿后首次补充，也不覆盖请求期间的人工移除', async () => {
  db.exec("UPDATE pixiv_character_checks SET result='dismissed',checked_at='before'; UPDATE images SET source_post_id='456' WHERE id=1");
  queuePixivImages(ctx,[1,2]);
  expect(pendingPixivCount(ctx)).toBe(1);
  const client={artwork:vi.fn().mockImplementation(async()=>{
    db.exec("UPDATE pixiv_character_checks SET result='dismissed',checked_at='during-request' WHERE image_id=1");
    return art(1,['アリス'],'456');
  })};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT checked_at FROM pixiv_character_checks WHERE image_id=1').pluck().get()).toBe('during-request');
});

it('请求失败的投稿进退避：之后的自动补充不再请求，手动补跑清掉退避后重试', async () => {
  const client={artwork:vi.fn().mockRejectedValueOnce(new Error('Pixiv 请求失败（500）')).mockResolvedValue(art(1,['アリス']))};
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(pendingPixivCount(ctx)).toBe(0);
  queuePixivImages(ctx,[1,2]); // 识别又写了一批（自动路径）
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(1);
  resetPixivBackoff();
  await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(client.artwork).toHaveBeenCalledTimes(2);
  expect(links()).toHaveLength(2);
});

it('Pixiv 明确拒绝的投稿跳过接着查，不算连续失败；自动补充不再请求，手动补跑重试', async () => {
  db.exec("UPDATE images SET source_post_id='100' WHERE id=1; UPDATE images SET source_post_id='200' WHERE id=2");
  addImage(3,'300'); addImage(4,'400');
  queuePixivImages(ctx);
  const reply=(status:number,body:unknown)=>({status,headers:{get:()=>null},text:async()=>JSON.stringify(body)});
  const fetchImpl=vi.fn().mockImplementation(async(url:string)=>{
    const id=new URL(url).pathname.split('/').pop()!;
    if(id==='100') return reply(200,{error:true,message:'',body:[]});
    if(id==='200'||id==='300') return reply(400,{error:true,message:'',body:[]});
    return reply(200,{error:false,body:art(1,['アリス'],id)});
  });
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,new PixivClient(fetchImpl),0);
  expect(summary).toContain('失败 3');
  expect(links()).toMatchObject([{image_id:4}]);
  expect(db.prepare("SELECT COUNT(*) FROM pixiv_character_checks WHERE result='skipped'").pluck().get()).toBe(3);
  expect(db.prepare('SELECT COUNT(*) FROM pixiv_unavailable_posts').pluck().get()).toBe(0);
  expect(pendingPixivCount(ctx)).toBe(0);
  queuePixivImages(ctx);
  expect(pendingPixivCount(ctx)).toBe(3);
});

it('在线发现的新角色增量补进已建好的索引，同一轮后面的投稿就能认出', async () => {
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  queuePixivImages(ctx);
  const {createPixivDiscovery}=await import('./discovery.ts');
  const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const tag='new_character_(game_a)';
  const discover=createPixivDiscovery(db,new DanbooruCatalog(db,makeCatalog().copyrights),{
    autocomplete:vi.fn().mockImplementation(async(q:string)=>q==='新角色'?[{type:'tag',category:4,value:tag,antecedent:q}]:[]),
    tagsByNames:vi.fn().mockResolvedValue([{name:tag,category:4,post_count:1,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]}]),
    wikiByTitles:vi.fn().mockResolvedValue([]),
  });
  const mk=vi.fn(makeCatalog);
  await syncPixivCharacters(ctx,job,mk,{artwork:async(id:string)=>art(1,[id==='123'?'アリス':'新角色'],id)},0,discover);
  expect(db.prepare('SELECT ic.image_id,c.danbooru_tag FROM image_characters ic JOIN characters c ON c.id=ic.character_id ORDER BY ic.image_id').all())
    .toEqual([{image_id:1,danbooru_tag:A},{image_id:2,danbooru_tag:tag}]);
  // 索引只建一次，加上每个投稿写入前各取一次目录
  expect(mk).toHaveBeenCalledTimes(3);
});

it('任务期间自建角色被合并、编号被新角色占用：重建索引再匹配，关联到合并后的角色', async () => {
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  queuePixivImages(ctx);
  const ins=db.prepare("INSERT INTO characters(name,source,created_at) VALUES (?,'custom','now')");
  const y=Number(ins.run('ミドリ本体').lastInsertRowid), x=Number(ins.run('ミドリ').lastInsertRowid);
  const client={artwork:async(id:string)=>{
    if(id==='456'){
      // 按 merge 的做法：目标加别名，再删掉被合并的；随后识别新建的 Danbooru 角色占用了空出来的编号
      db.prepare("INSERT INTO aliases(owner_type,owner_id,alias,search_key) VALUES ('character',?,'ミドリ',?)").run(y,searchKey('ミドリ'));
      db.prepare('DELETE FROM characters WHERE id=?').run(x);
      expect(makeCatalog().catalog.ensureCharacter(B,'now').id).toBe(x);
    }
    // 第一个投稿没匹配上，只把索引建起来（不新建角色，x 才是最大编号）
    return art(1,[id==='123'?'不认识的名字':'ミドリ'],id);
  }};
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,client,0);
  expect(summary).toContain('失败 0');
  expect(links()).toEqual([{image_id:2,character_id:y}]);
});

it('Danbooru 连不上不算 Pixiv 失败：这轮停用在线发现，本地认得的角色照样关联', async () => {
  db.exec("UPDATE images SET source_post_id='456' WHERE id=2");
  queuePixivImages(ctx);
  const {createPixivDiscovery}=await import('./discovery.ts');
  const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const {DanbooruError}=await import('../danbooru/client.ts');
  const autocomplete=vi.fn().mockRejectedValue(new DanbooruError('被 Cloudflare 拦截','blocked',403));
  const discover=createPixivDiscovery(db,new DanbooruCatalog(db,makeCatalog().copyrights),{autocomplete,tagsByNames:vi.fn(),wikiByTitles:vi.fn()});
  const client={artwork:vi.fn().mockImplementation(async(id:string)=>art(1,['アリス','未知名字'],id))};
  const summary=await syncPixivCharacters(ctx,job,makeCatalog,client,0,discover);
  expect(summary).toContain('失败 0');
  expect(summary).toContain('Danbooru 连不上');
  expect(links()).toHaveLength(2);
  expect(autocomplete).toHaveBeenCalledTimes(1);
  expect(client.artwork).toHaveBeenCalledTimes(2);
  expect(pendingPixivCount(ctx)).toBe(0);
});

function addImage(id: number, post: string) {
  db.prepare(`INSERT INTO images
    (id,root_id,rel_path,file_name,width,height,bytes,format,sha256,added_at,modified_at,content_kind,source_site,source_post_id)
    VALUES (?,1,?,?,1,1,1,'png',?,'x','x','illustration','pixiv',?)`).run(id, `${post}_p${id}.png`, `${post}_p${id}.png`, `s${id}`, post);
}

it('未知原文不会被已知但无关的译名挡住，wiki 精确别名可以验证召回候选', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const tag='new_person_(game_a)';
  const autocomplete=vi.fn(async () => [{type:'tag',category:4,value:tag}]);
  const discover=createPixivDiscovery(db,new DanbooruCatalog(db,makeCatalog().copyrights),{
    autocomplete,
    tagsByNames:async()=>[{name:tag,category:4,post_count:12,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]}],
    wikiByTitles:async()=>[{title:tag,other_names:['新人物の原名'],is_deleted:false}],
  });
  const artwork={...art(2,[]),tags:{tags:[{tag:'新人物の原名',translation:{en:'Alice'}},{tag:'ゲームA'}]}};
  await syncPixivCharacters(ctx,job,makeCatalog,{artwork:async()=>artwork},0,discover);
  expect(autocomplete).toHaveBeenCalledWith('新人物の原名',controller.signal);
  expect(db.prepare('SELECT c.danbooru_tag FROM image_characters ic JOIN characters c ON c.id=ic.character_id').pluck().all()).toEqual([tag,tag]);
});

it('已知普通译名沿用本地跳过，不为每个普通标签增加联网查询', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  name('blue_hair','blue hair',0);
  const client={autocomplete:vi.fn(),tagsByNames:vi.fn(),wikiByTitles:vi.fn()};
  const artwork={...art(1,[]),tags:{tags:[{tag:'青い髪',translation:{en:'blue hair'}}]}};
  await createPixivDiscovery(db,new DanbooruCatalog(db,makeCatalog().copyrights),client)(artwork,controller.signal);
  expect(client.autocomplete).not.toHaveBeenCalled();
});

it.each(['correct','wrong','missing','original-field','original-tag'] as const)('姓名逆序候选补齐作品元数据，投稿作品为 %s 时的处理', async state => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const dc=new DanbooruCatalog(db,makeCatalog().copyrights);
  const mk=()=>({catalog:new CharacterCatalog(db,{copyrights:dc}),copyrights:dc});
  const tag='family_given';
  const meta=(name:string,category:number)=>({name,category,post_count:30,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]});
  const discover=createPixivDiscovery(db,dc,{
    autocomplete:async query=>query==='Given Family'?[{type:'tag-word',category:4,value:tag}]:[],
    tagsByNames:async tags=>tags.map(t=>meta(t,t===tag?4:3)),
    wikiByTitles:async tags=>tags.map(t=>({title:t,other_names:t==='new_work'?['新作品']:[],is_deleted:false})),
    relatedCopyrights:async()=>({query:tag,post_count:30,tag:{name:tag,category:4,post_count:30},related_tags:[{tag:{name:'new_work',category:3,post_count:300},frequency:1}]}),
  });
  const names = state === 'original-tag' ? ['Given Family', 'オリジナル'] : ['Given Family'];
  const works = state === 'missing' ? [] : [state === 'wrong' ? 'ゲームB' : '新作品'];
  const artwork = { ...art(4, names, '123', works), isOriginal: state === 'original-field' };
  await syncPixivCharacters(ctx,job,mk,{artwork:async()=>artwork},0,discover);
  expect(links()).toHaveLength(state === 'correct' || state === 'original-field' ? 2 : 0);
  if (state !== 'original-tag') expect(dc.copyrights(tag)).toEqual(['new_work']);
  if(state==='wrong') {
    // A contextual rejection must not suppress a later artwork with the right work.
    await discover(art(4,['Given Family'],'456',['新作品']),controller.signal);
    expect(createPixivMatcher(db,mk().catalog,dc)(art(4,['Given Family'],'456',['新作品']))).toEqual({tags:[tag],automatic:true});
  }
});

it('模糊召回仍须验证完整别名，普通标签和限定词冲突不写成角色', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const dc=new DanbooruCatalog(db,makeCatalog().copyrights);
  const tag='some_character_(game_a)';
  const discover=createPixivDiscovery(db,dc,{
    autocomplete:async()=>[{type:'tag',category:4,value:tag}],
    tagsByNames:async()=>[{name:tag,category:4,post_count:1,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]}],
    wikiByTitles:async()=>[{title:tag,other_names:['別人(作品B)'],is_deleted:false}],
  });
  await discover(art(1,['別人(作品A)']),controller.signal);
  expect(dc.get(tag)).toBeNull();
});

it('补作品失败后已验证名称仍保留，但不绕过作品校验自动关联', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const {DanbooruError}=await import('../danbooru/client.ts');
  const dc=new DanbooruCatalog(db,makeCatalog().copyrights),tag='verified_character';
  const discover=createPixivDiscovery(db,dc,{
    autocomplete:async query=>[{type:'tag',category:4,value:tag,antecedent:query}],
    tagsByNames:async()=>[{name:tag,category:4,post_count:1,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]}],
    wikiByTitles:async()=>[],
    relatedCopyrights:async()=>{throw new DanbooruError('offline','network');},
  });
  const mk=()=>({catalog:new CharacterCatalog(db,{copyrights:dc}),copyrights:dc});
  const summary=await syncPixivCharacters(ctx,job,mk,{artwork:async()=>art(1,['確かな原名'])},0,discover);
  expect(summary).toContain('建议 2'); expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT DISTINCT danbooru_tag FROM v_character_suggestions').pluck().all()).toEqual([tag]);
});

it('已知名字但缺少作品元数据时会补齐，失败后下一轮仍可恢复', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const dc=new DanbooruCatalog(db,makeCatalog().copyrights),tag='known_without_work';
  name(tag,'已知角色');
  const metadata=(name:string,category:number)=>({name,category,post_count:30,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]});
  dc.upsertBase(metadata(tag,4),'now');
  const relatedCopyrights=vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({query:tag,post_count:30,tag:{name:tag,category:4,post_count:30},related_tags:[{tag:{name:'game_a',category:3,post_count:300},frequency:1}]});
  const client={autocomplete:vi.fn(),tagsByNames:async()=>[metadata('game_a',3)],wikiByTitles:async()=>[],relatedCopyrights};
  await expect(createPixivDiscovery(db,dc,client)(art(3,['已知角色']),controller.signal)).rejects.toThrow('timeout');
  await createPixivDiscovery(db,dc,client)(art(3,['已知角色']),controller.signal);
  expect(dc.copyrights(tag)).toEqual(['game_a']);
  expect(createPixivMatcher(db,new CharacterCatalog(db,{copyrights:dc}),dc)(art(3,['已知角色']))).toEqual({tags:[tag],automatic:true});
  expect(client.autocomplete).not.toHaveBeenCalled();
});

it('只有离线词典、没有在线缓存行的角色也能补齐所属作品', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const dc=new DanbooruCatalog(db,makeCatalog().copyrights),tag='dictionary_character';
  name(tag,'词典角色');
  const metadata=(name:string,category:number)=>({name,category,post_count:30,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]});
  const client={autocomplete:vi.fn(),tagsByNames:async(names:string[])=>names.map(n=>metadata(n,n===tag?4:3)),wikiByTitles:async()=>[],
    relatedCopyrights:async()=>({query:tag,post_count:30,tag:{name:tag,category:4,post_count:30},related_tags:[{tag:{name:'game_a',category:3,post_count:300},frequency:1}]})};
  await createPixivDiscovery(db,dc,client)(art(3,['词典角色']),controller.signal);
  expect(dc.copyrights(tag)).toEqual(['game_a']);
  expect(createPixivMatcher(db,new CharacterCatalog(db,{copyrights:dc}),dc)(art(3,['词典角色']))).toEqual({tags:[tag],automatic:true});
  expect(client.autocomplete).not.toHaveBeenCalled();
});

it('补作品没结果时每个角色每轮只问一次；Danbooru 上没有的记下来，下一轮也不再问', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const dc=new DanbooruCatalog(db,makeCatalog().copyrights);
  const metadata=(name:string,category:number)=>({name,category,post_count:30,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]});
  // gone：Danbooru 上查不到；renamed：返回的是改过的名字；dict_only：只有词典，查不到第 4 类
  name('gone_character','消失角色'); name('renamed_character','改名角色'); name('dict_only','词典孤儿');
  dc.upsertBase(metadata('gone_character',4),'now'); dc.upsertBase(metadata('renamed_character',4),'now');
  const relatedCopyrights=vi.fn(async(tag:string)=>({query:tag,post_count:30,
    tag:tag==='gone_character'?null:{name:'new_name',category:4,post_count:30},related_tags:[]}));
  const tagsByNames=vi.fn(async()=>[]);
  const client={autocomplete:vi.fn(),tagsByNames,wikiByTitles:async()=>[],relatedCopyrights};
  const round=async()=>{
    const discover=createPixivDiscovery(db,dc,client);
    for(let i=0;i<3;i++) await discover(art(1,['消失角色','改名角色','词典孤儿'],String(i)),controller.signal);
  };
  await round();
  const calls=()=>relatedCopyrights.mock.calls.map(c=>c[0]).sort();
  expect(calls()).toEqual(['gone_character','renamed_character']);
  expect(tagsByNames).toHaveBeenCalledTimes(1);
  expect(dc.get('gone_character')!.relatedFetchedAt).not.toBeNull();
  expect(dc.get('renamed_character')!.relatedFetchedAt).toBeNull();
  await round();
  // 查不到的不再问；改名和缺第 4 类的下一轮再试一次
  expect(calls()).toEqual(['gone_character','renamed_character','renamed_character']);
  expect(tagsByNames).toHaveBeenCalledTimes(2);
  expect(client.autocomplete).not.toHaveBeenCalled();
});

it('召回多个经别名验证的同名角色时仍保持歧义，不自动关联', async () => {
  const {createPixivDiscovery}=await import('./discovery.ts'); const {DanbooruCatalog}=await import('../danbooru/catalog.ts');
  const dc=new DanbooruCatalog(db,makeCatalog().copyrights),tags=['one_(game_a)','two_(game_a)'];
  const client={autocomplete:async()=>tags.map(value=>({type:'tag',value,category:4})),
    tagsByNames:async()=>tags.map(name=>({name,category:4,post_count:30,is_deprecated:false,antecedent_implications:[],consequent_aliases:[]})),
    wikiByTitles:async()=>tags.map(title=>({title,other_names:['共享名字'],is_deleted:false}))};
  const mk=()=>({catalog:new CharacterCatalog(db,{copyrights:dc}),copyrights:dc});
  await syncPixivCharacters(ctx,job,mk,{artwork:async()=>art(1,['共享名字'])},0,createPixivDiscovery(db,dc,client));
  expect(links()).toHaveLength(0);
  expect(db.prepare('SELECT DISTINCT danbooru_tag FROM v_character_suggestions ORDER BY danbooru_tag').pluck().all()).toEqual(tags);
});

// 附录 #1（P3b）：以前关掉「未识别里也列出漫画页」时漫画页不查 Pixiv，而模型总能自动关联漫画页。现在 Pixiv 和模型的资格一致
it('关掉「未识别里也列出漫画页」时漫画页照样查 Pixiv（和模型的资格一致）', async () => {
  db.exec("UPDATE images SET content_kind='comic' WHERE id=2");
  expect(pendingPixivCount(ctx)).toBe(2);
  db.exec(`INSERT INTO settings(key,value) VALUES ('tagger','{"comicInUnrecognized":false}')`);
  expect(pendingPixivCount(ctx)).toBe(2);
  const client = { artwork: async () => art(2, ['アリス']) };
  await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
  expect(links().map((r) => (r as { image_id: number }).image_id)).toEqual([1, 2]);
});

it('同一投稿里一个候选是另一个的形态（Danbooru implication）：多页按本体自动关联，形态只当候选，两个角色不合并', async () => {
  const K = 'kuro_(game_a)';
  name(K, 'クロ');
  db.prepare("INSERT INTO danbooru_tags(name,category,implies,fetched_at) VALUES (?,4,?,'now')").run(K, JSON.stringify([A]));
  const withImplications = () => {
    const copyrights = new DanbooruCatalog(db, makeCatalog().copyrights);
    return { catalog: new CharacterCatalog(db, { copyrights }), copyrights };
  };
  const { catalog, copyrights } = withImplications();
  const match = createPixivMatcher(db, catalog, copyrights);
  expect(catalog.normalizeTag(K)).toBe(K);
  expect(match(art(5, ['アリス', 'クロ'], '123', ['ゲームA']))).toEqual({ tags: [A, K], automatic: true, forms: [K] });
  // 单页照旧两个都确认；还有别的角色的多页投稿照旧只给候选
  expect(match(art(1, ['アリス', 'クロ'], '123', ['ゲームA']))).toEqual({ tags: [A, K], automatic: true });
  expect(match(art(5, ['アリス', 'クロ', 'ボブ']))).toEqual({ tags: [A, K, B], automatic: false });
  expect(pixivCandidates(db, { tags: [A, K], automatic: true, forms: [K] })).toEqual([{ tag: A, score: 1 }, { tag: K, score: 0 }]);

  const summary = await syncPixivCharacters(ctx, job, withImplications, { artwork: async () => art(5, ['アリス', 'クロ'], '123', ['ゲームA']) }, 0);
  expect(summary).toContain('关联 2 张');
  expect(db.prepare('SELECT DISTINCT c.danbooru_tag FROM image_characters ic JOIN characters c ON c.id=ic.character_id').pluck().all()).toEqual([A]);
  expect(db.prepare("SELECT image_id,danbooru_tag FROM v_character_suggestions WHERE source='pixiv' ORDER BY image_id").all())
    .toEqual([{ image_id: 1, danbooru_tag: K }, { image_id: 2, danbooru_tag: K }]);
});

describe('同一作品里互相印证', () => {
  // 投稿 123 一共 n 页：1、2 待查，其余的模型已经认出（或按 how 关联）
  function post(pages: number, recognized: [number, string][], how: 'tagger' | 'manual' | 'pixiv' = 'tagger') {
    for (let id = 3; id <= pages; id++) addImage(id, '123');
    for (const [id, tag] of recognized) {
      const ch = makeCatalog().catalog.ensureCharacter(tag, 'now');
      if (how === 'manual') db.prepare("INSERT INTO image_characters(image_id,character_id,decision,actor,added_at) VALUES (?,?,'manual','user','now')").run(id, ch.id);
      else db.prepare(`INSERT INTO image_characters(image_id,character_id,decision,actor,rule,evidence_provider,evidence_tag,evidence_score,added_at)
        VALUES (?,?,'auto','job:x','auto-accept@2',?,?,1,'now')`).run(id, ch.id, how, tag);
    }
  }
  const pixivLinks = () => db.prepare(`SELECT ic.image_id, c.danbooru_tag AS tag FROM image_characters ic JOIN characters c ON c.id=ic.character_id
    WHERE ic.evidence_provider='pixiv' ORDER BY ic.image_id`).all();
  const twoCharacters = { artwork: async () => art(5, ['アリス', 'ボブ']) };

  it('多页多个候选：别的页只认出其中一个（至少 3 页、超过一半），没认出的页也关联它', async () => {
    post(5, [[3, A], [4, A], [5, A]]);
    expect(corroboratedCandidate(db, '123', [A, B])).toBe(A);
    const summary = await syncPixivCharacters(ctx, job, makeCatalog, twoCharacters, 0);
    expect(summary).toContain('关联 2 张');
    expect(pixivLinks()).toEqual([{ image_id: 1, tag: A }, { image_id: 2, tag: A }]);
    expect(db.prepare('SELECT DISTINCT result FROM pixiv_character_checks').pluck().all()).toEqual(['linked']);
    // 另一个候选照样留作建议
    expect(db.prepare("SELECT DISTINCT danbooru_tag FROM v_character_suggestions WHERE source='pixiv'").pluck().all()).toEqual([B]);
  });

  it('手动关联的页也算', async () => {
    post(5, [[3, A], [4, A], [5, A]], 'manual');
    await syncPixivCharacters(ctx, job, makeCatalog, twoCharacters, 0);
    expect(pixivLinks()).toHaveLength(2);
  });

  it.each([
    ['两个候选都认出过（真的多角色）', 5, [[3, A], [4, A], [5, B]], 'tagger'],
    ['只认出 2 页', 4, [[3, A], [4, A]], 'tagger'],
    ['认出的不到一半', 7, [[3, A], [4, A], [5, A]], 'tagger'],
    ['Pixiv 自己加的不算', 5, [[3, A], [4, A], [5, A]], 'pixiv'],
  ] as const)('不印证：%s', async (_why, pages, recognized, how) => {
    post(pages, recognized.map(([id, tag]) => [id, tag] as [number, string]), how);
    const summary = await syncPixivCharacters(ctx, job, makeCatalog, twoCharacters, 0);
    expect(summary).toContain('关联 0 张');
    expect(pixivLinks().filter((l) => [1, 2].includes((l as { image_id: number }).image_id))).toEqual([]);
    expect(db.prepare('SELECT result FROM pixiv_character_checks WHERE image_id=1').pluck().get()).toBe('suggested');
  });

  it('分批下载：前面的页查的时候还没印证，后面的页查的时候印证上了，前面只有候选的页一起关联', async () => {
    await syncPixivCharacters(ctx, job, makeCatalog, twoCharacters, 0);
    expect(pixivLinks()).toEqual([]);
    post(7, [[3, A], [4, A], [5, A], [6, A]]);
    queuePixivImages(ctx, [7]);
    const summary = await syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => { throw new Error('用缓存'); } }, 0);
    expect(summary).toContain('关联 3 张');
    expect(pixivLinks()).toEqual([{ image_id: 1, tag: A }, { image_id: 2, tag: A }, { image_id: 7, tag: A }]);
  });
});

describe('离线索引补上本地缺的写法（2026-12-05：フラン(転剣)、フラン）', () => {
  const F = 'furan_(game_a)';
  let index: OfflineCharacterIndex;
  let indexDb: Db;
  beforeEach(() => {
    indexDb = openDatabase(':memory:');
    indexDb.exec(`PRAGMA user_version=1;
      CREATE TABLE character(tag TEXT PRIMARY KEY, works TEXT, names TEXT);
      CREATE TABLE name(identity_key TEXT, search_key TEXT, tag TEXT);
      CREATE TABLE work(identity_key TEXT, tag TEXT);`);
    indexDb.prepare('INSERT INTO character VALUES (?,?,?)').run(F, '["game_a"]', JSON.stringify(['フラン(ゲA)', 'フラン']));
    for (const n of ['フラン(ゲA)', 'フラン']) indexDb.prepare('INSERT INTO name VALUES (?,?,?)').run(identityKey(n), searchKey(n), F);
    index = new OfflineCharacterIndex(indexDb);
    // 本地词库里「フラン」是别的作品的角色
    name(B, 'フラン');
  });
  afterEach(() => indexDb.close());
  const matcher = () => {
    const copyrights = new DanbooruCatalog(db, makeCatalog().copyrights, index);
    return createPixivMatcher(db, new CharacterCatalog(db, { copyrights }), copyrights);
  };

  it('括号里的作品简称本地不认识：连括号的原名在离线索引里精确对上唯一一个角色，就是它；作品标签对不上不认', () => {
    const match = matcher();
    expect(match(art(5, ['フラン(ゲA)'], '1', ['ゲームA']))).toEqual({ tags: [F], automatic: true });
    expect(match(art(5, ['フラン(ゲA)'], '1', []))).toEqual({ tags: [F], automatic: true });
    expect(match(art(5, ['フラン(ゲA)'], '1', ['ゲームB'])).tags).toEqual([]);
  });

  it('本地同名的角色在别的作品里：按投稿的作品去离线索引里找；作品对得上本地的照旧用本地的', () => {
    const match = matcher();
    expect(match(art(5, ['フラン'], '1', ['ゲームA']))).toEqual({ tags: [F], automatic: true });
    expect(match(art(5, ['フラン'], '1', ['ゲームB']))).toEqual({ tags: [B], automatic: true });
  });
});

describe('标题、说明里写了候选的全名（2026-12-05）', () => {
  const titled = (title: string, comment = '') => ({ ...art(5, ['アリス', 'ボブ']), illustTitle: title, illustComment: comment });
  const pixivLinks = () => db.prepare(`SELECT ic.image_id, c.danbooru_tag AS tag FROM image_characters ic JOIN characters c ON c.id=ic.character_id
    WHERE ic.evidence_provider='pixiv' ORDER BY ic.image_id`).all();

  it('多页两个候选、标题里写了其中一个的全名：就是它', async () => {
    const summary = await syncPixivCharacters(ctx, job, makeCatalog, { artwork: async () => titled('アリスちゃん 5p') }, 0);
    expect(summary).toContain('关联 2 张');
    expect(pixivLinks()).toEqual([{ image_id: 1, tag: A }, { image_id: 2, tag: A }]);
  });

  it('说明里写的也算（去掉 HTML 和链接）；两个都写了、只写了短名的不认', async () => {
    const { catalog, copyrights } = makeCatalog();
    const m = createPixivMatcher(db, catalog, copyrights);
    expect(mentionedCandidate(m, titled('', '今日は<br />アリス<a href="https://x.test/ボブソン">link</a>'), [A, B])).toBe(A);
    name(B, 'ボブソン');
    const m2 = createPixivMatcher(db, makeCatalog().catalog, copyrights);
    expect(mentionedCandidate(m2, titled('アリスとボブソン'), [A, B])).toBeNull();
    expect(mentionedCandidate(m2, titled('ボブ'), [A, B])).toBeNull();
  });

  it('以前的缓存没有标题：只给了候选的投稿补取一次；取过的不再取', async () => {
    cacheArtwork(db, art(5, ['アリス', 'ボブ']), 'before');
    const client = { artwork: vi.fn().mockResolvedValue(titled('アリス')) };
    await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
    expect(client.artwork).toHaveBeenCalledTimes(1);
    expect(pixivLinks()).toHaveLength(2);
    // 取过（带了标题、说明）的缓存：下次不再为这个补取
    addImage(3, '123');
    queuePixivImages(ctx, [3]);
    await syncPixivCharacters(ctx, job, makeCatalog, client, 0);
    expect(client.artwork).toHaveBeenCalledTimes(1);
  });
});
