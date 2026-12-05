# 开发约定

改代码之前先看这一页。它不重复各文档的内容，只说约定是什么、详细的在哪。2026-12-06 从各文档、架构测试和一直以来的做法里收拢出来；
约定变了改这里，具体的设计改对应的文档。

## 先看哪里

| 要做的事 | 看 |
|---|---|
| 加命令、查询、变化类型、反应、后台任务，改哪些文件 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)「写代码时先看这里」 |
| 整体设计：领域模型、哪张表归谁写、变化怎么传播、后台任务、运行模型（显卡上的模型） | [docs/core-architecture.md](docs/core-architecture.md) |
| 界面：设计语言、可用的积木、各页面 | [docs/FRONTEND.md](docs/FRONTEND.md) |
| 数据口径（哪些图算可见、算张数）、SQL 写法 | [docs/TASKS.md](docs/TASKS.md)「全局约定」（有过时的地方，见文末） |
| 插件、手机端、合集、查重、AI 助手 | `docs/` 下同名的文档 |
| 性能的基准和测法 | [docs/PERF.md](docs/PERF.md) |

## 环境和命令

- Node 22 以上（CI 用 24），在仓库根目录 `npm ci`。
- `npm run dev`：真实数据；`npm run dev:demo`：演示数据（真实引擎 + 一次性的演示库，不碰真实图库）。
- `npm run typecheck`：全部 workspace 的类型检查；`npm test`：全部测试（几分钟）。只跑一部分：`npx vitest run <路径片段>`。
- CI 在 Windows 上跑类型检查和全部测试。要模型、显卡、外网的测试在测试文件里用 `skipIf` 跳过。

## 写代码

- **文字**：界面文案、错误信息、进度文字、日志、注释都用中文；标识符用英文。注释写「为什么这样做」，用户提的要求注明日期（「用户 2026-12-05：…」）。
- **TypeScript**：开着 `noUncheckedIndexedAccess`，数组取值要先判断或加 `!`；服务端 import 路径带 `.ts` 后缀。
- **格式**：`.editorconfig`（两个空格、LF、UTF-8）和 `.prettierrc`（单引号、行宽 140）。CI 不检查格式，现有文件也没有全按 prettier 排过：
  只排自己改的部分，不要整个文件重排，差异保持小。
- **分层**（[core-architecture.md](docs/core-architecture.md) 第 3 节）：改数据走命令（`commands/`），命令只调用领域模块；每张表只由它的主人模块写；
  界面上的数字和筛选用 `readmodel/terms.ts` 里命名过的口径，不内联「可见」「计入统计」这些条件。这几条有架构测试守着（`apps/server/test/architecture/`）。
- **变化和刷新**：领域模块写完在同一个事务里声明变化（`ctx.changed`）；新的变化类型同时写它对外叫什么、网页要刷新哪些查询（`lib/events.ts` 的 `REFRESH`），漏了过不了类型检查。
- **SQL**：时间只存 `toISOString()` 的字符串；数组参数用 `json_each(?)`；字符串字面量用单引号；路径前缀比较不用 `LIKE`；
  事务里的函数必须同步；语句只 prepare 一次；批量写入每批不超过 200 行，批之间让出事件循环。详见 TASKS.md「SQL 与数据写法」。
- **迁移**：在 `apps/server/src/db/migrations/` 加下一个编号的 `.sql`，不改已经发布的迁移；迁移前会自动备份（`emaki.v<旧版本>.bak.sqlite`）。
- **后台任务**：在 `packages/shared/src/jobs.ts` 的 `JOB_KINDS` 登记，在 `services/pipeline.ts` 接上执行体。会联网的任务要在设置里打开才自动跑。
- **显卡上的模型**：经 `services/inference/residency.ts` 的 `models` 要、用完释放，参数登记在 `profiles.ts`（实测的显存占用）。
  不自己常驻子进程；显存不够时等，不退回 CPU（core-architecture.md 7.1）。
- **界面**：先用 FRONTEND.md 里已有的积木，不够再加；不顺手改别人设计好的界面样式，要改先说明。
- **用户的数据和隐私**：不删用户的数据，不确定时选最保守的做法（不删、不联网、不改契约）；联网的功能默认关；
  需要登录的网站做登录流程，不让用户从开发者工具里复制 cookie、token。

## 测试

- 改了什么就补什么的测试，提交前 `npm run typecheck` 和 `npm test` 都要过。
- 引擎测试经 `apps/server/test/helpers/client.ts` 调命令、查询（`ds.run`、`ds.ask`）；HTTP 冒烟测试要覆盖每个路由。
- 快照（MCP 工具列表、内部点、契约指纹）变了：先确认是有意的，再 `npx vitest run -u`，并在提交说明里写为什么变。
- 测试数据尽量像真的（真实的文件名、日期、数量），不要只测空库。

## 提交和 PR

- 提交说明用中文。第一行说做了什么；接着写为什么（谁哪天提的什么要求）；正文列要点、实测的数、加了哪些测试。
- 一件事一个提交；不在共享分支上 force-push。
- 设计变了，同一个提交里改对应的文档。TASKS.md 是当初的任务清单，只补记录，不当成现状。

## TASKS.md 里过时的地方

TASKS.md 按里程碑写于 2026 年 9 月，下面这些已经不是现状：

- `F:\Claude\emaki` 路径、「所有命令在 PowerShell 里执行」：现在任何系统都能开发，路径用自己的仓库目录。
- `MockDataSource`、「和 mock 一致」、契约测试的 `SQLITE_READY`：mock 已经删了，演示模式也跑真实引擎（ARCHITECTURE.md「设计决策 2」）。
- 「前端收到事件会让所有 query 失效」：现在按变化类型只刷新相关的查询（`lib/events.ts` 的 `REFRESH`）。
- 识别阈值一节里的默认模型 `wd-eva02-large-tagger-v3`：现在默认是 PixAI Tagger v1.0 fp16（`services/tagger/models.ts` 的 `DEFAULT_TAGGER_MODEL`）。
