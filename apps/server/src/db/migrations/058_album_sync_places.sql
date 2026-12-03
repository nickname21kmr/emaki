-- 同步相册：跟着老图走看整个图库、电脑上让手机盘点（docs/mobile.md 5.5，2026-12-03）。
--
-- 以前只看这台设备「上传到」里的老图：老图拷到了别处（比如以前手动拷到「下载图片/手机导入」，「上传到」还是默认的
-- 收件箱/手机/<设备名>），就既不建议、也不跟着走。现在有「看图库」权限的设备，盘点时电脑回答每张图在图库里的位置
-- （哪个图库文件夹的哪个文件夹），App 按相册数出最集中的那个：
-- - device_albums.inv_folder_root：inv_folder 在哪个图库文件夹里（library_roots.id），inv_folder 相对它；
--   NULL 是旧的 App 报的，inv_folder 相对「上传到」（和以前一样）。
-- - device_albums.dir_root：新图放到的图库文件夹（跟着老图、在「上传到」外面时），dir 相对它；
--   NULL 是相对「上传到」（按名字取的、用户改的、以前定下来的）。
-- - device_sync.inventory_requested_at：电脑上点了「让手机盘点」，比上次盘点晚就是还没盘点；App 下次和电脑说话时开始。
ALTER TABLE device_albums ADD COLUMN inv_folder_root INTEGER;
ALTER TABLE device_albums ADD COLUMN dir_root INTEGER;
ALTER TABLE device_sync ADD COLUMN inventory_requested_at TEXT;
