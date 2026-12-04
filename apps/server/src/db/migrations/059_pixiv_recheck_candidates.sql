-- Pixiv 只给了候选的图按新规则重新对一遍（2026-12-04）：
-- - 同一作品里互相印证：别的页已经认出了候选里的一个（至少 3 页、超过一半），没认出的页也是它（domain/evidence/pixiv.ts 的 corroboratedCandidate）；
-- - 同一投稿里一个候选是另一个的形态（Danbooru implication，ヴェールヌイ → 響）：多页投稿按本体自动关联，形态只当候选（services/pixiv/match.ts）。
-- 以前这些多页投稿整篇只给候选，没认出来的页一直留在未识别里。只重排还没有角色、没归原创的；投稿缓存还在的在本地重新匹配，不联网。
UPDATE pixiv_character_checks SET checked_at = NULL, result = NULL
WHERE result = 'suggested'
  AND image_id NOT IN (SELECT image_id FROM image_characters)
  AND image_id IN (SELECT id FROM images WHERE original_at IS NULL);
