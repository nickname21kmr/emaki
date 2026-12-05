-- Danbooru 上的同一张图（2026-12-05）：Pixiv 没认出来（没对上、只给了候选、投稿已经删了）的图，按 Pixiv 投稿号去 Danbooru 找转载的帖子，
-- 用 Danbooru 人工标的角色当证据（来源 danbooru，domain/evidence/danbooruMirror.ts）。这里记每个投稿查过的结果，不重复查：
-- posts 是 [{page, characters}]（page 是帖子来源地址里的页码，认不出是 null）；[] 是 Danbooru 上没有，过一阵再查一次。
CREATE TABLE danbooru_pixiv_posts (
  post_id    TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  posts      TEXT NOT NULL CHECK (json_valid(posts))
) WITHOUT ROWID;
