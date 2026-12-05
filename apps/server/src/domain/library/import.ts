/**
 * 显式导入（AI 助手把下载好的图放进图库）：复制进图库文件夹、马上入库、可撤销（撤销把新复制的那几份送进系统回收站）。
 * 入库和扫描一样只写观测（images.ts 的 insertImage），声明 image.added 带上读文件头拿到的帧数、相机；
 * 类型由分析模块的反应判，排除规则、合集、缩略图和识别排队、查重标记都由反应处理。
 */
import type { ImportImagesBody, ImportImagesResult } from '@emaki/shared';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { BadRequestError, ConflictError, NotFoundError } from '../../http/errors.ts';
import { sha256Buffer } from '../../services/fs/hash.ts';
import { isImageFile, isoFromMs, toAbs } from '../../services/fs/paths.ts';
import { probeImage } from '../../services/image/probe.ts';
import { htmlAnimationCache } from '../../services/image/htmlAnimation.ts';
import { ComicAreas } from '../../services/classify/comicAreas.ts';
import { parseSource, pixivPageOf, samePixivPage } from '../../services/source/parseSource.ts';
import { assertRecyclable } from '../../services/trash/driveType.ts';
import { moveToRecycleBin, type TrashImpl } from '../../services/trash/recycleBin.ts';
import type { SqliteContext } from '../../datasource/sqlite/context.ts';
import { readSettings } from '../../datasource/sqlite/settings.ts';
import { parseId } from '../../datasource/sqlite/sql.ts';
import { assertFilesIdle } from './guard.ts';
import { declareAdded, DISCARDED, insertImage, markRecycled, markTrashed, releasePath } from './images.ts';
import { normalizeSubdir } from './move.ts';
import { ROOT_ACTIVE, VISIBLE } from '../../readmodel/terms.ts';

const MAX_BYTES = 128 * 1024 * 1024;
const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
};
type Root = { id: number; path: string; enabled: number };
type Imported = { id: number; rootId: number; rel: string; abs: string; sha: string; bytes: number };

export function destination(ctx: SqliteContext, rootId: string, dir: string) {
  const id = parseId(rootId);
  const root = id === null ? undefined : ctx.db.prepare('SELECT id,path,enabled FROM library_roots WHERE id=? AND removed_at IS NULL').get(id) as Root | undefined;
  if (!root) throw new NotFoundError('图库文件夹');
  if (!root.enabled) throw new BadRequestError('请先启用目标图库文件夹');
  // Never recreate an offline root, or follow a child junction outside it.
  if (!statSync(root.path).isDirectory()) throw new BadRequestError('目标图库文件夹无法访问');
  const rootReal = realpathSync(root.path);
  let abs = root.path;
  for (const part of dir.split('/').filter(Boolean)) {
    abs = path.join(abs, part);
    if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) throw new BadRequestError('目标子目录不能是链接或联接点');
  }
  abs = toAbs(root.path, dir);
  if (inside(abs, path.resolve(ctx.dataDir))) throw new BadRequestError('图片不能导入 Emaki 数据目录');
  for (const nested of ctx.db.prepare(`SELECT id,path FROM library_roots WHERE ${ROOT_ACTIVE('')} AND id<>?`).all(root.id) as Root[]) {
    if (inside(abs, path.resolve(nested.path))) throw new BadRequestError('目标属于另一个图库文件夹，请使用该文件夹的 rootId');
  }
  mkdirSync(abs, { recursive: true });
  if (!inside(realpathSync(abs), rootReal)) throw new BadRequestError('目标目录必须位于选定图库内');
  return { root, abs };
}

/** Bounded reads of regular files only: not a URL downloader or a directory importer. */
export async function imageBytes(file: string) {
  if (!path.isAbsolute(file)) throw new BadRequestError('请提供下载图片在服务器上的绝对路径');
  // 文件不在（路径写错、已经被移走）是请求的问题，返回 400 而不是 500（上游 4231568）
  const st = await stat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw new BadRequestError(`找不到这个文件：${file}`);
    throw e;
  });
  if (!st.isFile()) throw new BadRequestError('请选择普通图片文件');
  const handle = await open(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size < 1 || before.size > MAX_BYTES) throw new BadRequestError('每个文件需为 1 字节至 128 MiB 的普通图片文件');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    if (offset !== bytes.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new ConflictError('下载文件仍在变化，请下载完成后重试');
    return bytes;
  } finally { await handle.close(); }
}

/**
 * 一起放进来的这一组里，每个文件的内容要几份：同一个 Pixiv 作品（原图名 <投稿号>_p<页>）里内容一模一样的几页（重复的空白页、封面）
 * 各算一份，其余都是 1。插件把整个作品一起放进来时由宿主算好放进 files[].copies（一次 library.import 最多 20 张，看不到整个作品）
 */
export function pageCopies(files: readonly { fileName: string; sha: string }[]): number[] {
  const pages = new Map<string, Set<number>>();
  const keyOf = (f: { fileName: string; sha: string }) => {
    const p = pixivPageOf(f.fileName);
    return p ? { key: `${p.postId}:${f.sha}`, page: p.page } : null;
  };
  for (const f of files) {
    const k = keyOf(f);
    if (k) (pages.get(k.key) ?? pages.set(k.key, new Set()).get(k.key)!).add(k.page);
  }
  return files.map((f) => {
    const k = keyOf(f);
    return k ? pages.get(k.key)!.size : 1;
  });
}

/** File publication and INSERT run without yielding, like the existing move API. */
export async function importImages(ctx: SqliteContext, body: ImportImagesBody, options: {
  trashImpl?: TrashImpl;
}): Promise<ImportImagesResult> {
  if (!body.files.length || body.files.length > 20) throw new BadRequestError('每次可导入 1–20 张图片');
  const dir = normalizeSubdir(body.dir);
  destination(ctx, body.rootId, dir);
  const created: Imported[] = [];
  const items: ImportImagesResult['items'] = [];
  for (const file of body.files) {
    try {
      const bytes = await imageBytes(file.path);
      const probe = await probeImage(bytes);
      const sha = sha256Buffer(bytes);
      if (probe.format === 'html') await htmlAnimationCache(bytes, ctx.dataDir, sha);
      let name = file.fileName ?? path.basename(file.path);
      if (!name || /[\\/]/.test(name) || normalizeSubdir(name) !== name) throw new BadRequestError('fileName 必须是一个有效文件名');
      if (!isImageFile(name)) name += `.${probe.format === 'jpeg' ? 'jpg' : probe.format}`;
      // Recheck state after all asynchronous preparation. No writes to existing images.
      const { root, abs: folder } = destination(ctx, body.rootId, dir);
      const duplicates = ctx.db.prepare(`SELECT i.id,i.rel_path,r.path FROM images i JOIN library_roots r ON r.id=i.root_id
        WHERE i.sha256=? AND ${VISIBLE} ORDER BY i.id`).all(sha) as { id: number; rel_path: string; path: string }[];
      const same = duplicates.filter(r => {
        try { const f=toAbs(r.path,r.rel_path); return statSync(f).size === bytes.length && sha256Buffer(readFileSync(f)) === sha; }
        catch { return false; }
      });
      // 已经有了：这一页本身在（同一个作品的同一页），或者这份内容已经有 copies 份。
      // copies 是这份内容在这一组里出现几次（同一个 Pixiv 作品里一模一样的几页：重复的空白页、封面，pageCopies）：
      // 只按份数算、不按页码，作者删了一页、后面的页码都挪了一位时，整个作品再下也不会把挪了位的每一页再存一份（2026-11-29）
      const existing = same.find(r => samePixivPage(name, r.rel_path)) ?? (same.length >= (file.copies ?? 1) ? same[0] : undefined);
      if (existing) {
        items.push({ path: file.path, status: 'existing', imageId: String(existing.id), absPath: toAbs(existing.path, existing.rel_path) });
        continue;
      }
      const ext = path.extname(name), stem = name.slice(0, name.length-ext.length);
      const namedRel = dir ? `${dir}/${name}` : name;
      // 丢弃的行（已经送进系统回收站的）不占名字：入库时让出路径，新文件得到新 id（回收站规则，images.ts）
      const namedRow = ctx.db.prepare(`SELECT id FROM images i WHERE root_id=? AND rel_path=? COLLATE NOCASE AND NOT ${DISCARDED('i')}`).get(root.id,namedRel) as {id:number}|undefined;
      if (!body.keepBoth && (namedRow || existsSync(path.join(folder,name)))) {
        items.push({path:file.path,status:'failed',code:'needs_confirm',existingImageId:namedRow ? String(namedRow.id) : undefined,
          error:`已有同名文件「${name}」，请选择替换原图还是保留两个版本。明确要替换时使用 library_replace；保留两个版本时设置 keepBoth。`});
        continue;
      }
      const occupied = ctx.db.prepare(`SELECT 1 FROM images i WHERE root_id=? AND rel_path=? COLLATE NOCASE AND NOT ${DISCARDED('i')}`);
      let n=0, target='', rel='';
      const tmp = path.join(folder, `.emaki-import-${randomUUID()}.tmp`);
      let published = false;
      try {
        writeFileSync(tmp, bytes, {flag:'wx'});
        for (;;) {
          const next = n ? `${stem} (${n})${ext}` : name;
          n++;
          rel = dir ? `${dir}/${next}` : next;
          target = path.join(folder,next);
          if (occupied.get(root.id,rel) || existsSync(target)) {
            if (!body.keepBoth) throw new ConflictError('目标文件已出现，请确认替换或保留两个版本后重试');
            continue;
          }
          try {
            // Atomic publication with no overwrite; FAT/network drives use exclusive copy.
            try { linkSync(tmp,target); }
            catch (error) {
              if (!['EPERM','ENOSYS','ENOTSUP','EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
              copyFileSync(tmp,target,constants.COPYFILE_EXCL);
            }
            published = true; break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (!body.keepBoth) throw new ConflictError('目标文件已出现，请确认替换或保留两个版本后重试');
          }
        }
        // 保留原来的修改时间（手机上传）：在读 mtime 入库之前改
        const keepTime = file.modifiedAt ? new Date(file.modifiedAt) : null;
        if (keepTime && !Number.isNaN(keepTime.getTime())) utimesSync(target, keepTime, keepTime);
        const now = new Date(ctx.clock()).toISOString();
        const source = parseSource(rel, readSettings(ctx.db).tagger.pixivFilenameMode);
        const comic = ComicAreas.load(ctx.db).of(root.id,rel);
        // 入库即声明 image.added：排除规则、合集、缩略图和识别排队、查重标记由反应处理
        const id = ctx.apply(() => {
          for (const old of ctx.db.prepare(`SELECT id FROM images i WHERE root_id=? AND rel_path=? COLLATE NOCASE AND ${DISCARDED('i')}`).pluck().all(root.id,rel) as number[])
            releasePath(ctx.db, old);
          const id = insertImage(ctx.db, { rootId:root.id,relPath:rel,fileName:path.basename(target),
            width:probe.width,height:probe.height,format:probe.format,bytes:bytes.length,sha256:sha,
            modifiedAt:isoFromMs(statSync(target).mtimeMs),addedAt:now,rating:comic?.rating ?? 'general',
            site:source?.site ?? null,postId:source?.postId ?? null,artist:source?.artist ?? null,url:source?.url ?? null });
          declareAdded(ctx, [id], [{id,frames:probe.pages,camera:probe.camera}]);
          return id;
        });
        created.push({id,rootId:root.id,rel,abs:target,sha,bytes:bytes.length});
        items.push({path:file.path,status:'imported',imageId:String(id),absPath:target});
      } catch (error) {
        if (published) unlinkSync(target); // Only our newly published, uncommitted copy.
        throw error;
      } finally { if (existsSync(tmp)) unlinkSync(tmp); }
    } catch (error) { items.push({path:file.path,status:'failed',error:(error as Error).message}); }
  }
  const imported=created.length, existing=items.filter(i=>i.status==='existing').length;
  const pending=items.filter(i=>i.status==='failed' && i.code==='needs_confirm').length;
  const failed=items.filter(i=>i.status==='failed' && i.code!=='needs_confirm').length;
  const message=`已入库 ${imported} 张${existing ? `，${existing} 张已在图库` : ''}${pending ? `，${pending} 张待选择保存方式` : ''}${failed ? `，${failed} 张失败` : ''}`;
  if (!created.length) return {ok:true,message,undoToken:null,items};
  return {...ctx.undo.result(message,async()=>{
    for (const root of new Set(created.map(r=>path.parse(r.abs).root))) await assertRecyclable(root);
    assertFilesIdle(ctx, created.map(r=>r.id), '撤销导入');
    // Refuse to remove anything that was moved, replaced or given a new identity.
    for (const r of created) {
      const current=ctx.db.prepare('SELECT root_id,rel_path,sha256 FROM images WHERE id=?').get(r.id) as {root_id:number;rel_path:string;sha256:string}|undefined;
      if (!current || current.root_id!==r.rootId || current.rel_path!==r.rel || current.sha256!==r.sha ||
        (existsSync(r.abs) && (statSync(r.abs).size!==r.bytes || sha256Buffer(readFileSync(r.abs))!==r.sha)))
        throw new ConflictError('导入后的图片位置或内容已变化，请在图库中选择对应图片处理');
    }
    const result=await moveToRecycleBin(created.map(r=>r.abs),options.trashImpl);
    const done=new Set([...result.trashed,...result.alreadyGone]);
    ctx.apply(()=>{
      const gone=created.filter(r=>done.has(r.abs)).map(r=>r.id);
      markTrashed(ctx, null, gone, new Date(ctx.clock()).toISOString());
      // 已经在系统回收站里了：丢弃的行，之后不再参与匹配（images.ts）
      markRecycled(ctx.db, gone);
    });
    if(result.failed.length) throw new ConflictError(`${result.failed.length} 张图片未能移到系统回收站`);
  }),items};
}
