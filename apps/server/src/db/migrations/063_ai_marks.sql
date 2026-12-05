-- 「AI 图」插件（内置，默认停用，2026-12-05，docs/plugins.md 12.13）：标出 AI 生成的图。两张表都只由 domain/ai/ 写。
--
-- pixiv_ai_posts：每个 Pixiv 投稿查到的结论（启用插件以后后台任务「查 AI 标注」去 Pixiv 取，Pixiv 补充取过的直接用缓存）。
--   ai_type 是 Pixiv 官方的 AI 标注（0 没标过，2022 年 10 月以前的投稿；1 不是 AI；2 是 AI；NULL 没取到，只有以前存下的标签）；
--   tag 是投稿标签里认出的 AI 标签（AIイラスト、NovelAI 这类）；ai 是结论：官方标了 2，或者官方没标（0、NULL）时有 AI 标签。
CREATE TABLE pixiv_ai_posts (
  post_id    TEXT PRIMARY KEY,
  ai         INTEGER NOT NULL CHECK (ai IN (0, 1)),
  ai_type    INTEGER CHECK (ai_type IN (0, 1, 2)),
  tag        TEXT,
  checked_at TEXT NOT NULL
) WITHOUT ROWID;

-- image_ai_marks：你手动改的（标成 AI / 不是 AI）。有这一行就按它，自动的不再改它；「恢复自动判断」删掉这一行。
CREATE TABLE image_ai_marks (
  image_id INTEGER PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
  ai       INTEGER NOT NULL CHECK (ai IN (0, 1)),
  actor    TEXT,
  at       TEXT NOT NULL
);
