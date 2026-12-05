import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from './connection.ts';
import { makeTmpDir } from '../../test/helpers/tmp.ts';
import { loadMigrations, migrate } from './migrate.ts';

const latest = loadMigrations().at(-1)!.version;

/** 把 v1..v<upTo> 的迁移复制到 dir，用来让库停在旧版本或在后面追加迁移 */
function copyMigrations(dir: string, upTo = latest): void {
  copyFileSync(path.join(import.meta.dirname, 'schema.sql'), path.join(dir, 'schema.sql'));
  mkdirSync(path.join(dir, 'migrations'));
  for (const m of loadMigrations().slice(1, upTo)) writeFileSync(path.join(dir, 'migrations', m.name), m.sql);
}

describe('migrate', () => {
  let db: Db;
  let dir: string;
  beforeEach(() => {
    db = openDatabase(':memory:');
    dir = makeTmpDir('migrate');
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('全新库升到最新版本，并建好视图', () => {
    expect(migrate(db)).toEqual({ from: 0, to: latest });
    expect(db.pragma('user_version', { simple: true })).toBe(latest);
    const views = db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").pluck().all();
    expect(views).toEqual(['v_character_suggestions', 'v_counted_images', 'v_illust_images', 'v_image_works', 'v_images']);
    const cols = (db.prepare('PRAGMA table_info(images)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['content_kind', 'content_kind_manual', 'camera', 'theme', 'art_score', 'shelved_at']));
  });

  it('重复执行是幂等的', () => {
    migrate(db);
    expect(migrate(db)).toEqual({ from: latest, to: latest });
  });

  it('029: upgrades comparison storage and schedules a recheck without changing the search preference', () => {
    copyMigrations(dir, 25);
    migrate(db, { dir });
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('dedupe', JSON.stringify({ hammingThreshold: 4, lastRunAt: '2026-10-01' }));
    migrate(db);
    expect(JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'dedupe'").pluck().get() as string)).toEqual({ hammingThreshold: 4, lastRunAt: null });
    expect(db.prepare('SELECT count(*) FROM duplicate_comparisons').pluck().get()).toBe(0);
  });

  it('057：迁移时恢复修改时间不一致的待查项，保留已查和撤销记录', () => {
    copyMigrations(dir, 56);
    migrate(db, { dir });
    db.exec(`INSERT INTO library_roots (id, path) VALUES (1, 'D:/x');
      INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at)
        VALUES (1, 1, 'a.png', 'a.png', 1, 1, 1, 'png', 'file-a', 'x', '2026-11-27T00:00:00.621Z'),
               (2, 1, 'b.png', 'b.png', 1, 1, 1, 'png', 'file-b', 'x', '2026-11-27T00:00:00.621Z'),
               (3, 1, 'c.png', 'c.png', 1, 1, 1, 'png', 'file-c', 'x', '2026-11-27T00:00:00.621Z');
      INSERT INTO pixiv_character_checks (image_id, post_id, modified_at, checked_at, result)
        VALUES (1, '123', '2026-11-27T00:00:00.622Z', NULL, NULL),
               (2, '123', '2026-11-27T00:00:00.622Z', 'before', 'dismissed'),
               (3, '123', '2026-11-27T00:00:00.622Z', 'before', 'suggested');`);
    // 只迁到 057（059 会把只给了候选的重排）
    const dir57 = makeTmpDir('migrate57');
    copyMigrations(dir57, 57);
    migrate(db, { dir: dir57 });
    expect(db.prepare('SELECT * FROM pixiv_character_checks ORDER BY image_id').all()).toEqual([
      { image_id: 1, post_id: '123', sha256: 'file-a', checked_at: null, result: null },
      { image_id: 2, post_id: '123', sha256: 'file-b', checked_at: 'before', result: 'dismissed' },
      { image_id: 3, post_id: '123', sha256: 'file-c', checked_at: 'before', result: 'suggested' },
    ]);
  });

  it('059：Pixiv 只给了候选、还没有角色也没归原创的图重排，按新规则重新匹配；别的结果不动', () => {
    copyMigrations(dir, 58);
    migrate(db, { dir });
    db.exec(`INSERT INTO library_roots (id, path) VALUES (1, 'D:/x');
      INSERT INTO characters (id, name, source, created_at) VALUES (1, '甲', 'custom', 'x');
      INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at, original_at)
        VALUES (1, 1, 'a.png', 'a.png', 1, 1, 1, 'png', 'a', 'x', 'x', NULL),
               (2, 1, 'b.png', 'b.png', 1, 1, 1, 'png', 'b', 'x', 'x', NULL),
               (3, 1, 'c.png', 'c.png', 1, 1, 1, 'png', 'c', 'x', 'x', 'x'),
               (4, 1, 'd.png', 'd.png', 1, 1, 1, 'png', 'd', 'x', 'x', NULL),
               (5, 1, 'e.png', 'e.png', 1, 1, 1, 'png', 'e', 'x', 'x', NULL);
      INSERT INTO image_characters (image_id, character_id, decision, actor, added_at) VALUES (2, 1, 'manual', 'user', 'x');
      INSERT INTO pixiv_character_checks (image_id, post_id, sha256, checked_at, result)
        VALUES (1, '1', 'a', 'before', 'suggested'), (2, '1', 'b', 'before', 'suggested'), (3, '1', 'c', 'before', 'suggested'),
               (4, '1', 'd', 'before', 'dismissed'), (5, '1', 'e', 'before', 'unmatched');`);
    migrate(db);
    expect(db.prepare('SELECT image_id, checked_at, result FROM pixiv_character_checks ORDER BY image_id').all()).toEqual([
      { image_id: 1, checked_at: null, result: null },
      { image_id: 2, checked_at: 'before', result: 'suggested' },
      { image_id: 3, checked_at: 'before', result: 'suggested' },
      { image_id: 4, checked_at: 'before', result: 'dismissed' },
      { image_id: 5, checked_at: 'before', result: 'unmatched' },
    ]);
  });

  it('060：Pixiv 没对上、只给了候选的图，投稿缓存还在的重排；没缓存的、有角色的不动', () => {
    copyMigrations(dir, 59);
    migrate(db, { dir });
    db.exec(`INSERT INTO library_roots (id, path) VALUES (1, 'D:/x');
      INSERT INTO characters (id, name, source, created_at) VALUES (1, '甲', 'custom', 'x');
      INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at)
        VALUES (1, 1, 'a.png', 'a.png', 1, 1, 1, 'png', 'a', 'x', 'x'), (2, 1, 'b.png', 'b.png', 1, 1, 1, 'png', 'b', 'x', 'x'),
               (3, 1, 'c.png', 'c.png', 1, 1, 1, 'png', 'c', 'x', 'x'), (4, 1, 'd.png', 'd.png', 1, 1, 1, 'png', 'd', 'x', 'x');
      INSERT INTO image_characters (image_id, character_id, decision, actor, added_at) VALUES (3, 1, 'manual', 'user', 'x');
      INSERT INTO pixiv_artwork_cache (post_id, artwork, fetched_at) VALUES ('1', '{}', 'x');
      INSERT INTO pixiv_character_checks (image_id, post_id, sha256, checked_at, result)
        VALUES (1, '1', 'a', 'before', 'unmatched'), (2, '2', 'b', 'before', 'unmatched'), (3, '1', 'c', 'before', 'suggested'),
               (4, '1', 'd', 'before', 'suggested');`);
    migrate(db);
    expect(db.prepare('SELECT image_id, checked_at, result FROM pixiv_character_checks ORDER BY image_id').all()).toEqual([
      { image_id: 1, checked_at: null, result: null },
      { image_id: 2, checked_at: 'before', result: 'unmatched' },
      { image_id: 3, checked_at: 'before', result: 'suggested' },
      { image_id: 4, checked_at: null, result: null },
    ]);
  });

  it('061、062：建 Danbooru 同图的记录表；只给了候选、还没有角色的图重排', () => {
    copyMigrations(dir, 60);
    migrate(db, { dir });
    db.exec(`INSERT INTO library_roots (id, path) VALUES (1, 'D:/x');
      INSERT INTO characters (id, name, source, created_at) VALUES (1, '甲', 'custom', 'x');
      INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at)
        VALUES (1, 1, 'a.png', 'a.png', 1, 1, 1, 'png', 'a', 'x', 'x'), (2, 1, 'b.png', 'b.png', 1, 1, 1, 'png', 'b', 'x', 'x'),
               (3, 1, 'c.png', 'c.png', 1, 1, 1, 'png', 'c', 'x', 'x');
      INSERT INTO image_characters (image_id, character_id, decision, actor, added_at) VALUES (2, 1, 'manual', 'user', 'x');
      INSERT INTO pixiv_character_checks (image_id, post_id, sha256, checked_at, result)
        VALUES (1, '1', 'a', 'before', 'suggested'), (2, '1', 'b', 'before', 'suggested'), (3, '1', 'c', 'before', 'unmatched');`);
    migrate(db);
    expect(db.prepare('SELECT image_id, checked_at, result FROM pixiv_character_checks ORDER BY image_id').all()).toEqual([
      { image_id: 1, checked_at: null, result: null },
      { image_id: 2, checked_at: 'before', result: 'suggested' },
      { image_id: 3, checked_at: 'before', result: 'unmatched' },
    ]);
    expect(() => db.prepare("INSERT INTO danbooru_pixiv_posts VALUES ('1', 'x', 'not json')").run()).toThrow();
  });

  it('坏迁移整体回滚，user_version 不变', () => {
    // 复制一份迁移目录，追加一个会失败的迁移
    copyMigrations(dir);
    const bad = String(latest + 1).padStart(3, '0');
    writeFileSync(path.join(dir, 'migrations', `${bad}_bad.sql`), 'CREATE TABLE ok_table (x);\nSELECT * FROM no_such_table;');
    migrate(db);
    expect(() => migrate(db, { dir })).toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(latest);
    expect(db.prepare("SELECT count(*) FROM sqlite_master WHERE name = 'ok_table'").pluck().get()).toBe(0);
  });

  it('降级保护', () => {
    migrate(db);
    db.pragma('user_version = 99');
    expect(() => migrate(db)).toThrow(/比程序支持的/);
  });

  it('022：emaki:character 占位建议回填 character_id，角色已经不在的删掉；之后删角色级联删建议', () => {
    copyMigrations(dir, 21);
    migrate(db, { dir });
    db.exec(`INSERT INTO library_roots (id, path) VALUES (1, 'D:/x');
      INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at)
        VALUES (1, 1, 'a.png', 'a.png', 1, 1, 1, 'png', 's1', 'x', 'x');
      INSERT INTO characters (id, name, source, created_at) VALUES (5, '小雪', 'custom', 'x');
      INSERT INTO character_suggestions (image_id, danbooru_tag, score, source) VALUES
        (1, 'emaki:character:5', 0, 'pixiv'), (1, 'emaki:character:9', 0, 'pixiv'), (1, 'hina_(blue_archive)', 0.4, 'tagger');
      INSERT INTO pixiv_character_checks (image_id, post_id, modified_at) VALUES (1, '123', 'x');`);
    migrate(db);
    // 迁移 035 之后建议原样转成了角色证据（character_evidence）
    const rows = () => db.prepare('SELECT tag AS danbooru_tag, character_id FROM character_evidence ORDER BY tag').all();
    expect(rows()).toEqual([
      { danbooru_tag: 'emaki:character:5', character_id: 5 },
      { danbooru_tag: 'hina_(blue_archive)', character_id: null },
    ]);
    expect(db.prepare('SELECT result FROM pixiv_character_checks').pluck().all()).toEqual([null]);
    db.exec('DELETE FROM characters WHERE id = 5');
    expect(rows()).toEqual([{ danbooru_tag: 'hina_(blue_archive)', character_id: null }]);
  });

  it('022：伪标签的编号已经被 Danbooru 角色占用的，删掉，不挂到那个角色上', () => {
    copyMigrations(dir, 21);
    migrate(db, { dir });
    db.exec(`INSERT INTO library_roots (id, path) VALUES (1, 'D:/x');
      INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at)
        VALUES (1, 1, 'a.png', 'a.png', 1, 1, 1, 'png', 's1', 'x', 'x');
      INSERT INTO characters (id, name, danbooru_tag, source, created_at) VALUES (7, '后来新建的', 'reused_(x)', 'danbooru', 'x');
      INSERT INTO character_suggestions (image_id, danbooru_tag, score, source) VALUES (1, 'emaki:character:7', 0, 'pixiv');`);
    migrate(db);
    expect(db.prepare('SELECT COUNT(*) FROM character_evidence').pluck().get()).toBe(0);
  });
});

describe('升级前备份', () => {
  let db: Db;
  let dir: string;
  let dataDir: string;
  let migDir: string;
  let logs: string[];
  const bak = (v: number) => `emaki.v${v}.bak.sqlite`;
  const others = [
    'emaki.before-merge.bak.sqlite',
    'emaki.before-restore.bak.sqlite',
    'emaki.sqlite',
    'emaki.sqlite-shm',
    'emaki.sqlite-wal',
    'emaki.v10.bak.sqlite-wal',
  ];

  beforeEach(() => {
    db = openDatabase(':memory:');
    dir = makeTmpDir('migrate-bak');
    dataDir = path.join(dir, 'data');
    migDir = path.join(dir, 'mig');
    mkdirSync(dataDir);
    mkdirSync(migDir);
    for (let v = 10; v <= 16; v++) writeFileSync(path.join(dataDir, bak(v)), 'old');
    for (const f of others) writeFileSync(path.join(dataDir, f), 'keep');
    logs = [];
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (o: { dir?: string } = {}) => migrate(db, { ...o, backupDir: dataDir, log: (m) => logs.push(m) });

  it('只留刚做的和之前最近的一份，别的文件不动', () => {
    expect(latest).toBeGreaterThan(16);
    migrate(db);
    copyMigrations(migDir);
    const next = String(latest + 1).padStart(3, '0');
    writeFileSync(path.join(migDir, 'migrations', `${next}_probe.sql`), 'CREATE TABLE probe (x);');

    expect(run({ dir: migDir })).toEqual({ from: latest, to: latest + 1 });
    expect(readdirSync(dataDir).sort()).toEqual([...others, bak(16), bak(latest)].sort());
    // 新备份是真的库，不是占位文件
    const copy = openDatabase(path.join(dataDir, bak(latest)));
    expect(copy.pragma('user_version', { simple: true })).toBe(latest);
    copy.close();
    for (let v = 10; v <= 15; v++) expect(logs.some((m) => m.includes('已删除旧备份') && m.includes(bak(v)))).toBe(true);
  });

  it('比当前版本新的备份不动（恢复过旧库）', () => {
    copyMigrations(migDir, 12);
    migrate(db, { dir: migDir });
    run();
    expect(readdirSync(dataDir).sort()).toEqual([...others, bak(11), bak(12), bak(13), bak(14), bak(15), bak(16)].sort());
  });

  it('删不掉不影响迁移', () => {
    // 同名目录让 rmSync 报错
    rmSync(path.join(dataDir, bak(10)));
    mkdirSync(path.join(dataDir, bak(10)));
    writeFileSync(path.join(dataDir, bak(10), 'x'), 'x');
    copyMigrations(migDir, 12);
    migrate(db, { dir: migDir });

    expect(run()).toEqual({ from: 12, to: latest });
    expect(existsSync(path.join(dataDir, bak(10), 'x'))).toBe(true);
    expect(logs.some((m) => m.includes('删除旧备份失败'))).toBe(true);
  });

  it('没有待执行的迁移时不备份也不清理', () => {
    migrate(db);
    run();
    expect(readdirSync(dataDir).sort()).toEqual([...others, ...[10, 11, 12, 13, 14, 15, 16].map(bak)].sort());
  });
});

describe('姿势迁移的旧编号（本地早先的 041–043）', () => {
  let db: Db;
  let dir: string;
  let logs: string[];
  beforeEach(() => {
    db = openDatabase(':memory:');
    dir = makeTmpDir('migrate-legacy-pose');
    logs = [];
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  /** 旧编号的迁移目录：v1–v40 + 045–047 按旧的 041–043 命名（旧文件没有 IF NOT EXISTS） */
  function legacyDir(upTo: 42 | 43): string {
    const all = loadMigrations();
    const d = path.join(dir, `legacy-${upTo}`);
    mkdirSync(d);
    copyMigrations(d, 40);
    const old = [
      ['041_pose.sql', all[44]!],
      ['042_posewear.sql', all[45]!],
      ['043_posewear_multi.sql', all[46]!],
    ] as const;
    for (const [name, m] of old.slice(0, upTo - 40)) {
      expect(m.name.slice(4)).toBe(name.slice(4));
      writeFileSync(path.join(d, 'migrations', name), m.sql.replace(/ IF NOT EXISTS/g, '').replace(/^-- @skip-if-table.*$/m, ''));
    }
    return d;
  }
  function seed() {
    db.exec("INSERT INTO library_roots (id, path) VALUES (1, 'X:/p')");
    for (const id of [1, 2, 3])
      db.exec(`INSERT INTO images (id, root_id, rel_path, file_name, width, height, bytes, format, sha256, added_at, modified_at)
               VALUES (${id}, 1, '${id}.png', '${id}.png', 10, 10, 1, 'png', 's${id}', 't', 't')`);
    db.exec("INSERT INTO pose_classes (id, grp, name, description, sort, medoid, cut, figure, version) VALUES ('full_01', 'full', 'n', 'd', 0, x'00', 0.1, x'00', 1)");
    db.exec("INSERT INTO image_poses (image_id, status, class_id, nearest_id, version, updated_at) VALUES (1, 'ok', 'full_01', 'full_01', 1, 't'), (2, 'no_person', NULL, NULL, 1, 't')");
    for (const p of ['full_single_P001', 'full_single_P002'])
      db.exec(`INSERT INTO posewear_poses (id, set_id, number, name, category, sort, views, best_view, version)
               VALUES ('${p}', 'full_single', 'P00${p.at(-1)}', 'n', 'c', 0, '["front"]', 'front', 1)`);
  }

  it('停在旧 v42：先备份，退回 v40 补跑上游 041–044，姿势数据留着，PoseWear 搬进 image_posewear_members', () => {
    expect(migrate(db, { dir: legacyDir(42) })).toEqual({ from: 0, to: 42 });
    expect(has('devices')).toBe(false);
    seed();
    db.exec("INSERT INTO image_posewear (image_id, pose_id, method, rank, distance, updated_at) VALUES (1, 'full_single_P001', 'tags+skel', 0, 0.2, 't'), (2, 'full_single_P002', 'tag_only', 3, NULL, 't')");
    db.exec(`INSERT INTO image_posewear_candidates (image_id, ord, pose_id, accepted, method) VALUES
             (1, 0, 'full_single_P001', 1, 'tags+skel'), (1, 1, 'full_single_P002', 1, 'lowtag+skel'), (2, 0, 'full_single_P002', 1, 'tag_only')`);

    const backupDir = path.join(dir, 'data');
    mkdirSync(backupDir);
    expect(migrate(db, { backupDir, log: (m) => logs.push(m) })).toEqual({ from: 42, to: latest });
    expect(db.pragma('user_version', { simple: true })).toBe(latest);
    // 备份是退回版本之前的库
    const bak = openDatabase(path.join(backupDir, 'emaki.v42.bak.sqlite'));
    expect([bak.pragma('user_version', { simple: true }), bak.prepare('SELECT COUNT(*) FROM image_posewear').pluck().get()]).toEqual([42, 2]);
    bak.close();
    expect(logs.some((m) => m.includes('退回 v40'))).toBe(true);
    for (const t of ['lan_access', 'devices', 'upload_batches', 'uploads', 'device_albums', 'device_sync']) expect(has(t)).toBe(true);
    expect(db.prepare('SELECT image_id, status, class_id FROM image_poses ORDER BY image_id').all()).toEqual([
      { image_id: 1, status: 'ok', class_id: 'full_01' },
      { image_id: 2, status: 'no_person', class_id: null },
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM posewear_poses').pluck().get()).toBe(2);
    expect(db.prepare('SELECT image_id, pose_id, rank, is_primary, low FROM image_posewear_members ORDER BY image_id, pose_id').all()).toEqual([
      { image_id: 1, pose_id: 'full_single_P001', rank: 0, is_primary: 1, low: 0 },
      { image_id: 1, pose_id: 'full_single_P002', rank: 1_000_001, is_primary: 0, low: 1 },
      { image_id: 2, pose_id: 'full_single_P002', rank: 3, is_primary: 1, low: 0 },
    ]);
    expect(has('image_posewear') || has('image_posewear_candidates')).toBe(false);
    expect(migrate(db)).toEqual({ from: latest, to: latest });
  });

  it('停在旧 v43（已经合成 image_posewear_members）：046、047 跳过，不建回空的旧表，adult 留着', () => {
    expect(migrate(db, { dir: legacyDir(43) })).toEqual({ from: 0, to: 43 });
    seed();
    db.exec(`INSERT INTO posewear_poses (id, set_id, number, name, category, sort, views, best_view, adult, version)
             VALUES ('pair_P054', 'pair', 'P054', 'n', '双人', 0, '["front"]', 'front', 1, 1)`);
    db.exec("INSERT INTO image_posewear_members (image_id, pose_id, rank, is_primary, method, low, updated_at) VALUES (3, 'pair_P054', 0, 1, 'tag_only', 0, 't')");
    expect(migrate(db)).toEqual({ from: 43, to: latest });
    expect(has('devices') && has('uploads')).toBe(true);
    expect(has('image_posewear') || has('image_posewear_candidates')).toBe(false);
    expect(db.prepare("SELECT adult FROM posewear_poses WHERE id = 'pair_P054'").pluck().get()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) FROM image_posewear_members').pluck().get()).toBe(1);
  });

  it('上游的 v42（没有姿势的表）照常往后跑，不退回', () => {
    mkdirSync(path.join(dir, 'up'));
    copyMigrations(path.join(dir, 'up'), 42);
    expect(migrate(db, { dir: path.join(dir, 'up') })).toEqual({ from: 0, to: 42 });
    expect(migrate(db, { log: (m) => logs.push(m) })).toEqual({ from: 42, to: latest });
    expect(logs.some((m) => m.includes('退回'))).toBe(false);
    expect(has('image_posewear_members') && has('image_poses')).toBe(true);
  });
});

describe('手机端 fork 的旧编号（045_sync_summary_at）', () => {
  let db: Db;
  let dir: string;
  let logs: string[];
  beforeEach(() => {
    db = openDatabase(':memory:');
    dir = makeTmpDir('migrate-legacy-summary');
    logs = [];
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

  it('停在 fork 的 v45：退回 v44 补跑上游 045–050，051 跳过，summary_at 的数据留着', () => {
    const all = loadMigrations();
    const d = path.join(dir, 'fork');
    mkdirSync(d);
    copyMigrations(d, 44);
    const summary = all.find((m) => m.name === '051_sync_summary_at.sql')!;
    writeFileSync(path.join(d, 'migrations', '045_sync_summary_at.sql'), summary.sql.replace(/^-- @skip-if-column.*$/m, ''));
    expect(migrate(db, { dir: d })).toEqual({ from: 0, to: 45 });
    expect(has('pose_classes')).toBe(false);
    db.exec("INSERT INTO devices (id, name, model, scopes, token_hash, created_at) VALUES ('d1', 'pad', 'm', '[]', 'h', 't')");
    db.exec("INSERT INTO device_sync (device_id, summary, summary_at) VALUES ('d1', '同步了 2 张', '2026-11-20')");

    expect(migrate(db, { log: (m) => logs.push(m) })).toEqual({ from: 45, to: latest });
    expect(logs.some((m) => m.includes('退回 v44'))).toBe(true);
    expect(logs.some((m) => m.includes('051_sync_summary_at.sql') && m.includes('跳过'))).toBe(true);
    expect(has('pose_classes') && has('image_posewear_members')).toBe(true);
    expect(db.prepare('SELECT summary, summary_at FROM device_sync').get()).toEqual({ summary: '同步了 2 张', summary_at: '2026-11-20' });
    expect(migrate(db)).toEqual({ from: latest, to: latest });
  });

  it('上游的 v45（045_pose）照常往后跑，不退回', () => {
    mkdirSync(path.join(dir, 'up'));
    copyMigrations(path.join(dir, 'up'), 45);
    expect(migrate(db, { dir: path.join(dir, 'up') })).toEqual({ from: 0, to: 45 });
    expect(migrate(db, { log: (m) => logs.push(m) })).toEqual({ from: 45, to: latest });
    expect(logs.some((m) => m.includes('退回'))).toBe(false);
    expect(db.prepare('PRAGMA table_info(device_sync)').all().some((c) => (c as { name: string }).name === 'summary_at')).toBe(true);
  });
});
