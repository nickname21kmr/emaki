-- Pixiv 匹配器修了两处（2026-12-05，services/pixiv/match.ts）：
-- - 括号里的作品写法本地不认识（「フラン(転剣)」的「転剣」）时不再直接放弃：离线角色索引里连括号一起的原名精确对上唯一一个角色就是它；
-- - 本地同名的角色都在别的作品里（「フラン」：东方、火焰纹章）时，照样按投稿的作品去离线索引里找。
-- 以前因此没对上（unmatched）或只给了候选（suggested）的图，投稿缓存还在的用缓存按新规则重新匹配；只重排还没有角色、没归原创的。
UPDATE pixiv_character_checks SET checked_at = NULL, result = NULL
WHERE result IN ('unmatched', 'suggested')
  AND image_id NOT IN (SELECT image_id FROM image_characters)
  AND image_id IN (SELECT id FROM images WHERE original_at IS NULL)
  AND post_id IN (SELECT post_id FROM pixiv_artwork_cache);
