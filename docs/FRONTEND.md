# 前端设计说明

> 给实现者（人或模型）的页面级规格。整体架构见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 设计语言：私人画集（M5 定稿）

**概念：一本「私人画集」—— 纸、墨、一方朱印，插画是唯一的主角。** 角色总览的信息结构对齐参考图（Illustash），再加上「按类型陈列」「空间连续」「印与纸」几类微交互。规格来源见 `docs/design/m5/`，有冲突时以本节为准（`02-aesthetic.md`「Token 改动·九」里「删掉 +N 前的小绿点」「+N 白文印」两处作废）。

### 六条原则

1. **内容是印刷品，控件是器物。**
   - 封面类统一 `--radius-plate`（12px）：Top 卡、扇形卡、plate 图版、首页扇形小样；扇形卡保留 3px 白边（`ring-raised`）。网格缩略图 `--radius-plate-sm`（6px），头像是圆形，控件是胶囊。合集的书用 `--radius-book`（书脊直、切口圆），是唯一的例外。
   - 「印刷品」的感觉靠图注、标题排版和纸色，不靠方角。
   - 书架卡片（plate）不在图上压白字，名字写在图版下方；Top 卡（overlay）和看图器例外。
2. **层级靠字体和线。**
   - 页头 = kicker（徽记 + 册号 + 小题）+ 衬线大标题 + 双线（`rule-double`）。
   - 章节 = `SectionTitle`：「01 小标题 ——— 注释」。编号由 CSS 计数器自动生成（滚动容器上有 `chapter-scope`，标题前是 `chapter-no`），**不要传编号**；不参与编号的传 `numbered={false}`。某一段不渲染时，后面的编号自动前移。
   - 中文衬线（`font-serif-cjk`、`display-title`、`kicker`）只用于页面大标题、kicker、章节标题（D8）；卡片上的名字一律无衬线 `font-semibold tracking-tight`。
3. **朱色只用来做「印」**，每屏朱色面积 < 1%：当前导航、焦点、引信、章节编号、类型印。`Seal` 只用于类型印、卷号、选中和「新」「自」、合集书名印，**不用于 +N，也不用于动图**。+N 全站只有两种写法，见下。
4. **插画与别册。** 截图、漫画、文字、照片、表情自动分开放进「别册」。分类要能说出原因（看图器「类型」里有依据），手动修改优先，可以撤销，**不移动文件**。
   「动图」不是类型（D5）：一张图可以既是插画又是动图。是否动图按帧数自动判断、不能手动改，界面上是筛选和一枚标记，写法见下面「动图」。
5. **动效像纸与印。** 参数全部来自 `lib/motion.ts`；全站包在 `<MotionConfig reducedMotion="user">` 里（`main.tsx`）。克制，不来回弹跳。
6. **按 10 万张图定性能预算。** 网格里不做逐格的 filter、tilt、backdrop-filter；吸顶头部用不透明的纸，不用背景模糊；新网格一律虚拟化。

**禁止**：emoji 图标、紫色渐变、到处都是卡片阴影、居中大标题 hero、为了「好看」而加的无意义装饰、在组件里写死色值（叠在图片上的白字除外）。

### +N 的两种写法

| 位置 | 写法 | 例子 |
| --- | --- | --- |
| 叠在图上（圆头像、plate 图版） | `<Badge tone="ink" dot="var(--c-ok)">+N</Badge>` | `AvatarTile` 的 `badge`、`CharacterCover variant="plate"` 右上角 |
| 写在文字行里 | `<span className="font-semibold text-ok">+N</span>` | 扇形卡「17 位 · 2,316 张 · +231」 |

数字的含义：角色卡上是 `newCount`（上次打开扉页之后的新图）；「最近 30 天在收」头像和作品卡上是 30 天内的张数（`recentCount` / `recentImageCount`）。Top 卡（overlay）不显示 +N，也不显示排名数字。

### 动图（D5，P4b）

动图是和类型无关的另一个维度（`ImageItem.animated`），不用类型印，也不混进类型目次：

| 位置 | 写法 | 组件 |
| --- | --- | --- |
| 叠在图上（网格格子、卡片） | 墨色小签：播放三角 +「动」，`bg-black/45` 白字，和组图张数角标同一种底色 | `AnimatedMark`（很小的缩略图用 `compact`，只有三角） |
| 纸面上（目次、首页别册、看图器） | 细线圆圈里一个墨色播放三角，和朱色的类型印一眼分得开 | `AnimatedGlyph` |

- **网格里的位置**：左下角一行（`TileMarks`，`ImageGrid` 的 `renderBadges`、`CardGrid`）：调用方给的类型印、合集页码、长截图屏数在前，动图标记在后，不自己定位。
  右上角留给模糊和组图张数，右下角留给收藏，左上角是选择圈。悬停显示角色名时这一行淡出让位。未识别的队列（48px 小图）用 `compact` 放在右下角。
- **入口**：目次 `KindIndex` 在五类别册后面隔一道细线，kicker「筛选」+「动图」（张数是 `stats.animatedCount`），点进去是 `/annex/animated`：
  各类里会动的图，格子带类型印。首页「别册」六格里最后一格同样写「动图 · 筛选」。图库和别册各类的工具条上有「动图」chip（`?anim=1`），在当前类型里再筛一层。
- **看图器**：「类型」栏六枚类型印下面一行「（播放三角）动图 · GIF · 9 帧 · 和类型无关，自动判断」（`ImageDetail.animatedReason`）。
- **改类型**：`KindMenu`、选择栏「归入…」、看图器 C 都只有六类，没有动图。

### Token（`styles/index.css`）

颜色是 `@theme inline`，工具类直接引用 `var(--c-*)`：组件里只写 `bg-sheet`、`text-fg-muted`、`border-line` 这类语义类，暗色和底色自动成立；任何子树写 `data-theme` / `data-palette` 都能局部换肤（设置页的底色预览就是这样做的）。

| 类别 | Token（工具类后缀） | 用途 |
| --- | --- | --- |
| 纸面 | `canvas` `sheet` `raised` `sunken` `hover` | 桌面 / 主内容区的纸 / 卡片和弹层 / 输入框 / 悬停底 |
| 线 | `line` `line-strong` `rule` | 分隔线 / 强分隔 / 章节细线和双线 |
| 文字 | `fg` `fg-muted` `fg-subtle` `fg-inverse` | 正文 / 次要 / 更弱 / 墨底上的字 |
| 墨 | `ink` `ink-hover` | 主按钮、选中的 chip、toast 胶囊、+N 徽章 |
| 朱 | `shu` `shu-soft` `shu-fg` `seal` | 印：焦点、引信、章节编号、类型印；`seal` 是白文印底 |
| 品牌 | `brand` | 徽记、kicker 的册号、标签页图标 |
| 状态 | `ok` `warn` `danger`（各有 `-soft`） | `ok` 兼作 +N 的「新鲜」色 |
| 其他 | `scrim` `stage` | 遮罩 / 看图器暗房（不随主题变） |
| 圆角 | `--radius-xs/sm/md/lg/xl` = 6/8/12/16/22；`--radius-sheet` 20；`--radius-plate` 12；`--radius-plate-sm` 6；`--radius-book` `3px 8px 8px 3px` | 见原则 1 |
| 阴影 | `shadow-card` `shadow-lift` `shadow-pop` `shadow-fan` `shadow-fan-hover` `shadow-plate` `shadow-sheet`；圆头像卡纸框 `--c-shadow-avatar(-hover)` | `shadow-plate` 和卡纸框按主题 / 底色取值 |
| 缓动 | `--ease-out-soft` `--ease-fan` `--ease-spring` | 与 `lib/motion.ts` 前两个一一对应；`--ease-spring` 只给徽记转环、开关滑块这类小动作 |
| 动画 | `animate-rise` `animate-fade-in` `animate-unroll`（双线、今日一枚）`animate-brush`（竖排大名）`skeleton`；关键帧 `fuse` `draw` `check-in` `ripple` | 引信、对勾、勾选涟漪 |
| 字体 | `font-sans`（Inter + 系统中文）`font-display`（Instrument Serif）`font-serif-cjk`（Noto Serif SC）`font-mono` | |
| 工具类 | `numeral`（斜体衬线大数字）`tabular` `display-title` `kicker` `tategaki`（竖排）`rule-double` `paper`（纸纹，`background-attachment: local`）`chapter-scope` / `chapter-no` `fade-x` `scrollbar-thin` `scrollbar-none` `scrim-bottom` | |
| 运行时变量 | `--focus-halo` `--paper-grain` `--page-head-h`（`PageHeader` 写入，给 `SectionBar` 吸顶定位） | |

**底色**（设置 → 外观 → 底色，T29c）：`<html data-palette>` 选底色、`<html data-theme>` 选明暗，两者正交。底色存在本机偏好 `usePrefs.palette`（localStorage `emaki.prefs`），明暗来自设置 `ui.theme`（`ThemeSync`，system 时跟随系统）；`index.html` 的内联脚本在首屏前先读这两项，避免闪色。底色只换纸面、线、文字、投影和品牌色；薄荷 / 天青 / 雾紫连朱色（`shu`、`seal`、`--focus-halo`）也换成同色系，米纸和黑白保留朱色；`ok` / `warn` / `danger` 和看图器暗房都不变。

| 底色 | 浅色 canvas / sheet / brand / shu | 深色 canvas / sheet / brand / shu | 说明 |
| --- | --- | --- | --- |
| `washi` 米纸（默认） | `#ece8e0` / `#faf8f4` / `#c73a27` / `#d9442a` | `#0d0c0b` / `#161412` / `#ee6242` / `#ee6242` | 暖色画册纸，有纸纹 |
| `mono` 黑白 | `#eceef1` / `#ffffff` / `#15171b` / 朱不变 | `#000000` / `#060606` / `#ededed` / 朱不变 | 纯白 / 纯黑，无纸纹 |
| `mint` 薄荷 | `#dcebe4` / `#f3faf6` / `#2e7d5b` / `#2e8a62` | `#08110e` / `#0e1814` / `#7fd1a8` / `#5fc796` | |
| `sky` 天青 | `#dbe6f0` / `#f2f7fc` / `#2f6fa8` / `#2f76b8` | `#080d14` / `#0e151f` / `#8cc1ee` / `#6fb0ea` | |
| `lilac` 雾紫 | `#e6e1ef` / `#f8f6fc` / `#6b54a8` / `#7058b8` | `#0e0c13` / `#15121c` / `#b9a6ef` / `#a893ea` | |

新增底色时：在 `index.css` 各加一段 `[data-palette='x']:not([data-theme='dark'])` 和 `[data-palette='x'][data-theme='dark']`（`--c-shadow-avatar` 引用 `--c-raised`，必须在每段里重新写），再在 `lib/stores.ts` 的 `Palette` 和 `PalettePicker` 里加一项。

### 动效：`lib/motion.ts`

| 导出 | 值 | 用在哪 |
| --- | --- | --- |
| `EASE_OUT` | `[0.22, 1, 0.36, 1]`（= `--ease-out-soft`） | 默认缓出：入场、淡入、滚动定位 |
| `EASE_FAN` | `[0.3, 1.25, 0.5, 1]`（= `--ease-fan`） | 扇形叠卡展开，约 3% 过冲 |
| `DURATION` | `fast 0.18` / `base 0.35` / `slow 0.55`（秒） | 常用时长 |
| `SPRING` | `{ type: 'spring', stiffness: 420, damping: 32 }` | 印章落下、选中下划线（`layoutId`）、chip 这类小元素 |

```tsx
import { DURATION, EASE_OUT, SPRING } from '@/lib/motion';

<motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: DURATION.base, ease: EASE_OUT }} />
<motion.span layoutId="kind-index-underline" transition={SPRING} />
```

- 组件里**不要写缓动数组字面量**，从这里取；CSS 里用 `var(--ease-out-soft)` / `var(--ease-fan)`。
- 减少动效：motion 由 `MotionConfig reducedMotion="user"` 直接跳到终态；CSS 由 `index.css` 末尾的 `prefers-reduced-motion` 把动画和过渡压到 0.01ms（`.fuse` 引信除外，它是计时器）。悬停几何变化写成 `motion-safe:` 前缀（`CoverFan`），减少动效时只加深阴影。
- 图片悬停轻微放大（1.03–1.045，700–900ms 缓出）；模糊中的图不放大（会盖掉模糊用的 scale）。缓存命中的图不重播淡入（SEL-13）。

### 画册的零件

- **徽记 `Emblem`**（`components/ui/Emblem.tsx`）「相角徽环」：圆环 + 四向相角刻度 + 三张照片扇形叠放，线条用 `currentColor`，默认 `text-brand`，跟着底色和明暗变。`size ≤ 16` 自动换简化版；`spin` 让外环在悬停时转 45°（侧栏 Logo）。
- **动态标签页图标**：`faviconSvg(color)` 生成简化版徽记；`ThemeSync` 读当前 `--c-brand`，监听 `<html>` 的 `data-theme` / `data-palette` 变化后更新 `<link rel="icon">`（data URL）。
- **卷首的相簿说法**（`components/layout/chapters.ts` 的 `getChapter`，SEL-3）：整个应用是一套私人相簿，页头 kicker 按路由自动生成——首页「扉页 · 中文日期」、图库「第一册 · 插画」、角色「第二册 · 人物」、作品「第三册 · 作品」、合集「合集 · 本子 · 画集 · 组图」、别册「别册 · 类型」、未识别 / 重复 / 已排除「整理 · 其一 / 其二 / 其三」、设置「附录 · 设置」。详情页用 `chapter={false}` 的面包屑头。
- **页头 `PageHeader`**：`sticky` 时是不透明的纸加一道细线；吸住后收起 kicker、双线和副标题，标题缩到 20px 并垫回高度（内容不跳），高度写进 `--page-head-h`。双线只在首次进入时展开。
- **结果 toast**（`components/ui/Toast.tsx`，SEL-11）：`useMutate` 成功后调用 `showResultToast(message, undoToken, client)`。墨色胶囊，对勾描出来，底部一条朱色引信（末端一颗 3px 朱点）：可撤销的 6 秒、不可撤销的 3.2 秒烧完消失；悬停、键盘聚焦、切到后台时停烧；减少动效时照常烧。Ctrl+Z、顶栏撤销、命令面板撤销都先调 `undoViaToast(token)`：对应的 toast 还在就原地变成「已撤销 · …」，否则走普通撤销；撤销失败时胶囊轻抖并显示原因。撤销栈每条记着在哪页、什么时候做的（`lib/undoPlace.ts`）：别的页面的或超过 2 分钟的，Ctrl+Z / 顶栏 / 命令面板先弹「撤销 3 分钟前在「重复」页的操作：…？」（撤销 / 取消，再按一次 Ctrl+Z 也是确认）；撤销成功后本页的由页面认领（`useUndoRevealTarget`：未识别光标落回、重复滚到那组、图片网格滚过去描朱框），别的页面的给「去看看」。
- **机械计数 `RollingNumber`**（`components/ui`，SEL-18）：数字变化时只有变了的那几位像翻页计数器一样滚动，方向跟增减一致；首次出现或大跨度（差值 > 10 且超过 5%）改成连续补间，减少动效时直接替换。参数：`size`（`xl` / `md` / `xs`）、`mode`（`auto` / `roll`）、`digits`、`format`（如 `formatCompact`）、`id`（记住上次显示的值，重新挂载时从旧值滚过去）、`appear={false}`（首次直接显示）。用在首页统计、侧栏计数、别册目次、多选栏。
- **封面长成扉页**（`lib/viewTransition.ts`，SEL-14）：列表里的角色封面调用 `useCoverMorph(id)`，把 `ref` 挂在图版上、`viewTransition` 给 react-router 的 `Link`、`onClick` / `onPointerEnter` / `onPointerLeave` 给链接。只有被点的那张在点击时才挂上 `view-transition-name: emaki-cover`（同名元素会让浏览器取消整个过渡）；悬停 120ms 预取角色详情，扉页同帧就有图；后退时由同一个角色的封面接住，反向缩回并恢复滚动。CSS 在 `index.css` 末尾：封面组 460ms 变形，其余页面 180ms 淡出、280ms 淡入。减少动效或浏览器不支持时普通跳转。入口：书架 plate、Top 卡、圆头像。
- **放映**（`components/media/lightbox/slideshow.ts`，SEL-16）：`useSlideshow().start(() => collectImages(queries, max))` 分页拉图、去重，然后用 `useLightbox.show(ids, 0, …, { autoplay: SLIDE_MS })` 打开看图器。`slideFilter()` 只放插画，开着模糊时只放分级可信的全年龄图。看图器放映时每张停 6 秒、交叉淡化，底部朱色引信烧完换下一张（到最后绕回开头），Space 暂停，鼠标 2 秒不动时顶栏和面板淡出。入口：角色扉页「放映」、首页今日一枚「放映今天的 20 张」。
- **焦点**（SEL-15）：控件平时有一圈透明的 5px 外框，聚焦时变朱色并收到 2px。图版用「印框焦点」：宿主加 `focus-frame`（宿主不能 `overflow-hidden`），或者在可聚焦的祖先（Link / button）里包一层 `focus-frame-target`；键盘聚焦时四角朱框从外往里收紧落下。
- **印章 `Seal`**：朱文（描边，`variant="zhu"`）标类型、作品；白文（实底、微歪，`variant="bai"`）只用于「新」「自」和合集书名印；`animateIn` 像盖章一样落下。
- **附页：助手**（`features/assistant`，开启后才懒加载 `AssistantRoot`）：装订在画册右边的一张纸，收起时是右下角的墨色胶囊（Ctrl/⌘ J）。宽屏（≥ 812 + 附页宽）时**并排**：AppShell 里 `<main>` 后面的 `AssistantSpacer` 占 W + 8，主纸一帧让位、不补间，保持滚动锚点；再窄是**覆盖**（可切浮页），手机上是**底页**。看图器开着时附页 portal 进 Lightbox 的暗房插槽 `AssistantDarkroomSlot`，排成「图 | 信息 | 助手」，窄于 1280 时信息面板和助手只放一个；焦点在附页里时 Esc 只收起附页。`AssistantRoot` 在 `:root` 上写两个变量：`--assistant-right`（并排或覆盖时附页占的宽，toast 按它在露出的区域居中）、`--assistant-cover`（只在覆盖时有值，多选栏外层加 `assistant-cover-shift` 让出这块）。全部状态可以在 `/dev/ui?a=complete&form=bound#assistant` 用夹具看。

## 可用积木（先用这些，不够再加）

- `components/ui`：`Button` `IconButton`（必须有 label，自带 tooltip）`Chip` `ChipAvatar` `Badge` `CountBubble` `Segmented` `Input` `SearchInput` `Kbd` `Tooltip` `Dialog`（compact 下是底部面板）`DialogFooter` `Sheet`（底部面板） `Menu*` `Switch` `Slider` `Progress` `Field` `Skeleton` `EmptyState` `ErrorState` `SectionTitle` `Seal` `RollingNumber`；另有 `Emblem.tsx`、`Toast.tsx`（不从 index 导出）
- `components/layout`：`PageHeader`（右侧自带全局操作：跳到角色 ⌘K / 模糊开关 / 撤销 / 帮助；手机竖屏收成放大镜 +「…」）`PageBody` `useScrollContainer` `ThemeSync` `chapters.ts` `TabBar`（手机竖屏的底部标签栏）
- `components/media`：`Thumb`（所有插画都用它：主色占位、淡入、按分级 / 类型模糊，`blurBadge` 按尺寸自动选、`revealOnHover` 默认关）`ImageGrid`（虚拟化等高行网格 + 无限滚动 + 多选 + 点开看图器；行高按窗口缩放，触屏长按多选；页头放 `SelectButton`）`CharacterCover`（`variant="overlay"` Top 卡 / `"plate"` 书架图版）`CoverFan`（全站唯一的扇形叠放，1 / 2 / 3 / 5 张）`AvatarTile` + `RecentStrip`（圆头像「卡纸框」+ 图注）`BookPlate`（本子、画集的书）`CollectionsStrip`（「收录于」，只列本子和画集）`CollectionControls`（组图：`GroupBadge` 收拢格的张数角标、`CollapseGroupsMenu` 收拢菜单（自动 / 总是收拢 / 总是逐张）、`AddToGroupDialog` 收进组图；书架上的组图用 `CoverFan`，见 [collections.md](collections.md)）`KindBadge.tsx`（`KindBadge` 类型小印、`AnimatedMark` / `AnimatedGlyph` 动图标记、`TileMarks` 格子左下角那一行）`KindMenu` `CardGrid`
- `lib/queries.ts`：全部数据 hook；修改一律用 `useMutate(fn)`，自动结果 toast + 撤销 + 刷新。界面上显示的计数读 `useSummary()`（汇总接口，见下面「数字从哪来」）
- `lib/stores.ts`：`usePrefs`（本机偏好：模糊开关与范围、照片 / 文字模糊、悬停显示、底色、网格密度、书架 / 列表、行高、图库类型、收拢组图、阅读器单双页与翻页方向）`useLightbox`（`show(ids, index)` 打开看图器）`useSelection`（多选）`useOverlays` `useUndoStore`
- `lib/viewport.ts`（`useViewport` 和排法规则）、`lib/gestures.ts`（触屏手势的判定）、`lib/useLongPress.ts`、`lib/pager/`（播放器的翻页和缩放，见下面「播放器」）
- `lib/motion.ts`、`lib/viewTransition.ts`、`lib/kinds.ts`（类型的图标、`ANIMATED_LABEL`；类型名、印章字、说明转自 `packages/shared`）、`lib/blur.ts`（转出 `packages/shared` 的 `blurReason`）、`lib/format.ts`（`formatCount` `formatCompact` `formatBytes` `formatRelative` `formatDate`；`RATING_LABEL` 转自 shared）、`lib/hotkeys.ts`（`useHotkey('mod+k', fn)`）、`lib/events.ts`（SSE：`changed` 按变化类型只让相关的 query 失效（`REFRESH`），写操作等自己那条事件的刷新（`settleRefresh`），助手的可撤销修改进撤销栈；识别进行中排名类列表最多一分钟重拉一次，未识别列表只标记过期；同一个浏览器里几个标签页共用一条 `/api/events`（`openSharedEventStream`：Web Locks 选一个标签页去连、BroadcastChannel 转给别的，回到前台的标签页把连接抢过来）——浏览器对同一个网站最多同时开 6 个连接，以前每个标签页各占一条长连接，开上几个标签页图片就排不上队；助手会话的推送也只在助手开着或正在跑时连）、`lib/urlPrefs.ts`（收拢组图的模式进 URL）
- `blocks/`：页面区块注册表 `registry.ts` 和按注册表渲染的 `PageBlocks`（见下面「页面区块」）

### 按能力显示入口（docs/mobile.md 4.4）

手机（局域网入口上的设备）只看得到自己能用的入口；电脑上什么都不隐藏。规则集中在 `lib/capabilities.ts`（`useCapabilities`、`useCan`、`useAllowed`、`useAllowedActions`），
各处**声明需要的能力**（`need`：某个 scope、`assistant`，或者 `null` = 谁都能用），不在组件里判断是不是手机：
- 新页面先在 `src/pages.ts` 登记（路径、标题、need），`router.tsx` 用 `page()` 挂上，没权限时 `PageGate` 显示说明页；链接到别的页用 `useCanVisit()` 判断；
- 侧栏的项写目标地址，need 取那一页的；设置的新分区在 `features/settings/sections.ts` 写 need；命令面板的命令、看图器和多选栏的操作各自写 need；
- 页面里改东西的按钮按它调的命令的 scope 判断（`useCan`），能读不能改的页面照常显示、改的入口隐藏；
- 会发出请求的（助手设置、手机访问状态这类设备上必然 403 的）用 `known(need)`：确定是电脑上才发。
- **插件停用的页面也走同一个判断**（[plugins.md](plugins.md) 9.4）：每一页属于一个内置插件（`@emaki/shared` 的 `BUILTIN_PLUGINS`），停用了 `canVisit` 就是 false，`PageGate` 显示「这一页已停用」。
  侧栏和手机底部标签栏的项、顺序、名字来自插件（`lib/plugins.ts` 的 `useNav`）；链接到别的页面时照样用 `useCanVisit()`，停用的就不显示。新页面要登记到某个内置插件的 `page@1`（`lib/plugins.test.ts` 检查）。

页面的筛选状态放在 URL 查询参数（`useSearchParams`），刷新后保留。会影响列表里有哪些图的本机偏好也写进 URL：图库的类型 `?kind=`、收拢组图 `?collapse=`（没写时把偏好补进去，写了以 URL 为准），AI 助手拿到的页面地址和用户看到的一致。

### 窗口分级和触控（A1，docs/mobile.md 4.2）

手机、平板、电脑是同一套页面，按**窗口尺寸和输入方式**排；判断依据只有这两样，不判断「是不是手机」「是不是 App」。**电脑上（宽屏 + 鼠标）一个像素都不变**：改排法时先拍 1440×900 的截图，改完逐像素对比。

| 分级 | 条件 | Tailwind 变体 | 典型设备 |
| --- | --- | --- | --- |
| 宽度 compact | < 600 | `compact:` | 手机竖屏 |
| 宽度 medium | 600–839 | `medium:` | 平板竖屏 |
| 宽度 compact + medium | < 840 | `narrow:` | 「窄屏」：看图器的底部信息面板、未识别的网格 |
| 宽度 expanded | ≥ 840 | （不写，默认样式） | 平板横屏、电脑、手机横屏 |
| 高度 compact | 高 < 480 | `short:` | 手机横屏 |
| 触屏 | `pointer: coarse` | `touch:`（= 内置的 `pointer-coarse:`） | 手机、平板（横屏也是） |
| 触屏而且矮 | 触屏、高 < 820 | `touch-low:` | 平板横屏（720 高）：侧栏收掉徽记、收紧间距。只认触屏，768 高的笔记本不受影响 |

- **桌面优先**：组件里照旧写电脑上的样式，再用上面的变体覆盖；变体都是媒体查询，宽屏 + 鼠标时一条都不生效。`compact:` 定义在 `narrow:` 后面，同一属性上盖过它。
  只在某一级出现的元素外面包 `hidden compact:contents`（或 `touch:contents`），电脑上整个不占位。
- **要在 JS 里算的**（网格行高、虚拟列表、看图器留白、阅读器单双页、页头吸顶、渲染哪个组件）用 `useViewport()`（`lib/viewport.ts`：`width` / `height` / `orientation` / `touch` / `hover`），
  规则写成 `viewport.ts` 里的函数：`gridRowHeight`（compact 160、medium 220、手机横屏最多 160，expanded 照用户的设置）、`gridGap`、`balancedRows`（窄屏的两端对齐行用 `justify(…, { balance })`）、
  `cardMinWidth`、`stagePadding`、`readerSpreadFits`（横屏而且 expanded 才双页）、`stickyHeaderFits`（手机横屏不吸顶）、`isNarrow`。
  组件里不读 `innerWidth`、不写宽高或指针的 `matchMedia`（`viewport.test.ts` 扫源码检查，助手附页的 `dock.ts` 例外）。
- **外框**：compact 时纸铺满屏幕、侧栏换成底部标签栏（`TabBar`，项来自 `tabBarItems`，和侧栏同一套计数、能力过滤）；页头标题变小、副标题换到下面整行，
  全局操作只剩放大镜和「…」。`index.html` 有 `viewport-fit=cover`：贴底的东西（标签栏、底部面板、多选栏、看图器的信息面板）加 `pb-[env(safe-area-inset-bottom)]`，手机横屏的侧栏让出左边刘海。
- **弹层**：`Dialog` 在 compact 下自动排成底部面板；只在手机上出现的面板用 `Sheet`（`components/ui/Sheet.tsx`，把手往下拖收起，`lib/useSheetDrag`）。菜单、弹出框最宽是窗口减边距。
- **触控目标**：触屏上可点的至少 44×44。`IconButton`、看图器按钮已经带 `touch-hit`（透明的 `::after` 把点击区域扩到 44，视觉尺寸不变）；自己写的小按钮也加它。
  只在悬停时出现的按钮，触屏上要常显（`touch:opacity-100`）或者有别的入口（长按、底部面板、看图器里）。键盘提示在触屏上不显示：`Kbd` 自己带 `touch:hidden`（帮助对话框这种说明快捷键本身的地方传 `doc`），菜单项的快捷键也是；
  整行都是按键说明的（「↑↓ 选择 · ↵ 确认 · Esc 关闭」「Ctrl / ⌘ 点击多选」）那一行自己 `touch:hidden`，需要的话换一句触屏的说法（`touch:inline`）。
- **手势**只认 `pointerType === 'touch'`，鼠标、键盘的行为不经过它们；判定是 `lib/gestures.ts` 里的纯函数（方向锁定、滑动的距离 / 速度阈值、下滑关闭、捏合缩放的中心、点按 / 双击），阈值都在 `GESTURE`：
  翻页和缩放在 `lib/pager/`（见下面「播放器」）、长按 `lib/useLongPress.ts`（网格、未识别队列：进入多选并选中）。
  跟手的位移直接写 style，不走 React 状态。没有引入手势库。

### 播放器：翻页和缩放只有一份（`lib/pager/`）

看图器（`components/media/Lightbox.tsx`）和阅读器（`features/collections/reader/BookReader.tsx`）是两个播放器，各自只有一个，到处复用：
任何页面打开一张图都是 `useLightbox.show(ids, index)`，打开合集都是 `/collections/:id/read?p=`（本子、画集、组图同一个）。
两者用途不同（看和整理一张图 / 按顺序读），不合并；但它们底下的**翻一张**和**缩放**只有一份实现，在 `lib/pager/`：

- `usePager`：翻页。当前格前后各摆一张在轨道上（`PagerTrack`，按 key 认格子，翻过去还是同一个元素，不重新加载、不闪）。
  改 pos 就翻：±1 时轨道从当前画面接着滑（`usePageTrack`，先换状态再动，连按不排队），更远（胶片条、Home / End）直接换，「减少动态效果」也直接换。
  触屏拖动跟手（`useSwipePager`），触控板左右滑跟手（`useTrackpadPager`），点击、按键、鼠标滚轮只要改 pos。竖着的拖动用 `vertical` 接进来（看图器的下滑关闭、上滑展开信息）。
- `useTouchZoom`：触屏的捏合缩放、放大后平移、点按（单击切换界面、双击放大 / 还原）。只有这一处认点按。缩放的状态和数学在 `zoom.ts`（`useZoomPan`、`clampPan`、`zoomAround`）。
- 播放器自己只管自己特有的：阅读器的单双页、右开、胶片条、结尾卡；看图器的拿起 / 放回、下滑关闭的样子、放映的交叉淡化（这时不摆前后张）、鼠标滚轮缩放和拖动平移。
- 「未识别」的大图是处理队列，不是播放器：换图带盖章的动画（`PreviewStage`），只用底层的 `useSwipePager` 认左右滑。

- 底部面板的「往下拖收起 / 往上拉展开」也只有一份：`lib/useSheetDrag.ts`（`ui/Sheet` 和看图器窄屏的 `lightbox/InfoSheet` 都用它；过了 slop 才接管，拖动区里的按钮照常能点）。
- 列表的拖动排序也只有一份：`lib/useDragSort.ts`（插件页的「页面顺序」用；鼠标、触屏都行，按住把手拖，别的行实时让位，能拖到别的列表，靠近上下边自动滚，Esc 放回去）。
  落点的判定是纯函数（`sortTarget`、`moveTo`，`useDragSort.test.ts` 测，还扫源码：`data-sort-item` 只和它一起用）；键盘和读屏用每一行的「上移 / 下移」。
- 第 3 层插件能改的组件和函数（docs/plugins.md 第 7 节）：`lib/points.tsx` 的 `patchable('component:…', 组件)`、`patchableFn('fn:…', 函数)`，名字登记在 `@emaki/shared` 的 `WEB_POINTS`
  （和源码对不上 `lib/points.test.tsx` 会失败）。改了它们的 props、签名，服务端的 `pointContracts.test.ts` 会提醒更新约定的快照（`npm run points:contracts -w @emaki/server`），
  改它们的插件会自动停用等确认；只改里面的实现不影响。排名的张数后面的字用 `useCountUnit()`（`lib/countUnit.ts`），不直接写「张」。

**规矩**：翻页、缩放、点按、长按、拖面板、拖动排序这类交互只能有一个实现。新的地方要「左右翻一张」「捏合放大」就用 `lib/pager`，要不一样的手感就改 `lib/pager`（所有播放器一起变），
不在页面里另写一套。这也是以后插件的前提（core-architecture.md 第 10.2 节）：同一个行为只在一处，改它只要改一处。
验收：没有端到端测试（纯函数的部分有单元测试：`lib/gestures.test.ts`、`lib/pager/usePageTrack.test.ts`、`lib/useSheetDrag.test.ts`；`lib/pager/pager.test.ts`、`useSheetDrag.test.ts` 还会扫一遍源码，翻页、缩放、拖面板的判定在别处被用到就失败）；改 `lib/pager` 后在电脑（点击、按键、滚轮、触控板）和触屏（拖动、捏合、双击、下滑关闭）上把阅读器和看图器都走一遍。
- **多选**：电脑上照旧悬停勾选圈、Ctrl / Shift 点击；触屏上长按一张进入多选，页头有「选择」（`SelectButton`，`useSelection.start(scope)` 进入还没选图的多选模式，`isSelecting` 判断）。

### 数字从哪来（P5）

- **界面上显示的数都由服务端算**：侧栏、首页（统计条、待处理、别册）、命令面板、图库标题读汇总接口 `useSummary()`（`GET /api/summary`，`LibrarySummary`），组件里不做加减。
  待处理数 `triage.total` = 等你确认的张数 `triage.images` + 成册待整理 `triage.books`（侧栏角标、首页「待处理」）；待识别 `triage.waiting` 另说（「另有 N 张等待识别」、命令面板「运行识别」旁边）；
  已认出比例 `recognition.ratio`、已看过 `tagging.seenRatio`、别册张数 `images.annex`。定义见 [core-architecture.md](core-architecture.md) 第 6.1 节。
- **图片的状态读三个事实**：`characterCount`、`tagged`、`queue`（`art` 未识别「插画 · 漫画」/ `shelved` 放下的 / `annex` 照片 · 文字等 / `book` 在整本处理的合集里 / `null`）。
  不要从类型、角色自己推「未识别」：网格悬停在 `queue` 是 art / shelved / book 时写「未识别」；看图器信息栏在 art / shelved 时写「未识别」，book 时写书名和页码。
  未识别页改类型时「这张离不离开列表」用共用的 `queueAfterKindChange`。
- **共用的规则在 `packages/shared`**（`rules.ts`、`search.ts`）：类型 / 分级 / 任务 / 合集类型的名称和说明、「能否不打码显示」`blurReason`（场合 browse / cautious / showcase：本子的封面和页 `bookBlurContext`，
  今日一枚、放映、书的底页 showcase）、「话 / 册」`volumeUnit`、无题的显示名 `collectionTitle`、剩余时间 `formatEta`（任务的 `etaSeconds`）、搜索 `matchesQuery` / `searchRank`（选择器都用它）。
  `Thumb`、`ImageGrid` 的模糊参数是 `rated`（分级可信吗）+ `blurContext`，没有 `forceBlur` 了。

### 页面区块（P5）

首页、角色总览、角色扉页、作品页、合集页由带稳定 id 的区块组成，登记在 `blocks/registry.ts`（id、标题、用到的公开查询），页面用 `<PageBlocks page="…" render={{ 'home.stats': () => … }} />`
按注册表的顺序渲染（不加包裹元素，章节编号照旧由 CSS 计数器生成）。新加一个章节：先在注册表里登记区块（`<页面>.<区块>`，id 发布后不改），再在页面的 `render` 里给它写渲染函数，
返回 null 就是这次不显示；区块拿数据只走公开的查询（`test/architecture/blocks.test.ts` 核对）。以后的个人布局（隐藏、换顺序）按 id 在 `PageBlocks` 里处理。

---

## 1. 首页 `/`（`features/home`）

目的：打开应用第一眼看到「最近收了什么、有什么待处理」。页头 kicker 是「扉页 · 中文日期」，副标题「晚上好 · 本周新收 312 张 · 上次扫描 2 小时前」（刚导入时改写成「刚导入 N 张，正在识别角色」）。

从上到下（T31）：
- **首次导入面板** `ImportPanel`：7 天内有文件夹首次导入时显示，扫描、缩略图、识别、查重四步分别判断。
- **统计条** `StatsStrip`：插画数（只数插画，旁边是 7 天柱状图，今天那根用朱色，下面写「另有 N 张在别册」）、角色数（识别中写「已看过 X%」，识别完写「已认出 X% 的插画」：分母是「插画 · 漫画」队列的范围，不含成册的页和漫画区）、作品数（「收得最多的是『…』」）、总体积；数字用 `RollingNumber`，都读 `useSummary()`。
- **今日一枚** `DailyPlate`（SEL-9）：按日期种子每天抽一张大图版，右侧竖排角色名和图注；开着模糊时只抽已识别的全年龄图；R 换一张；「放映今天的 20 张」。抽到之前按上次有没有图版（localStorage 里一个标记）先放同尺寸的占位，下面几块不被顶下去。
- **待处理** `TriageCards`：未识别（等你确认的张数，另写「另有 N 本待整理」，汇总接口的 `triage`）、重复、能对上 Danbooru 的自建角色，按实际情况自适应，清空的显示「已清空」而不是隐藏。
- **最近 30 天在收**：圆头像行（`AvatarTile`）；30 天内没有新图时换成「收得最多」（`CharacterCover` overlay）。
- **最新入库** `LatestImages`，**别册** `AnnexIndex`（五类别册各一格，最后一格是「动图 · 筛选」，见「动图」）。
- 有后台任务时顶部一条 `JobBanner`；空库（`stats.imageCount === 0`）显示首次使用引导 `Onboarding`。

## 2. 图库 `/gallery`（`features/gallery`）

目的：浏览全部插画，批量整理。

- **头部**（sticky）：kicker「第一册 · 插画」，标题「图库」，副标题「6,147 张插画 · 另有 2,806 张在别册 →」。下面是类型目次 `KindIndex`（和别册共用）：「全部 N」· 插画 · 别册各类（类型印 + 斜体数字）·（细线）筛选 · 动图（D5，见「动图」），默认只显示插画，选「全部」写进 `usePrefs.galleryKinds`（D2，偏好里不认识的类型会去掉），当前看的类型一直写在 URL 的 `?kind=` 里（P5）；分类第一次生效后有一条可关闭的提示。再下面一行工具条：
  - 左：`SearchInput`（搜文件名 / 标签，防抖 250ms，写入 `?q=`；拼音没上屏时不写，上屏马上写，`lib/useDebounced.ts`）
  - 中：筛选 chip——分级（全年龄 / 轻微 / 较敏感 / 限制级，可多选）、方向（竖 / 横 / 方）、动图（`?anim=1`，在当前类型里只看动图）、画面（腿·足 / 胸 / 泳装 / 兽耳 / 女仆·和服 / 多人，T34e）、只看收藏
  - 右：排序 `Menu`（最近添加 / 修改时间 / 文件名 / 体积 / 随机）、升降序、行高 `Slider`（120–400，存 `usePrefs.gridRowHeight`）
- **网格**：`ImageGrid`，`selectionScope="gallery"`，`useImagesInfinite(query)`。
- **多选操作栏**：有选中时，底部居中浮起一条墨色胶囊工具栏（`fixed bottom-6`，`animate-rise`）：「已选 N 张」· 归到角色…（弹出角色搜索）· 收藏 · 设分级 · 排除 · 移到回收站 · 取消选择（Esc）。全选当前已加载（Ctrl+A）。调用 `api.bulkImages`。
- 快捷键：Esc 取消选择，Ctrl+A 全选，E 排除选中，F 收藏选中，Delete 移到回收站（和按钮同一个动作，可撤销）。
- 收藏是乐观更新（`useMutate` 的 `optimistic` + `lib/optimisticImages.ts` 的 `patchImages`）：先改缓存里的那几张，失败了改回去；会让图离开列表的动作不做乐观。做完就清空选择的动作，请求一回来选择栏就能接着用，不等整轮刷新（`lib/actionLock.ts`）。
- 格子（`ImageGrid` 的 `Tile`、`CardGrid` 的 `Card`）是 `memo` 的，动作走 `useTileActions` 的固定引用；缩略图档位按实际像素选，留了余量（`lib/thumbTier.ts`：> 720 用 960，> 288 用 480）。有悬停的设备上滚动期间网格不吃指针。

### 看图器（`components/media/Lightbox.tsx`，归这个页面的实现者）

全局组件，已有最小版本，需要做完整：

- 全屏深色 scrim，图片居中 `object-contain`；先显示缩略图（垫一层网格里现成的 480，再叠 `imageUrl.thumb(id, 960)`）再换原图，避免白屏。
- 右侧可折叠信息面板（320px，按 `I` 切换）：文件名、尺寸、体积、格式、入库时间、来源（pixiv 链接等）、分级（可改）、类型（六枚类型印，动图另起一行写依据，见「动图」）、角色（chip 列表，可移除，可添加——带搜索的弹出框，调用 `api.updateImage`）、tagger 建议（`characterSuggestions`，一键采纳）、标签（按 category 分组，score 用细进度条表示）、操作：收藏（F）、在资源管理器中显示、排除（E）、移到回收站。
- 顶部：`index / total`、关闭。左右方向键切换（空格 / PageDown 下一张，Shift+空格 / PageUp 上一张，Home 第一张，End 最后一张——整个列表载入完才有；用 Tab 把焦点停在按钮上时这几个键归按钮，`lightbox/keys.ts`），Delete 移到回收站，滚轮 / 双击放大（简单的 transform scale + 拖动即可）。
- 触屏（A1）：左右滑切换、下滑关闭、捏合 / 双击缩放、放大后拖动平移、单击切换界面（翻页和缩放是 `lib/pager`，和阅读器同一份）；窄屏（< 840）信息面板是贴底的 `InfoSheet`（平时只露出操作那一排，上拉展开），不显示胶片条。
- 敏感图片默认模糊，中间一个「显示」按钮（只对当前这张生效）。
- 原图和详情按「停没停稳」加载：换图后 200 ms 没再换才算停稳，停稳了当前张和前进方向的那一张才挂原图（超过 2000 万像素的只在当前位挂），挂上就留着；按住方向键快翻时路过的图只有缩略图（`lightbox/cache.ts` 的 `wantsFull`、`preloadSettled`）。

## 3. 角色 `/characters`（`features/characters/CharactersPage.tsx`）★ 核心页面

信息结构对齐参考图（Illustash 的角色页）：**Top / 最近在收（或「更多常看的」）/ 作品** 三段。组件都在 `features/characters/overview/`。

- **头部**（`PageHeader sticky`）：kicker「第二册 · 人物」，标题「角色」，副标题「88 位角色 · 23 部作品」（`stats.characterCount` / `workCount`，都只数有插画的）。右侧 `CustomMatchPill`「N 个自建角色能对上 Danbooru」（点了只看自建）。下面两行：
  - `SearchBar`：大号圆角搜索框（写入 `?q=`，Ctrl/⌘+F 聚焦），右侧 `Segmented`「书架 / 列表」（`usePrefs.charactersView`，V 切换）。
  - `WorkChips`：「总览」（选中时墨色）、「最近在收 N」（30 天内有新图的角色数）、按张数排的前 16 部作品（`ChipAvatar` + 张数），行尾「全部作品 N ⌄」弹出带搜索的全部作品；选中写入 `?work=`，`[` `]` 在相邻作用域间切换。
  - 吸顶后收起 kicker、双线、副标题，标题缩到 20px，1440×900 下总高不超过 150px。
- **总览**（没选作品、没搜索、书架视图），从上到下三段，编号由 CSS 计数器自动生成，某段不显示时后面的前移：
  1. **01 你最常看的** — `TopBento`，`useTopCharacters({ limit: 9 })`。「一大多小」Bento：第 1 名占左侧 2×2，2–5 名占右侧 2×2（行高 204px），6–9 名在底行四等分（260px）；不足 9 位时按实际数量重新铺满，不留空洞；窄屏退成两列。卡片是 `CharacterCover`（overlay，`showNew={false}`），不显示排名数字和 +N。
  2. **02 最近 30 天在收** — `OverviewRecent` → `RecentStrip`：`useTopCharacters({ workId: 'recent', limit: 24 })` 里 `recentCount > 0` 的角色，圆头像「卡纸框」+ 名字 / 细线 / 作品名，右下角 +recentCount；hint「N 位角色有新图」，「全部 →」切到「最近在收」作用域。**30 天内没有新图时不隐藏**，同一位置换成「**更多常看的**」：`useTopCharacters({ limit: 34 })` 去掉前 9 位（Top 里已经有了），hint「按张数」，不显示 +N、没有「全部」、不写名次。有了新图会自动换回来。
  3. **03 作品** — `WorksShelf`：只列有插画的作品。3 张以上的画成 `WorkFanCard` 扇形卡（`CoverFan`，作品的 `covers` 三张；盒子取列宽的 96%、上限 400px），下面是作品名、一道细线、「N 位 · N 张 · +N」（+N 是 30 天内张数，`text-ok`）；点卡片切到这部作品。网格 <1024 两列、1024–1279 三列、**≥1280 一律四列**；每批渲染 24 张，滚到底再加。一两张的长尾作品收成 chip 云「还有 N 部作品只有一两张」。末尾「共 N 部作品」和「按角色浏览全部 N 位 →」（切到列表视图）。标题右侧「新建角色 N」。
- **选中作品 / 最近在收 / 搜索 / 只看自建 / 列表视图**：上面仍是 `TopBento`（hint「作品名 · 按收藏张数」+「作品页 ↗」；选中作品的角色少于 5 位、或总览的列表视图时不显示），下面是 `FlatCharacters`：
  - 书架 = `ShelfGrid`，`CharacterCover variant="plate"`：名字写在图版下方，+N 用 ink 徽章；列表 = `CharacterRows`（小封面、名字 + 别名、作品、张数、最近添加、Danbooru 标签 / 「自建」）。
  - 标题行是 `SectionBar`，吸在页头下面（用 `--page-head-h` 定位），带排序 `Menu`：按张数 / 最近添加 / 名字 / 新图数。无限滚动。
  - 列表末尾：「另有 N 位角色只出现在漫画、截图等里 · 显示」（`?other=1`，`includeOther`）。
  - 空搜索结果：`EmptyState`「没有找到『xxx』」+「新建自建角色」（N 键，Dialog：名字、所属作品、别名、Danbooru 标签）。
- 切作用域时内容整块淡入（`EASE_OUT`）；回到某个作用域时按「作用域 + 视图」恢复滚动位置（`sessionStorage`，读写包 try/catch）。
- 识别进行中：作品网格、Top、最近在收这类排名列表最多一分钟重拉一次，免得鼠标下的卡片不停换位（`lib/events.ts`）。

## 4. 角色扉页 `/characters/:id`（`features/characters/CharacterDetail.tsx`）

- 进入时调用 `api.markCharacterSeen(id)`（清掉 +N）。页头是面包屑（角色 › 作品 › 名字），右侧全局操作。
- **扉页**（`CharacterHero`，SEL-8）：左侧 plate 图版（封面长成扉页的落点），旁边竖排大名（`tategaki display-title`，`animate-brush` 像一笔写下来）和读音；右侧大号张数（`numeral`）+「另有 N 张漫画等」+「放映」，下面一张细线表：作品、最近添加、最常一起出现、上次查看后（「新」白文印 + 新增 N 张）、Danbooru 标签（可复制）、别名。右上角：置顶、编辑、更多（合并、排除这个角色、恢复自动封面）。
- **01 常一起出现**（`RelatedCharacters`）：`AvatarTile` 头像行，图注「同框 N 张」，有新图的带 +N 徽章。
- **02 收录于**（`CollectionsStrip`）：这个角色出现的本子 / 画集（门槛见 TASKS「数据口径 → 角色出现在合集」），没有时整章不渲染。
- **全部插画**：`ImageGrid`（`characterId` 筛选），工具条：插画 / 全部、排序、分级、画面筛选；多选后可「从该角色移除」「设为封面」（选中 1 张时）等。

## 5. 作品 `/works/:id`（`features/works/components/WorkDetail.tsx`）

- **Hero**（`WorkHero`）：作品色的浅底卡片，左边作品印、Danbooru copyright 标签、作品名、别名，统计「N 位角色 · N 张插画（另有 N 张漫画等）· +N 最近 30 天」；右边是作品的 `CoverFan` 扇形封面。
- **01 角色**（`WorkCharacters`）：最常看的 4 位用 `CharacterCover`（overlay），其余角色是 `AvatarTile` 头像网格（默认两整行，可展开，+N 用 ink 徽章）。
- 「收录于」和「全部插画」（`ImageGrid`，`workId` 筛选）。

## 6. 未识别 `/unrecognized`（`features/unrecognized`）

目的：**快速**给没识别出角色的图归类。这是整理效率最关键的页面，要能全程键盘操作。

- 头部：标题「未识别」，副标题「702 张待确认 · 其中 N 张 tagger 有建议」。右侧三个按钮一组，同样的描边样式，各带一句 tooltip：「Pixiv 补角色」（分体按钮，箭头里是重新获取 Pixiv 标签，运行中显示「Pixiv 12/80」）、「重认没认出的」（`api.retagUnrecognized`，有可重认的才显示）、「识别新图」（`api.startJob('tag')`，运行中显示进度）。
- **布局：左右分栏**。左边是队列（窄的缩略图竖列表，当前项高亮，显示最高建议的分数）；右边是当前图片的大预览 + 决策面板：
  - 建议列表：每条是一行大按钮——角色名、作品、置信度条（朱色进度条 + 百分比），编号 1/2/3，按数字键直接采纳（`api.acceptSuggestion`）。两条以上时每行右端有勾选框（Shift+数字 也能勾），勾了之后出现「采纳勾选的 N 位」（↵），一次归入这几位，一条撤销（issue #5）。
  - 「搜索其他角色」输入框（按 `/` 聚焦），下拉结果回车归入（`api.bulkImages assign`）。
  - 次要操作：跳过（→ 或 J）、排除（E）、上一张（← 或 K）。
- 采纳后自动前进到下一张，列表里那项用动画移出。
- 支持在左侧队列多选后批量归到同一个角色。
- 清空时：`EmptyState` glyph「清」「全部识别完了」。

## 7. 重复 `/duplicates`（`features/duplicates`）

- 头部：标题「重复」，副标题「36 组 · 可释放 1.2 GB」（除推荐保留外其余图片体积之和）。`Segmented`：待处理 / 已处理。右侧「重新查找」（`startJob('dedupe')`）。已处理的列表（真实库 8 MB 多）切到那个视图才取，和待处理一样分批显示。
- 每组一张卡：顶部一行「文件相同」「画面相同」或「疑似缩放 / 压缩副本」Badge（旧候选显示「疑似重复」，不再显示哈希百分比） + 组内张数；下面横排该组全部图片（等高，按比例），每张图下方是对比信息：尺寸、体积、格式、文件夹路径（截断）、入库时间；**最好的值用朱色高亮**（分辨率最高、体积最大）。推荐保留的那张有「建议保留」角标并默认勾选。点击图片切换保留 / 删除（删除的变灰 + 删除线）。
- 卡片底部操作：「保留选中，其余移到回收站」（主按钮）、「不是重复」（ghost）。
- 键盘：J/K 在组间移动，Enter 按推荐处理当前组。
- 一键「全部按推荐处理」（二次确认 Dialog，说明会移到回收站、可撤销）。

## 8. 已排除 `/excluded`（`features/excluded`）

- 头部：标题「已排除」，副标题「176 张 · 12 条规则」。右侧「添加规则」按钮（Dialog：类型 Segmented 标签 / 文件夹 / 角色，输入目标）。
- 规则列表：每条一行卡片——类型图标（Tag / Folder / User / Image）、label、创建时间、影响张数、4 张预览缩略图叠放（稍微错开旋转，像一叠照片）、「恢复」按钮（`api.deleteExclusion`，带撤销）。按类型分组：规则（标签 / 文件夹 / 角色）在上，单张图片在下（单张的可以用小网格展示 + 多选恢复）。
- 解释文案：「排除的图片不会出现在图库和统计里，文件本身不会被删除。」

## 9. 设置 `/settings`（`features/settings`）

左侧小目录（sticky）+ 右侧分组卡片，分组：

每节在 `sections.ts` 声明需要的能力，这台设备没有的整节不显示、编号往前补（手机访问 devices、AI 助手 assistant、后台任务 jobs，外观和关于不要，其余 settings）。

1. **图库文件夹**：列表（路径、张数、上次扫描、启用 `Switch`、移除），「添加文件夹」（输入绝对路径的 Dialog），「立即扫描」按钮。
2. **识别**：模型（只读文本 + 说明）、运行设备（`Segmented` CPU / GPU(DirectML)）、角色阈值 / 通用标签阈值 / 自动采纳阈值（`Slider` + 数值）、批大小。「对全部未识别图片运行识别」。
3. **Danbooru**：启用联网同步 `Switch`、用户名、API Key（password 输入，只写不读，显示「已设置」）、上次同步时间、「立即同步」。
4. **查重**：候选搜索范围 `Slider`（0–16，范围越大，参与原图核对的候选越多）、「重新查找」。
5. **外观**：主题（跟随系统 / 浅色 / 深色，三张小预览卡片可选；图库设置，存在服务端）、默认模糊敏感图片、网格密度（这两项和底色、封面裁剪一样是本机偏好，只存在这台设备上，P5）。
6. **后台任务**：最近任务列表（`useJobs` + `useLiveJobs`）：类型、状态 Badge、进度条、开始时间、取消按钮。
7. **手机访问**（`features/access/PhoneAccessSection`，[mobile.md](mobile.md) 第 2 节）：开关「让手机连接这台电脑」（默认关）；打开后是状态（监听的端口、局域网地址，`error` 红底醒目写出，Windows 防火墙要允许「专用网络」的提醒）、
   电脑名称、端口、「用二维码添加」（`uqr` 编码后画成 SVG，包一层 `data-theme="light"`，深色主题下也是浅底深码）；下面「等你批准的请求」（大号 3 + 3 校验码、剩余时间、批准 / 拒绝，权限默认折叠）和「已连接的设备」（编辑名称和权限、移除先确认）。
   数据是查询 `access.status`（`useAccessStatus`，局域网入口上 403 时为 null），SSE 的 `access` 事件让它重新取。这些命令不可撤销、不占撤销栈（`useMutate(…, { undo: false })`）。
8. **插件**（`PluginsSection`，[plugins.md](plugins.md) 9.7）：只放「在侧栏显示『插件』」开关和「管理插件」链接；插件页 `/plugins` 单独一页（`features/plugins/`），装插件和授权单也在那里（12.3）。
9. **关于**：版本、数据目录、快捷键入口。

设置修改即时保存（`api.updateSettings`，toast「已保存」），滑块松手时才保存。

## 10. 全局浮层（`components/overlays`）

### 命令面板 ⌘K（`CommandPalette.tsx`）

- 用 `cmdk`。宽 600px，顶部 18vh，大输入框（「跳到角色、作品、标签…」），结果分组：角色（`ChipAvatar` 封面 + 名字 + 作品 + 张数）、作品、标签、命令（前往各页面、切换模糊、切换主题、运行识别、查找重复）。
- `useSearch(q)`，输入为空时显示「最近访问的角色」（localStorage 记录最近 8 个）和常用命令。
- 选中角色 → 导航 `/characters/:id`；作品 → `/works/:id`；标签 → `/gallery?tags=tag`（按中文名、别名也能搜到）。
- 底部一行快捷键提示：↑↓ 选择 · ↵ 打开 · Esc 关闭。

### 批准提示（`features/access/AccessPrompts.tsx`）

手机发来连接请求（SSE `access` 的 `requested`）时，本机入口的任何页面（AppShell 和首次使用引导）右上角、页头全局操作下面弹出一叠卡片，一条请求一张，不会自动消失：
「Pixel 7 请求连接这台电脑」、校验码、剩余时间，「批准」（默认权限）「拒绝」「设置…」（跳到设置 →「手机访问」并展开这条的权限）。
不用 sonner：toast 是操作结果（几秒烧完、底部正中、最多叠 3 条），这里是要做决定的请求。数据只认 `GET /api/access` 的 `requests`：过期、在设置页或别的标签页处理掉后自动收起；
设置页里「等你批准的请求」那一段在屏幕上时不弹（那里已经列着，浮着的还会盖住开关）。

### 连接到电脑（`features/access/PairingPage.tsx`，局域网入口）

手机浏览器打开局域网入口、还没有凭证时：任何请求收到 401 `unauthorized` / `device_revoked`（`lib/api.ts` 的 `request()` 记进 `lib/deviceAuth.ts`；SSE 被关掉时探一次 `/api/health`），
`main.tsx` 整页换成它（懒加载）。设备名称从 UA 猜，照 `apps/server/src/access/pairing.ts` 的协议走（`features/access/pairing.ts`），校验码大号显示，批准后服务端 Set-Cookie，页面重新加载。
sha256 有 `crypto.subtle` 就用，没有时用 `lib/sha256.ts` 的纯 JS 实现（非安全上下文也能配对）。本机入口没有这两种 401，不会出现这个页面。

### 连不上电脑（`features/access/ConnectionBanner.tsx`，局域网入口）

连接状态在 `lib/connection.ts`（docs/mobile.md 3.6）：SSE 出错、请求网络错误或 10 秒没回应、图片加载失败时探一次 `/api/health`，探不通就是 offline。
offline 时顶部正中一枚墨色胶囊「连不上电脑，可能电脑关机了或者不在同一个网络」+「重试」，不会自己消失，连上了自己收起（`main.tsx` 挂在 `Root` 旁边）。
只在局域网入口的浏览器里显示：安卓 App 里交给 `window.EmakiApp.connectionLost()`（App 换到原生页面），本机入口不显示。
重新连上后所有查询重新取；图片要用 `Thumb`（或 `useImageRetry`）才会在重新连上后重新加载失败过的那几张。

### 帮助面板（`HelpDialog.tsx`）

两列快捷键表（全局 / 看图器 / 未识别 / 重复），用 `Kbd`；下方一句「Emaki 是本地应用，图片不会上传到任何地方」。

---

## 实现备注与已知待办

### Tailwind v4 的坑（已踩过）

- `scale-*` / `translate-*` / `rotate-*` 设置的是**独立的** CSS 属性 `scale` / `translate` / `rotate`，不是 `transform`。写过渡要用 `transition-[scale,...]`；写 `transition-[transform]` 不会有动画。
- `cn()` 只拼接、不做 tailwind-merge。给组件传覆盖类（比如给 `Skeleton` 传 `rounded-full`）时，谁生效取决于 CSS 生成顺序。需要覆盖时用 `!` 后缀（`rounded-full!`），或给组件加显式 prop。
- 颜色 token 是 `@theme inline`，工具类直接引用 `var(--c-*)`，所以任何子树写 `data-theme="light|dark"` 都能局部换肤（设置页的主题预览就是这样做的）。

### 需要后端配合的改进（T21 已逐条处置）

| 页面 | 现状 | 建议 | 处置（T21） |
| --- | --- | --- | --- |
| 角色 / 首页 | 「能对上 Danbooru」只有一个数字，不知道是哪几个角色 | `Character` 加 `matchableDanbooruTag: string \| null`，或 `GET /api/characters?matchable=true` | 暂不做：点击仍跳 `/characters?source=custom` |
| 角色 | 「最近在收」的角色数要多发一个请求 | `LibraryStats` 加 `recentCharacterCount` | 暂不做（本地请求很便宜） |
| 未识别 | 「其中 N 张有建议」只能从已加载的数据里数 | `ListUnrecognizedResponse` 加 `suggestedCount` | **已做**：副标题读 `suggestedCount` |
| 未识别 | 需要新建角色的建议不能批量采纳 | 批量 accept 接口 | 暂不做（前端逐张调用） |
| 重复 | 「全部按推荐处理」是逐组调用，撤销也是逐个 | `POST /api/duplicates/resolve-all`，返回单个 undoToken | 暂不做：真实数据的 resolve 本来就不可撤销，文案已改 |
| 重复 | 已处理的组不知道当时保留了哪张 | `DuplicateGroup` 加 `keptIds`、`resolvedAt` | 暂不做 |
| 已排除 | 预览图只有 id，每张都要单独请求详情拿分级和主色 | `Exclusion.previewImages: { id, rating, dominantColor }[]` | 暂不做；T22 若发现请求过多再加 |
| 设置 | 版本号、数据目录写死在前端 | `GET /api/about` | **已做**：用 `/api/health` 的 `version` / `dataDir`（`useHealth`） |
| 设置 | 添加文件夹只能手输路径 | 后端校验路径存在；可选的原生文件夹选择接口 | **已做**：`POST /api/system/pick-folder`，「浏览…」按钮 |
| 设置 | 选 GPU 时不知道 DirectML 是否可用 | 设置里带上 `tagger.availableDevices` | 暂不做：DirectML 不可用时自动回退 CPU，任务消息里说明 |
| 首页 / 设置 | `startJob` 返回 `Job` 而不是 `MutationResult`，页面里各自包了一层 | 在 `lib/queries.ts` 加统一的 `useStartJob` | **已做** |

### 纯前端的小待办

- 「设为封面」之后可以拖动选择焦点（`coverFocus`）。
- 「最近访问 / 最近使用」的角色存的是 localStorage 快照，角色被合并或删除后不会自动清掉。
- 网格缩略图很多时会占满浏览器对同一域名的 6 个 HTTP/1.1 连接，看图器的原图要排队（原图已经是 `fetchpriority="high"`；还不够的话真实后端可以考虑 HTTP/2）。

