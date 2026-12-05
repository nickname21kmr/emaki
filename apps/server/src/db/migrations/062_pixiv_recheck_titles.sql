-- Pixiv 只给了候选时，再看标题、作者说明里是不是写了其中一个候选的全名（2026-12-05，services/pixiv/match.ts 的 mentionedCandidate）。
-- 以前的投稿缓存没存标题和说明：只给了候选、还没有角色也没归原创的图重排一次，补取一次投稿信息（缓存记下 detailsRequested，不再重取）。
UPDATE pixiv_character_checks SET checked_at = NULL, result = NULL
WHERE result = 'suggested'
  AND image_id NOT IN (SELECT image_id FROM image_characters)
  AND image_id IN (SELECT id FROM images WHERE original_at IS NULL);
