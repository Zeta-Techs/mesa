# 约定：主题与设计系统

> 适用范围：一切 UI 改动——主题令牌、字体、线条、控件密度、页面框架、布局结构、预览组件、步进器。从 AGENTS.md「主题与设计系统」节迁入（原文照录，未做语义改动）。

## 主题令牌

- **全局内容卡统一底色（2026-09-11）**：工作台、项目、连接、技能、MCP、定时任务、用量和设置的内容卡/分组/展开详情，以及科研验收/复现/知识条目，一律用 `.ccode-well`；不再各取 `strip`、`inset` 或半透明 `raised`。公式集中在 `App.css`：`color-mix(in srgb, var(--ccode-surface-base, var(--color-canvas)) 65%, var(--color-raised))`，深浅及自定义主题同一口径、不透明混色，嵌套不叠白。
  `PageFrame` 用 `data-surface` 声明普通 `canvas` / 项目 `workspace`（基色 `rail2`）；独立 canvas 抽屉/覆盖层显式重置，不继承背后项目色。浮层外壳仍是 `raised`，其内部内容卡回到普通画布配方。`.ccode-well` 位于 CSS `components` 层，hover/选中工具类优先，不加 `!important`。
  **不统一的对象**：主次按钮、输入框/搜索框、状态与选中标记、工具栏/页签、弹层外壳、骨架/进度条、代码与 diff、PDF/文档页和 xterm；原本透明的密集行不为了统一而铺卡。未安装连接组仍可无底降权。只统一底色，不重排布局、不改状态/行为。新增内容卡必须复用此规则；跨页覆盖与编译后层级由 `tests/content-surfaces.test.ts`、主题对比度由 `tests/theme-contrast.test.ts` 守住。

- 全站主题令牌集中在 `src/App.css` 的 `@theme` + `[data-theme]` 变体（**七套深色 + 七套对应浅色**，v3.44 起：
  沉浸黑/陶土/Ayu琥珀(2026-10-22～10-26 首装默认)/Catppuccin/极简灰蓝(首装默认，2026-10-26 起)/Dracula/灰蓝正红，各配一套同性格浅色；浅色方向翻转——rail 比 canvas
  略暗、面板向白浮起、hairline/field 为深灰线、cta 加深保白底对比，状态语义色共享深色值；行 hover 统一走
  `--color-hover` 令牌（深色 5% 白 / 浅色 5% 黑，`hover:bg-hover`，禁再写死 `hover:bg-white/*`），选中行 bg-white/10
  与缩进线 border-white/5 仍在浅色下由 App.css 按类名翻转），运行时切 `document.documentElement.dataset.theme`，
  **改主题只动这一个文件**，组件里禁散落 hex。主题清单单一出处 `src/themes.ts`（settings.rs KNOWN_THEMES 与
  TerminalPage XTERM_BG_FG 需同步）。设置页主题色卡预览色从 `App.css` 源文本抽（`src/theme-swatch.ts`），
  **禁止**临时改 `document.documentElement.dataset.theme` 再 `getComputedStyle` 读十四套——会逼整页回流，初次进设置卡一下。**切主题同时同步原生窗口外观**（`applyTheme` 调 `setTheme(light/dark)`，
  浅色判定走 themes.ts 的 `light` 标记；**2026-12-11 帧同步**：切换时先挂 `data-theme-switching` 暂停全站 `transition-duration` 并同步改写 `data-theme` 与 `.ccode-app-shell[data-chrome]`，且在 `updateSettings` 中乐观先刷 DOM、等 WebKit 绘完新主题首帧后再按极性变化下发 `setTheme` / Mica，彻底消除「侧栏先变、画布后变」）——Windows 原生 `<select>` 下拉、checkbox/radio、日期/数字输入等控件必须跟随主题的 `color-scheme` 渲染；Windows 浅色主题覆盖为 `light`，
  深色主题保留 `dark`，不得让 Windows 浅色控件落到深色系统样式。**PDF 页宿主是例外**：`[data-page-num]` 锁定
  `color-scheme: only light`（pdf.js 不透明 canvas 在 WebView2 深色文档里会合成白屏，见 conventions/terminal.md v3.154），
  不得把全局 dark color-scheme 套到 PDF canvas 上。macOS 原生窗口仍按 NSWindow appearance 渲染，
  只改 CSS 变量时深色主题下弹出系统浅色列表；capabilities 需保留 `core:window:allow-set-theme`。
  沉浸黑 CTA 粉 `#faa8d4`（cta-text 近黑）；`--color-raised`（浮起面板/pill 底）、
  `--color-chat-bubble`（用户消息气泡，2026-10-22 起专用令牌；旧名 `--color-bubble` 已死）、`--color-nav-accent`（侧栏选中左条+选中图标，十四套一律取各自 CTA 色——
  沉浸黑原靛蓝 2026-10-22 并入同口径，粉 + 靛蓝 + 琥珀三色打架）。
  **首装默认 = 极简灰蓝深色 + 不跟随系统深浅**（2026-10-26 用户拍板，取代 2026-10-22 的琥珀 + 跟随；`themes.ts DEFAULT_THEME_ID` ↔
  `settings.rs DEFAULT_THEME / DEFAULT_THEME_FOLLOW_SYSTEM`，前端兜底与后端默认同步改）：不跟随才保证新用户首屏是深色，启动按存的主题
  强制深色窗口外观（lib.rs）；用户自己打开跟随后照旧交还系统。存过值的老设置不受影响。
  **2026-12-04 方案 C「旗舰融合」质感升级**：外壳磨砂基数 `--ccode-shell-base` 上调至深色 `84%` / 浅色 `86%`（原 `28%` / `60%`），压住鲜艳壁纸透色发脏、保留克制通透感（用户仍可在外观里调低透明度）；取消外框 5px 缝隙与 `.ccode-app-main` 外圆角，侧栏与主画布以 1px `hairline` 贴边直切窗口四角。
  **2026-12-04 七套深浅主题旗舰画布、浮层卡片与聊天层四层化**：① 全部 7 套深色画布彻底去泥棕去发灰、归纯净无杂色基底，覆盖两派顶级手感——`midnight` 走 AGY 极深纯墨黑（`#0e0f12`）、`terracotta` 走 Claude 原味零泥棕纯炭黑（`#191918`）、`ayu` 走纯净黑曜石（`#141413` 衬琥珀金）、`neutral`（默认）走建筑感纯石墨黑（`#16171a`、`cta: #5b93d1` 5.6:1）、`mocha`（`#18181d`）/ `dracula`（`#14151c`）/ `shadcn`（`#111319`）同归深邃纯净高对比基底；同时同步收紧 7 套深色浮起色阶（`rail2 / strip / inset / raised / hairline / field`），消除浮层发灰蓝紫偏色并保持 `.ccode-well` 对比与梯阶不塌；浅色 7 套主画布提亮至干净画廊纸面且全部强调色/主按钮过 4.5:1 AA（同步 `XTERM_BG_FG` 与 `tests/theme-contrast.test.ts` 全主题 CTA/胶囊门禁）；② `.ccode-composer-popover` 与 `.ccode-settings-modal` 同步校准为 `88% raised + 12% canvas` 深邃底色与相对 `raised` 仅轻提 `8%`/`9%` 的克制柔边 + 深影（告别在 `--color-composer-edge` 上二次叠白形成的亮灰粗框），并统一 `ChatQuotaRing` / `ContextRing` 改用 `.ccode-composer-popover`；③ 聊天层四层对照 Claude 桌面版（`#191919→#303030`）与 AGY 校准——深色 `--color-chat-canvas` 与画布/终端同像素、气泡 `7.5%`、输入框抬至 `14.5%` 靠明显温润的底色差浮起，而边框反收到仅比输入框亮 `5.5%`（彻底去掉粉笔白硬框）；浅色聊天画布进一步混白至清透纸白（`35% canvas + 65% white`、`#f9fafc–#fbfaf7`），配纯白 `#ffffff` 输入框与 `11%` 细腻柔边；聊天顶栏底线弱化为 `border-hairline/40`，减少空白画布割裂感。
  **2026-12-08 代码块三层表面校准（用户拍板方案 A）**：Markdown 围栏代码块（`.md-body pre` / `.md-body .md-code` / `.md-body .md-code-bar`）不再直接复用 `--color-inset` 与 `--color-hairline`（深色压深后 `inset` 亮过用户气泡且蓝紫偏色明显，浅色聊天里 `inset` 与近白 `--color-chat-canvas` 几乎重合），改为基于所在底面 `--md-code-base`（普通文档取 `--ccode-surface-base` / `--color-canvas`，聊天 `.md-body.md-chat` 取 `--color-chat-canvas`）与 `--color-l1` 在 OKLab 自动混出三层：深色正文底 `4%`、顶栏 `6.5%`、柔边 `10%`（严格沉在用户气泡 `7.5%` 下方），浅色正文底 `3.5%`、顶栏 `5.5%`、柔边 `10%`，十四套预设与自定义主题全自动顺色（`tests/theme-contrast.test.ts` 锁层级、无溢彩与高亮对比度）。
  **2026-12-10 长对话左缘「圆点 + 页胶囊」刻度轨、问答书签与右侧临时「对照」页签（用户定稿，取代同日的短线 + ⋮，并于同日拍板方案 A）**：一轮一颗 5px 圆点、11px 行距（净空 6px）；**颜色管位置与书签、纯 GPU 缩放管悬停波纹**——当前阅读 `bg-l1/85` 配极微弱软光（不加厚外圈）、已标记 `bg-cta` 带极轻微晕，两者重合时保持 5px 原尺寸不外扩靶心环、将强调色向主白柔和提亮并配轻柔光（`active-marked`）；普通点 `bg-l4/80`、胶囊 `bg-l4/75`（轨道激活/悬停时底衬常亮直到预览卡关闭）；正文已标记消息平时整排操作条保持隐藏（不再留孤零零缩进的蓝书签），悬停时统一左对齐浮出。悬停某格时采用 GPU `scale`（圆点 `1.48×`、相邻 ±1 颗连带 `1.18×` 轻磁吸波纹；胶囊 `1.35×1.18` 舒展），减弱动态时自动降级。从最新一轮往回每 15 轮切一页（最早不足 5 轮的零头并入相邻页；窗口矮于 360px 时 8 轮一页），只展开当前阅读所在页，其余每页一根 3×10px 竖胶囊（行高 16px，胶囊间、胶囊到圆点与圆点间净空一致均为 6px），每侧最多 4 根、更远的页并进最外一根；白点在页内逐颗走，读出这一页才整页翻。页外已标记轮次独立亮在对应侧胶囊内侧，一点直达；点/拖到胶囊落在那页离当前最近的一轮，悬停胶囊出该页按自然日归组清单卡。视觉底衬位于 `x=7..32px`，每格按钮经 `::before` 把隐形响应热区无缝贴齐到左边缘 `x=0`；斜向移入浮卡时以安全三角锥防串台，支持按住轨道上下拖着扫读、松手平滑滚动直达且给目标气泡停留约 2s 的柔和边缘微光提示。**右侧临时「对照」页签（`ChatComparePane`）**：接入统一右栏按需页签（不持久化占栏），可在消息底栏、左侧圆点单卡、折叠清单卡或右栏 `+ → 对照` 将 1 轮或多轮问答（及一键全部已标记轮次）临时放进右侧并排查看（完整渲染 Markdown/代码/表格/公式，支持自由划词复制、单轮/全部复制、填入主输入框与定位原处）。
  **默认主题「琥珀」= Mesa 自己的「暖炭」配色（2026-10-24 重配，取代照搬的 Ayu 值；对照稿 `docs/archive/mockups/design-default-theme-mockup.html`）**：
  ①底、字、强调**同一暖色相**（OKLCH H≈75–80，深色底 C≈0.008、浅色底 C≈0.012），禁再出现冷底配暖字或暖纸配冷字；
  ②`--color-cta` **逐字等于** `--color-mesa-amber`（深 `#f5b83d` / 浅 `#e39a1c`），不再有两种琥珀；
  ③深色底阶梯与沉浸黑同次序 rail < canvas < rail2 < strip < inset < raised；文字四档对画布约 14 / 10 / 5.6 / 3.3:1（浅色 13.6 / 9.6 / 4.2 / 2.3，
  mac/Windows 中间档照常覆写），正文本身落在聊天长读区间，不再需要 `--color-chat-text` 覆写；开关轨道随主题取暖灰（`--color-switch-off` 块内覆写）。
  改这两块时用同一组色相重算整套，别单改一个令牌。
  **聊天回答的字（2026-10-22，用户：有的主题在聊天层不适合长时间聊）**：`.md-chat` 正文走 `--color-chat-text`（默认 l2），
  加粗与 h1–h4 走 `--color-chat-strong`（默认 l1 与 l2 在 OKLab 六四混，不跳满格 l1）；正文偏离 8.5–11.5:1 或带明显色偏的主题
  在自己块里覆写（2026-10-24 起十四套都不需要了——极简灰蓝、暮紫、暮紫·浅改为直接调 l1/l2 与彩度，正文本身就在长读区间；令牌机制保留给以后的主题），范围钉 `tests/theme-contrast.test.ts`。只管聊天回答，其余页面层级不动。
  （**本段正文/加粗的默认值已被下一段 2026-10-25/26 口径整体取代**——令牌与「只管聊天回答」的范围仍有效。）
  **2026-10-25 改（用户 A/B/C 对照选 C）**：聊天区（`.ccode-chat-scroll` / `.ccode-chat-composer` / `.md-chat` / `.ccode-chat-user` / `.ccode-chat-body`）改灰度抗锯齿细字，正文 l1 八成五（同日用户先嫌满格 l1「太亮」、五五混与七成都嫌「暗」，落在八成五；对画布 11–15.5:1；**2026-10-28 用户「正文有点暗」→ 九成三 →「可以再亮一点」→ 满格 l1**，与 Windows 同口径、加粗只靠字重，`tests/theme-contrast.test.ts` 钉住）、加粗满格 l1；Windows 不认 font-smoothing，但 Mica 下本就只有灰度字，**2026-10-26 用户对照 Claude 客户端嫌发暗**：`[data-platform="windows"]` 正文与加粗都走满格 l1（对画布 11.9–15:1，加粗只靠字重；原「l2 正文 + 六成 l1 加粗」作废）。全站其余地方仍是 `auto`（「字发白发飘」的取舍不变）。
  **深色主题终端底 = 画布底**（XTERM_BG_FG 深色行 = editor-bg = canvas，`tests/theme-tokens.test.ts` 钉住）：聊天层与终端切换不跳色；
  浅色终端仍是近白卡（灰画布上 Light+ 绿 / 黄对比掉到 2.2，不跟画布）。
- **底色与文字同一色调（2026-10-24，十四套）**：一套主题的底色和文字四档取同一色相（OKLCH 色相差不超过约 30°），禁冷底配暖字或暖纸配冷字；
  沉浸黑因此从残留的冷蓝底改为近无彩的暖中性石墨（C≈0.005，比琥珀更中性，两者靠强调色区分），哥特文字改成带同色调的冷白（底色同日也去紫，见下一句）。
  照搬第三方配色的主题以强调色为辨识度，文字层级按本节对比度目标调、不追官方字色；底色彩度过高时同样降（暮紫 2026-10-24 用户「太紫了」：
  深色底彩度降到约四分之一（OKLCH C≈0.008，用户追加「底色再去一些紫」）、文字降到四成，浅色底约五成半、文字五成，色相与亮度不动，只留 Mauve 强调色是紫的）。哥特同日同理（用户「底色太紫」）：底色彩度降到约三分之一（C≈0.008），只留 Dracula 粉强调。
  **深色画布亮度同一档**：画布 OKLCH L 约 0.19–0.23；陶土原 L 0.30 整体发灰发亮（用户 2026-10-24），已按其余深色的阶梯步距重排并压到 0.21。
  **2026-12-11 深色主题纯中性去蓝 + 左浅右深校准（用户对照 AGY / Claude / Codex 拍板方案 B 与方向 1）**：消除此前深色主题画布/浮层/白字整体发冷发蓝的问题，并将七套深色主题统一改为「**左侧栏略浅、主聊天画布更深**」（`canvas < rail2 < strip < inset < raised` 且 `canvas < rail2 < rail < raised < rail-sel`），视觉重心自然沉向右侧主内容区。首装默认「极简灰蓝」（`neutral`）与「沉浸黑」（`midnight`）全套底色、边线与四级文字严格归零偏色（`R=G=B`：`neutral` 主画布 `#181818` 对齐 Codex/Claude 柔和耐看档、侧栏 `#1c1c1c` 兼顾 macOS 聚焦毛玻璃提亮而不发灰，仅留钢蓝强调；`midnight` 主画布 `#101010` + 侧栏 `#161616` 对齐 AGY 极深纯墨黑）；「陶土」「琥珀」「暮紫」「哥特」「灰蓝正红」同步翻转为左浅右深、收紧侧栏明度差并压轻蓝紫底偏色。自定义深色主题（`custom-theme.ts`）同步放行用户自选左浅右深或左深右浅，仅当左栏与画布明度差 `< 3` 时默认略提亮拉开。七套浅色主题保持「左栏略暗、主画布更亮」不变。`tests/theme-contrast.test.ts` 同步锁定左浅右深顺序与 `neutral`/`midnight` 零色偏断言。同日补齐**顶栏激活亮起 / 失焦柔暗与输入框内图标对比度**：顶栏左右工具按钮常态提至 `text-l2`（停用 `opacity-35`），`.ccode-app-shell` 挂 `data-window-inactive` 随原生窗口聚焦状态在失焦时将 `.ccode-titlebar-side` 柔暗至 `0.56`、点回窗口即恢复清亮；输入框内 `+` / 语音 / 暂存图标提至 `text-l2`、空态发送钮提至 `text-l3`，消除深色 `composer` 底色上图标发闷的问题。
- 深色浮起结构 **canvas < rail2 < strip < inset < raised** 且 **canvas < rail2 < rail < raised < rail-sel**（2026-12-11 校准，取代旧 `rail < canvas < rail2 < strip < inset < raised`；浅色仍保持 `rail < canvas < rail2 < strip < inset < raised`）；文字中性白→灰四档；每主题独立 CTA 强调色（按钮/选中用 `cta`；可操作
  状态如「可合并」用**按钮本身的 cta 高亮**，不另挂 pill；纯状态 pill 用 inset 灰底 + 语义色小圆点）；
  **浅色浮起阶梯必须真的拉得开（v3.85）**：`canvas→strip→inset→raised` 每档亮度差 ≥4，且
  `rail < canvas < rail2 < strip < inset < raised` 次序不得破坏，`rail-sel/seg-sel/hairline/field/bubble`
  必须比各自所在底色深。浅色的「浮起 = 更亮」在 raised = 白处到顶，阶梯只能靠**把 canvas 压深**换空间——
  七套浅色原先挤在 1–4 的差里（整页发平、卡片与页面底糊在一起，用户截图即此症），v3.85 统一按
  「从白往下每档降约 4.5 亮度」重排（保各主题色相；midnight 家族随 v3.48 去蓝一并转暖；
  mocha-light 不再直接照搬 Latte 官方 base/mantle/crust——那套是「越深越低」，与本应用方向相反）。
  **浅色 twin 必须与深色同色相**：选中/线条/正文/mac 中间档 l3·l4/终端底字不得残留另一套主题的冷暖；
  mocha-light 走 Mauve 灰、shadcn-light 走冷石板，两套浅色不得共用同一组底色 hex
  （`tests/theme-contrast.test.ts` 锁 canvas/rail 不相等）。TerminalPage `XTERM_BG_FG` 随主题色相同步。
  **开关（Toggle）走专用令牌 `--color-switch-off`（轨道）/`--color-switch-knob`（滑块）**：关闭态轨道对 canvas / inset / raised 至少 1.9:1（2026-12-22）；
  滑块恒为浅色、状态由轨道表达；禁用 `bg-l1` 当滑块（l1 是文字最亮档，浅色主题是近黑，会渲染成白底黑疙瘩）。
  **以上几条已写成可执行断言 `tests/theme-contrast.test.ts`（直接解析 App.css），改主题令牌必须跑它**；
  对比度断言要用 WCAG 相对亮度（先线性化 sRGB），直接拿 0–255 加权会高估暗色、把合格色误判成不合格。
  **状态语义色分深浅两套**（v3.85 修正原「ok/err/warn 不随主题变」口径；**2026-11-15 用户拍板**：状态通过绿 `--color-ok-text` / `--color-ok` 对齐待获取清单「✓ 已存」的低饱和柔和绿 `--color-done`——深色 `--color-ok-text: var(--color-done)`、`--color-ok: color-mix(in srgb, var(--color-done) 14%, var(--color-canvas))`，浅色 `#e2efe9 / #286e53` 保 ≥4.5:1 AA，不再用高饱和亮薄荷绿 `#4cc38a`）——深色沿用深底浅字，
  浅色主题在 `[data-theme$="-light"]` 覆写为浅底深字（与 diff 行同手法，实测五对均 ≈5:1 过 AA）：不覆写会让全站 69 处
  `bg-ok/bg-err/bg-warn` 变成白页上的深色块。**`--color-*` 与 `--color-*-text` 分工是硬规则**：
  `--color-ok/err/warn` 只作 **pill 底色**（必须配 `text-*-text`），`--color-*-text` 同时供 pill 文字与
  **一切实心状态圆点/圆形**使用。**禁止用底色档铺实心形状**——浅色下 `--color-warn` 是浅黄 `#fdf1cd`，
  铺成圆点/22px 步进器大圆会在近白 canvas 上消失（v3.85 已修 `stepCircleClass` 的 blocked、
  任务卡主仓改动点；同为实心圆的 done 本就用 `-text` 档，原先是自相矛盾；大圆右上角待确认角标 2026-09-19 用户拍板拿掉）；
  **颜色类只能写 `App.css` 里定义过的令牌（2026-12-22）**：未定义的类（如 `bg-warn-bg`、`border-err-border`、`bg-surface`、`text-accent`）不会生成任何样式，底色直接消失、
  边框退回文字色变成亮白线；Tailwind 自带调色板（`amber-500` 等）和 `dark:` 前缀不跟应用主题走，同样禁用。状态底色用 `bg-ok/warn/err`，状态边线用 `border-*-text/30`，卡片用 `bg-strip`，强调标签用 `bg-cta-pill text-cta-pill-text`。`tests/token-lint.test.ts` 守门。
  **期刊指标标签**（IF / 中科院分区 / TOP）不用 `bg-ok` / `bg-warn` / `bg-cta-pill` 实心底：深色主题这三块近黑，浅色铺开发闷。用同色文字的 15% 淡底 + 30% 细边，1 区与 TOP 走强调色，2 区通过色，3 区提醒色，4 区与仅 IF 走 `bg-inset`。出处 `journalMetricTone`。
  **结果横幅一律 bg-strip/inset 底 + ✓/✗ 语义色文字**，不用整块 bg-ok/bg-err（bg-err
  仅留给需警惕的小 pill）；**diff 增删行铺底走专用令牌 `--color-diff-add-bg/fg`、`--color-diff-del-bg/fg`**（v3.81：
  深色主题沿用深底浅字，浅色主题在 `[data-theme$="-light"]` 统一覆写为 GitHub 式浅底深字——ok/err 深底整行铺在浅底上
  会显黑，故不再直接复用 bg-ok/bg-err 铺整行）；**增删行正文一律中性 `text-l2`，语义绿/红只铺整行底、审阅视图收进行号槽**
  （2026-09-18：原「底＋字同染」在整文件新增时是一面绿字墙，正文回归阅读色，GitHub/VS Code 同手法；
  GitPanel 紧凑 diff 同口径只铺底；**2026-10-26 对照 Claude 桌面版**：深色 diff 行底改同色相 13% 半透明淡染（不再用实色墨绿 / 酒红），GitPanel 每行四列「左缘 3px 语义色条 · 行号 l4 · +/- 语义色 · 正文 l2」，行号与标记不进复制）；**diff 行数文字 `--color-add/--color-del` 同样分深浅两套**
  （画在 canvas 上不是画在 pill 上，深色值在浅底约 1.8:1）；零阴影、隐式 hairline。**浮层统一口径**：弹窗/下拉/右键菜单/命令面板表面一律
  `.ccode-float-surface`（= raised 底 + 顶部 1px 内高光，Linear edge highlight 手法——零阴影原则不变，浮起感靠
  边缘高光而非投影），禁再随手用 bg-strip/bg-raised 做弹层；**浅色下白色内高光在白底上不可见**，
  `[data-theme$="-light"] .ccode-float-surface` 改为极淡内暗边 + 一圈 `0 0 0 0.5px` 外描线
  （零偏移零模糊，仍不违反零阴影）；**深色右键 / ⋯ 菜单（`ContextMenu`，`.ccode-menu-surface`）例外做半透明磨砂**（2026-10-27 用户截图：
  实心 raised 压在透出桌面的侧栏玻璃上读作一块黑）：raised 64% + `blur(24px) saturate(160%)` + 白 14% 描边，
  **Mac 上模糊挂菜单本身、不挂 `::before`**——淡入期间父层 opacity<1，`::before` 取不到背景，菜单先暗后跳亮（同日用户「先闪一下黑底」，真 WKWebView 录屏逐帧坐实）；Windows 因同层模糊发糊字仍放 `::before`（闪不闪未实测），
  只认壳 `data-chrome="dark"`，浅色与「降低透明度」仍实心；**模态对话框外壳（`.ccode-modal-panel` + `.ccode-modal-backdrop`，2026-11-22 用户拍板方案 B 精修版）统一升级为「84% 烟熏玻璃 + 内部精雕层阶」**：与顶栏导航岛（58%）→ 右键菜单（64%）→ 模态弹窗（84% 深 / 88% 浅）形成连续玻璃厚度阶梯，macOS/Linux 在 `.ccode-modal-panel` 本身挂 `blur(32px) saturate(165%/175%)`、配 `16px` 外壳圆角（`--ccode-radius-dialog`）、半透明光学边线、顶部 `1px` 镜面高光与深空/纸面双层投影，遮罩补 `blur(3px)` 轻柔化；Windows WebView2 与 `prefers-reduced-transparency: reduce` 禁用同层模糊、回退近实底但保留圆角、光学边线与景深投影。弹窗内部反向修正「灰壳挖黑洞」：`.ccode-well` 在 `.ccode-modal-panel` 内走极淡雾面亮层 + `0.5px` 微光边 + `10px` 同心圆角（仍放 `@layer components` 保工具类优先）、次按钮改为微抬雾面玻璃、主/危险按钮加顶部 `1px` 光学高光、输入框改柔和烟熏微凹配圆角强调聚焦光晕、分段器走 `.ccode-modal-seg` 轨道与浮起选中片、页脚左侧 `quietActionClass + mr-auto` 负边距与正文左缘齐平。`Modal` / `ConfirmDialog` / `DoctorDialog` / `KickoffConfirmDialog` / `CommandPalette` 共用这一套外壳类名。全屏遮罩基础底仍写 `bg-black/40`（`.ccode-modal-backdrop` 按深浅覆写至 44% 黑 / 22% 冷暗）。**生成中的小动画用光标说话**（2026-10-26）：聊天「回到最新」浮钮生成中是三枚琥珀横光标随机变换队形（`MesaThinkingDots`）+ 明暗与整组张缩的呼吸，圆钮本身仍是扁平浮层——同日试过的立体小珠（径向渐变 + 投影）和全站格格不入，已否决，零阴影不开特例。「回到最新」整套行为口径：离底约三分之一屏才浮出（只翻一点点不出，免得挡字），底部正中圆钮、悬停变回 ↓；你翻在上面时底下来了新回复，变成圆角小胶囊「↓ 有新消息」（只翻上去不生成中不会变）；只在运行页聊天层，对话页回放没有。
- **弹窗与表单统一口径（2026-10-17）**：对话框一律走 `Modal`（Esc / 焦点圈闭 / 焦点归还 / 关闭钮由壳子给，自建遮罩
  只剩全屏查看器类——Mermaid 缩放、watchlist 源编辑、TASK.md 就地编辑）；压在评审覆盖层这类 z-50 全屏层之上的
  用 `layer="overlay"`（z-60）。标题进 `title`、一句说明进 `description`、按钮进 `footer`（「次 → 主」顺序，
  主按钮在最右；页脚不画分隔线）；表单的提交钮在页脚时用 `form="<id>"` 接回正文里的 `<form>`，回车提交照常。
  忙碌态（请求在途）`dismissOnBackdrop={!busy}` 且 onClose 判 busy，Esc 与点遮罩都不关。关闭钮是 Lucide X。
  按钮只用 PageFrame 四档：primary / secondary / danger（不可逆）/ quiet（弹窗页脚里的跳过、忽略、稍后，32px 高，
  与主次同高；行内 28px 的低调钮仍用 ghost）。**禁用旧「rounded-sm px-3 py-1.5 text-sm」本地按钮写法**（2026-10-17
  清掉 53 处）；输入框只用 fieldClass / compactFieldClass / surfaceFieldClass，标签 `mb-1 block text-xs text-l3`。
- **确认框文案要短（2026-11-05 用户：「这一类弹窗好像 Mesa 有很多都写的很复杂」）**：首段一句问句当标题，说清要做什么
  （「删除项目「X」？」「从 Codex 移除「Y」？」）；正文最多一两句，只写人会在意的后果——会丢什么、能不能找回、影响到谁。
  **不写内部机制**（worktree、.ccode、project.toml、备份批次、PID、同步重写、冻结证据这类），Mesa 照做但不告诉人怎么做；
  不以「继续？」收尾（按钮已经说了要做什么）；不可恢复、会中断运行、会覆盖人改过的内容这三类后果必须写，其余能删就删。
- **二次确认框统一口径（2026-10-17，`confirmDialog` 一处承载 126 处调用）**：调用方照旧只传纯文本，组件经
  `parseConfirmMessage`（`src/confirm-dialog.ts`，配单测）自动认结构——首段单行 ≤60 字＝标题（sm·semibold·l1，配
  语气图标：危险三角/确认问号/提示信息）；成组（≥2 行）「键：值」行（只认全角冒号）＝对照表（well 底，键 l3、值按
  后果着色：「保留/不受影响」ok、「彻底/不可恢复/永久」err、其余 l1）；「注意/提示/说明：」开头的段＝注意条。
  **写新文案按这个格式写就自动成型**：问句标题、空行、「项：后果」逐行、空行、「注意：…」。
  危险操作：主按钮用 `dangerActionClass`（PageFrame，实心 err-text 底 + canvas 字；**禁用旧「bg-err + text-err-text」
  淡粉块做按钮**——那是状态 pill 配方），按钮文字没给时取标题里最早的危险动词（删除/清除/移除…，`inferConfirmText`），
  **默认焦点在「取消」**（HIG：破坏性动作不做默认按钮；回车＝取消，调用方可显式 focusCancel:false 改回）。
  自建删除弹层（技能、MCP、对话批量删除）同用 dangerActionClass 且焦点给取消。按钮尺寸改动用替换不用追加
  （Tailwind 同属性类按样式表顺序生效）。
- **右键 / ⋯ 菜单统一口径（2026-10-17，`ContextMenu` 一处承载全站 25 处菜单）**：视觉对齐顶栏帮助菜单——
  `p-1` 面板 + 行内 `rounded-md`、`text-xs`、行首 13px Lucide 图标（线宽 1.8，l3，悬停 l2）；**图标列按需出现**
  （整份菜单无图标/状态点就不留空列——旧版恒留一个空状态点位，纯文字菜单左侧凭空缩进）。新增菜单条目**必须给
  `icon`**（动态清单类如 MCP 预设、复制到其他 agent 例外），同一动作全站同一图标：编辑/重命名 Pencil、删除 Trash2、
  复制 Copy、访达 FolderOpen、终端 SquareTerminal、新建文件夹 FolderPlus、移除注册 FolderMinus、清除痕迹 Eraser、
  归档 Archive、AI 动作 WandSparkles + `hint: "AI"`（菜单里不再写 ◈ ⛶ ◫ ✦ 字符前缀，语义交给图标/hint）。
  **危险项一律沉底**：`danger` 红字 + 悬停 `err-text/10` 淡红底，与前面的普通项之间由 `normalizeMenuItems`
  （`src/context-menu.ts`）自动补分隔线，首尾/连续分隔线自动收掉——调用方按「常用 → 次要 → 危险」排序即可。
  删除类条目漏标 `danger` 视为缺陷。行尾 `hint` 只放短词（AI、演示、快捷键），解释进 `title`。
  键盘：打开即聚焦首个可用项，↑↓/Home/End 移动、回车执行、Esc 关闭（`role="menu"`/`menuitem`）；行焦点由底色
  承载，`.ccode-menu-item` 在 App.css 豁免全局 focus 环（同文件列表先例）。分组小标题用 l3（浮层上 l4 对比不够）。
- **终端 ANSI 调色板深浅成对（v3.85）**：`src/terminal-palettes.ts` 的 `PALETTE_LIST` 是 id/名称/亮暗的单一出处，
  四套深色（dark-plus / solarized / one-dark / catppuccin）各配一套 twin 浅色（light-plus / solarized-light /
  one-light / latte），`PALETTE_TWIN` 双向映射。**ANSI 16 色 + `cursor` + `selectionBackground` 全部进调色板表**，
  禁再在 `buildXtermTheme` 里写死——原先写死的 `cursor #aeafad` / `selectionBackground #264f78` 在浅色底上
  分别是「几乎看不见」和「深底压深字、选中即不可读」。`buildXtermTheme` 必须经 `resolvePaletteId(paletteId, isLightTheme(themeId))`
  按主题亮暗解析，亮暗不符自动换 twin；设置页只列出与当前主题亮暗匹配的四套。
  **默认「跟随主题」（2026-10-22）**：没存值或存 `auto` 时按主题取（`themeDefaultPalette`）：深色 One Dark（Dark+ 黄 14:1 扎眼、
  红蓝不到 4:1）、暮紫 Catppuccin、浅色一律 Light+（One Light / Latte 在浅底上红蓝或黄品红只有 2–3:1）；设置页第一格「跟随主题」回到默认。
  **三处同步点**：`terminal-palettes.ts PALETTE_LIST` ↔ `settings.rs KNOWN_PALETTES`（持久化白名单，
  漏加会让新调色板被静默丢弃、表现为「选了没生效」）↔ `TerminalPage XTERM_BG_FG`（每主题底/字色）。
  Windows 浅色主题下启动 gemini / qwen 时，由 `pty_report_terminal_colors` 主动把当前浅色前景/底色
  推给 agent（ConPTY 双向吞掉 OSC 10/11 查询，机制与白名单见 conventions/terminal.md）；
  macOS/Linux、深色主题、普通 shell 以及不探测底色的 agent（codex / claude-code）都不走该路径，
  禁止全局替换 ANSI 反显。
  **主题亮暗判定单一出处是 `themes.ts` 的 `isLightTheme()`**，禁另造判定。
  **自定义主题（一个槽 + 另存色卡）**：用户只选左栏 / 画布 / 强调三色，其余令牌由 `src/custom-theme.ts` 按深浅阶梯派生，
  写到 `:root` 的 inline CSS 变量（切回预设必须清掉）。id 为 `custom` / `custom-light`（由画布亮度现算），
  不进 `THEMES` 十四套、不进 `App.css` 新块。成功/失败/警告、hover、开关仍走 `[data-theme$="-light"]` 共享段。
  设置页 `KNOWN_THEMES` 须含这两个 id，否则会被静默丢回沉浸黑。另存色卡最多 12 套，存在 `customThemes`；
  当前选中卡 `customThemeCardId`，改三个取色器即清空（不覆盖已存卡）。
  **「＋ 自定义」一律从当前显示的主题三色出发**（2026-10-19 用户反馈：原先有上次自定义就直接跳到那套，外观突变；原「从当前主题拷入」钮因此冗余已删）。
- **字体渲染按平台分口径（v3.60 后 Windows 糊字修复）**：入口（main.tsx）在 `<html>` 上落 `data-platform`
  （mac/windows/linux，判定在 hotkeys.ts `IS_MAC`/`IS_WINDOWS`）。Windows Chromium 下 `text-rendering:
  optimizeLegibility` 会走 DirectWrite natural 模式丢 hinting，小字号发糊——`[data-platform="windows"]` 覆写回 `auto`，
  macOS 保持 optimizeLegibility 不动。CJK 回退链必须显式带雅黑：body 栈含 `"Microsoft YaHei UI", "Microsoft YaHei"`
  （否则中文穿过未安装的 Noto Sans SC 落通用 sans-serif 发虚）；等宽单一出处是 `@theme` 的 `--font-mono`
  （打包的 JetBrains Mono 在前，Windows 回退 Cascadia Mono/Consolas，CJK 兜底雅黑）；xterm 的 fontFamily 回退链同口径
  （TerminalPage 两处，勿落通用 monospace——Windows 会解析成位图字体）。新增等宽/正文场景一律用这两条链，别自造栈。
- **线条语言（去格子化，v3.35/v3.37 定稿；v3.85 补「去线条化」）**：内联内容容器一律**不加 1px 描边**，靠底色差 + 圆角 + hairline 分层；边框只给
  浮层与控件。strip/inset/raised 三级梯度七套主题必须可分辨；hairline/field 与底色对比度七主题同档。**区间分隔优先留白**
  （折叠区标题、rail 底部、PageHeader 均不画横线）。搜索框无描边（inset 底 + 聚焦加深），输入框保留 field 边。
  **带图标/清除钮的搜索壳挂 `.ccode-search-shell`**（2026-10-03）：焦点反馈由容器 focus-within 底色加深承载；全局
  `input:focus-visible` 环在 App.css 未入层、压得过 `outline-none` 工具类，画在内部 input 上是直角方框——同 chat-composer /
  command-palette 一样走未入层豁免，别只靠工具类。**全站线宽
  0.5px**（App.css 覆写 border/divide；focus outline 不动）。**侧栏只保留全高竖分界 + 底部管理区一根横线**。**共享控件集中
  `PageFrame.tsx`**（primary/secondary/rowAction/ghostAction/field/searchField/hoverReveal + SegTabs + FoldMark），禁各页复制本地类；
  这组按钮样式自带图标与文字的间距（`gap-1`），调用处不再给图标补 `mr-*`；
  原生 `<details>` 的折叠箭头由 App.css 统一画成 FoldMark 同款（`summary` 自带 `list-none` / `flex` 的除外），不再各处另画；
  一律用通用语义令牌。编辑器面走 `--color-editor-bg/fg/line`，Monaco 经 MutationObserver 随主题换肤。
- **去线条化（v3.85，用户反馈「工作区界面有点线条化」）**：v3.35/v3.37 拆掉了描边与横线，但没解决**「带太多」这个结构问题**——
  拆完变成一堆等高细条，反而更像线。补三条硬规则：
  - **同屏最多 2 条横向「带」**。工作区页只有大圆步进器带保留（它是流程骨架，规格另有硬约束）；其余一律改**块区**——
    有内边距、靠 `bg-strip`/`bg-inset` 底色成块，不靠横线切分。
  - **列表分两类**：页面级对象列表（工作区、项目）用**卡片 + 卡间留白**（`flex flex-col gap-2` + `rounded-lg ccode-well p-3`），
    禁 `divide-y`；块内的密集行列表（任务卡、定时任务）用 `space-y-0.5` + 行 hover 高亮做分隔感，同样不画分隔线。
    仅浮层内部（popover/下拉）与带左缩进线的层级子列表保留 `divide-y`。
  - **块与块之间用留白（≥16px / `mb-4`）分隔，禁画分隔横线**。
  卡片底色统一按本文件「全局内容卡」规则派生，不再自行选择 `strip/inset`；卡内状态 pill 仍走 `bg-raised` 等语义色。
- **界面文案克制（v3.88，用户拍板「界面处越简单越好」）**：
  - **一个操作最多配一句话**，一句话 ≤ 20 字左右；说不完的**进 `title=` 悬浮提示**，不占版面。
  - **禁止在界面上写「为什么这么设计」**——那属于代码注释与决策记录（architecture.md §10 / 本文件），
    不是给用户看的。界面只回答「这是什么、我该怎么做、出了什么问题」。
  - 弹层/分区的开场白最多一行；**能靠控件自明的就不写说明**（「打开」按钮不必解释它会打开文件管理器）。
  - 警示类文案（会丢数据、会被覆盖、不会生效）优先保留，但同样压到一句；纯功能介绍一律砍到一句或删。
  - 反例（v3.88 自查砍掉的）：折叠区整段「这三项会出现在流程线上：人工事项按…、决策项…、种子…」
    压成「这三项都会显示在流程线上。」；选项 hint 里写完整机制，压成一句、细节进 `title`。
- **界面术语用白话，内部术语不外露（v3.88）**：`register_project` 的用户面表述是**添加 ↔ 移除**，
  不是「注册 / 移除注册」——弹层叫「添加项目」，按钮就得叫「添加」，状态叫「未添加」，
  移除项叫「从 Mesa 移除」（天然与「删除项目目录」区分）。代码标识符与开发文档继续用 register/注册，
  两者同一物（同 pipeline/研究流程 的映射口径）。
- **跨页视觉三原则（v3.85，每批 UI 改动自查）**：
  1. **美观 = 减少同权重元素**——同一视觉层里超过 5 个等权重控件必须分级（主 / 次 / hover 才现）。
  2. **沉浸 = 减少边界**——一屏内的容器边界（描边 + 横线 + 底色跳变）总数 ≤ 4。
  3. **简洁 = 每个视图一个答案**——每屏必须能一句话说出「现在该干嘛」，且该答案只出现在一处。
- **项目详情页固定三段（v3.85）**：①**身份段**（项目名 16px semibold + 课题主题；主题为空时给可点的
  「＋ 写一句课题主题」占位，不让它只活在菜单深处）→ ②**流程段**（大圆步进器带**规格不动** +
  其下一张「当前步骤卡」）→ ③**工作段**（任务卡 + 工作区卡）。段间只用留白。
  **工作方式分流（v3.181 / v3.183）**：无流程科研（`pipelineOptOut`）主区改文献 / 笔记 / 数据 / 雷达 / 定时任务（有内容默认折叠，空则一行式；PDF 连续滚动就地预览），不渲染科研工作区列表；
  文献行只加「已读 / 精读」微标和「笔记」，不另开状态卡。已读 = inset 底 + l3 字（禁 `bg-ok` 整粒铺绿）；精读 = field 描边。
  文献/笔记列表用列对齐（标题 | 状态胶囊 | 操作），不画表头、不用 emoji 图标钮；
  行上隐去 .pdf/.md 后缀；笔记 `01-` 前缀拆成序号列；长列表默认展开、先露 10 篇，底部「显示全部 / 收起」。边看边写走沉浸阅读三栏，项目页不再另做一套。
  不造身份仪表盘、不加常驻说明条；流程科研只加工作区「要你管」排序 + 会话折叠。
  编程主区是左工作树右会话+定时：主按钮「从 <基准> 开工」，功能工作树「进入」用 Terminal + 文字次按钮，改动 / 拉 / 推 / PR 用图标，其余进 ⋯（含事后分组与再开一条，顶部不另放 ＋）。主仓常态压成标题 + 状态时间两行，查看改动 / 拉 / 推收进 ⋯，基准标记只认 `isBase`；危险确认不变。**分支地图（2026-10-18，用户：要清楚体现分支关系、领先落后进度条不美观）**：领先/落后都相对基准算，所以分支与工作树画成以基准为根的树——基准作根，其余分支经圆角肘线挂在主干下；节点形状 = 位置（基准「环 + 芯」/ 已检出实心 / 未检出空心环），节点颜色 = 活动（空闲 l3 / Agent 在跑 ok 色带光晕 / 冲突 err），轨道线 `field` 色、整像素对齐。基准未检出时根退成轻行，「建工作树」就在根上（身份段原来的孤立「为 X 建工作树」与「主仓不在基准」芯片收进来，提示语挂在按钮悬停上）；身份段只留远程缩略 · 状态汇总 + 右簇图标，不再重复「基准 X」。相对基准写「比 <基准> 领先 N · 落后 M 个提交」（GitHub 中文口径），前置 GitCompareArrows、数字加粗、只有落后数用 warn 色，**不再画领先/落后进度条**；其余 git 事实（N 个文件未提交 / N 个提交待推送 / GitHub 有新提交 / 未关联远程分支）是 Lucide 图标 + 中性正文，语义色只给图标、不铺胶囊底色，不用孤立状态点和裸数字；无上游不得解释为从未推送。HoverTip 只补细节，禁止 WKWebView title，不用 ⇡⇣↑↓∅*。Agent 活动与 Git 状态分层，功能树无活 Agent 时写「空闲」。本地分支不再单列一区：已检出的分支只在它的工作树卡上出现一次，未检出的收在地图末尾「未检出的分支 N」折叠头下（≤3 条默认展开，多了默认收起），保留状态和建树入口；「合并进 <基准>」随工作树卡 ⋯ 与未检出行 ⋯ 提供。只有用户分过组才画主题组头（全未分组不写「未分组」）。会话是可收起侧栏（全高竖分界、零阴影），标题本地清洗不调用 AI；办公 / 无流程科研 / 编程侧栏都有「＋ 新对话」。github.com 已推送的树上常驻「打开 Pull Request」；Desktop 用 AppWindow 打开**这一目录**。冲突排第一行给「去解决」，其余行「查看改动」直达该工作树改动面板。办公主区是文档库（左文档、右对话+定时），文件少于 4 个时不单独出「继续上次」卡、在列表标最近编辑；文件多时「继续上次」与文档井同底，不另垫 raised 白板。文件行「进行中」只认对着该文件的活标签。文档区可搜文件名或路径，子路径只在有子目录时显示。
  **项目页内容井**：科研当前步骤 / 流程带 / 工作区、工作树、目标、文献/资源、定时任务和非选中 Agent 卡共用全局 `.ccode-well`，项目 `PageFrame` 声明 `data-surface="workspace"`。流程圆点与步骤序号的连线遮罩也用同一底色，避免异色块。科研子卡、解读块与项目设置内的分组/知识条目不得遗漏；独立设置抽屉声明 `data-surface="canvas"`。近白自定义画布沿用层次偏弱提示，不擅自修改用户画布。
  身份段只加方式 pill（科研 / 科研·只读文献 / 编程 / 办公），不把卡片里已有的计数再写一遍。
  项目页左侧列表按工作方式分段（科研 / 编程 / 办公；未添加沉底），组头微字留白，行上不重复类型。
  只读文献不放「＋ 写一句课题主题」（课题主题给开工 TASK.md 用，无流程用不上）；有研究流程仍显示。
  雷达与文献仍是 FoldMark 标题、统一内容井列表、先 10 条，底部「显示全部 / 收起」。项目页不再列对话（2026-10-23 起挂在侧栏项目树，见「侧栏挂对话」）。
  **「当前步骤卡」是「现在该干嘛」的唯一答案**：卡头 = 步骤名 + 白话状态（`describeStep` 口径），
  卡身 = `StepFlow` 流程线（含唯一主动作）。v3.73 把这个答案拆到聚焦头/步进器/流程线三条独立细带上，
  正是「详情页不够清楚」的来源；现在聚焦头与流程线并进同一张 `.ccode-well` 卡，`StepFlow` 传 `bare`
  去掉自带底色由外层卡承载。**卡内再浮一层用 `bg-raised`**（如「可选」徽标——原用 bg-inset，
  并进卡后与卡同色即消失）。v3.92 起当前步骤卡加 `shadow-sm` 微投影（内容卡不是浮层，不受
  `.ccode-float-surface` 零阴影原则约束；弹层/菜单仍零阴影）。右缘只放「开始 / 去评审」，
  次要动作不 `ml-auto`；主干节点 `space-y-3`、`py-1.5`。文献来源/工具选项与标题 `mt-2.5`，该 input 节点 `pb-0`。六套模板共用这一张卡。**项目头绝对路径缩略显示为 `~/…`**
  （`abbrevHome` + 模块级缓存的 `home_dir` 命令；完整路径在 title 悬浮），字色不低于 l3。
  **篇幅 / 读者 / 去向 / 期刊等项目层设定**不摊成身份段一段灰字，收成一粒可点「全局设定」芯片（全文在项目设置抽屉）。
  **文献雷达在项目「定时任务」页签**（任务页右边），默认收起。关键词按巡检任务一份（`.ccode/watch/<任务id>/watchlist.md`），不在项目里共享。没订阅且已有雷达巡检：一行「文献雷达 · 还没订阅读」+「订阅关键词」；多条巡检时从每行的「关键词」打开。连雷达巡检都没有时整块不出现（订阅无任务不跑，页面只留「＋ 定时巡检」主路）。删任务时这一份关键词一起删。有新命中：头上「文献雷达 · N 篇」。精读清单不在雷达卡上。本项目定时任务列表在雷达下面。
  雷达卡头只放看文献的动作（订阅、筛选、指标表）；立即跑、历史、去评审只在下面的巡检行，不在卡头再摆一套。巡检行开关、名称、周期、技能、运行配置同一行，历史靠右，立即跑和 ⋯ 悬停才现；点开历史才在行下列最近几次。雷达卡里还没有可画的命中、又有待采纳批次时，不画「近 8 周」空态，只留待评审那一行。
  **新命中列表的收窄只有三个概念（2026-10-16 定稿，撤「按日期/按关键词」分组切换与时间下拉）**：
  关键词＝列表上方常驻胶囊行（竖条+粗体+计数的截图样式；订阅词全列含 0 命中，关联推荐排后；
  激活态 bg-seg-sel——筛选不是主操作，禁 CTA 粉填充）、时间＝趋势图点柱（唯一时间筛，不再设下拉）、
  文本＝搜索。列表恒按日期分段，选关键词只收窄不换分组形态。
  流程线「预览/编辑 TASK.md」是 ghost 微字「TASK.md」，不得与「开始」同权。
- **整页面板（2026-11-01）**：连接页的添加 / 编辑连接与网关库用 `components/PagePanel.tsx`（用户拍板：弹窗改成整页抽屉，参照 cc-switch 编辑供应商整页）。
  盖住整个内容区（`.ccode-app-main`，左侧主导航留着），实底无遮罩，fixed、按主内容区位置与圆角实时对齐（不改 App 外壳），z-30；**portal 挂进 `.ccode-app-shell` 而不是 body**——外壳 `isolation: isolate` 自成层叠上下文，挂 body 会整体压过外壳里的确认框（z-70）与提示条（同日实证：添加连接「返回不了」＝「放弃没保存的内容？」被挡住）；
  从右滑入 `ccode-page-in`（220ms，**只滑不淡**，2026-11-07：实底整块盖住内容区，淡入等于和底下页面交叉淡化，第一帧晚到时一出来就是半透明叠影——用户「卡顿、隐现」，WKWebView 实测第一帧已到 0.3–0.4 透明度；带遮罩的抽屉仍用 `ccode-sheet-right`），回到上一层（连接 → 网关库）不重播。顶栏 h-12 与 PageHeader 同一套：‹ 返回钮用 `iconActionClass`（28px，悬停「返回…（Esc）」）
  + 页名 text-lg 粗体 + 副标题 micro / l4 基线对齐 + 右侧动作；顶栏细线复用 `ccode-page-header`（滚动后 data-stuck 淡入 0.5px），内容没到底时底栏出 0.5px 细线。
  面板里的按钮只用 PageFrame 现成档（底栏左侧低调动作 `quietActionClass`；行内危险小动作 `ghostActionClass` 换红字，不手写下划线链接）。正文居中单列（表单 max-w-3xl；列表页 `wide` 放宽到 max-w-6xl，如网关库列表）；~~左侧分区目录~~（同日用户看过实物：「没啥用」，撤掉——表单不长、后几段本就折叠，目录只是重复标题）。底栏 h-14：左侧一行说明 / 报错，右侧次 → 主。
  打开时主内容区设 `inert`（顶替 Modal 的焦点圈住）；移焦点、设 `inert`、打开后重拉列表（`loadGateways`，会让整个连接页重渲染）都等滑入走完再做（`PAGE_PANEL_SLIDE_MS` = 240ms；二者会强制排版 / 让底下整页重算样式，约 15ms——放第一帧拖慢第一帧、放第二帧就卡第二帧），滑入过程中不插活；Esc = 返回，确认框、Modal、展开着的菜单在时让它们先处理；所在页切走时 `hidden` 藏起不卸载。
  新的整页编辑一律用它，不再用 xl Modal 装长表单。
- **项目级低频配置收进「项目设置」抽屉（v3.85；2026-10-16 三方式统一外壳与分区 idiom）**：右侧滑出，
  **不是页面、不进侧栏、不占路由**。外壳统一走 `ProjectSettingsDrawer` 导出的 `SettingsDrawerShell`
  （`ccode-sheet-right` 滑入/退场 + Esc 关闭 + Tab 焦点圈闭 + `role="dialog"` + 遮罩 mousedown 靶命中关闭），
  科研（ProjectGroup）与编程/工作同一套，不再各画 aside；抽屉头带项目名副题。
  「规则与验收」（规则 + 验收记录 + 对话注入）三种方式同一分区组件 `SettingsRulesSection`，科研不叠进
  「基本」，验收账本由分区自取。折叠头单一 idiom＝xs·font-medium·l3 + FoldMark + micro/l4 摘要
  （验收记录、文献与数据、项目长期知识同款）；长期知识默认折叠（摘要给有效条数）、内容入井、表单走
  surfaceFieldClass、原生 `<details>` 不用。研究流程按钮分级：更换/选择模板=secondary 主按钮、
  另存为我的任务 / 跟 AI 写我的任务=ghost、「不使用研究流程」=ghost 悬停转红；TemplatePicker 实例收在研究流程分区井内，字号放容器上（按钮的 text-xs 会被全站 font: inherit 吞掉）。
  科研分组 = 基本（项目名 / 课题主题 / 项目路径）· 规则与验收 · 研究流程 ·
  文献与数据（litSource + 资源清单 + 发现资源）。
  项目 `⋯` 随之收敛为四项：编辑研究流程 · 项目设置… · 历史 · 移除项目注册
  （清除痕迹与删除目录仍只在左侧项目栏右键菜单，不在两处各留一套删除入口）。
  **模板库实例住在抽屉里**——任何打开模板库的入口（空流程引导横幅、设置里的按钮）都必须
  同时开抽屉，只翻 `pickerOpen` 界面上不会有任何反应；模板应用成功后连抽屉一起关（要让用户看到步进器）。
- **「新对话」是动作不是页面（v3.85 起名「快速开聊」，2026-10-18 用户拍板改名「新对话」；代码与旧文档里的 quick-chat / 快速开聊指同一入口）**：侧栏工作入口里「工作台」之下 + ⌘K 命令。2026-10-18 起不弹窗：直接开一个空白随手聊，
  Agent / 连接 / 模型 / 思考 / 权限 / 文件夹都在输入框里选，发第一句才启动（细则 codex-style-ui.md 14.2；原「弹层只问
  agent / 配置 / 目录、确认即自动启动」已作废）。
  **明确不做**：不建项目、不建工作区、不写 `.ccode`、不注册、不选模板、不落 TASK.md；
  默认落脚 `~/ccode/scratch`（后端 `ensure_scratch_dir` 只 create_dir_all，**不 git init**——
  改动面板显示「不是 git 仓库」是预期）。转正走终端标签 ⋯「转为项目…」= 仅 `register_project`，
  会话历史跟 cwd 走、自动归到新项目下，不需要迁移。
  **弹层三档文案（2026-10-17）**：档位标题用中文常规字「Agent / 连接 / 目录」，删掉 AGENT/LINK/DIR 等宽大写与
  CO/01/SC 代号格（装饰不传达信息）；收起态右侧补充＝连接档写默认模型（models[0]，官方账号写「官方账号默认模型」）、
  目录档写家目录折 ~ 的全路径、未检测到的 Agent 写「本机还没检测到」；选项格 Agent 带品牌点、未检测到标「未检测到」。
  「继续上次」行首用品牌点代替整枚 agent 胶囊（胶囊随名字变宽，标题列对不齐），agent 名并入行尾「名 · 时间」。
- **资源页表单口径（2026-10-17 截图走查）**：连接弹窗（添加/编辑）全部下拉改 `MenuSelect`（Agent、端点预设、协议、
  Grok API 后端、reasoning effort——原生 select 在弹层里是系统样式）；`<details>` 折叠头用 FoldMark + `list-none`
  隐去原生三角；编辑已有绑定时不再摆空的「请求策略」框，收成一句「按模型在网关库里设置 + 打开网关库」（存了注
  不进的说明照留）。MCP 表单每格配小标题（只靠占位字，填值后看不出格子含义）。网关库行按钮分级：编辑=次按钮，
  获取模型/删除=ghost（删除悬停转红），「拆开自动合并」降为说明型文字钮。
- **操作结果提示统一口径（2026-10-17 用户截图：网关库整段绿字）**：页面级 notice / error 一律 `NoticeBar`
  （ok/info/warn/**err** 四档，Lucide 图标承担语义色、正文中性色，带「知道了」），**禁再写整段 `text-ok-text`
  / `text-err-text` 的 `<p>` 当结果横幅**（表单内紧贴输入框的校验错误除外）。纯文本自动分层（`notice-text.ts`
  `splitNoticeText`）：首句（≤48 字）当结果标题加粗，其余按中文句末标点拆成说明行；自带换行则首行当标题。
  右下浮动提示（ToastHost）同一套分层，停留时长按字数延长（`noticeDurationMs`，3.2s 起、上限 12s）。
  **结果当场看得见的成功不弹提示（2026-11-01 用户：删对话后右下角「已删除」多余）**：行当场消失、开关当场翻、字段当场清空，
  就不再报「已删除 / 已移除 / 已分发 / 已清除」；失败照报。要报的只有界面上看不见的：复制到剪贴板、后台办完的事、
  带数量或附加信息的结果（含侧栏不列的条目、改了外部配置、说明何时生效 / 去哪看）。
  行内场景（列表行、卡片角、表单底部、面板里的失败/提醒句）用 `InlineNotice`（xs / micro 两档，不铺底色块，
  同样图标上色、正文中性、纯文本分层，支持可选 `onDismiss` 给右上角 × 关闭钮）；**一次性点按钮被拦下 / 操作失败（如步骤「AI 正在干活」拦开新轮）走 `toast(..., "error")`（按字数 6–12 秒自动消失 + 可手关），不挂进卡片上方的常驻 `InlineNotice`**，持久加载失败与表单校验仍留 `InlineNotice` 并配 `onDismiss`、切步骤/切项目时清除（2026-11-21）。带边框的条形位置（评审页工具栏下的结果条、Git 面板行内提示）保留条形，
  只把整段语义色换成「图标上色 + 正文中性」。2026-10-17 全量扫过一遍：`{x && <p className="…text-err/ok/warn-text">}`
  单行与多行两种写法共 70 余处已全部换掉；仍保留语义字色的只有：悬停提示里的警告行、复现面板的 stderr 原文输出、
  导入结果里「新增 / 已覆盖」这种名单前缀词。新代码禁止再写这种整段语义色段落。
- **普通目标区的信息层级（2026-09-11）**：只作用于无流程科研和办公，不改科研步骤/编程工作树。页头只留目标数量，不复述卡片名称；待验收在进行中之前，失败/停止归「需要处理」，单一状态不重复组头。目标卡沿用 `ccode-well`，默认标题最多两行（原文展示裁剪，不由 AI 改写或覆盖存储）；第二行合并具体状态、Agent 与数量型写回摘要，已采纳文件计数为「已写入 N 项」，声明目录/路径计数为「输出范围 N 项」，不可冒充已生成成果。窄容器允许动作换行，按钮组在 xs 容器继承字号。第一项可执行动作优先，其余操作与新建降为次级，空列表/仅完成时新建为主，已完成的「再来一版」为 ghost。统一「详情」把卡片展开成任务卡：要求、已写入/输出范围、历程分栏，底栏放释放副本与归档。标题与要求同一段原文只写一次（展开后取消两行裁剪）；历程按节点顺序（生成 / 意见 / 第 N 版 / 已接受），意见正文挂在「意见」节点下，不抽成与节点脱钩的独立列表。孤立「生成」不显示；归档仍有可访问名称和确认，已归档默认收起。加载/读取失败不伪装成空列表，缺运行记录不虚构验收入口。
- **项目 Agents 默认聚光灯卡与下方两列槽位（2026-09-11 定两列，2026-11-05 标题改「本项目用哪家 Agent」；2026-11-15 用户拍板：顶部改聚光灯卡、下方保留两列卡片形式）**：顶部「本项目用哪家 Agent」收拢为单张 `.ccode-well` 聚光灯卡——已设项目默认时主行置顶展示官方图标（`AgentIcon`，2026-11-16 取代品牌圆点）、Agent 标题、`★ 项目默认` 胶囊（点按取消默认）与 `连接名 / 模型`，右侧提供 `换默认模型` 面板（按连接列出每一个模型，点选只写本项目 `defaultModels`，不改连接名单顺序与全局配置；2026-11-20 起面板下方同专属绑定弹层一样有「思考强度预设」标尺与「权限预设」写树三档，两段组件共用 `EffortPresetSection` / `PermissionPresetSection`，设了的在 `连接名 / 模型` 后亮 `.ccode-preset-chip`；选完模型面板不收起）与 `连接页 ↗`；其余可用 CLI 收在卡底 `切换默认到：` 一排胶囊中一键切换（胶囊、「更多 N 家」浮层与卡底目标行前同用官方图标）；未设默认时如实写「还没设默认：点「开始」或开对话时再选」并给 `设为默认：` 胶囊。下方的「专属绑定 / 定时任务 / 开工 / 目标 / 科研步骤」保持原有 `grid-cols-1 md:grid-cols-2` 两列 `.ccode-well` 卡片形式不变，未指定的绑定卡不挂「跟随默认」标签（实际会用的写在卡内、「跟随项目默认」只在第二行说一次，右上角标签只给「已指定 / 已失效」）。
- **Agent 标记（2026-11-16 用户拍板）**：标明「这是哪家 Agent」一律用官方图标 `AgentIcon`（对话管理、Agent 分工、用量分布、技能「应用到 Agent」、MCP「分发到各 Agent」）；聊天模型芯片与模型 / 换 Agent 菜单同日随后也换（用户先说不换，听完「芯片不写 Agent 名、M 只靠颜色最难认」后拍板换）——`AgentMark` 现在内部就是 `AgentIcon`，按字号缩放（`size="1em"`），非装饰时报读屏名与悬停名。**品牌色 M 不再用来标 Agent**；思考档旁的小 M（`EffortMark`）表示档位深浅，不是 Agent 标记，保留。新界面要标 Agent 时用 `AgentIcon` / `AgentMark`，不再新增品牌色 M 或品牌圆点。
- **文件类型图标（2026-10-26 用户拍板 A 方案，取代彩色字块）**：凡文件行、附件卡、文件选择窗占位一律用 `FileTypeGlyph` / `FileTypeMark`——
  Lucide 文件线条图标（与文件夹图标同一套线条，strokeWidth 1.8），类型靠**图形 + 固定识别色**两头认（PDF 红页面、Word 蓝 T 页、笔记绿笔页、
  题录黄书签、表格绿、幻灯橙、图片紫、数据花括号、配置齿轮、代码、终端、音视频、压缩包、备份钟），未收录类型画 l4 灰空白页、不留空槽；
  **禁再铺彩色底块或写 PDF / W / M↓ 字母标签**（一列每行一块底色太抢眼，与文件夹线条不是一套）。行内槽宽 14px，同层文件名与文件夹名对齐；
  大号占位只换 size、底色保持中性。识别色经 `--file-glyph` 传入，浅色主题 `.ccode-file-glyph` 同色相压暗 25%（细线条在米白上要到 3:1）。
- **符号语言统一**：导航与图标用单色几何符号（⚙⛁⌨◔✦◫⛭⇄），◈=AI 功能、⚑=pin/保留；**禁用彩色 emoji**。分区/组头折叠用 `FoldMark`（28px 模块），不要用 ▸/▾ 小字冒充按钮。
- **字号阶梯令牌化**：正文阶梯 `text-micro` → `text-xs` → `text-sm` → `text-base`，**禁 `text-[Npx]` 任意值**。
  **三平台根字号都是 14px**（2026-10-31 起 Windows 不再抬到 16px，间距 / 控件高 / 栏宽与 Mac 同一套；**以 Mac 调好的为准，改字号先在 Mac 上定**）。
  rem 档按 14 算：sm 12.25、base 14；`text-xs` 若照缩只剩 10.5px、比 micro 还小，
  所以在 `:root:not([data-platform="windows"])` 钉 `--text-xs: 11.5px`（2026-10-22），Mac 阶梯 = micro 11 → xs 11.5 → sm 12.25 → base 14；
  Windows 在 `:root[data-platform="windows"]` 把令牌钉成不低于 Mac 的最近整数（半像素在 DirectWrite 下发糊、xs / sm 四舍五入会撞档）：
  micro 11 → xs 12 → sm 13 → base 14 → lg 16 → xl 18 → 2xl 21；
  语义分工：micro = badge/时间戳/副注释（11px 是可读下限，不再用 10px），xs = 次级说明，sm = 正文/列表行，base = 页面标题。
  终端工作台整体提高一档（`.terminal-workbench` 覆写 micro→12、xs→13）；~~工作台首页与任务 / 审批详情局部覆写 sm→13、xs→12~~（2026-10-27 撤销：用户问「和全站字体一致吗」，工作台改回全站令牌——名称 sm、状态与几个数 xs、时间 micro，三块区块标题同 SectionHeading 的 base semibold）。侧栏 xs 提到 12.5px（`.ccode-app-rail .text-xs`，2026-10-23，
  节头 / 「项目」标签 / 「全部 N 条」，两个平台同值），对话行跟 body 14px。同类信息必须用同一档，禁止同页相邻出现两档灰字。
  **微圆角豁免**：圆角走令牌（`rounded-sm` 5px / `rounded-md` 7px / `rounded-lg` 12px），**禁 `rounded-[Npx]`**——但
  ≤4px 的微标记（步进器 1px 斜块、14px 图标 3px）例外，此处写死值：5px 的最紧令牌会把 6–9px 的标记磨圆到变形。
  例外仅限尺寸 ≤ 14px 的纯装饰/图标元素与不可点数据格（热力图格子圆角为百分比 22%、几何全收在
  App.css `.ccode-heat*`，组件不写死值），
  可交互控件一律走令牌。改动前先确认元素实际尺寸。
  Windows `body` 默认字号 14px（同 Mac），正文优先 `Segoe UI Variable`（中文回退雅黑）。
  **顶部上下文栏与导航胶囊不用 Variable**：WebView2 对可变字体不走 GDI hinting，小字发糊；
  `.ccode-titlebar` / `.ccode-top-nav-capsule` / Markdown 阅读（`.md-body`，含对话回放 `.md-chat`、
  笔记与产物预览）改静态 Segoe UI；字重不动。`.md-body` 在 Windows 把 13.5px 对齐到 14px（半像素发糊），
  **正文宽度与代码字体（2026-12-24）**：栏宽默认仍是按字数舒展的 clamp，用户选固定档才写 `--ccode-chat-col`，左缘刻度轨同用这个变量；代码字体、字号只经 `code-font.ts` 的两个根变量，新的代码展示一律用 `font-mono` + `.ccode-chat-code` / `.ccode-diff-code`，不另写像素字号。
  `.md-chat` 不吃这条：Windows 上按聊天字号阶梯（`--chat-base` 14px）与「聊天字体」设置走（2026-10-21 修：原先 Segoe 写死，Windows 上聊天字体选了没反应）。**Windows 聊天字体口径（2026-10-31）**：系统档 Segoe UI + 微软雅黑 UI 不变；多一档「现代黑体」（`sans`，只在 Windows 列出），HarmonyOS Sans → MiSans → 思源黑体 → 等线「装了就用」、都没装落回系统档，不随包带字体；衬线档不落宋体（SimSun 屏幕正文发虚），没装思源宋体时汉字回落雅黑、西文 Georgia；聊天字号非标准档取整数像素（小 13 / 大 16 / 特大 18），Mac 照旧 12.5 / 15.5 / 17.5。栈与字号在 `chat-style.ts`，`isWindows` 显式传参。聊天 Markdown 比笔记更瘦：行内 `code` 去描边只留浅底，`blockquote` 只留左线不铺 inset 底（警告/摘录才不会占半屏）。胶囊的 backdrop-filter 放到 `::before`。macOS/Linux 不走此块。
  浅色主题文字梯队按平台压深 l3/l4 两档（标题 l1 保持主题原值；Windows 正文 l2 另见下文 2026-10-26 条）：Windows 压最多（补偿 DirectWrite 小字号灰化），
  macOS 取原值→Windows 值 65% 的中间档（CoreText 字干较重，但原始 l3/l4 在 canvas 上仅 4.0/2.2:1 不过 WCAG AA；
  中间档 l3 ≥ 4.7、l4 ≥ 3.1，数值由 tests/theme-contrast.test.ts 锁定），Linux 保持主题原值。
  **Windows 再加深一档（2026-10-19 用户拍板，深浅主题都做）**：在原 Windows 值（深色主题即主题原值）上
  l3 向 l2 收 35%、l4 向 l3 收 50%——浅色压深、深色提亮，`[data-platform="windows"][data-theme=…]` 每主题一块，
  14 块紧挨着放在 macOS 块之前（深色 shadcn 的 l3/l4 块须排在其强调色块之前，测试取首个匹配块）。
  效果：浅色 l3 ≈ 6–7:1、l4 ≈ 4.4–5.2:1；深色 l3 ≈ 6.3–8.3:1、l4 ≈ 3.9–5:1。自定义配色走内联变量，不受影响。
  **「提高对比度」（2026-12-24，`highContrast`）**：`custom-theme.ts highContrastTokens` 从当前主题的令牌现算 l2/l3/l4 与 hairline/field 写内联变量，l3 ≥ 7:1、l4 ≥ 5.2:1、
  次序不变，底色与强调色不动；内置、平台加深档、自定义配色同走 `paintTheme`，**禁止为它另写一套 CSS 主题块**。
  **Windows 正文 l2 也抬（2026-10-26 用户对照 Claude 客户端：整体发暗发糊）**：同一组平台块里 l2 向 l1 收 50%
  （对画布约 9–10.6:1 → 10.5–12.8:1，浅色压深、深色提亮），l1 与 l3/l4 不动，`tests/theme-contrast.test.ts` 钉「原值 < Windows l2 < l1、> Windows l3」。
  侧栏子树 l3 抬到 l2 从浅色扩到深浅都做（`[data-platform="windows"] .ccode-app-rail`）。
  **Windows 保持灰度抗锯齿（2026-10-19 定论）**：透明窗口（Mica）下 WebView2 只画灰度字。曾用页面容器独立合成拿到
  ClearType，用户实看彩边像马赛克，已撤回；Claude 客户端正文同样是灰度，清楚靠高对比。**Windows 清晰度只从文字对比度
  与字重上补，不走 ClearType 合成层路线。** 侧栏子树 l3 抬到 l2 补对比（2026-10-19 浅色起，2026-10-26 深色同做；规则须排在基础 `.ccode-app-rail` 之后，
  chrome-opacity 测试按文本取第一条）。
  **强调色也可按平台微调**（2026-08-31：灰蓝正红的红在 Windows WebView2 直出 sRGB 下比 macOS P3 色彩管理显鲜，
  `[data-platform="windows"]` 覆写 shadcn/shadcn-light 的 cta 族只降饱和度不动色相，macOS/Linux 原值不变；
  平台覆写块必须排在 l3/l4 覆写之后——theme-contrast.test.ts 按选择器首个匹配块解析）。
  **已定现状，勿动（v3.90 否决）**：`App.css` 的全局 `button/input { font: inherit }` 未包 cascade layer，
  优先级高于 Tailwind v4 工具类——按钮上的 `text-*` 类实际不生效，**全站按钮按继承字号渲染**。
  曾尝试包进 `@layer base` 修复，全站按钮整体变小一档，用户实测「还不如之前」否决，已回退。
  局部块要统一字号的做法：给容器定字号、让按钮继承（不要再给按钮单独标 `text-*`）。
- **动效口径**：弹层入场 `ccode-pop`（150ms 只淡入，已绑在 `.ccode-float-surface` 上，弹层零额外接入；**2026-10-26 起不再缩放**——原 scale .98→1 以中心缩放，WKWebView 实测聊天「＋」菜单右侧提示字 150ms 里内缩 2.6px 再滑回，用户看到「后面的字符缩进一下」；退场 `ccode-pop-out` 同改只淡出。**文字浮层禁缩放入场**，要位移只平移整数像素外层；同日追加：Mac 上 `.ccode-float-surface` 设 `scrollbar-width: thin` 走系统原生浮层滚动条——自绘 6px 滚动条会在打开后才占宽，右侧字内缩 6px、截断多吃一个字）；
  遮罩入场 `ccode-fade`（120ms 透明度）；统一 `--ccode-motion-ease`，UI 反馈都在 200ms 内；`prefers-reduced-motion` 全局关闭（设置「动态效果」可单独选减少 / 完整：`motion-pref.ts` 运行时改写样式表里的这个媒体条件，新样式照常写媒体查询即可；脚本动画一律问 `prefersReducedMotion()`，不直接问 matchMedia）。
  **大面积 `filter: blur` 只能静止，禁叠常驻动画（2026-12-23）**：新对话光晕曾带 12s 呼吸缩放，Windows（WebView2）实测画面层反复丢失、整块对话区变白（内容其实还在），停掉动画即消失。
  **阅读区侧栏收起滑动（2026-10-14）**：`ccode-reader-panel`（200ms 负 margin 滑出 + visibility 参与过渡）——
  栏块常挂载、栏宽不变，Monaco/xterm 宿主零重排；重排类面板动画一律先问「内容是否逐帧重排」，
  重内容（编辑器/终端/canvas）只动外层占位、内容定宽，停稳后一次收口（PDF 侧配套停稳防抖）。
  **折叠区展开 / 收起（2026-10-23）**：用 `PageFrame` 的 `Collapse`（grid 行轨 0fr↔1fr 200ms + 内容 160ms 淡入，
  阶段逻辑 `exit-animation.ts` 的 `nextCollapsePhase`），禁止用 JS 量高度做展开动画；收起完才卸载（收着的内容不常驻 DOM），
  过渡中内容 inert、只竖向裁切（行的负外边距悬停底不被切），停稳后不裁。WKWebView 实测行轨可插值。当前接入对话里的
  三处：一轮的过程、过程行详情、长回复分节；其余 `{open && …}` 折叠区照旧瞬切，新接入前先看内容是否重（重内容不套）。
  **多行文字旁的图标**挂在 `.ccode-icon-line` 壳里（高 1lh、居中），对准第一行中线；壳与第一行字号不同时在壳上补同一个
  字号类（决策卡、帮助卡写 `text-sm`）。禁止再逐处手调 `mt-px / mt-0.5 / mt-[3px]`——对话字号可调，手调值一换字号就偏。
  **聊天输入框聚焦与嵌套托槽结构（2026-12-04 方案 C 精修）**：聊天输入框（`ChatComposer`）采用 Mesa 专属「外凹工作托槽 + 内嵌微浮输入卡」嵌套架构（外槽 `17px` 圆角、`3px` 贴边包槽配 `h-7` 轻盈顶部工作上下文/用量条，内卡 `.ccode-composer-inner` 同心 `14px` 圆角），收紧打字区与底栏高度避免臃肿；内卡底栏四角均衡分布——左下 `+` 直接紧挨权限门控（`bottomLeft`，无竖线分隔、弹出左对齐）、右下模型与思考选择器（`bottomRight`，弹出右对齐）紧贴 `30×26px` 风格 A 发送块（空态保持中性轻灰、有字才点亮主题主色），聊天态不再外挂冗余底部 `TerminalStatusBar`（纯终端与 peek 模式照旧）。两者点开的浮层共用 `.ccode-composer-popover`（14px 外角 + 7px `rounded-md` 同心行、顶部 1px 光学微光沿、风格 A 柔和微抬选中态与克制主题色勾选，彻底消除旧版 12px 胶囊条挤进 12px 弹层的圆角冲突）。**聚焦严禁蓝色外框与蓝光晕**：点击输入框后仅做极轻的中性边框微亮，不得引用 `--color-cta`。换行仍不重建 textarea（焦点、光标、输入法组词不丢），平时封顶九行，超出时滚动条同侧栏树（滚动时出现、停 0.9 秒消失），上下沿按可滚方向渐隐（`.ccode-composer-text` 的 mask），右上角「展开」至少占四成窗口高，Esc / 再点收回，清空或发送后复位。`TerminalLaunchPanel` 仍沿用 `.ccode-composer-row`。
  **浮层退场与锚定（2026-10-12 apple-motion 批）**：关闭不再是瞬时卸载——纯 dismiss（Esc/遮罩/点外）先播 150ms 逆向
  退场再卸载（`ccode-pop-out`/`ccode-fade-out`；挂载延续由 `src/exit-animation.ts` 的 `useExitRender`（自带 open prop 的
  壳：Modal/Sheet/MenuSelect/项目设置抽屉/useDownMenu）与 `useAnimatedDismiss`（父级挂载控制：CommandPalette/ContextMenu/
  随手聊历史）负责，reduced-motion 直接跳过延迟）。**commit 动作（选中命令/菜单项）不播退场**——立即执行，反馈由动作
  本身给；滚动关闭右键菜单即时卸载（位置会脱锚）。退场态 `ccode-exiting` 统一 pointer-events:none（点击穿透）。
  **抽屉按形态分口径**：居中对话框 pop、侧滑抽屉 slide（`ccode-sheet-right/left`，入场 220ms / 退场 150ms，走
  `--ccode-motion-spring` 弹簧缓动——linear() 临界阻尼近似 damping 1.0/response 0.3，旧引擎回退 cubic-bezier；Sheet 与
  项目设置抽屉已接，新抽屉一律同款）。**菜单展开锚定来源**（emil §7）：`ccode-anchor-topleft`（下沿菜单/右键菜单）与
  `ccode-anchor-top`（命令面板）——面板从触发器一侧长出来，不从中心凭空浮现；新增菜单类弹层必须带其一。
  focus 环 `outline: 1px solid var(--color-l3)`（field 色太弱，l3 提亮不换色相）。
  **页面切换与按压反馈（2026-09-13 沉浸感批）**：九个页面容器都是 `.ccode-app-main` 的直接子级，切页入场统一走
  `ccode-page-in`（160ms 淡入 + 3px 上浮；容器 `hidden`→显示时重播；reduced-motion 一并关闭）——新页面不加自己的入场动画；对话页与研讨页是聊天层同一格，两者互切不放（`ccode-page-quiet`，2026-11-11：侧栏点对话 / 研讨画面动一下，对话之间切不动）；
  主/次按钮按下 `scale(0.98)`（`.ccode-action-*` 的 unlayered 规则已把 transform 纳入过渡表，压过 utilities 层）。
- **粘性页头玻璃化（2026-09-13）**：`.ccode-page-header` 背景透明，磨砂由 `::before`（`z-index:-1`）承载——
  底色 `color-mix(--ccode-surface-base 74%, transparent)`（自动跟随所在 PageFrame 表面，项目工作面为 rail2）+
  `blur(16px) saturate(140%)`；内容滚动时从页头下穿过呈磨砂，静止时与画布融为一体（Linear 口径）。
  模糊放伪元素层、文字/控件留在上层不参与栅格化，与顶部导航胶囊同一 Windows 口径、无需平台分支。
  给页头换底色必须改这条，**不得在 PageHeader JSX 上再铺 `bg-canvas`**（会在玻璃上盖回实心块）。
  项目页身份头（`ProjectIdentityHeader`）复用同一类（rail2 基色自动跟随 `data-surface="workspace"`）；
  全站页面级 sticky 头只此一套玻璃配方，**禁止再各自铺实心底**。
  **项目页签不进滚动层（2026-09-29）**：课题名和「对话 / 任务 / 定时任务 / 文件 / Agents」钉在项目主区顶部（`PageFrame fill` + `ProjectSurfaceTabs` 的页签行 `shrink-0`）。滚动只发生在页签下面的 `data-project-main-scroll`。2026-12-03 起页签与「＋ 新对话」并进项目头那一行（`ProjectSurfaceTabs barHost` 挂进 `ProjectIdentityHeader` 的槽位，窄窗时整段折到下一行），路径不再常驻、进项目名悬停与 ⋯「复制项目路径」，课题主题入口在这一行只留图标。文件页、对话页的列表在这块里自己滚，不再用 `100dvh` 估一整屏高度。
- 对话页快筛/建议 chips 与会话行内 meta 丸
  不铺底色块（hover 才现底、激活筛选 `bg-seg-sel`，禁 CTA 粉填充——筛选不是主操作）；工作台内容卡
  不带描边、空态不套虚线壳。
- **曲率三档（2026-09-13 调整）**：`--ccode-radius-panel`（内容卡/面板，`rounded-lg`）9→**12px**——
  9px 在扁条卡上接近直角；`--ccode-radius-control` 7px（按钮/输入）、`--ccode-radius-tight` 5px
  （小徽标/行内码）不动。改曲率只动 `App.css` 这三个令牌，禁止在组件上另写 `rounded-[Npx]`。
- **标题栏不画底线（2026-09-13）**：macOS 自绘标题栏与侧栏同一层桌面磨砂罩，二者之间不再画 border-b——
  chrome 融成连续 L 形（Codex/Linear 口径），标题栏与主区的分界由磨砂罩→实心 canvas 色阶承担，「沉浸 = 减少边界」。
- **顶栏左侧运行活动分工（2026-10-17；2026-12-21 撤除灵动岛与顶栏项目芯片，规则单一出处 `src/shell-context.ts` + 单测）**：同一件事每种侧栏形态只出现一处。展开态顶栏左侧留空（项目树各对话行尾光标已承担运行状态）；图标态与完全隐藏态均由顶栏左上侧栏图标悬停无缝探出完整侧栏（含主入口、项目树与底坞，贴紧窗口最左沿 `left=0` 无空隙），撤除割裂的顶部灵动岛（`TopNavCapsule`）、岛内对话切换器（`ChatSwitcher`）与顶栏项目芯片（`TitlebarProjectChip`），运行活动摘要统一通过顶栏 `RunActivityButton` 展示。
- **侧栏课题行操作（2026-10-17）**：悬停 / 键盘聚焦 / 菜单开着时行尾出 ⋯（MoreHorizontal，右对齐弹同一份 ContextMenu，
  右键贴光标）——右键是不可发现的入口，⋯ 是可见入口。菜单＝置顶 · 在终端打开 · 重命名 | 访达 · 复制路径 | 移除 | 危险。
  置顶是界面偏好记 localStorage（`ccode.projectTreePins`，纯逻辑 `src/project-tree.ts`），置顶课题移出原分组单列
  最上「置顶」段（不重复出现）。**不做**：标为未读 / 分叉（会话概念，课题没有）、移到分组（工作方式终身一种，
  分组由它决定）、字母快捷键（中文菜单配英文字母不协调，菜单已支持方向键 + 回车）。
- **侧栏内控件走薄雾不走实心（2026-10-17）**：玻璃侧栏里禁用 `fieldClass` / `searchFieldClass` 这类实心底输入框
  （canvas/inset 底在磨砂上是一块不透明补丁，浅色主题尤甚）。侧栏输入框用 `.ccode-rail-search`：前景色 6% 薄雾 +
  0.5px 前景色内描边，悬停 8%、聚焦 10% + 描边提亮，任何主题与透明度档位下都随底色走。侧栏本体加一圈 0.5px 前景色
  7% 内描边作玻璃边缘（零偏移零模糊，不违反零阴影）。侧栏结构（2026-10-27 去品牌行，2026-12-02 P1w 与 2026-12-04 对齐 `codex-style-ui.md` §3.2）：顶部入口（新对话/新项目/专家团/对话管理；「运行」不在侧栏，
  在跑看项目树各行的运行状态光标）→ 项目树（团项目展开后首行为「项目群」）→ 底部各家额度圆环条（`RailQuotaStrip`，有数据时显）+「设置 / 设置与工具」单入口上弹菜单（打开连接/技能/MCP/用量宽屏页与悬浮「设置」大窗 14 分区，以及帮助与发送反馈）；图标态文件夹＝去项目页，
  切项目由顶栏项目芯片弹专用切换面板补位项目树（不用通用 ContextMenu——长清单在菜单里无搜索无分组折叠，课题一多就乱：
  面板 w-72、搜索自动聚焦、>8 个先列「最近」、分组可折叠与树共用记忆、限高内滚）。透明度设置用分段按钮（全透/25/50/75/85/原样），不用下拉——立即生效、侧栏即预览。
- **侧栏高度让给项目树（2026-10-22，2026-12-04 底部收敛为单入口上弹菜单）**：项目是侧栏里最常点的东西，固定行不得把它挤出滚动条。
  一，底部管理区由早期五枚横排图标进一步收敛为「各家额度圆环条 + `设置 / 设置与工具` 单入口上弹菜单」（`codex-style-ui.md` §3.2）；菜单与命令面板图标统一取 `NAV_ICONS`：连接 `Cable`、设置 `Settings`（齿轮，不用滑杆 `Settings2`——无字时易读成筛选）、技能 `Wand2`
  （不用 `Sparkles`——星光在本应用读作「AI 生成」）、MCP `Blocks`、用量 `BarChart3`。二，项目搜索收进左上角顶栏放大镜（`⌘⇧F`）。
  三，~~分组组头的数量只在收起时显示~~（2026-10-23 侧栏不再分组，见「侧栏挂对话」）。四，项目树选中行使用柔和选中底（`bg-rail-sel` + `0.5px` 微光内边）+ 强调色图标 + 强文字。五，侧栏「对话」入口叫
  ~~全部对话~~ → ~~搜对话~~ → **对话管理**（2026-10-23 侧栏挂对话起：日常找对话在树里，这个入口只管跨项目搜索与整理，点进去光标落在搜索框；2026-10-27 改名「对话管理」，图标统一用 `NAV_ICONS.sessions`（MessagesSquare），侧栏入口、对话切换器末行、命令面板、灵动岛四处同一个，不再用放大镜——放大镜只留给真正的搜索框 / 顶栏搜索入口）；
  页面名、胶囊、快捷键、命令面板仍叫「对话」。
  六，现行默认侧栏宽度为展开态 **224px** / 收起态 **56px**（可手动拖侧栏右边缘调整并记忆，双击回默认宽），贴窗口左缘、与主画布间以单根 `1px` `border-r border-hairline` 直切（`codex-style-ui.md` §3.2；早期 208px / w-72 与外围 5px 缝均已收口）。
  七，**组内拖动排序**（同日用户「按你推荐的做」）：只在同一段里拖（置顶段 / 某个工作方式组；2026-10-23 起不分组，段＝置顶 / 课题 / 未添加），不跨组——分组由工作方式决定；搜索时不拖。
  手感照运行页标签条（pointer 事件自实现、竖移超 6px 起拖、源行 `bg-raised` 浮起跟手、其余行 150ms 让位、松手先吸附再落定、吞紧随的 click，
  槽位判定复用 `tab-drag.ts`，left/width 换成 top/height）；⋯ 上按下不起拖。顺序记本机 `ccode.projectTreeOrder`（一张全局路径表，只比同组
  相对先后；`project-tree.ts applyOrder / reorderGroup`），置顶段的顺序就是 pins 表。默认顺序是 `list_projects` 的最近打开降序，拖过的组
  才固定、新加的排组尾。切换面板各组同表排序，「最近」段仍按打开时间。
  坑：组头与课题行是 `<button>`，全站 `button { font: inherit }` 让它们吃侧栏字号，`text-xs` 不生效；同排的 `<div>` 组头（置顶）
  不能写 `text-xs`，否则比别的组头小一号。
- **运行状态光标（2026-10-24 用户：「在跑的那段对话行尾的绿点换成 Mesa 的独有设计，用一个光标代替，运行中就是灰色光标闪烁，其他你根据这个设计」）**：
  「这段对话的 Agent 现在怎样」一律画 M▁ 里那道横光标（`RunCaret` + `src/run-caret.ts`，样式 `.ccode-run-caret`），**不再用绿点 / 黄点**。四态：
  **working** 灰（l3）呼吸——2.4s 一明一暗、缓入缓出，最暗 22%（同日二改，用户：「不要闪烁，做成呼吸」；原先同聊天插入符硬亮灭，一列好几个在闪太吵），**鼠标放到所在那一行上停在常亮、不再给 ⋯ 让位**（⋯ / ＋ 出现在光标右边；节头光标 mr-2.5 与对话行竖着对齐）；**idle** 淡灰（l4）常亮＝进程开着、这一轮做完在等下一句（原先也是绿点，与干活分不开）；
  **confirm** 品牌琥珀常亮、深色底带一点余辉＝轮到你。**运行状态里琥珀只表示「轮到你」**，与输入框插入符 / 发送块「你在这里写」同义；
  **unread** 链接蓝（`--color-link`）常亮＝这一轮做完了、你还没去看（chat-unread.ts 那一笔；2026-10-26 用户加，「点进去查看变成更淡的灰色光标」，
  并强调「不是等你确认，别弄混」：有结果可看、不看也不耽误，所以不用琥珀）。又在干活 / 等确认时照旧（`withUnread`），进程已收掉也照样蓝到你点开。
  **0.5em × 0.2em（侧栏行里约 7×2.8px，最薄 2.5px），放进 items-center 的行里与标题字竖着居中**（同日三改，用户：「光标放在标题垂直居中的位置，大小长短粗细你看如何更合适」；原 0.62em × 2px 坐基线，居中后细长的读成减号，收短加厚到同聊天插入符的 2.5:1；更短更厚成圆点、竖条丢了 M▁ 的横向，都否了；flex 居中与中文字墨中线量过只差约 0.2px，不另挪）。**居中后不夹在句子中间**（读成破折号）：只放行尾、状态字后面（工作台课题行在「运行中」后面）或最前（待确认提醒条）；图标旁边绝对定位由调用方给位置；
  旁边已写状态字的（「2 运行中」「待确认」）传 `decorative` 免得读屏念两遍。几个合成一个（节头、活动芯片、图标态「运行」）取最要紧的：等确认 > 做完没看 > 干活 > 闲着（没看的排在干活前面：收着的课题里有结果等你看，比还有一段在跑更该露出来）。
  **侧栏对话行里光标单独占一格**（2026-10-26 用户：几道光标上下对成一列）：光标格在行尾，标题再长也在它前面淡出、不打「…」（`.ccode-rail-fade` mask 右缘渐隐，照 Claude 客户端侧栏）；没在跑的行不留这一格，标题写到行尾才淡出；鼠标移上去 ⋯ 原地顶替光标格（2026-10-31 起对话行不再放 ×，见下「行尾一格」）。
  用在：侧栏对话行 / 「其他打开的」行 / 收着的节头 / 项目切换面板，顶栏活动芯片与列表、灵动岛，对话头标题后（闲着不画），
  对话页列表与回放顶上的徽标，工作台课题行、大卡状态行与多段列表，待确认提醒条。对话头原来的 8 段虚线转圈随之删掉。
  定时任务「正在跑」、连接「测试通过」等别的对象的状态点不在此列，照旧。减弱动态效果时不闪，高对比度模式改用系统色。
- **侧栏补齐五件（2026-10-24 用户：「都做」，并要求设置里的快捷键等同步）**：
  ①**跑完没看**（`chat-unread.ts`，App 维护 `store.unreadChats`）：注意力 working → done 的那一刻没在看它（不在运行页、不是正看着的那段、Mesa 不在前台）记一笔，
  看到即消；有会话 id 按会话记（标签因空闲被收也留着），否则按标签记、认出会话后挪过去。样子＝行尾蓝色常亮光标（2026-10-28 起标题不再变亮：对话标题一律 l1，见下「侧栏字色」），收着的课题节头行尾同样挂蓝光标；悬停写「跑完了，还没看」。不进收件箱、不弹通知（跑完是每天的事，收件箱口径不变）。
  ②**⌘N 新对话**（`hotkeyNewChat`，同侧栏「新对话」；Mac「文件 → 新对话」菜单固定 ⌘N，同 ⌘K 先例），输入框里也生效，
  Windows / Linux 焦点在终端里时让给 shell（`globalHotkeyAllowed`：Ctrl+N 是下一条历史）。
  ③**侧栏宽度可拖**（`rail-width.ts`）：右边缘 1.5 宽的分隔条，拖改、双击回默认 18rem，14–26rem，窗口小时上限收到窗宽 40%（偏好不改），记 localStorage。
  ④**置顶对话**（`sidebar-chats.ts` `CHAT_PINS_KEY`，localStorage）：树最上面「置顶」一节，跨课题、原课题下不重复列（`listed` 也算上，开着的标签不另挂），
  ⋯ 菜单「置顶 / 取消置顶」；**与对话页「保留」（快照）不挂钩**——我先前提议复用它，核对后是两件事。
  ⑤**键盘**：⌘0（`hotkeyFocusRail`，同 VS Code Ctrl+0 聚焦侧栏）把光标放到正看着的那段（侧栏收着 / 隐藏时先展开），树里 ↑↓ / Home / End（`railNavIndex`，到头不绕回）、
  回车打开、课题名上 → 展开 ← 收起、对话上 ← 回课题名；可走的行带 `data-rail-nav`，课题头另带 `data-rail-folder` / `data-rail-open`，节容器 `data-rail-group`。
  **设置同步**：页切九条按图标态侧栏重排（工作台 ⌘1 · 运行 ⌘2 · 搜对话 ⌘3 · 项目 ⌘4…，字同侧栏，「对话」改「搜对话」并在进页时聚焦搜索——快捷键、命令面板、
  灵动岛统一走 `store.goEntry`）；全局卡加新对话、在侧栏里选对话；新增「固定快捷键」只读卡（⌃Tab 等）；启动页下拉写页名（`PAGE_HOTKEY_DEFS.page`）；
  灵动岛与「岛上显示的入口」顺序同侧栏（新对话插在工作台后，岛休眠面报页名「对话」而非「搜对话」，`NavItem.page`）；侧栏入口悬停带快捷键。
- **侧栏挂对话（2026-10-23 第一期，用户拍板「做仔细了 先做第一期」）**：第一性原理三条——**对话是唯一的对象**（在跑 / 等确认 / 闲置只是状态点，
  不靠「在运行页标签里还是在列表里」区分）；**每段对话只有一个家**（某个项目或随手聊）；**说话只在运行页一处**。落到侧栏
  （同日二改，用户贴 Claude 客户端侧栏：「参考 claude 的侧栏，原本的科研编程工作分类不要了」）：**不再按工作方式分组、不画缩进线**，
  一节一节平铺——最上面 **随手聊**，再是置顶课题（名字后小图钉）、其余课题（最近打开 / 拖过的顺序）、没添加的仓库沉底（字淡一档）。
  **2026-10-27 侧栏可读性与多选反馈（用户执行优化）**：项目名与随手聊名保持 xs，正文最低使用 l3，未添加的项目不再叠低透明度；保留文件夹图标、无缩进和当前项层级。多选同时用底色与勾选标记，按钮通过 aria-description 报告选择状态，常驻 status 区播报数量（清空也报告）。以下历史亮度规则冲突时以本条为准。
  **2026-10-27 侧栏搜索（用户执行优化）**：搜索入口固定在工作入口下、树滚动区外；「项目 N」只放计数和添加。搜索用 Modal + body portal，初始焦点给输入框，Tab 约束在弹层，Esc 在任意控件上可关闭并返回入口；结果用 combobox/listbox/option 语义。复用会话的真实光标状态筛运行中（working）、等确认、未读；筛状态时只列已有对话记录，不混入项目、不猜未识别会话的状态。搜索打开时探出侧栏不因离开或 Esc 先卸载。以下历史搜索入口规则冲突时以本条为准。
  **2026-10-27 侧栏分节与图标入口（用户执行优化；2026-12-21 收口）**：图标态移除冗余的旧「项目」直达按钮，与展开态主入口保持一致（新对话 / 新项目 / 专家团 / 对话管理），顶栏与左图标栏融成连续壳面且图标态与完全隐藏态主画布均以 12px 四角圆角 + 极淡光学描边浮嵌（图标态右/底留 6px 壳边，完全隐藏态去掉顶栏横线并左/右/底三侧均留 6px 壳边，`.ccode-app-shell:is([data-nav="icons"], [data-nav-hidden="true"])`；展开态维持全高直切无缝贴合），图标栏宽 42px 与 42px 顶栏 1:1 等宽且图标中心严格共轴于 `(21px, 21px)`；顶栏左上仅留单枚三态同框侧栏图标（浅洗展开 → 窄栏图标 → 淡线隐藏，`⌘\` / `Ctrl+\` 仍可直切隐藏态并记忆原形态），图标态与隐藏态悬停该图标即从 `left=0` 无缝滑出完整侧栏（主入口 + 项目树 + 底坞，无空隙）；保留 ListTree 图标悬停/点击探出、空白悬停、左边缘、⌘0 仍有效；键盘打开后定位到当前行，Esc 关闭返回原焦点。「置顶」「其他打开的」标题是折叠按钮（默认展开、记 `ccode.railCollapsedSections`），显示数量，收起时汇总原有状态光标；左右键开合，定位当前项遇到人手折起的分节只聚焦节头。收起置顶取消本节多选，其他节的选择保留；行数配额扣除实际可见的分节行。保留每段对话唯一归属及项目排序。
  **侧栏三层**（2026-10-24 用户贴截图：「侧栏有些分不清哪些是项目、哪些是会话」——原先节头 12px l3、对话 13px l3、「展开更多」12px l3，
  字号只差 1px、同色同起点，节头和「展开更多」一模一样）：**分层靠图标和缩进，不靠字号、粗细、亮度**——
  ①**分节标签**（「项目」「置顶」「其他打开的」）＝`RAIL_SECTION_LABEL`：xs、font-medium、字距 0.08em、l3；「项目」是标签，「置顶」「其他打开的」可点开合；
  **树内顺序（2026-10-26 用户：置顶的对话和随手聊都不是项目，压在「项目 N」下面读不通）**：置顶（对话）→ 其他打开的 → 随手聊 →「项目」标签行（2026-10-28 起不写数字、不带 ＋；置顶 / 其他打开的节头也不写段数，只给读屏）→ 课题三段。
  **侧栏行距（2026-10-28 用户嫌挤，照 Claude 客户端）**：顶部入口 h-9 + 3px、图标与字隔 mr-3、红绿灯下留 pt-3；树里对话行 h-8 + 3px，
  节头 / 课题行 h-8，收着的课题之间 3px、展开的上下 pt-3，置顶 / 其他打开的一节底 pb-4，「项目」标签 mt-4。改间距同步改 `quotaOf` 的固定高度折算。
  **侧栏字色（2026-10-28 用户嫌暗，照 Claude 客户端）**：内容亮、说明暗、状态交给光标。顶部入口与对话标题一律 l1，选中只靠底色（入口另加强调色图标）；
  分节标题（置顶 / 其他打开的 / 项目）与课题名、随手聊同一档：13px（`.ccode-rail-text`）加粗 l2，正看着的课题 l1；置顶行尾项目名、「显示更多」、
  空态提示保持 l3 / l4。未读、在跑、等确认只看行尾光标，任何行都不靠变亮报状态。
  标签行随树一起滚动（不再钉在滚动区外），紧跟它的第一段不垫 pt-2；`quotaOf` 的固定高度把这一行算进去；
  **侧栏底部一排（2026-10-25）**：展开态平时连接、设置 + 一个 › 记号（同日用户：⋯ 读作「更多菜单」，换成往右指的 ›），鼠标进这一排（或焦点进来）抽屉 `.ccode-rail-drawer` 宽度 200ms 从一个 › 滑到三个图标、技能 / MCP / 用量依次（40ms 起、每个 +35ms）淡入右移、› 同时淡出，移开时同时退不排队；连接设置位置不动；减弱动态效果直接切；在这三页时常开。不用点开菜单（用户：「三个点点击比较麻烦」）。**2026-11-22 补（用户）**：检测到新版本时，这一排最右侧出现「更新」快捷按钮（收成图标态沉底，不带 `data-rail-bar-item`、不进拖排），悬停触发抽屉限定在左侧图标组内，移到更新按钮不弹开抽屉；抽屉展开且侧栏较窄时按钮收成纯图标、最窄或拖拽中让位不裁切；点击原地打开 `HelpUpdateDialog`，下载安装状态经 `app-update-install.ts` 模块级共享，三处入口进度同步。
  **悬停提示 `.ccode-tooltip`（2026-10-25）**：HoverTip 照 macOS 原生提示——固定中性灰底（深 #2c2c2e / 浅 #f6f6f6）、1px 描边、圆角 7px、12.5px，不跟主题（原生提示也不跟）；原先 float-surface 在深色下是一块黑。
  **2026-10-25 改（用户对照 Claude 客户端，第二批 5/7）**：课题名降成小号灰字分组标题（xs 12px、l4，悬停 l2，当前课题 font-medium，图标 13px l4，保留文件夹图标），对话不再缩进（`pl-2`，左缘对齐课题图标），分层改靠字号字色；**2026-11-11 用户再定**：课题下流程步骤组头与对话的字顶格（`pl-2`）对齐，步骤组头的开合箭头放行尾（同运行光标一列；步骤组头行尾只一格：平时是收着时组里最要紧的光标、展开时空，悬停 / 聚焦时开合箭头原地换掉光标，同对话行 ⋯ 换光标），组里的对话缩到与步骤名的字左对齐（步骤号占定宽 `w-4` 一格，组内 `pl-[1.125rem]` = 这一格 + 间距；同日用户）；研讨的人形图标仍在标题前（同日用户看过行尾版后改回：「讨论会话的那个符号放在前面」，同新对话 / 终端行的小图标），占与步骤号同宽的 `w-4` 一格，研讨标题与步骤名、组里对话的字同一条线；课题行文件夹图标格 `ml-0.5`（原 `ml-1` 整行靠右 1.5px），文件夹图标 / 步骤号 / 人形同一列、课题名与步骤名 / 研讨标题同起笔；否决「每行留前导格、对话缩到课题名」（等于推翻本条不缩进）；「展开更多」改成最后一段下面的小字「还有 N 段」（2026-10-31 用户：每个课题一个数看着别扭，改写「显示更多」不带数字，段数进悬停与读屏；h-6、micro、l4，`chatSlots` 每个展开文件夹留 1.75rem）。**2026-11-15 用户再定（推翻 11-11「研讨人形在标题前」及接力行首色点）**：侧栏课题下所有会话行（含研讨、接力对话、编程分支工作树对话、PDF 沉浸精读对话、普通对话）的标题统一在左缘 `pl-2` 顶格对齐，不再在标题前放色点或人形图标；状态之外的身份微标一律归入行尾静默位（接力对话为 `10px` 官方图标径向镂空叠放簇、无箭头无黑边；编程非主仓工作树为 `GitBranch` + 分支短名；PDF 精读为 `BookOpen` 小书本；研讨为 `Users` 人形标；对话行的静默微标在鼠标悬停或菜单打开时统一原地让位给 `⋯`）。下面①–③里与此冲突的旧口径以本条为准。
  ②**课题行**＝最前一格图标（`renderFolderToggle`：收着 Folder、展开 FolderOpen、随手聊 MessageCircle（2026-10-27 由 MessagesSquare 换来：两个方气泡是「对话管理」的入口图标，挨着撞；圆气泡同输入框项目按钮里的随手聊、同「新对话」MessageCirclePlus 一家）、没添加的 l4），鼠标移到这一行上图标换成 › / ⌄，
  点图标或名字右边到行尾的空白（`renderToggleSpace`，连同收着时的状态光标；同日用户：「点击项目名字右边的空白区域无法展开收起」）只开合，点名字进项目页**并展开它的对话**（随手聊没有项目页，点名字也只开合；有「项目群」行的课题 2026-12-03 起点名字也只开合，进项目走项目群行，选中底亮在项目群 / 负责人行，收着时才亮节头）；名字 13px（`.ccode-rail-text`，与对话同档）l3，当前课题 font-medium；
  原名字后的小箭头撤掉（状态由文件夹开合图标带）；节与节之间 `pt-3`——**只在自己或上一节展开时留**，收着的课题一行挨一行只隔 `pt-px`（2026-10-27 用户：收起的文件夹太高，一排七八个收着的课题每个占 40px）；
  ③**对话行**＝缩进 `pl-7`，文字起点与课题名第一个字对齐（课题名起点 = ml-1 + 图标格 size-6 = 28px）；「置顶」「其他打开的」里的对话不缩（上面是标签不是课题）；
  开着的新对话 / 终端行的小图标放在缩进之后，不进课题图标那一列（免得看成课题）；「展开更多 / 收起」同缩进、xs、l4（动作，不是对话）。
  对话行字号 13px（`.ccode-rail-text`，2026-10-24 用户「再小一点点」；原跟 body 14px 与「工作台 / 新对话」同档）、字色 l1（2026-10-28 起，见「侧栏字色」；此前 10-24 用户「标题不用全亮着」定为 l3 / 悬停 l2 / 正看着 l1，已推翻）、行高 `h-8`，运行状态光标放**行尾**；展开后列该文件夹最近 `SIDEBAR_CHAT_LIMIT`=5 段 +
  「展开更多」。**列几段按侧栏空位定**（同日用户：「查看全部改成展开更多，根据侧栏空位多展示一些」）：每个展开的文件夹至少 5 段，
  滚动区还有空位从上往下补满（`chatQuotas` / `chatSlots`，ResizeObserver 量滚动区高、行高按 rem 折算）；「展开更多」在原地多列
  `SIDEBAR_CHAT_STEP`=10 段（`expandedExtra`：在眼下列着的段数上加，空位补出来的不白算），点过才出「收起」，只记本次打开期间；
  看全部、搜、整理走节头 ⋯「在对话页看全部对话」。纯逻辑 `sidebar-chats.ts`，界面 `ProjectTree.tsx`。
  规则：一，**默认只展开正在聊的文件夹**（运行页活跃标签 cwd 所在的课题，工作树归主仓；`folderOpen`：人手开关过的按记下的
  `ccode.projectTreeChats`）——否则整棵树摊开。二，**运行状态**：对话行——Mesa 标签按注意力分三态、Mesa 外终端在写算在干活（画法见下条「运行状态光标」）；
  课题收着时取最要紧的汇总在节头行尾（**推翻 10-22「树里只认在跑、黄点归收件箱」**：对话挂进树后，收着的课题里有一段在等你，这一行得看得出）。
  三，对话行**只写主题**（去掉自动起名的「MMDD|类型|」，闭集类型才去；完整标题、Agent、多久前放悬停），侧栏窄，前缀占地方又没信息量。没起名也没说过话的空对话（`tidySessionTitle().unnamed`）不进课题 / 随手聊（`listedInFolder`；对话页照列，开着的经 openTabRows 照挂，置顶不走这条）；随手聊节头 ⋯ =「在对话页看全部随手聊」+「归档 7 天没动的（N 段）」（`staleScratchChats`：连空对话，置顶 / 开着 / 外面在跑 / 无时间的不动，先确认，2026-10-26）。挂在课题下时再去掉开头重复的课题名（2026-10-26：步骤对话起名带项目背景，常写成「测试项目综述大纲…」）——课题名至少 2 个字、剩下至少 4 个字才去，连带后面的分隔符；置顶一节看不出属于谁，不去；搜索弹层同口径（文件夹名另起一行）。**多选（2026-10-27 用户：「侧栏加上多选」）**：⌘（Windows Ctrl；Mac 的 Ctrl 点是右键）点一行加进 / 拿出、⇧ 点从起点整段换上（起点＝上回 ⌘ 点的那段，没有就是正看着的那段，`nextPicked`）、对话上 ⇧↑↓ 同理；带修饰键只选不开，不带修饰键点下去清掉选择并照旧打开，Esc 清掉。选中行铺 `.ccode-rail-picked`（nav-accent 18%，悬停 24%，不乘透明度系数，和正看着那段的中性提亮 + 左条分开）；树底 `已选 N 段` 薄雾条（bg-hover，不画横线）放置顶 / 取消置顶（`pinPicked`：有没钉的就补钉，全钉着才一起取消）、归档（先确认、逐条写，同随手聊批量归档 `archiveChats`）、×；选了 ≥2 段时在其中一行右键 / ⋯ 出同一份批量菜单。只有会话行能选（开着还没认出会话的行不能）。**怎么让人发现多选（2026-10-27 用户：要悬浮气泡，设计稿 `docs/archive/mockups/design-rail-multiselect-tip-mockup.html` 四版里选 B + D）**：B＝用 ⋯ / 右键对单段归档或置顶，1 分钟内同一件事第 2 次（`noteSingleAct`）时，贴在刚处理那段的下一段（`nudgeAnchor`）右边出气泡「刚归档了 2 段」+「不用了 / 从这段开始选」（后者把那段选上），点别处 / Esc / 滚动收起；D＝第一次选上一段时贴在「已选 1 段」条上面教 ⌘ 点 / ⇧ 点，选到 2 段或取消就收。两条各出一次（`PICK_NUDGE_SEEN_KEY` / `PICK_NEXT_SEEN_KEY`，出了就记），选到过 2 段两条都算出过。气泡是 `CoachTip`（`.ccode-coach`：底与边同 `.ccode-tooltip`、零阴影、旋转方块小三角、键位用 kbd 细线框，主按钮 cta）。否决：A 首次悬停就弹（打扰还没想用的人）、C 带动画的大气泡（像新手引导）、菜单里加「多选」项与行悬停文字（用户要的是气泡）。**一次性提醒气泡的通用规矩（2026-10-27 用户定，`coach-tips.ts` 登记、计数纯函数）**：①只在看得出用户正在用鼠标绕远路时出（同一件事做到第 2 次之类），不首次即弹；②每条出过就记下永不再出，用户按过对应快捷键也记下；③一次打开 Mesa 最多**主动**出一条（`canShowCoachTip` / `markCoachTipShown`），followUp（接着上一条、回应用户自己刚做的动作，如多选 D）不占名额；④贴在刚点的地方旁边：侧栏的贴行右边伸到画布上，顶栏按钮的挂在下面（`showFloatingCoach`，挂 body、同时只有一个，点外面 / Esc / 侧栏滚动 / 窗口变大小收起；对话区自己的滚动不收——打开对话会自动滚到底）；⑤目前五条：多选 B / D、侧栏 A→B→A→B 来回点提醒 ⌃Tab / Ctrl+Tab（`noteChatOpen`，2 分钟内；刚离开那段已被「只看没说」自动收掉、⌃Tab 回不去时不提；「并排看」= 把它开到右侧分屏）、用鼠标关对话（侧栏 ⋯ / 对话头 ⋯）5 分钟内第 2 段时提醒 ⌘W / Ctrl+Shift+W（`shortcut-nudges.tsx`；确认框开着时不出）、用对话头右上角 >_ 在聊天和终端之间 5 分钟内点到第 3 下（去、回、再去；只看一眼终端不算）时挂在按钮下面提醒切换快捷键（设置里眼下的键，禁用了不提；2026-10-27 用户：「聊天层切换终端也加一个」）。新加一条照这五点，候选与不加的理由见 architecture §10 同日条。**第六条（2026-10-31 用户点名，例外于①）**：用量页订阅余量卡第一次有多家、卡收着时，挂在摘要下面告诉能左右滑动切换（`planSwipe`）——收起态不放标签，不提示没人知道能滑；占主动名额，滑过一次也记下。**第七条（2026-11-05 用户点名，例外于①③）**：文献雷达有命中、积累清单还空时，挂在第一条命中下面、小三角对着书标，分三步说「加入积累 → 打开来源下全文 → 在「我的积累」里精读写笔记」（`radarNext`，`LitWatchCard` 的 `RadarNextTip`）；出着时第一行的行内操作常驻不靠悬停；点「知道了」/ × 或积累一有条目就记下不再出——命中出来以后下一步做什么不提示就没人知道，行内按钮平时又藏在悬停里。**第八条（2026-11-15 用户点名，例外于①③）**：项目页「目标」与右上角「＋ 新对话」同屏可见时（`coexistsWithNewChat`：无流程科研、工作项目，及展开「流程之外」的科研流程项目），首次自动在「目标」标题下（步骤线下的紧凑形态在上方）弹对比气泡（`goalVsChat`，`ProjectUserTasksView`），一弹出就记下；任一弹层打开时收起；标题旁常留 `ⓘ` 可随时再看，手动打开的点外面 / Esc 收起——两个入口都能让 AI 干活，不说清一个改项目文件夹、一个在副本里做要验收，容易用反。置顶一节的行尾补小字写所属课题（`originOfChat`：课题名 / 随手聊，不在任何文件夹里的不写；micro、l4、max-w-[6.5rem] 截断，悬停 / 聚焦时 hidden 让位给 ⋯，悬停提示同写，2026-10-26）；**置顶的全属同一个文件夹时行尾不写**（不在任何文件夹里的也算一类；悬停提示照写。2026-10-30 用户：四条都写同一个课题名分不出谁，白挤标题）。
  四，**点对话行 = 进运行页这段对话、能直接写、只看不起进程**（`openConversation` → `resumeLazy`，见 terminal.md「只看不接」）；连接 / 模型 / 思考档
  默认**用这段对话上次的**（2026-10-24 用户：「点击一个会话输入框底部应该是该会话之前使用的模型配置」；`resumeProfileChoice` + `session_resume_config`，
  会话自己那条连接没了才按 `projectResumeProfileId` 的项目「对话」槽 / 项目默认），只看不接时输入框底部照常摆权限与「模型 · 思考」芯片、能改，Agent 锁定。正在看的那段（与项目页里的课题节头同理）铺选中底 + 左缘强调短条
  （`.ccode-rail-active`，同工作入口）。五，节头行尾悬停 **＋**
  （课题：`startProjectChat` → `openProjectChat`，**空白对话、发第一句才启动、每次新开**，项目说明（对话注入）发第一句时由 TerminalView 按目录现拼、悄悄附在第一句前；
  随手聊：同「新对话」）与 **⋯** **平时不占宽**（`hidden group-hover:flex group-focus-within:flex`），
  名字吃满侧栏宽；对话行尾同样有 **⋯**（悬停 / 聚焦 / 菜单开着时出现在运行状态光标右边，光标不让位——2026-10-24 用户改），与右键同一份：在右侧分屏打开 / 关掉这段对话（Mesa 里开着才有；原「停下 Agent」，2026-10-26 改名统一叫「关掉」）/
  重命名（行内改，IME 守卫）/ 归档 / 在对话页查看。**行尾（2026-10-31 用户拍板二改，取代同日「行上不放 ×」）**：对话行平时只有运行光标一格；悬停 / 聚焦 / 菜单开着时
  ⋯ 原地换掉光标，**Mesa 里开着的那段 ⋯ 左边再出一个 ×**（用户：快捷键不是人人都用，⋯ 里的「关掉这段对话」也藏得深），没开着的只出 ⋯；
  ⋯ 里的「关掉这段对话」与 ⌘W 照留。同日上午的口径「行尾只占一格、行上不放 ×」作废。
  开着、列表里还没有的行（新对话 / 终端）没有 ⋯，悬停时 × 原地顶替光标格。以下为 10-26 旧口径存档：**× 只跟着光标走**——Agent 退出、标签还开着的行没光标也不给 ×（⋯ 里同样不给），那种标签 Mesa 自己收（terminal.md「关掉一段对话」），不让用户去关一个看不见的标签；Mesa 外终端在写的行只亮光标、不给 ×（关不了）。否掉的：光标 × ⋯ 三格并排（标题再被挤一格）、× 放最右（开没开的行 ⋯ 会错位）。六，侧栏常驻，会话列表**自己保鲜**：展开时拉一次、窗口看得见时
  每分钟拉一次（App 聚焦不拉会话的约定不破）。七，拖动排序按「节头 + 展开的对话」整节挪（置顶 / 课题 / 未添加三段各在段内拖），
  节高矮不一用 `tabDragShift / tabDragSettleDx`。侧栏收成图标时的顶栏项目切换面板仍按工作方式分组（那是带搜索的选择器，不是这棵树）。
  **同批撤掉的重复入口**：项目页「对话」页签（`ProjectChatsView`，页签行右端改放「＋ 新对话」）、新对话按钮右键「最近的随手聊」菜单
  （侧栏与灵动岛，`QuickChatHistoryMenu`）、聊天空态最近列表、工作台页头「新对话」。之后：开新对话只认侧栏「新对话」与课题行 ＋；
  找旧对话只有侧栏树（日常）、对话页（搜索整理）、工作台「最近对话」（回到手头工作）三处，三处点了都进到能直接写的对话。
  **第二期（2026-10-24 用户「按计划开修」）：运行页标签条退场，侧栏是唯一的对话列表**。①运行页顶上换成**对话头**（`h-9` 一行）：只写正看着的那段
  （标题、OSC 进度、终端面才有的 ✦；**标题后不画运行状态光标**——2026-10-25 用户：侧栏那一行已经有，对话头再画一道是重复）；**标题与侧栏同一个**（会话列表里那段的标题去「MMDD|类型|」，还没说话写「新对话」）；
  **标题 l2 不加粗**（同日五改：它是「现在在哪」的提示，不是主角）；选中只落在树里那段对话上（展开态已没有「运行」行，见③）；
  **不放 ×**（同日三改，用户问「× 的作用是什么」：对话没有「关」，进程空闲自己收，要立刻停走对话 ⋯「停下 Agent」；「恢复」小字同撤。2026-10-26 仍不常驻 ×——关掉的入口放在侧栏 ⋯（10-31 起行尾不再放 ×）、对话头 ⋯ 最后一项「关掉这段对话」与 ⌘W，见 terminal.md「关掉一段对话」）；
  右上角同日四改照 Claude「一个图标管一块、亮着就是开着」：>_ 终端 / ± 改动 / ⋯ 更多（分屏、查找收进 ⋯），「成果面板」取消；三块宽度见 terminal.md 同日条；标签条的拖拽、
  「＋」、每个标签的 ×、标签上的进度与恢复徽标一起撤。②**开着、列表里还没有的挂进树**（`openTabRows`）：还没说话的新对话（笔图标）、纯终端（终端图标）、
  刚起来还没认出会话的 Agent、列表不列的会话，排在所属文件夹最上面，悬停行尾 ×（经 store `requestCloseTab` 交给运行页，在跑的照旧先确认）；
  没起进程的只列正看着的那个；不在任何项目也不是随手聊的单列最上面「其他打开的」。正看着的那段排在 quota 之外也补出来（不然树里找不到「现在在哪」）。
  ③**展开态工作入口只剩「工作台 · 新对话 · 搜对话」（2026-10-27 改名「对话管理」），「运行」行撤掉**（同日六改，用户问「新对话和运行这两个都要保留吗」）：在跑 / 等确认看树里各对话行尾的点，
  折起的项目头上也有；没挂在树上的在「其他打开的」；点哪段就进运行页看哪段——那一行的跳页与行尾计数（一度做成行内第二个按钮 `RunActivityButton variant="rail"`）
  在展开态全是重复，连同 rail 变体一起删。图标态一度保留「运行」图标，**同日撤掉**（用户定 A+D+E，见下条「收起侧栏时切对话」），快捷键、命令面板、灵动岛也都不列「运行」。
  试过在「项目」标题行另放「N 在跑」，与该行重复，当日撤回。
- **收起侧栏时切对话（2026-10-24 用户定 A+D+E，对照稿 `docs/archive/mockups/design-collapsed-rail-chats-mockup.html`）**：①**探出整栏**（`RailPeek`）——图标态悬停图标栏中段空白、
  完全隐藏时贴窗口左边缘，停一下或按 ⌘0，同一棵项目树从左滑出盖在内容上（宽同展开侧栏，实心 rail2 底不用半透明罩色，字号与选中条同侧栏），选完 / 离开 / Esc 收回，
  侧栏形态不变。**动画用过渡、不用关键帧**（同日用户「弹出和收起丝滑一点」）：藏着 = 左移 16px + 透明，出来位移 260ms easeOutQuint（快起慢落；弹簧曲线起步太慢、看着顿一下，否掉）、透明度 160ms 先到，收起同路反走 180ms 加速离开（App 用 `useExitRender` 多挂 180ms），半路叫回会从当前位置改向；只平移不缩放，字不糊。②**岛上对话切换器**（`ChatSwitcher`）——运行页时岛的「你在哪」写正看着的对话名，展开面紧跟恢复侧栏一格切换器，点开列打开的对话 + 搜对话。
  否掉的：课题首字图块（课题多放不下、首字撞、和展开态两套长相）；单个「对话」切换图标（等于把「运行」换样子留着）。
  ④切换的键盘入口 ⌃Tab / ⌃⇧Tab（最近看过的上一段 / 最早一段）；⌘W 2026-10-26 起关正看着的这段（Mac 关窗口挪到 ⇧⌘W，见 terminal.md「关掉一段对话」）。⑤分屏从对话 ⋯「在右侧分屏打开」进（`pendingTerminal.split`，
  正看着的留左）。⑥空闲进程自动收、重启只回到上次那段，见 terminal.md 同日条。
- **工作台首页不放页面大标题（2026-10-24 用户）**：侧栏「工作台」已高亮，`PageHeader` 的大字只重复一遍、还占掉最显眼的一行；首页惯例（Claude / Codex 客户端）也不放。留 `sr-only` 的 h1 给屏幕阅读器，内容顶上留白（2026-10-29 起 `pt-2`，第一块「项目」标题与各页页名同高）。**只限工作台**——连接、技能、MCP、用量、设置等管理页标题照留（落脚点 + 挂操作，侧栏收成图标时更需要）。
- **工作台按审查收口（2026-10-22，HIG 审查后用户「全部修」）**：①Mac 根字号 14px 下 `text-xs` = 10.5px，比 `text-micro`（固定 11px）还小——
  工作台区块标题改 `text-micro` + 中粗 + l2（与「查看全部」同字号，靠字重字色分层），列表行 / 待你处理行 / 运行行用 `text-sm`，工作台不再用
  `text-xs`（同日全站已把 Mac 的 xs 钉到 11.5px，见「字号阶梯令牌化」）。②「最近项目」栏删除：侧栏项目树 + 「最近在做」已列项目，
  一屏三处重复；「最近对话」占整宽，行尾补项目注册名（text-micro l3）。③大卡底部状态行只在有 Agent 在跑 / 等确认时写（`heroStatusLine` 空闲返回空），
  空闲整行不出——没事不画点；「在客户端打开」2026-10-26 起挪到「继续工作」左边，只留外开图标（`RowAction`，悬停应用内提示写「在 … 打开」）——
  原先空闲时独占底栏一行加分隔线，主卡空掉大半截；挪上来先做成写字描边钮，和主按钮差不多大、抢「继续工作」（同日用户：太大了）。
  ⑥（2026-10-26）科研主卡副行写「进行到：步骤（第 i / n 步）」（`stepProgressLabel`），「上次停在」那段对话归在别的步骤时标「上次停在 · 步骤」（`lastSaidStepTag`）；
  紧凑行行尾写该项目最后一次对话活动时间，悬停换「继续 →」与外开图标（不再用透明度占位，时间才贴右缘）；最近对话标题走侧栏同一 `sidebarChatTitle`
  去「MMDD|类型|」前缀、完整标题放悬停，随手聊行尾写「随手聊」。④l4 小字在井上 3.45:1，工作台文字一律 ≥ l3；l4 只给图标。
  ⑤「上次停在」不算 Mesa 塞的上下文包：以默认包头 `PROJECT_PACK_HEAD` 开头的用户消息，有 `LAUNCH_PROMPT_SEPARATOR` 只取其后，没有整条跳过
  （两常量与 `composeLaunchPrompt` 同处 project-context.ts）。
- **对话页 / 技能页按审查收口（2026-10-23，HIG 审查后用户「全部修」）**：①行内操作钮、快筛与「更多」展开一律 Lucide 线框（14px / 1.8，同侧栏）：
  保留 = `Flag`（已保留实心）、更多 = `MoreHorizontal`、展开 = `ChevronDown`、编辑 = `Pencil`、优化 = `WandSparkles`、MCP 测连通 = `PlugZap`、删除 = `Trash2`；
  `RowAction.icon` 收 ReactNode。「符号语言统一」里的 ⚑ ◈ 几何符号只留在正文文案与旧浮条里，可点的行内钮不再用文字符号（✎ ◈ ↯ ✕ ⋯ ▾）。
  ②对话行品牌胶囊：范围限定到单个 Agent（含单个 Agent 范围 chip）时不画，同 projectScoped 口径。③「恢复」统一叫「继续」（行内钮、
  回放 ⋯、右键、设置提示、复制命令文案），与回放头部主按钮、项目页预览、说明书同词。④对话列表滚动后上沿出 hairline（顶部被切半的行压在线下）。
  ⑤`searchFieldClass` 占位字 l3（l4 在 inset 上 3.16:1）。⑥技能行：简介去掉 `max-w-xl` 铺到「已用」列前；「N 处」改「N 个 Agent」，不画点
  （~~本机装了却没分发画琥珀点~~，2026-10-31 用户：琥珀点读起来像出了问题——改为行尾悬停图标钮里加「应用到全部」
  （CheckCheck，与编辑 / 优化 / 更多同一 RowAction，不做文字按钮），只在本机装了却没分发时出现，与抽屉里「一键应用」同一函数；悬停仍列已用 / 还没用）；搜索框 `w-full max-w-md`，不给宽度时 input 默认 20 字宽会截掉占位字。
  ⑦Claude 会话没记工作目录时 `projectPath` 是编码目录名（`-Users-…`）：前端 `sessionProjectLabel` 按 `claudeProjectDirName` 认回唯一项目，认不出不写。
- **MCP 页 / 用量页按审查收口（2026-10-23，用户「全部修」）**：①MCP 健康点不只靠颜色：不正常时名字后写「需登录」（warn）/「连不上」（err），
  `mcpHealthLabel`；正常只留点。②「用于」列写「N 个 Agent」，全正常不画点、有分发异常才画琥珀点（同技能页）。③页头添加入口合一：「+ 添加 MCP ⌄」
  菜单 = 自己填写 / 预设 / 从别处导入（收编、粘贴），删掉「预设 ▾」与 ⋯；检测中转圈用 `LoaderCircle`。④协议徽章中性（bg-inset + l3），不再 stdio 紫 /
  remote 蓝；配置列 l3。⑤金额统一千分位两位小数（`money-format.ts groupedMoney`，`fmtCost` / `formatBalanceAmount` / `splitBalanceAmount` 共用），
  tokens 计数也带千分位。⑥总览卡小格只留「对话 N 次」「不计费」（同日用户「没用的不要」：场均可自己算，缓存命中恒在 99% 上下、看了做不了什么，缓存省下是比实际花费还大的假设数，三项删）。⑦走势图：峰值处虚线参考线 + 峰点，右上写「最高 X · MM-DD」
  （取代重复的区间名），日期轴 l3；切换页签「花费 / tokens」（页面名已是「用量」）。⑧币种用两格分段「$ | ¥」，不放裸符号钮。
  ⑨全站 `PageHeader`：所在滚动容器 scrollTop>0 时写 `data-stuck`，页头底边出 hairline（玻璃页头下内容像被切掉）。
- **侧栏桌面磨砂（2026-09-24）**：透的是窗口背后的桌面，不是页头那种网页内 `backdrop-filter`。
  窗口 `transparent` + macOS 菜单材质 `menu`（`macOSPrivateApi`，不上 Mac App Store）/
  Windows 11 Mica（深浅跟 Mesa 主题，不跟系统外观）；Linux 没有同等材质，侧栏保持实心 rail。
  Windows 跟主题切 micaDark / micaLight 走前端 `setEffects`，**capabilities 必须带 `core:window:allow-set-effects`**——
  少了它调用被拒，`syncWindowsMica` 当成 Windows 10 打上 `data-material=none`，侧栏顶栏整块实心（2026-10-31 实证，此前 Windows 11 一直如此）。
  macOS 材质 2026-10-23 由 `underWindowBackground` 改为 `menu`（对照 Codex 客户端，它的主窗也是 `vibrancy: 'menu'`、侧栏不铺色）：
  前者只模糊不压色，彩色壁纸的色相直接透上来；菜单材质更实、饱和度低，壁纸只剩偏灰的明暗。改材质要同步 lib.rs 与各份 `tauri*.conf.json`（测试对账）。
  **macOS 全屏壳铺实心 `--color-rail`**（`data-fullscreen`，同日）：全屏空间里窗口背后只剩桌面壁纸，材质透上来的是整面壁纸色；
  不乘用户系数，「全透」档在全屏下也不透（设置页 hint 写明）。Codex 的转实心条件是失焦与物理像素 ≥ 3840×2160，Mesa 只取全屏这一条。
  **进 / 出全屏的过渡**（同日用户追加）：底色 0.5s 淡变，与系统放大 / 缩回动画同步；标题栏红绿灯让位进出都一步到位、不挂过渡（同日用户拍板：退全屏滑动时先出现的红绿灯会压住项目芯片；进全屏滑动是动画套动画，原生应用也是在动画开头一次排好）。起点靠原生预告
  （`mac_fullscreen.rs` 订阅 NSWindow will 通知 → `window:fullscreen-will-change`）——tao 退全屏要等动画放完才翻状态，只靠 onResized
  会实心底撑满缩回动画再一下跳回磨砂。transition 只在 `data-fullscreen-anim` 期间挂（约 0.9s），常驻会让换主题时壳慢半拍。
  `html/body/#root/.ccode-app-shell` 透明。罩色只铺在两处：壳自己一层、
  圆角侧栏 `.ccode-app-rail` 一层。顶栏自己不铺色——深浅都靠壳那层罩从背后透上来。四周缝不另铺色（铺了会和窗口边连成一块直角玻璃）。
  深色（2026-10-23 用户截图：四周缝透出的彩色壁纸在工作区四周围成一圈霓虹框，看对话分神；保留布局）：**侧栏、顶栏、四周缝同一块玻璃**——
  罩色只铺在壳上一层 48%，侧栏基数 0 不另铺，不再分展开 42% / 图标态 28%。主画布是这块玻璃上唯一浮起的面板，缝读作玻璃露出的边，不是另一种颜色的裂缝；
  48% 介于原展开 42% 与 62% 实心阈值之间，壁纸压掉一半、色相还在。原「深色壳 0%、顶栏如实透出桌面」作废；同日试过「壳 24% + 侧栏补偿」「缝收到 4px」，
  前者三处仍是两种颜色、后者细缝更像一道亮线，均弃用。顶栏高 36px，胶囊在顶栏内垂直居中，从而落在红绿灯与主画布之间。左/右/底与侧栏间距是 5px。
  浅色（含 `custom-light`）：壳与侧栏同一个基数 78%，壳那层罩同时就是顶栏与四周缝看到的颜色。缝的位置与深色相同（左/右/底 5px，侧栏圆角，主画布圆角不动）。
  深浅由 `isLightTheme` 写入壳的 `data-chrome`，切主题即换这一套。
  窗口外观固定深色：切浅色时若把 NSWindow 也切浅，macOS 会把桌面磨砂染浅。
  选中行**深色叠前景色 `l1` 9%**（2026-10-26 用户拍板，照 Claude 客户端侧栏）：选中是在玻璃上提亮一层，不铺 `rail-sel`。原先的 88% 实心深灰把玻璃盖成一块黑，
  不带色相的主题（极简灰蓝）最明显。**浅色仍是 `rail-sel` 88%**，基数 `--ccode-lsel-base` 声明在壳上。深浅两套都**与罩色同乘一个系数**：胶囊填色与罩色是同一类表面处理，
  罩色淡而胶囊不淡就不再是「这行被高亮」而是「壁纸上贴了一块不透明的东西」。Linux、降低透明度、无材质三种实心侧栏下选中底照旧是实心 `rail-sel`。
  0 档下深浅两套的胶囊都消失，选中只剩 `text-l1` + `text-nav-accent` 图标两个信号（与 hover 的强弱差随之缩小，这是有意的，见 App.css 该规则注释）。
  自定义主题只派生令牌，不另写磨砂色。
  62% 以上在实机深色壁纸上会看成实心 rail，所以展开合成停在 42%。
  **2026-10-30 玻璃调强 + 玻璃上的字（用户：「透明效果看不出来、侧栏没有玻璃质感」「Codex 那种玻璃态看得清字，我的看不清」，并说不必照搬 Codex、按 Mesa 做最好）**：
  ①深色壳罩 48% → **28%**（上面 48% 的各处说法以此为准）：菜单材质本身已去饱和，48% 近黑罩把它压成一块平的深棕；
  ②浅色与深色同构：侧栏基数 78% → **0**、壳 78% → **60%**——原先侧栏叠在壳上合成约 95%，浅色侧栏等于实心纸；
  ③**侧栏子树里 l3 / l4 各上提一档**（`.ccode-app-rail`：l3 = l2 六成 + 原 l3，l4 = 原 l3 七成 + 原 l4，原值先在壳上存 `--ccode-ink-l3/l4`，
  不得自引用）：主题字档按实心画布配，实测棕色壁纸全透档下 l4 只有 2.4–3.3:1、l3 4–5:1，上提后 l3 ≥ 6:1、l4 ≈ 4:1。
  读不清靠提字、不靠加厚罩色——加厚罩色正是玻璃看不出来的原因。Windows 侧栏 l3 = l2 那条更强，排在后面照旧生效。
  「Codex 侧栏」只作对照：同为 menu 材质，它看得清是因为字亮，不是罩色厚。
  **用户可调**（设置 → 外观 →「侧栏 / 顶栏透明度」）：写一个系数 `--ccode-chrome-scale`（App.tsx 内联到壳上），乘在上面这些基数上。
  基数是 CSS 变量、沿 DOM 继承，JS 不持有这些百分比——改主题基数只需改 App.css 一处。
  100 = 各主题原样（默认档，逐字节还原改版前），0 = 完全不铺罩色、直接透出壁纸。
  档位表在 `src/chrome-opacity.ts` 与 settings.rs 的 `KNOWN_CHROME_OPACITIES`，两处必须一致（测试对账）。
  深浅与图标态三套基数不同，所以同一档在三种情形下浓淡不同。
  深浅两套的顶栏与缝都随壳那层罩一起动（深色 2026-10-23 起侧栏也是这一层；之前深色壳 0%，这个设置只改侧栏）。
  单层 42px 一体化顶栏（`--ccode-titlebar-h: 42px`）在侧栏展开时按侧栏宽度左右分色：左半属侧栏磨砂玻璃区（带 `1px` `border-r border-hairline`），右半铺主画布实心色。侧栏贴窗口左缘直切，取消外围 5px 缝与外圆角浮盒。主画布 `.ccode-app-main` 继续实心。
  系统「减少透明度」时整层回到实心 rail。
  机构登录窗不透明，不受这层影响。
- **主区画布与贴边直切外壳（2026-12-04 升级取代 2026-09 四周 5px 缝圆角浮盒，详见 `codex-style-ui.md` §3.1/§3.2/§3.5）**：外窗贴边无缝（零 `5px` 缝隙、`main.ccode-app-main` 零外圆角），侧栏（默认 `224px / 56px`）贴窗口左缘，与主工作区之间仅以单根 `1px` `border-r border-hairline` 划分；`fixed` 全屏层不受祖先 overflow 裁剪。
- **顶部导航胶囊玻璃拟态（2026-08-24）**：`.ccode-top-nav-capsule` 底 = `color-mix(raised 58%)`（浅色主题
  `canvas 55%`）+ `backdrop-filter: blur(26px) saturate(150%)`（浅色 30px/170%）+ 边缘高光与外投影；
  玻璃感依赖背后有内容穿过（滚动时最显），静止于纯色画布上偏弱是固有特性，不要再为提高静止辨识度
  把不透明度加回去（加回去就退回实心条）。
- **弹层规格台账**：宽度两档——简单对话/短表单 `w-[26rem]`、富表单 `w-[36rem]`（命令面板 `w-[30rem]` 为独立规格）；
  遮罩统一 `bg-black/40` + `ccode-fade`。
  **锚定小弹层限高（2026-10-20 用户：模型菜单溢出窗口）**：芯片/输入框上弹出的菜单按锚点那一边的空间限高
  （`popover-side.ts` `popoverRoom`，余量 12px、封顶），内部分「顶部固定 / 中段唯一滚动区 / 底部固定」三段——
  禁止多段名单各自 `max-h` 套娃滚动（叠起来照样溢出）；名单短而项少（如十家 Agent）排两列压高度。
  **边界按看得见的区域算（2026-10-22 用户截图：往上开顶进顶栏被盖住）**：弹层是 absolute、挂在 `.ccode-app-main`（overflow hidden、在顶栏下面）里，
  方向与限高一律用 `clipBounds(锚点)`（窗口与各裁切祖先的交集），禁止直接拿 `window.innerHeight` 当边。
  滑块类控件的滑块走 `bg-switch-knob` + 描边，不用 `bg-l1`、不加投影（同开关令牌口径）。
  **z 轴台账**（全局档，逐档不可越）：sticky 页头 z-20（基准）/ 页面模态 z-40（必须压过页头，用 z-10 会被
  页头白底戳穿遮罩）/ 右键菜单·命令面板·下拉 z-50 / 评审内弹层 z-60 / 确认框 z-70。
  之上还有**顶栏档 z-100**：`.ccode-toast-region` 与「待确认跳转提醒条」——它们不是弹层而是结果回执，
  必须能在用户没处理完确认框时也看见，故高于确认框并在文档里单独列出（旧文写「确认框压一切」与代码不符）。
  另有**外壳档 z-39**（`.ccode-titlebar` 39）
  与**局部档 z-1/2/3/4/10/30/31**（`relative`/`sticky` 父级内的自层叠，如步进器列、xlsx 粘性列、页内 rail、输入框宠物的摆件与短动效）。
  局部档不参与全局排序，加新值不构成「新档」。
  一律写裸整数 `z-N`，**禁 `z-[N]`**（Tailwind v4 的 z 走 `handleBareValue`，两种拼法等价，并存只会让人以为有区别）。
  新弹层按全局档入座，**禁造新全局档**；`tests/z-layer-lint.test.ts` 把这条钉成断言，例外清单在测试里说明理由。
- **按钮分工**：页头/工具栏次按钮与弹层里的选择文件/次确认 = `secondaryActionClass`（描边 bg-strip，浅色主题跟 strip 走）；
  表单内主确认 = `primaryActionClass`（`bg-cta` + `text-cta-text`）。**禁 `bg-btn`**：`--color-btn` 是深色专用色块
  （`#464543`），浅色主题未覆写，会变成近黑实心钮。实心按钮 hover 用提亮，禁 `hover:bg-white/10`（浅色下不可见）；
  分段控件选中态 = `bg-seg-sel`（SegTabs 口径），不用 CTA 填充（每视图只允许一个主 CTA）。
  文字选区（`::selection`）= 链接蓝 42% 半透明叠底（2026-10-26），不用 seg-sel：seg-sel 与输入框 / 面板底只差一档，选中看不出来。
- 用户明确否决过的设计：多栏嵌套的对话页、浅色 + 蓝紫渐变侧边栏、按钮排排坐的 profile 行、暖棕色系整体主题、
  emoji 图标。不要改回去。（浅色模式曾是否决项，v3.44 用户主动要求并已落地七套浅色，该否决作废。）

## 页面与控件规范

- **聊天层完善（2026-10-27 用户拍板）**：采用 `docs/archive/design-chat-review-2026-10-27.md` 的状态、引用追问与聊天搜索方案；**输入框布局保持现状**，不把权限、项目、模型移进边框，也不常驻 Enter/Shift+Enter 提示。上下文圆环旁显示百分比，沿用可靠用量；未知窗口不造比例。同日视觉验收后用户追加：删去回复下方的文件记录 / 验证记录，依据仍从原有过程查看；输入框下方右侧依次为用量圆环（未知窗口时为 token 数）、模型 · 思考，两者交换位置，框内布局不动。顶栏终端/改动/文件宽处带短标签，主区窄于 38rem 收回图标。过程区分失败、中断和用户拒绝；恢复与验证结论只认明确依据，不能由后续正文推断。
- **底栏用量浮层（2026-12-03 用户给参考图，取代 11-26 的「已用」行式）**：顶栏品牌图标 +「`X 用量`」，下一行淡字「N 分钟前更新」，右侧套餐档位（纯文字如 `Pro`，不用胶囊）+ 刷新钮，顶栏下不画分隔线、底部不再另起更新时间行。每窗三行：「`5 小时限额` …… `剩余 70 / 1,000`」（`planWindowLimitLabel`：5 小时限额 / 每周限额 / 每月限额；积分绝对值放这一行右侧，放到最下一行会和重置时刻挤断）→ 40 格细竖格**剩余刻度条**（`QuotaTicks` + `quotaFilledTicks`：按剩余从左点亮，向下取整，99% 留最后一格暗、有剩余至少亮一格）→「`剩余 99%` …… `14:00 重置`」（重置只写短时刻 `planResetClock`，倒计时放悬停）。刻度条**正常档固定语义绿 `bg-ok-text`**，警示 caution、危急 err——不用主题强调色：有的主题强调色偏粉 / 橙，会和黄、红撞色（同日用户）。浮层宽 17.5rem，跟主题走 `.ccode-float-surface`，不照参考图强制黑底。浮层里不画小环——环只属于底栏。钱包浮层同一顶栏：标题只写网关名，站点域名并进第二行淡字「`ent.example.com · 1 分钟前更新`」（网关名常与 Agent 同名，靠域名分站；不再用胶囊，同日用户）；主行「当前可用余额 …… 金额」（低余额才着色）+ 条下「**账户**累计已用」，账户钱包再列「**本密钥** …… 剩余 a / b」（不限写「不限额 · 已用 x」）——写「账户」「本密钥」是为了让两个已用数一眼分开（同日用户）；限额密钥与本密钥都用同款剩余刻度条，14 天内到期出提醒条（`walletPopoverDetail` / `walletUpdatedAgo`）。钱包浮层顶栏另有眼睛钮「底栏不显示金额」：底栏只留钱包图标（或限额密钥的剩余环），告警色照旧；本机偏好 `ccode.chat.walletIconOnly`，多颗芯片同步。**不做钱包比例环切换**——钱包无上限，按 total 画环充得越多越空。
- **底栏读数圆环（2026-11-25 用户拍板 A 方案，取代 10 月「上下文实心饼盘 + 本周绿色双调余量环 + 细竖线」）**：上下文与订阅用量是**同一种细环**（`ContextRing.tsx` 导出的 `MicroRing`：14px 画布、线宽 1.6、12 点起顺时针、圆头；弧与底轨都取 currentColor，底轨 36%——20% 时深色底上看不出整圈，4% 这类低读数只剩一个点，比旁边的环显小，同日用户指出），上下文写已用；**订阅用量 2026-12-03 起改写剩余**（用户给参考图后拍板：底栏与浮层同写剩余，免得底栏写 3%、浮层写 97% 对不上；与上下文方向相反，靠 `5h` / `7d` 标签区分）；平时灰（text-l3），只有临界才着色（上下文 ≥80% warn；用量 warn = caution、danger = err），**禁止平时上绿色**。预付钱包（New API 账户钱包）写**当前余额**、前面用同尺寸 `Wallet` 图标而**不画比例环**——钱包 total = 剩余 + 历史累计花费，不是上限；只有限额密钥（`source !== "wallet"` 且非不限）画剩余环（`chat-quota.ts ringUsedPct`）。读数与模型芯片之间**不画竖线**，靠留白分组（余量环 `-ml-1` 贴近上下文环，模型芯片照容器 gap-1.5 不另加距——同日用户嫌加了 `ml-1.5` 后离模型太远）。用量数字前写最紧窗口标签 `5h` / `7d` / `30d`（`shortWindowTag`，比数字淡一档 opacity-60），借此与不带标签的上下文圆环区分；**不用「周」「月」汉字**（与 5h 并排突兀，同日用户），不靠形状或颜色区分，也不把上下文分类色填进圆环（14px 装不下、会淹没临界着色，分类色只留在浮层横条）。用量页「订阅余量」卡仍是「剩余」口径，未随之改。

- **聊天引用与检索**：引用条是框上方的临时草稿，不改变输入框内布局。引用存上游 id（缺失时用完整内容签名）与原文区间；分页不按旧数组下标定位，来源歧义保留文字并提示。聊天检索只声称已读取范围，未加载历史明确提供加载入口；命中按消息计，原始工具输出可展开，复用过程与虚拟窗口。过程保留真实工具记录，不将命令名或 AI 总结当作通过证明。

- **分辨率与界面缩放（2026-10-26）**：界面缩放只走 webview 原生 zoom（`ui_zoom.rs`，设置 → 外观「界面大小」80–150%，⌘= / ⌘-），
  禁用 CSS `zoom` / `transform: scale` 做整页缩放。**按像素比画的画布（canvas 位图、WebGL）必须接 `device-pixel-ratio.ts`**
  （`watchDevicePixelRatio` / `useDevicePixelRatio`），不得只在挂载时读一次 `devicePixelRatio`，也不得只听 `(resolution)` 媒体查询——
  WKWebView 缩放后媒体查询不发 change。拖拽残影这类一次性位图除外。网页最窄按 720×480 设计（最小窗口按它 × 缩放反推），
  更窄的断点不必再加；原生元素（macOS 红绿灯）不随缩放变，贴着它们的让位用 `var(--ccode-ui-zoom)` 反算。

- **连接列表状态与标记（2026-10-23 连接页审查，用户拍板，覆盖下一条里「密钥状态列」「默认/全局收进 caption」两处）**：
  第四列从「密钥状态」改为**状态**，**只说要人处理的例外**（`profileStatusCell`；2026-10-31 用户拍板取消「测试通过」与「官方账号」常驻，
  行上刚点的测试通过亮 3 秒收起，组头另报「N 条要处理」；2026-12-22 撤掉每行第三行常驻的「已配置 · 本机可启动 · 最近成功」胶囊，
  只在没装 CLI / 官方账号没登录时写一句，见 `rowLaunchException`，2026-12-23 起这句也写进状态列、不另起第三行撑高；行尾常驻删除图标（用户要求，先确认再删），四态全文留在名称悬停；网关库同样只标失败与缺密钥）：缺密钥 / 缺槽 / 目录过期 /
  模型未同步 = 橙字橙点；网关缺失 / 测试失败 = 红字红点。连接行不写上次使用时间（进名称悬停），也不在图标上加健康角点（保留图标完整，用户否决）。**未测试、状态未知、密钥已存不常驻**（每行都一样的事实
  会把例外淹掉；绿点只给测过的，不给「密钥已存」），未测试的行悬停给「测试」ghost 钮，**点了就地测**（同日用户：「不可以直接点击就测试吗」「结果要显示在原来的测试按钮上」）：
  `probe_gateway_slot` basicOnly、槽 = `slotForAgent`、模型 = 连接名单第一个，原位显示「测试中…」→ 结论，结论本身可点重测；
  结果存进网关体检记录，`loadAll` 后由后端算出 ready / probe_failed，后端认不出时用就地结果兜底，关网关库时清空就地结果。
  Gemini / Cursor 槽后端不支持体检，不给按钮（`canProbeProfile`）。体检记录的地址指纹按网关槽地址算（`probe_fp_url`），
  不按物化后剥了 /v1 的 base——否则结论被当过期回包丢掉。`loadGateways` 连同连接一起重拉，网关库里测完连接页状态也跟着变。「默认」（`bg-cta-pill`）与「全局生效」（inset 灰）提到名称旁做胶囊，caption 只留上次使用 / 外部文件被改过。
  分组卡片上方不设列标题行（2026-10-25 用户拍板删去「连接 / 端点 / 模型 / 状态」，各列内容自明）。同一 agent 下重名的
  连接名称后补 l3「· 首个模型」（`duplicateNameIds`，只改显示），编辑弹层名称框下非阻塞提醒。「全部折叠 / 展开」是动作不是筛选，
  做成搜索框左侧的 32px 图标钮（ChevronsDownUp / ChevronsUpDown），不再挨着筛选胶囊。组头官方登录按钮文案「官方登录」。
  行内会被阅读的灰字（副模型、+N、caption、默认端点、计数）用 l3，l4 只留装饰。纯逻辑与测试：`src/profile-connection-ui.ts` /
  tests/profile-connection-ui.test.ts。
- **Agent 指令页（2026-12-23，用户「感觉好复杂」后重排）**：默认只露「所有 Agent 共用」「只给某一家」两个输入框和一个「保存」，
  新增选项一律进「更多设置」，核对类内容进「实际发出去的内容」，都默认收起；改过默认值的项写在折叠标题后面，不靠展开才知道。
  会让发送失败的情况（只按系统级发送而连接做不到）不许收进折叠，在输入框下直接提示并给「关掉这一项」；按新开对话判断，不随预览里选的场景变。
  「同步到它自己的全局指令」开着却没对上（别处改过、被删、写不进）同样在折叠外提示并给两个选择；这家自己的全局指令有内容就直接显示、只能看。
  同步开关和其他设置一样先算草稿，点「保存」才写文件。
- **添加 / 编辑连接弹层（2026-10-23 审查后用户「1–9 全部改」）**：①「取消 / 保存」进 `Modal footer` 常驻，`overflow="hidden"` +
  内容区 `flex-1 overflow-y-auto`，只表单滚动；保存钮用 `form={formId}` 提交。②编辑标题「编辑连接 · <Agent>」，说明里不写内部词「绑定」。
  ③添加顺序 = Agent → 账号类型（API 密钥 / 官方账号）→ 网关（新建 / 选用已有，**只在 API 下出现也只在 API 下生效**，`usesExisting`）→
  服务商 / 地址 / 密钥 → 模型 → 模型分工 → 同时绑到 → **名称（最后）**；名称没手改过就自动起（`suggestConnectionName`：底名 = 已有网关名 /
  服务商名 / 地址主机名 / 「官方账号」，这家 Agent 下撞名补「· 首个模型」），名称框下注「按网关和模型自动起的，可以改」。
  ④「模型分工」下拉用 `MenuSelect`（弹层里不留原生 select，外层定 `text-sm` 防 font: inherit 变大）。⑤「验证并获取」紧挨密钥框右侧。
  ⑥名单为空不出「模型分工」（2026-12-24 起标题是「〈Agent〉怎么用这些模型」，内容由后端规格给，见 `profiles.md`「连接表单规格」）；~~「Claude 别名指向」收进 `<details>` 默认收起~~（2026-10-30 Claude 改成可编辑映射表 `ClaudeModelMapping`，只读别名表撤掉）。⑦标签统一中文：服务商 / 地址 / 密钥
  （网关库同改，「跟随 Base URL」改「跟随上面的地址」）；模型框占位取这家第一个服务商的推荐模型。⑧编辑与选用已有网关时目录按钮叫
  「刷新目录」（没目录时「获取目录」）。⑨名单首个的「默认」用 `bg-cta-pill` 胶囊，同连接列表。
- 配置页结构（用户详版规格，v3.93 修订）：可折叠 agent 分组（**卡片外框**：field 细边 + 统一内容卡底色、未安装组去底色降权——
  不用 opacity，它会改变 fixed 后代包含块使悬浮层错位；卡片化替代了原 hairline + 左侧缩进线手法，用户拍板）+ 五列网格行 +
  顶部筛选与搜索；**五列网格模板（PROFILE_GRID：名称 | 域名 | 模型 | 密钥状态 | 操作 170px）由数据行共用**，
  行间用 hairline 极细分割线（divide-y）而非卡片间距；官方账号收进组头微型芯片（已安装才显示），
  未连接是「官方账号」+「登录」ghost 钮（点了在终端跑 CLI 登录），已连接是绿点 +「官方」+ ⟳，
  不再占一整行「未连接」；**连接状态每行只出一颗微型胶囊（StatusPill，
  优先级 配置失效 > 已停用 > 已验证 > 未验证；ok/err/muted 三档色），「默认」「全局生效」不是健康状态、收进名称下方
  caption 行（与「上次使用」同行，· 分隔）**；配置冲突提升为组头琥珀胶囊（bg-warn，点击弹层列明细）；模型列 mono micro
  纯文字（不套底色块，前 3 个 + +N 折叠，title 全文）；组头包名版本号 mono micro 灰字弱化；brew 已最新但上游 npm 更高的
  渠道滞后提示收成版本区 ⧉ 图标钮（tooltip 说明 + 点击复制渠道切换命令），不常驻文字占位；行内低频动作 = hover 才现的
  28px 图标 ghost 钮（新对话/外部终端），常驻只留「编辑」ghost 文字钮与「⋯」；**「+ 添加连接」只留页头一处**
  （空组默认折叠，组内不再复制入口或虚线「+ 添加连接」）；选用已有网关 = 从该网关目录勾选启动模型，禁止把整份目录预填进绑定；
  图标按钮点击区 ≥28px；
  **WKWebView 不支持 window.prompt/confirm/alert 等原生 JS 对话框**（macOS wry 未实现对话框委托，confirm 恒返回 false、prompt/alert 静默无效）——
  一切输入用内联输入框，确认走 `src/components/ConfirmDialog.tsx` 的 `confirmDialog`、提示走 `alertDialog`（promise 版，宿主已挂 App 根部），禁再引入原生 JS 对话框。
- 技能页列表（2026-08-25 设计评审后重构）：分类分组卡片化（field 细边 + 统一内容卡底色，同连接页分组卡片口径），组头 = 折叠钮 +
  标题 + 计数胶囊 + 单来源标注（组内来源一致才标一次，替代原行级来源列；混合来源不标，明细在预览面板）；行相对组头缩进
  （pl-5 ≈ 对齐组头标题起点），hover 带收进卡片内边距与圆角内（不通栏切断分组边界）；列表不再伪装成全页表格——无跨组表头行，
  列对齐只在卡片内部成立（名称 | 应用 | 操作）；描述 xs/l3、标签 pill l2（米白底上 micro/l4 对比度不足）；未用无点灰字「未用」、
  已应用绿点（既有口径不变）。
- 常规管理页统一共享页面框架/标题层级/主操作样式/主题化开关复选框/加载骨架；页面最大宽度必须显式选择，禁叠加冲突的
  `max-w-*`。**控件尺寸固定两级**：标题栏主/次操作与终端启动栏 32px；任务行、步进器圆/小方块热区、对话列表/回放头部及图标按钮 28px
  （可点击就不得小于 28px；层级靠填充色/边框/文字色区分，不靠按钮忽大忽小）。**留白节拍固定**：统一标题呼吸区/工具栏
  间距/主体内边距；空状态与低对象数量时允许保留连续画布，不为填满窗口堆料；工作区流水线与任务行可增加垂直间距，但不
  改变步骤顺序和操作语义。连续工作区（项目详情、终端、阅读、评审）可显式使用 `PageFrame width="fluid"` 占满主区；
  这只扩展横向容器，不放大控件、不改变流程带几何。**2026-10-29 管理页视觉统一（codex-style-ui §3.4）只换列表 / 节标题 / 控件写法，
  wide 外壳与各页页头保持不变（同日试过对话栏宽度单列 + 同款小页头，用户否掉）。**
  **资源管理五页（连接/技能/MCP/用量/设置）2026-10-13 起统一
  `width="wide"`（1440px 限宽、`mx-auto` 居中）**——超宽屏下表格右缘曾拖出上千像素页底空白（热力图 16px 封顶收成
  内容宽后空白留在卡外，尤甚），v3.119/v3.182 的 fluid 口径收回（用户原话「早些时候的方案我当时否决了，发现只有
  这样了」）；留白刻度同日补充：**只需保持热力图完美显示、不需太多**——1440 恰好格子顶 16px、统计栏右挂吸掉余量
  （阈值 ≥220px），再窄热力图降档、再宽统计栏吸不完又出空白。页内响应布局（auto-fill 列数、热力图三档、设置行
  40rem 切换）全部保留，只封外壳顶。设置行仍是左标签 + 右控件，标签列封顶约 20rem，
  说明文字 `max-w-lg`；MCP 整表仍收在单张卡片里，五列网格把多出来的宽度分给名称和配置，启用开关留在末列。
  **设置页内容行（2026-10-18 已被「分组卡」取代，见本条之后的「设置页分组卡」；以下为历史口径）一律平铺 Row（左标签 + 右控件），行级不铺 strip/inset 底色块**（浅色主题下两者近白，在 canvas 上是一块块
  显眼白补丁，2026-08-26 用户两轮反馈后统一收掉：诊断卡、数据与存储行、导航项目勾选区全部去底）；**成组编辑器例外走
  统一内容卡分组**（2026-08-26 用户拍板：快捷键区「页面快捷键」「全局快捷键」各收一张 `rounded-lg ccode-well p-3` 卡，
  卡内标准列表行 = 功能名在左、控件靠右，宽屏双列 `lg:grid-cols-2`——卡片容器收拢离散视线、消除右侧大片空白）；
  无说明文字的密集短项（导航项目勾选）用固定五列轨对齐（flex-wrap 第二行会错位，用户点名为「没对齐」）；列轨宽度按宿主取——
  整宽内容卡里用 `grid-cols-[repeat(5,minmax(0,1fr))]` 等宽填满卡宽（max-content 轨右侧留一块死空间，2026-10-03 用户反馈
  「右边空一块」），非整宽容器才用 max-content 收拢；
  行内条件出现的低频钮用 `invisible` 占位而非条件渲染，且加 `shrink-0` 防窄容器压缩换行。
  （开关开启态曾试改柔绿 bg-ok-text，2026-08-25 用户拍板改回品牌色 bg-cta 随主题——开关色不再单独约定。）
- **全站导航按工作流分层（2026-10-16 侧栏工作台化定稿；2026-12-02 P1w 与 2026-12-04 对齐 `codex-style-ui.md` §3.2）**：侧栏自上而下＝顶部入口（新对话 / 新项目 / 专家团 / 对话管理，品牌行撤掉）→ 项目树（ProjectTree：置顶 / 其他打开的 / 随手聊 / 项目，团项目展开后首行为「项目群」、行右键管理动作）→ 底部各家额度圆环条 +「设置 / 设置与工具」单入口上弹菜单（连接/技能/MCP/用量四个宽屏页 + 悬浮「设置」大窗 `.ccode-settings-modal` 14 分区 + 帮助/发送反馈）；默认启动落点为「上次待的地方」（`last-place`，还没有任何项目时进「专家团」页）；保留全部
  路由和 visited 保挂载（`workbench` 内部 id 现对应专家团页 `ExpertTeamsPage`、`workspaces`=选中课题详情，选中走 selectProjectReq 一次性请求，禁当持久态渲染；
  树高亮吃 contextLabel.projectPath；`setPage("settings")` / `goEntry("settings")` 统一转开悬浮大窗 `settingsOpen`）。navigation.ts 九页全量是胶囊/设置/快捷键的单一出处，侧栏不按它渲染但删页会弄坏
  三处。常规页必须复用 `PageFrame/PageHeader/PageToolbar` 的“上下文标题栏 + 独立筛选
  工具栏 + 主体”结构，标题栏只保留唯一主动作。
  借鉴外部工作台只学对象列表/上下文栏/三栏机制，不得把配置中心重新设为首页。**侧栏收展完全手动**（2026-10-27 起标题栏红绿灯右边的侧栏钮，原为品牌区点击，
  localStorage 记忆；v3.38 的按页面自动收展被用户否决，v3.43 删除；收起态项目树不可见，展开后恢复）。
  **项目任务井优先于右侧对话栏（2026-09-09）**：无流程科研 / 编程 / 办公的主区包在 `.ccode-project-work-well`
  （container 56rem）。窄于此时「这个项目的对话」用已有抽屉，不并排挤主区；开关写入 `ccode.projectSessionsOpen`，
  缺省为开。全局导航与项目列表的手动收展不动。空目标走 `EmptyState`（「为这个项目定义第一个目标」+ 一个新建按钮），
  禁止 `tasks.length === 0` 渲染成空白。
  **项目页深色阶梯（2026-09-09，学 Linear）**：应用栏 `rail` 最深；项目列表与项目内容同底 `rail2`（一块工作面，不要内容比列表更黑）；
  目标卡 / 工作树 / 当前步骤 / 文件预览按全局 `.ccode-well` 规则浮起一档。文件列表、Agents 名册直接铺在 rail2 上，不套整页井。
  禁止 canvas 井里再套 inset 卡（套层）。
  **全站禁用原生 `<select>`（2026-12-23 由「浮层/卡片」扩到全站）**：系统菜单在 macOS 上是蓝条，和主题脱节。带图标、短名用 `MenuSelect`（portal +
  `.ccode-float-surface`），其余用 `components/Select.tsx`（写法同原生，直接换标签）；唯一例外是桌宠小窗。浮层输入用 `surfaceFieldClass`（strip 底），不要 `fieldClass` 的 canvas 底在 raised 上挖黑块。
  未勾选 Checkbox 用透明底，不用 canvas。流程线命中计数用 `text-l4`，不用 `text-done` 绿字。
  **`sr-only` 输入的外层 label 必须 `relative`**（2026-10-19 实证）：绝对定位的隐藏复选框若找不到更近的定位祖先，既不被外层 `overflow-auto` 列表裁剪、也不随它滚动，会按「列表内容坐标」撑高更外层的滚动容器——科研任务页待确认 214 篇时多出约 17000px 空白页。共用 `Checkbox` 与待确认行复选框已加 `relative`；新写 sr-only 输入同口径。
- **对话页三栏固定（P1a）**：应用导航 ｜ 会话列表栏（375px，rail2 底：标题+「当前 N · 总计 M」副题 + 深色次按钮 + 搜索框 +
  折叠分类筛选——v3.37 定稿单列纵向手风琴：点 agent 只展开/收起项目子列表（左侧缩进线表达层级），「全部项目」/单项目行
  落筛选且面板保持展开（v3.43：边筛边浏览，选中不收起），计数保持）｜回放区（canvas 底，常驻，未选中为空态）；列表与回放并列常驻，禁止恢复“列表/回放二选一”
  整列切换。会话行双行（标题行带相对时间 + meta 行），选中行 bg-rail-sel 浅填充。`ConversationView`：用户消息右对齐气泡
  （bg-chat-bubble，max-w 70%，2026-10-21 起 `rounded-2xl`；**2026-10-25 节奏与对齐**：悬停操作浮着不占高度——用户的挂在气泡下面靠右缘（同日用户否决挂气泡左侧）、回答的挂在回答下 mb-6 留白里；回答→下一问约 28px、问→答与连发约 21px（留白放得下操作行）（App.css `.ccode-chat-user-row`）；对话流外层 px-4、栏内不加内边距，正文左缘 / 气泡右缘与输入框两边对齐，栏宽 `fs×52+1rem`）、AI 直接排版、``` 围栏代码块与 AI 回复同一套（`ChatCodeBlock`：头栏语言名 + Copy 图标复制 + 高亮）。**助手一轮的过程（2026-10-18 重做，用户：原样摆 JSON 太粗糙）**：思考 / 工具调用 / 中途说明收在一行「已工作 X 分 Y 秒」下（l3，后跟 l4 摘要「改了 N 个文件 · 运行 N 条命令」、有失败加 warn「N 步没成功」，FoldMark 在尾；时间戳不全时摘要自己就是这一行、不再前缀「过程 ·」，连摘要都没有才写「过程」，2026-10-25），过程之后的正文是回答、露在外面带悬停操作；展开时 header 下一条 hairline，逐行动作——Lucide 15px l4 图标 + 动词 l3 + 对象 l1（命令等宽 xs）+ 目录 / 补充 l4 + `text-add`/`text-del` 增删行数 + 问题 `text-err-text`（失败 / 被拒绝 / 已中断）；行不铺底不描边、悬停 bg-hover，点行在缩进处出细节：编辑 = diff 令牌铺底正文 l2 的差异（工作目录内给「在改动里查看」走 diffFocusReq），命令 = `$ 命令` + 输出，思考 = 左 hairline 正文；inset 等宽 xs、max-h-80 滚动、200 行封顶写明余数。连着的读 / 搜 / 看目录并成一行「查阅 · 读了 N 个文件，搜索 N 次」。进行中的一轮（聊天层 working，或最后一个调用还没回结果）铺开不收、不切回答，做完自动收起。**还没回结果的那一行（2026-10-21）不再写「进行中…」**：聊天层生成中时动词与对象共用一道光带（`.ccode-shimmer`：底 l3、一道 l1 亮带 2.4s 从左扫到右，background-clip:text 连后代一起裁；减弱动态效果与 Windows forced-colors 下退回各段字色），等你决定时行尾写 l4「等你决定」，回放里悬着的调用什么都不标。失败不再拆成独立消息（旧 isAlertToolMessage 口径作废），改为行尾标注 + 收起摘要；回放头部两行（上：标题+进行中+继续/提炼简报/导出/⋯；下：agent 品牌胶囊·项目名（已添加可点回项目页）·渠道/步骤/接力 chip·相对时间，页签「对话/当前项目改动」钉在下行右端）；底部只读条只留「历史回放 · 只读」+ 在外部继续/在客户端打开（agent 与查看项目已在头部，不重复）。有界尾窗/向前分页保持滚动位置（scrollRef 必须挂在滚动
  容器上）。**v3.92 控制区瘦身**：快筛 chips 只常驻 保留/进行中/今天，近 7 天/已归档收进「更多 ▾」（勾上后按钮直接写它的名字，
  不往行里加格子；快筛与「更多」同组换行，窄栏时范围独占一行，「更多」不单独掉行，2026-12-22）；「显示已归档」页头按钮删除——归档开关唯一控点是「已归档」chip（toggleQuick 同时写 quick 与 showArchived，
  旧实现单点 chip 会被 archiveVisible 兜底过滤等于无效）；分类筛选是快筛下方整行「范围」，点开后用选择面替换会话列表（不浮层挡住对话）。**选择面分段（2026-10-17 重排）**：全部对话 / 随手聊 → 「项目」段（已添加项目，注册名，`scopeDirRows`）→「其他目录」折叠段（家目录写「主目录」、tmp、未添加仓库，默认收起）→「Agent」段（点名字=筛这家，左侧箭头单独展开按项目细分，右键细分行=按 agent+目录删除）→「其他」段 Mesa 内部 AI。段头只是标题不带计数，行尾数字一律是对话条数；「内部 AI」只在范围里一处（「更多」快筛不再重复）；范围条与选择面里的项目名统一用注册名。点项目/全部即回到列表。
  **列表行（2026-11-16 用户拍板）**：标题行开头不留状态位，标题与上方研讨行同一条起点；进行中光标按钮放行尾、时间前（同侧栏运行位，悬停不藏，同日用户问研讨要不要对齐后改），研讨「正在答」点同放时间前；**标题前不放 Agent 标记**（品牌色 M 是 Mesa 自己的标志，放这里读成「Mesa 的对话」，且只靠颜色分家）；
  保留旗子挪到标题后。第二行开头是 `AgentIcon` 官方小图标（12px）+ 灰字 agent 名，后接项目名（`sessionProjectLabel`：注册名 > 随手聊 > 目录末段；范围已限定单项目时不写；2026-10-17）；
  **不再用品牌色胶囊**（满屏同一家时整列彩块比标题抢眼）。范围选择面 Agent 段与回放顶盖同用 `AgentIcon`，与研讨行一套；Agent 分工卡片的「Agent · 连接」行与选 Agent 列同此（同日）。`agentBrandBadgeStyle`（文字色 + 10% 底、无描边）仍用于回放第二行与导入弹层；**统计页进度条/圆点同走 AGENT_BRAND**
  （v3.94 起：原随主题联动的令牌色表 AGENT_COLORS 区分度不如品牌色，用户拍板换绑后已删）；
  hover/聚焦行时时间戳渐隐、
  操作组浮现（互不占位）。**↑/↓ 在列表中切换对话**（仅本页可见、无菜单/批量模式、非打字焦点；顺序 = displayList 渲染口径，
  不可回放行跳过，选中行 scrollIntoView nearest）。
- **对象数量不得撑坏主布局**：工作区页用“项目导航 rail + 当前项目详情”，禁止恢复全部项目纵向长页；技能主列表禁止按 Agent
  数量永久加列，只展示稳定字段与应用计数，Agent 分发在右侧详情用自动换行网格管理；新增 Agent 只能增加详情项。终端模块 UI
  小字基准 13px，xterm 新用户默认 14px；状态点等微型符号可更小，但文件树、标签、启动栏、对话/改动正文不得退回 11–12px。
- 终端展开态主流程固定为 Agent → profile → 模型 → 启动（v3.91 起目录输入框移出启动栏，改由底部状态栏
  📂 胶囊浮层编辑、仅未启动可改；「插入」pill 右对齐收进启动行末端），辅助动作视觉分组；启动后自动收缩、
  PTY shell 回落、所有终端标签保持挂载的语义不得因布局优化改变。**技能/MCP 合并为一颗「◈ 插入 ▾」pill**
  （2026-09-13，聊天输入条「插入」菜单同口径；取代原「15 技能 / 3 MCP」两粒计数胶囊——用户反馈上方信息太多）：
  展开栏与收缩状态行共用 renderInsertMenu，弹出菜单内分「技能 / MCP」两段 + 底部「管理 MCP 分发」入口（条目组件 `InsertMenuItems` 与标签栏 ✦、聊天输入框 ＋ 三处共用；**进程活着时收缩行不再渲染「插入」，入口只在标签 ✦，菜单状态按锚点 bar/tab 分开**——2026-10-17 修「运行中点插入出现两个列表」：原两处共用一个布尔、同时渲染），
  计数退到悬浮提示；未启动欢迎态不渲染、两边都空不渲染。进程起来之后顶部不再留启动行：
  「插入」在当前标签上，用侧栏同套 Lucide 线框的 Sparkles（13px、线宽 1.8），悬停才有圆形底；「修改」打开不占高度的浮层（只读，写明这次进程不会改）。
  **收缩启动行可整体隐藏（2026-09-13）**：行尾「收起」钮把整行藏掉（身份信息底部状态栏都有，属重复信息），
  隐藏后标签栏出现召回钮（PanelTopOpen）；偏好持久化在 `ccode.terminal.compactBar`，
  召回后恢复提示/插入/修改/⋯ 一并回来。**隐藏不吞提示**：行内有错误 / 目录问题时
  临时自动显示（恢复失败这类 Run 提示不能跟着行一起消失），提示消失后按偏好继续藏；
  「上次任务，可恢复」是被动提示不算紧急（恢复入口在中央卡片），随偏好一起藏——
  首版把 restored 也算紧急导致恢复类标签永远藏不掉，已修。
  技能=一键使用注入输入框，MCP=一键提及 +
  「管理分发→」跳 MCP 页。**专注内容（v3.43，v3.177 去掉专注终端）**：右栏「⇱ 专注内容」
  （右栏铺满、中带不加遮罩），Esc 退出。需要干净终端时收起右栏，不另设「专注终端」开关。
  **右栏默认收起**（画布优先；2026-10-24 起文件树并进右栏，对话头 ± 改动 / 文件两个钮开关，一次只开一个窗格，见 terminal.md「对话头右上角四个与两块宽度」）：
  不再有单占一列的文件树，也就没有「显示文件树」钮、`ccode.terminal.treeOpen` / `treeWidth`、主目录树自动收起。页内点文件或交接请求仍可临时打开右栏。
  分屏对照与查找是标签栏右侧图标，不经布局菜单。聊天/终端显示层是同一位置的单击切换，不再并排两个按钮。
  **分区折叠指示统一 `FoldMark`**：28px 模块用于分区/组头，列表行用紧凑档；禁再手写 ▸/▾ 小字当折叠钮。
  状态点全局统一 `size-2 rounded-full`；端口区分「本应用/系统其他」两段，终止外部进程必须二次确认。
  **聊天空态（v3.214）**：答案在输入框，不在画布中央写「从一个问题开始」。未发过也没在跑时不显示
  「等待会话文件」（同步通道默认 waiting ≠ 丢了文件；该注记只在识别中/等待/超时态出现在输入框左下角）。空态输入框占位「问一个问题」，目录短句收进输入框底栏「将在 … 开始」（点击选文件夹）。**聊天画布不加点阵**（点阵只给终端未启动卡周围）。未建立会话前不摆「＋ 新建 / 历史」；**状态栏**模型下拉只在 PTY 活着时出现。**输入框三芯片（2026-10-17 第一期定稿，设计稿 `docs/archive/design/design-chat-layer.md`，历次拍板见 architecture §10）**：底栏左「+ · 目录（仅开聊前）· 权限」，右「模型 · 思考 · 发送」，与 ChatGPT 输入框同一条分界。**第二版（2026-10-22，设计稿 `docs/archive/mockups/design-chat-composer-mockup.html`，architecture §10 同日；注：2026-12-04 用户已明确不再把琥珀色作为默认/必选强调色，新增 UI 一律走极简中性风，本段旧琥珀用法仅作存量现状记录，待按清单逐步收敛）**：不照 ChatGPT / Codex 的样子，品牌元素只取 M▁——琥珀 `--color-mesa-amber` 曾用于输入框插入符、发送钮光标块（`.ccode-send-block` empty / sending / ready / stop——sending 2026-10-28 加：发出后还在交（写进终端 / 起进程）的那几秒是琥珀实心方块暗一档，与停止块同副样子，发送全程不脱琥珀、不落回灰；empty 2026-10-25 起不铺底、只留 l4 淡箭头；输入框占位字不带结尾「…」，系统字体里读作「...」，不跟主题 CTA、不闪；2.125×1.5rem 与芯片齐高，余辉只留一层淡光——同日用户嫌大、光晕重）与思考滑块光标块（`.ccode-effort-knob`）；思考档在模型菜单滑块旁用小 M（`EffortMark`，V 深 = 档位）；模型芯片与菜单里的 Agent 标记是官方图标（`ChatModelMenu` AgentMark；2026-10-22 起原为品牌色 M，2026-11-16 用户拍板换官方图标，见「Agent 标记」；芯片只写「模型 · 思考档」文字）。权限符号是「界线」（`PermissionGlyph`），**禁止换回眼睛 / 手掌 / 盾牌**（与 Codex 一致，用户否决）；权限菜单一档一行、选中铺 seg 底、不画勾，拿项目类型对应的一件事举例。权限写在输入框本身（`data-tone` discuss = 常驻虚线框；full = 上沿 caution 细线**只在人亲手切到这一档时亮约 2.4 秒后淡掉**（`data-tone-flash`；聊天层经 `useFlashOnSeq` 只认权限菜单 / 模型菜单 / ⇧Tab 换到完全访问，切换对话、档位刚读进来都不亮——2026-10-25 用户），不得改回常驻——用户嫌花）。权限字平时灰字（2026-10-23 用户，照 Claude 客户端 Bypass 也是灰的），只在细线亮的同一下亮 caution（`.ccode-perm-flash`，同一条 2.4 秒曲线，`useToneFlash` 两处各调一次），禁止改回常驻琥珀。开聊前三颗芯片，只有项目芯片带小箭头（「一句话底栏」用户否决）；项目弹层与权限 / 模型同一族（不用通用 ContextMenu）。聊天变体状态栏与输入框不重复字段：不放状态圆点、Agent 名、目录、运行时长，git 用灰阶正文（不铺胶囊、不等宽、不渐变）且只留「分支 + 增删」（文件数、↑↓ 进悬停，不放提交按钮，2026-10-23），不写美元花费。**第三版（2026-10-23 用户：对照 Claude 客户端，底部信息太多）**：输入框里只留「+ · 正在写的话 · 发送」一行（多行时 + 与发送贴底）；权限 · 项目（开聊前）挪到框下面那一行左侧，上下文圆环 + 模型 · 思考在右侧（2026-10-27 用户交换顺序）——居中空态时这一行紧贴输入框（ChatComposer `footer`），开聊后经 portal 挂进聊天变体状态栏的两格（`TerminalStatusBar chatMetaRef` → ChatSurface `metaSlots`），输入框下面只有一行；状态栏关掉时照样画在框下。「测试版」不再单占一格，收进模型菜单底部一行（二级页是说明 + 切到终端，CLI 比核对过的新时只在菜单里那一行带小点，芯片上不挂——2026-11-20 用户：点开能看见提示就行）；「经 连接」与本段 token 收进圆环点开的浮层与芯片悬停（2026-11-20 起圆环悬停只写比例与用量；卡正文 text-sm、卡底 text-micro 拉开字号（Mac 上 xs 与 micro 只差半像素），卡底左累计与连接各一行、右「压缩上下文」居中，短句说明整行在下，「离自动压缩还有」与「剩余」同数不再写，累计与连接并一行，连接名等于 Agent 名时不写）；没有圆环的家（窗口大小未知，如 Grok）右侧照写 token 中文计数。随手聊 / 项目名不带图标。**聊天三层配色（2026-10-22，`docs/archive/mockups/design-chat-color-mockup.html`）**：画布 / 气泡（说过的话）/ 输入框（正在写的话）用专用令牌 `--color-chat-bubble` / `--color-composer` / `--color-composer-edge`，从各主题自己的 canvas 与 l1 在 OKLab 按固定比例混出（深色 4.5% / 7% / 13%，浅色气泡 5%、输入框纯白、描边 14%），十四套主题亮度差一致；**聊天里禁止再拿 raised 当输入框底、bubble 当气泡**（原来深色里气泡比输入框亮、各套轻重不一）。输入框浮起靠顶部 1px 内高光（浅色改底边极淡内暗线），零阴影；对话流底部 `.ccode-chat-fade` 渐隐进画布——挂在滚动区本身而不是内容栏里（粘底层不能越出所在块的内容框，放内容栏里停在底部时会落在 pb-6 留白之上、正好压住最后一行——这就是用户说的「底部隐现的太多了」），高 h-12、曲线前缓后紧：停在底部时先盖住留白，只轻扫「思考中」那一行下缘；往上翻时贴边一段淡得明显（同日用户：「渐隐更突出一点，思考中只底部一点点」）。2026-10-27 收到 h-6（停在最底只盖 pb-6 留白）；**2026-10-28 停在最底以外换 h-12 长渐隐**（`data-tall`，ChatSurface `atEnd` = 离底不到 2px）：24px 只盖得住半行，往上翻时贴着输入框总剩一条半截的字（用户：「输入框上面有一条缝」），48px 让一整行在里面慢慢淡掉。**渐隐不得压过最后一行的大半**。**顶部不加渐隐**（2026-12-04 同日加了 20px 顶部渐隐，用户否决：顶栏下面直接切开就好，渐隐只留在贴输入框的底部）。画布本身不动。**开聊翻转（2026-10-28，用户「整个过程更流畅」）**：居中空态切到开聊布局那一帧，输入框的纵向位置变化走 FLIP 260ms 滑动（ChatComposer 记空态位置、翻转后按差值反向位移再归零；`prefers-reduced-motion` 时直接切换，反向回空态保持瞬切）；首句已发、running 还没翻真的启动窗口里，「权限」徽标与「模型」芯片照旧显示开聊前那份（ChatSurface `launching`），不留「先消失、再从状态栏冒出来」的空窗。输入框外层栏宽（空态 45rem → 对话栏宽）同走 260ms 过渡，否则滑动起点宽度瞬间跳变像「放大」；离开空态时问候语与起手提示的克隆垫在原位淡出 150ms（ChatSurface `emptyGhostRef`，不挂事件、`pointer-events:none`）；发送钮与停止钮是同一个 `SendBlock` 节点（`stop` 参数），状态间连续过渡，stop 的阴影外发光在前、内描边在后以便与 ready 逐层插值。
①**模型 · 思考 = `ChatModelMenu` 一个单栏菜单，开聊前 / 运行中 / 停了可接着聊同形**（原开聊前四栏宽弹层 + 开聊后窄菜单两种长相已删）。**2026-11-05 用户改为分层**：点开主屏只有思考强度——当前档大字居中（`EffortHero`，小 M + 档名，默认档写「默认思考强度」）、下一行「品牌 M · 连接 · 模型 ›」（看不了图时行尾标出）、滑块、底部说明与测试版；点那一行进「模型」屏（左上「‹ 思考强度」，内含最近搭配 → Agent · 配置「换 ›」→ 模型名单 → 有记录时「⇄ 换 Agent ›」；名单外手填框 2026-11-10 用户删去，要手填走终端启动栏），「换」再进 `WhoView`（返回与选完配置都回模型屏）；开聊前 / 接着聊选完模型回主屏，运行中切换直接收起；没有思考段的组合点开直接是模型屏（测试版行跟过去）。以下为各段内容口径（原单屏顺序已被上述分层取代）：顶行「Agent · 配置」（开聊前可点进二级 `WhoView` 换 Agent / 配置，选配置自动回主菜单；接回旧对话时写「换配置」只换这家的配置；运行中有会话、同家还有别的连接时也写「换配置 ›」，进「conn」屏列同家未隐藏的连接，确认后走标签动作 `switchConnection`（停下、换连接、按原会话接回，与终端「这次启动」卡同一条路），生成中置灰（2026-11-12 用户：有换 Agent 没换配置）；没有别的连接时只显示。这段对话有记录时，模型屏名单下面一行「⇄ 换 Agent ›」（选过后写「接力给 X ›」），点进「relay」屏（2026-11-10 用户看截图：放在模型这一屏，不藏进换配置；文案尽量短）；接着聊加前缀「接着聊用」。接力组 `RelaySection` 两层（同日用户：一次全摊开太长）：第一层「换 Agent」一家一行（`chat-relay.ts relayAgentRows`，用过的标「用过」），点进去先「怎么接」（只用过的那家有，`relayModeRows`：接回原来那段 · 补 N 轮 / 新开一段，建议新开时新开在前、下一行灰字写原因），再「模型」按连接分组，点模型即选中；选中只挂到输入框上方那条 notice「下一句交给 X」+「不换了」，模型芯片当场换成接手那家的 M 与模型（思考档不写、上下文圆环不画；同日用户：别等发第一句才变），发送时才交接，2026-11-10，docs/archive/design/design-chat-relay.md）→「模型」段（每行右侧能力灰字 `model-caps-label.ts`「200K · 思考 · 看图」，菜单打开才查 `model_capabilities`）→「思考强度」**滑块**（2026-10-17 用户：分段在 Grok 八档时每格只剩一个字母；轨道 + 已选段 + 刻度点 + 隐形原生 range，右上当前档名、轨道下两端档名；拖动只改预览，松手 / 方向键抬起才提交，提交后回真值等回显；开聊前 / 接着聊首格「默认」= 按连接设置）→ 必要时一行说明。芯片：开聊前「Agent · 模型 · 思考」，运行中「模型 · 思考」。写入口与终端启动栏同一组 `pickLaunch*`；模型名单三处同源 `model-history.ts`（连接名单 + 按「Agent + 连接」记的手填历史）；运行中显示与切换与终端底栏同一份 `useRuntimeModelEffort`，chat 变体底栏不再摆模型 / 思考。运行中：direct 直切、picker 写「在终端里换…」并露出终端、换不了写明；模型以屏上读回为真值（只认「Set model to X」），未读回斜体 +「待确认」，20 秒无回显放弃；思考档点选只写命令不先点亮；Claude 的 /model、/effort 会存成它新对话的默认，菜单底部明说。组合有启动注入通道（`combo_surface.injectEffortAllowed`）才出开聊前思考段，值写标签 `effort`（本次覆盖，不写回连接），不单独做思考开关。
②**权限 = `ChatPermissionBadge` 四档，照 ChatGPT**：菜单标题「AI 动手前怎么问你？」（右上「了解更多」2026-10-18 用户要求删）；先出方案（2026-10-26 前叫「只讨论」；Eye）/ 请求批准（Hand）/ 帮我批准（ShieldCheck）/ 完全访问（ShieldAlert，**整行 warn 色**）。后三档 = `agent_specs.permission_args` 的 ask / auto / full（DetectResult `permissionModes`；标签 `permissionMode` 只进内存不进持久化白名单）；这家没有的档置灰并写「没有这一档的启动参数」，换 Agent 不兼容回落本机设置。**没手动选 = 按本机设置**：`cli_default_permission` 返回 `{tier, short, detail}`，对应档打勾并标「本机设置」、徽标写该档名（full 时徽标 warn）；对应不上（Claude acceptEdits、Codex never）不打勾，菜单底部写本机原话。**完全访问必经 `confirmDialog`（danger，「开启完全访问」）**；运行中换档确认框写明「会重开」，停下后带新权限接回原会话，生成中只显示不可点；停了可接着聊时改的是下次启动参数。已删「自动改文件」「按本机设置」两项（2026-10-17 用户确认）。只读分叉已有「只读分叉」标签，不再叠徽标。
③**「等你决定」= `ChatDecisionCard`，贴在对话流最末尾，所有弹出卡片一个骨架（2026-10-25 用户：提问 / 批准照 Claude 客户端那两张图，其余弹出卡片都用一种视觉）**：审批 > 信任 > 连接出问题（`chat-decision.ts`）> 提问表单 > 确认菜单 > 终端提示 > 终端面板，同一时刻一张；出现时滚到底，输入框占位改「先在上面选一项，或者直接回复…」，生成提示让位。不替用户选。
**外壳 `CardShell`（2026-11-27 贴合 Mesa 聊天三层升级；2026-12-04 风格 A 定稿，已废除原「高饱和琥珀主钮 / 琥珀微光 / 琥珀横标」与「生硬黑白反色块」口径）**：`.ccode-decision-card`（`--color-composer` 底 + `--color-composer-edge` 边 + `rounded-xl` + 顶部 1px 主题色微光沿与轻景深，故障态 `data-tone="error"` 切错误红微光，150ms pop），与正下方 `ChatComposer` 同源，不再沿用异层浮窗 `ccode-float-surface`；文件路径副题走 `abbrevHome` 缩略等宽（悬停看全路径），纯协议原生模式去掉「终端里也在等这一问」（2026-12-01 起兼容与原生模式均不再放「对不上？」）。**右上角**是紧凑翻页胶囊（提问卡）+ 图标带字的静默工具钮（兼容「露出终端 / 打开终端」，micro l4；纯协议原生 2026-11-29 起不放任何去处，原「查看日志」去掉——用户：没什么实际用途）。正文：命令 / 差异 / 方案 / 终端原文预览退回 `bg-canvas` 一档并配 `rounded-lg` 同心圆角。**底栏**：含列表行 / 表单时加 hairline 顶线，纯预览审批卡省略冗余横线；全部按钮统一 28px 高（`h-7`）三档分级——次要操作（如「本会话都允许」）走细线微底、拒绝 / 跳过（「拒绝 / 取消 / 先不换…」）走无框静默字（拒绝悬停微红）、**主按钮统一走风格 A 主题克制主色（`--color-cta` + 顶部 1px 光学亮沿 + `--color-cta-bd` 细边，默认「极简灰蓝」下为沉稳钢蓝 `#376da8` / 浅色 `#2e5d91`）**并配轻底 `⌘↵ / Ctrl ↵` 键帽；选中行与多选芯片采用 `13%` 主题色柔和淡染 + `36%` 温和细边，不再用刺眼亮琥珀或整块死白反色。
**2026-12-01 收敛高饱和黄 + 2026-12-04 拍板风格 A「主题建筑感」（用户定稿，样板 `docs/archive/mockups/design-chat-cards-mockup.html`）**：深色主题 `--color-warn-text` 保持低饱和暖沙琥珀 `#d4a759`、`--color-warn` 按画布 14% 混色；常规中断回执改中性灰 `text-l3` + 停止小图标，风险提示行改左细条 + 仅图标 `text-warn-text` + 正文 `text-l2`。**全站聊天显示卡、交互提问卡、互动小工具卡与后续 UI 完善统一采用风格 A（主题建筑感）**：① 信息显示卡用 `.ccode-well` 底 + `0.5px` 细线 + 极淡顶边质感，克制不抢正文；② 交互卡用 `--color-composer` 底 + 顶部 1px 主题色柔和微光沿 + 轻景深；③ 主按钮、滑块、选中态与图表主线全部自然跟随当前主题的克制主色 `--color-cta`（选中态用 13% 柔和淡染 + 温和细边），告别强行铺高饱和亮琥珀 `--color-mesa-amber` 与生硬死白反色块。

**2026-11-29 参照成熟客户端补齐（用户：「审批卡、提问卡根据成熟客户端优化一下设计」；调研 Zed / VS Code / T3 Code / Codex / Claude Code 源码与文档）**：①**风险行**（`approval-risk.ts approvalRisk`）：命令删文件（段首 rm / Remove-Item / del / rd，`git rm` 不算）、强推、丢未提交改动、sudo / runas、下载即执行、改写磁盘、批量改权限、删库，路径在项目目录外（改 / 读），命令或路径里有零宽 / 双向控制等看不见的字符——写在标题与预览之间，`bg-warn/20` 细框、`TriangleAlert` + xs `text-warn-text` 一条一行；**有风险就不给「本会话都允许」**（Claude Code / Codex / Zed 只在规则安全、看得全时才给「以后都允许」）。不弹确认框、不禁用允许钮、不改 CLI 选项原文。②**点了就锁**（`lockOnReply`，只给经官方通道回的审批）：按钮收起、底栏右侧一行 `✓ 回执`（`approvalReceipt`：「已允许这一次，等它接着做」「已允许，这段对话里同类操作不再问」「已拒绝，它会换个办法」），`aria-busy`；8 秒还挂着就放开重点。读屏按键的卡不锁（按键可能没生效，要能再按）。③按钮悬停写范围（`approvalChoiceTitle`），不把范围挤进按钮字。④**原生 Claude 审批开着时输入框 = 带话拒绝**（`onReplyText` → `deny` + `message`，Codex「No, and tell Codex what to do differently」）；占位「先在上面选一项；不同意就直接写想让它怎么做」；ACP 家协议拒绝不带话，不做。⑤**提问卡**：选项 ≤9 时行尾 `KeyCap` 序号，焦点在卡上（非输入框）按数字键选、输入框里只发一个序号也选；多题时题签后写「· 还有 N 题没答」；确认页每格可点回到那一题（`tab`），没答的写 `text-warn-text`「没答 · 点这里去答」，底栏左「点一题回去改」。不做：拒绝快捷键（与输入框 / 停止的 Esc 冲突）、卡片滚出视口时的悬浮副本（卡片本就贴底）、按钮下拉的范围菜单（ACP 只给 always 一档）。⑥**同日扩到其余卡片（用户：「优化所有卡片的 UI」）**：点了就锁改为**按选项**——`DecisionOption.receipt` 有值就锁（`useReplyLock` 共用于通用卡 / 终端在等你卡 / 方案卡，方案卡另有 `reviseReceipt`），`lockOnReply` 仍是整卡都锁；带回执的只有一次性且会起事的动作：换连接（「已换到 X，正在接回这段对话」）、重新启动、退出 Grok 官方登录、Gemini 一键改认证并启动、原生方案卡开工 / 改方案；跳转类（去连接页 / 设置）与读屏按键不锁。兼容模式审批（终端菜单卡、hooks 推断卡）也挂风险行，但**不删终端原文选项**。信任目录卡：标题「信任这个目录吗？」，路径作 `detailMono` 缩写（`abbrevHome`，悬停全路径），说明进 hint，主目录写成风险行。标题下长说明（> 240 字或 > 4 行，网关原文等）`line-clamp-4` + 「展开全部 / 收起」（`DetailText`）。「终端在等你」摘录贴底跟随（离底 < 8px 才跟，人往上翻就不拽）。
**主按钮 = ⌘↵（Windows / Linux Ctrl+Enter）**：卡片 window 捕获阶段监听，只在焦点落在卡片所在的 `[data-chat-host]` 里（输入框或卡上）时生效——分屏两边的卡都显示着，藏起来的标签页焦点进不去；焦点在写了字的输入框里不抢（那是要发的话 / 写的答案）。键帽只标真能按的键，不照搬 Claude 的 Esc / ⇧⌘↵。
**选项排法**：≤3 项且每项不超过 28 个字宽（中日韩字算 2）→ 底栏一排按钮；否则整行列表（`OptionRow`：细线分隔、悬停 bg-hover，左侧 size-5 序号块，默认项序号 CTA 实心、行尾键帽），Claude 审批「Yes, and don't ask again for …」走这里，不再挤成截断的按钮。默认项 = 推荐项或终端当前高亮项（不改 CLI 原文与顺序，主按钮挪到最右只在按钮排法时）。
**提问表单 `AskCard`（`tui-ask.ts`）**：问句是标题，当前题签做小标签（答过带勾，多选加「· 可多选」）；多题时右上角翻页「‹ 2 / 4 ›」（翻过最后一题是确认页，写「确认」；认不出当前题写「共 n 题」不给翻）。选项整行：单选空心圈（**终端光标停在哪项不画**——那不是推荐，点一下就答）、多选方框（勾上 CTA 实心）；名字 sm l1、说明 xs l3；最后一行「自己写」（铅笔 + 输入框 + 回车钮）。底栏：左 micro l4「也可以在下面的输入框里写答案」，右「先不答，直接聊」（quiet）+ 多选主按钮「下一题」/「提交这一题」（只剩这一题没答时）。确认页：每题问句 xs l3 + 答案 sm l1 一行一格，底栏左「整组不答」（次）右「提交回答」（主）。交了卷卡片当场收起；刚点过、终端没换画面前整张卡停用（aria-busy）。
**方案确认 `PlanCard`（`plan-approval.ts`，2026-10-26）**：计划模式（Claude Code / CodeBuddy / Gemini / Kimi）写完方案问要不要开工那一屏。标题「方案写好了，按这个方案开工吗？」（没写方案只问退出计划模式时「它想结束计划模式，开始动手吗？」），说明 xs l3「方案文件：<文件名>」；正文先是整篇方案（`ChatMarkdown`，`mx-4` hairline 细框、`max-h-[min(24rem,45vh)]` 框内滚），再是开工各项整行（序号标记同通用菜单，名字「按方案开工 · <档名>」sm l1、下一行 xs l3「开工后怎么问你」，终端高亮那项序号 CTA 带键帽），最后一行「接着改方案」输入行（铅笔 + 输入框 + 回车钮，同提问卡「自己写」）。底栏：左 micro l4「也可以在下面的输入框里说要改哪里」，「先不开工」（次）在右侧主按钮之前，主按钮 = 终端高亮的那项开工。选项照终端原文逐项来，只翻认得出的几种，认不出的照原文；一项开工都认不出就交回通用菜单卡。方案是从屏上读的（`fromScreen`）时不当 Markdown 排，sm l2 照原样分行，下面一行 micro l4 注明只有屏上那一截。底栏不开工的按钮含「先不开工」「结束计划模式，先不开工」（CodeBuddy）。**只讨论的目标 / 聊想法 / MCP 登录（`discussOnly`）不给开工与结束计划模式**（`planCardChoices`），提示写「这是只讨论的目标 / 想法，这里不开工」。
**命名（2026-10-26 用户拍板）**：聊天权限第一档叫「先出方案」（id 仍 discuss）；「只讨论」只留给项目页目标权限与任务卡聊想法——那是「只聊不做、没有验收」的约定，不是一档权限。两处说法不得混用。
**按钮上的字号写在外层容器或里层 span**（全站 `button { font: inherit }` 不在层里，会盖过按钮自己的 `text-*`）。
**生成中状态行（2026-10-18 用户：换成 Mesa 独有的设计）**：原三个灰点脉冲换成 Mesa 字标 `MesaMark inline typing`——M 用 l3，
琥珀光标做插入符式阶跃亮灭（`.ccode-caret-blink`，1.06s steps，减弱动态效果时常亮）；小字号下光标按 `inline` 做视觉补偿
（250×100，原图标比例在 10px 高时只剩句点大）。后面是等待文案 text-xs l3 + 已过时间（≥3 秒才出，l4 tabular-nums，计数不进
aria-live）。上下文圆环说明改自绘浮层（portal + 外层定位 / 内层 ccode-float-surface 皮肤分开——入场动画改 transform，
放一起会跳位），不用原生 title。
**2026-10-18 二轮（用户：卡片有点大、应该往下弹、去掉了解更多）**：模型菜单与权限菜单都收到 `w-[19rem] p-1`，行 `px-2 py-1.5`、
标题 sm（14px）/ 说明 xs（12px），字号只走令牌（token-lint 禁 text-[Npx]），图标 15px；权限菜单删「了解更多」（标题行只留问句）；两者按 `popover-side.ts` 选方向——下面放得下
（开聊前输入框居中）往下开，贴底时往上。
**2026-10-18 审美一轮（用户：切换卡片审美再好一点）**：模型菜单的行与左下权限菜单同一套——选中只靠行尾勾 + 字色，不整行铺底（悬停 / 焦点才铺 bg-hover）；模型名不用等宽字体，能力灰字挪到名字下一行（两行项）；分段标题 text-xs l3（原 micro l4 太虚）；底部说明一两行 + Info 图标，完整原委进 title；思考滑块档 ≤6 时每个刻度下写档名（当前档 l1 加粗、可点选），多于 6 只写两端、当前档在右上；拇指 14px、3px 轨道。弹层字号挂在容器上（全站 `button, input { font: inherit }` 会吞掉按钮 / 输入框自己的 text-*）。
④三个弹层同用 `menu-key-nav.ts`（打开聚焦当前项、↑↓/Home/End、关闭还焦点；菜单内换屏传 view 重新聚焦）。⑤对话里 Claude 的斜杠命令 / `!` 命令与本地输出渲染成一行灰字「命令 + 结果」，不当用户气泡。⑥实时预览：Claude Code / CodeBuddy 生成中，终端已出、会话文件未落盘的行以 text-l3 纯文本接在末尾，追上即让位；长回复按重合接续；有预览的 Agent 不再摆「看实时输出」。**生成中那一行（2026-10-21 初版，2026-11-15 升级方向 A：光标五态物理编舞 + 动作合一，逻辑在 `chat-status.ts`）**：说这一轮在做的事，不说程序阶段——取数先后：旁路正在跑的工具（`tool-activity` 的动词 + 对象：「运行 npm test」「编辑 store.ts」「调用 blender · get_scene_info」）> 旁路思考摘要的小标题（Codex 推理摘要 `**小标题**` / 第一句）> 计划里进行中一项（有 activeForm 用它）> 会话里刚落盘的一段思考 > CLI 自己报的现状一句（程序状态旁路，照原文；只等于「在等 / 在想」的不用，2026-10-22）> 「思考中」；**「思考中」与 M▁ 同一帧出现**、每条状态至少停 0.8 秒、期间来的只留最新一条（`settleStatus`，2026-10-26）；**正在跑的工具已落盘进 `ConversationView` 时，M▁ 直接领衔那一行（动作合一），底部不再空挂第二个无字 M▁**（仅在有跨轮计划步骤时在下方显计划行并通过 `suppressLiveMark` 让上方过程行退回图标，全屏恒最多一处 M▁）。M▁ 本体是 `MesaStatusMark`（M 用遮罩画，右侧单光标槽含微暗导轨与琥珀游标）：光标按五种物理动作编舞——`thinking` 柔光正弦深呼吸（2.2s）、`read` 微暗导轨浮现并左右往返扫描（1.35s）、`write` 三拍离散打字步进（1.6s）、`cmd` 终端双节拍脉冲（1.1s）、`steady` 满格实心琥珀常亮锁定加重余辉（等你确认）；结构化状态词（`chatStatusParts`）把动词（`l3` / 等你确认琥珀）、等宽文件名虚下划线（`l1`）、命令 8% 无描边微胶囊、思考摘要（`·` + `l2`）与 `+N −M` 增删行数分层排印，切换时纵轴 190ms 轻翻牌（设计稿 `docs/archive/mockups/design-chat-brand-status-mockup.html`；裸「思考中」或项目助手纯文本扫光保留 `data-sweep`；三枚光标换队形只给「回到最新」浮钮，M 不缩放不旋转，等得越久不加速）；时间满 10 秒才写；Claude 没有逐字预览时写「已生成 N token」；「看实时输出」只给没有预览的家、且安静满 10 秒才给。**预览在出字时这一行不出现**，`MesaCaret`（只有 M▁ 里那道琥珀光标，0.55em×0.22em 坐基线、深色底带同色余辉）接在预览最后一个字后面。不学 Claude Code 随机换的俏皮动词（语气要专业）。⑦**第二期（2026-10-18）**：「+」四项（文件或图片 = 系统选择器、文件名卡 `url:null`；引用项目文件 = 光标处补 `@`；技能 / MCP 不变），输入框打 `@` 弹 `search_files` 前 8 条；斜杠面板上半组「Mesa」（Mesa 执行、不写终端）下半组「命令（写进终端）」，标签条 ⋯ 是同一份、只在聊天层活动标签显示（文字「⋯」，同启动行 ⋯）；消息悬停操作 `group/msg`：复制 / 编辑后重发（用户）/ 从这里分叉（助手，GitFork），回放页不传回调即不显示；排队气泡下一行 micro 灰字「排队中 · 这一轮结束后处理」、不给悬停操作、无撤回钮；上下文圆环 16px 在模型芯片左侧，≥80% warn 色。恢复占位、自定义运行时不显示开聊前选择。快速开聊不再 autoStart、落聊天层（`surface: "chat"`），发第一句才带 prompt 启动——快速开聊管「开新对话」，输入框选择管「这个对话用谁」。卡住 8 秒无会话文件的出口保留。⑧**CLI 猜的下一句（2026-10-22，`prompt-suggestion.ts`）**：输入框空着时直接当占位字（同 l4 占位色，和终端里那行灰字一个样子），文字区右留 pr-20，右上角一颗 h-6 文字钮「`Tab` 填入」（kbd 细线框 + micro l4，悬停 bg-hover / l2，点了等于按 Tab）；Tab / → 填入后照常改照常发，空着回车不发；有字、有附件、有等你决定的卡、生成中都不显示。⑨**常用提示词（2026-10-30）**：「+」菜单在「引用项目文件」与技能之间加「提示词」组（组头右侧「管理」小字钮，行 = MessageSquareText 13px + 名称 + 一行 micro 预览，前 8 条，多出写「还有 N 条，在输入框打 / 搜」，末行「把输入框存成提示词」空框置灰）；斜杠面板最后一组「提示词（填进输入框，不直接发）」，`filterPrompts` 名称前缀优先再包含、最多 5 条，回车 / Tab / 点击都只填（`/查询` 整段换成正文，「+」里点是空框直填、有字另起一行）；管理弹窗 `Modal lg`：列表行名称粗体 + 正文预览、行尾 ↑↓ / 编辑 / 删除（删除走 confirmDialog danger），编辑就地换表单（名称可空 + 正文 textarea，⌘↵ 保存）。
  **聊天长回复分节（2026-10-17 修订）**：只有一千五百字以上的回复才按小标题分节（`REPLY_FOLD_MIN_CHARS`），**默认全部展开**、点标题
  收起（2026-10-21：标题照 Markdown 级别渲染成真 h1–h4、行内格式照常解析，折叠箭头挂在左侧留白里悬停 / 聚焦 / 已收起才出现——
  原先做成 button，全站 `button { font: inherit }` 把它吞成正文字号常规字重，比短回复里同一个 ## 还弱）；小标题只认 Markdown `#`–`###` 与「≤18 字、不带句读、不以列表/加粗/数字开头、冒号收尾」的独立短行——「想象你去餐厅吃饭：」
  这类正文引子在短回答里不再被当标题把下文折走。首个标题前的引子不配折叠钮。对话里 h1/h2/h3 只比正文略大（1.18/1.1/1em）。
  **聊天空态内容（2026-10-17 定稿：输入框居中）**：一轮「最近在这个目录 + 试试」贴输入框上方，二轮补「换到项目里聊」并居中——
  用户指出**会做成第二个工作台**，三轮收敛。**规则：空态只回答「这一段对话怎么开始」，不放导航列表**（最近对话列表归工作台，
  项目跳转归工作台 / 侧栏，换目录归输入框目录芯片）。版式：`emptyStart`（idle、无消息、未卡住）时上方滚动区变成
  `flex-[0.75_1_0]` 留白、输入框落在中线偏上，`ChatEmptyStart` 渲染在输入框**之后**的同一层级（切出空态时输入框不重挂载）。
  四轮（用户：「整体还是空旷」，选定「品牌标志 + 问候，整组收窄」）：输入框上方 Mesa 光标标志 + 时段问候（2026-10-18 用户：方块图标「像摆了个 App 图标」——改用去底板的字标
  `MesaMark`：M 取文字色、光标品牌琥珀、坐在问候基线上，高 0.85em，出现时光标有界闪三下；**文字行里出现品牌标志一律用
  字标，不放带圆角底板的应用图标**）（`chatGreeting`），**只是问候**——不重复「问一个问题…」、不写 Agent 身份；问候、输入框（`ChatComposer narrow`）、
  下方一组同宽 `max-w-[45rem]` 居中，开聊后输入框回到 `max-w-4xl`。五轮（用户：「将在 ~ 开始」应是选项目；输入框下面的噪声不要）：
  输入框底栏「将在 … 开始」改为**目录芯片**（`cwdChipLabel`：项目名 / 随手聊 / 主目录 / 文件夹名 + ▾），点开终端空态卡同一张目录菜单
  （`openDirMenu`，菜单尾部「选择文件夹…」「新建项目…」→ 项目页**新建弹窗**：`newProjectOpenReq` 与 `addProjectOpenReq` 分开——前者起名 + 位置（`default_project_parent`：上次新建用的上级文件夹优先、本机 localStorage `ccode.newProjectParent` 记，不在了回落系统「文档」；所选位置在 iCloud「桌面与文稿」/ `~/Library/CloudStorage` 网盘 / Windows OneDrive 里时 `cloud_sync_provider` 认出，弹窗下方提醒一句、不拦；示例课题仍固定「文档」，见 `new-project-parent.ts`）+ 请谁来做（2026-12-04 起顶上 `ProjectTeamPicker`：`SegTabs variant="boxed" fill` 铺满一行四格 + 一句说明，研究流程团多一行「流程」；参考稿「简约风格」，不写大段说明）、提交时 `fs_create_dir` 建文件夹再走同一套注册，不弹系统选目录窗；后者才是选已有文件夹。侧栏「＋」同步拆成「新建项目… / 添加已有文件夹…」。从标签发起的新建带 `returnTabId`：注册完成即 `tabCwdReq` 回到该标签并把目录换成新项目，跳过建后模板弹窗（科研项目之后在项目页选模板），用户：「新建完成之后要回到原来的聊天框」），开聊后不显示；下方**只留一排起手提示**（按目录类型，点击经
  seedInsert 填输入框、不替发送），「N 段对话 · 接着上一段」拿掉——找旧对话归工作台 / 对话页；恢复占位标签额外一行「上次的对话还没
  接回 · 接着聊 · 看离开时的画面」（这是本标签自己的状态，不是导航）。不铺点阵、不写身份。纯逻辑与提示词表在
  `src/chat-empty-start.ts`（tests/chat-empty-start.test.ts），改提示词只动那张表。
  **六轮（2026-10-23 运行页审查，用户拍板，有意放开三轮「不放项目跳转」的一小块）**：通用目录（随手聊 / 主目录 / 未登记）下，
  起手提示那一排**最前面**放至多 `PROJECT_STARTER_LIMIT`=2 个「接着做 〈项目名〉」芯片（`recentProjectStarters`：最近有非内部对话的
  已登记项目，不含当前目录，没对话的按上次打开时间兜底），通用提示相应少放，**一排总数不变**（末尾「请几家研讨」也占一个名额，「接着做」项目名封顶 12rem，45rem 宽内一排放下，2026-11-16 用户嫌折两行）；点了只走输入框项目芯片同一条换目录
  路径（`onPickDir({kind:"project"})`），不跳页、不发送，开聊后不给。项目目录下不出——那里的起手提示本来就按项目类型给。
  **七轮（2026-10-23 同日，侧栏挂对话第一期，用户拍板）**：10-18 起放在这里的「最近的随手聊」列表（当日一度改成跟着文件夹走的
  「最近的对话」）**整块撤掉**——对话挂进侧栏项目树（下条「侧栏挂对话」），空态回到三轮的口径：只回答「这一段怎么开始」。
  恢复占位 / 只看没接的标签读出了记录就不是空态（记录摆着、输入框在底）；读不出才留「这段对话还没接回 · 接着聊 · 看离开时的画面」一行。
  仍不放最近对话列表、不放雷达等跨页信息。**聊天变体状态栏开聊前内容 `invisible`**（只剩目录胶囊，与输入框项目芯片重复且压在窗口
  底边），32px 高度照留，开聊时终端几何不跳。
  **终端未启动空态（v3.91 / v3.213）**：画布中央一张静态引导卡，只回答「在这个目录运行」——
  目录短名（「将在 … 启动/恢复」，点击选文件夹）+ 启动/恢复 + 「打开普通 Shell 终端」。
  **身份（agent / 配置 / 模型）只活在启动栏，卡上不得再写一遍**。xterm 保持挂载在底层，
  浮层壳 pointer-events-none；运行/shell/脚本标签不显示。
- **终端卡（2026-09-13）**：终端画布区（`rounded-t-xl`）与底部状态栏（`rounded-b-xl mx-2 mb-2`）同涂
  xterm 主题底色（`statusBarColors.background` 经 `termBg` prop 传入 View），上下拼成一张无缝圆角卡——
  xterm 宿主的 `px-3 py-2.5` 内衬隐入同色不再露灰边，状态栏原 `borderTop` 分隔线随之删除（同色即分区）。
  View 根与标签条统一 8px 侧距。终端底色只认 `buildXtermTheme` 一处出处，不得在容器上另写色值。
  **终端变体状态栏的彩色（2026-11-12）**：彩色只给状态点、增删数和提交主按钮；模型、思考、目录同一套灰调胶囊（`${fg}0f` 底），
  思考档是「思考 档名 ▾」胶囊 + 档位菜单（行尾勾），不做内嵌滑块；按钮不用渐变、不加发光。
  **状态栏开关与占位（2026-09-19 统一）**：设置页「底部状态栏」单一开关、终端/聊天两层
  同进退（旧 status_bar_in_chat=false 自动迁移为关）；两层一致故切层不改终端行列数，
  曾经的 invisible 条件占位机制退役；关闭后重新 fit 的终端约多两行，干净标签不再留空条。
  聊天输入框容器底距统一 `pb-2`。
  **状态栏 chat 变体（2026-09-13）**：聊天层（非 peek）底色涂 `var(--color-canvas)` 与画布同源——
  不再沿用与 xterm 同底的终端语言，两套接近但不相同的深色相接是色差缝不是分区；内容经 px-4 +
  `max-w-4xl` 内层与输入卡同一中轴（与 ChatComposer 同构），模型胶囊统一为目录胶囊的灰调
  （蓝色强调只留状态点），浮层底换 `var(--color-raised)`；32px 几何与占位机制不变，终端层不动。
  **聊天头部整条取消（2026-09-13）**：两行头部（标题+状态 / agent·模型·目录+动作）与标签条、
  底部状态栏（chat 变体）完全重复，删除；停止与发送钮同体——正在生成时发送钮变「进行中」符号钮
  （方块图标 + 持续脉冲，点击往终端写 **Esc** 暂停当前生成；非 Ctrl+C 硬中断，会话保留，打字中的
  消息仍走 Enter 发送）；刚发出未落助手正文的 pendingReply 窗口同钮（输入框已清，无发送对象）。
  **Grok Build 不渲染停止钮**（2026-09-14）：它非 prompt 态收到 Esc 走整进程退出确认链，
  「停轮保会话」不成立——按 `agent-caps.ts` 的 `escInterruptSafe` 白名单过滤，审批横条的
  「Esc 取消」同口径隐藏。停止钮点击后焦点回输入框。只读分叉/允许修改（只有分叉出来的那段写「只读分叉」，先出方案接回的只写「只读」，2026-11-20）与
  「等待会话文件 / 识别会话 / 可恢复」注记迁输入框
  左下 micro 行（linked 稳态不显注记——运行态由状态栏状态点覆盖），「＋」只插入技能/MCP，
  分叉和回放在启动行 ⋯（同日三次收口），注意力确认横条不变。
  模型/思考档切换只在底部状态栏（头部那份已删）。
  **磨砂口径（v3.92；2026-09-13 收紧）**：卡片可见时启动栏**不再渲染「运行」钮**（原为降级线框，
  但仍是同视野双主按钮，用户反馈页面不简洁后直接去掉；卡片主按钮是唯一主动作，⌘↵ 不变。
  shell 面板态没有欢迎卡，保留启动钮）。未启动欢迎态也**不渲染技能/MCP 胶囊**——一键注入的落点
  （首条指令）此时默认折叠、MCP 提及没有输入框可进，常驻两粒胶囊只添噪音（2026-09-13）；
  启动后的收缩栏保留，v3.213 口径不变。卡片主按钮
  `h-9 min-w-40` 内置 `⌘↵` kbd（真实快捷键：⌘/Ctrl+Enter 启动，打字中不抢；**终端聚焦时按键被 xterm
  吞掉、到不了 window 监听，必须在 attachCustomKeyEventHandler 里加同款分支**，与 ⌘F 同一处理模式；
  window 监听须门控 `visible && primaryFocus`，否则多标签的保持挂载实例会重复触发）；
  Shell 次入口 = `>_` 前缀 + bg-inset 胶囊 + hover 背景块；卡片边线用 `color-mix(l1 12%)`（field 档在浅色主题偏蓝显脏，
  hairline 档又糊进 7% 点阵，取两者之间；快捷键「（⌘ + Enter）」括号小字（text-micro + opacity-80）内嵌主按钮、
  随按钮文字整体居中——勿加胶囊底色块（18% 混合底在纯色按钮上是一块显眼补丁，用户否为「色差」），勿绝对定位钉右缘。
  **v3.213 氛围层**（覆盖 v3.92 玻璃拟态）：卡片走 `.ccode-well` + 极浅勾边，**不加** `shadow-lg` /
  `backdrop-blur`（浅色空画布上玻璃无物可透，大投影像登录卡）。画布空态垫**点阵网格**（1px 点 + 18px 格距，
  `color-mix(l1 7%)`——径向光晕方案被用户否为「花哨」；启动按钮霓虹外发光也被否为「糊」，不加发光）；全部经 `color-mix` 走令牌、不写死色值，
  深浅主题与换主题色自动跟随。空态用 DECTCEM 转义（`\x1b[?25l`）隐藏 xterm 静态块光标，
  启动后进程输出自行恢复。**未启动底栏只留状态点 + 目录胶囊**（agent/配置/模型芯片、git 等进程起来再出现——
  未启动的模型芯片看起来能点其实不能）。**启动栏 Agent/配置/模型三段收进同一条分段工具条**（field 描边 + inset 底容器，
  段间用容器 gap + 内边距留**真空隙**、各自成胶囊（divide 分隔线方案被用户否为「粘在一起」）；
  模型段加宽到 max 18rem，避免长模型 id 截成 `…-0;`；容器按内容取宽不摊满，右侧空间留给技能/MCP 胶囊与启动按钮）。
  收起时按钮只显示当前值（Grok Build、配置名、模型 id）和箭头，角色词放在展开清单顶上。不要把「Agent」写进按钮，窄宽会截成「Agent G」。Agent 与配置不用系统下拉：macOS 会把当前项钉在按钮上，名单末项把整单顶到标题栏上方。改为应用内菜单，一律从按钮下沿向下展开，当前项在清单里打勾；下方空间不够时只缩短高度，不翻上去。按下即展开（焦点在终端里时 click 会被失焦吃掉）。模型仍可输入，清单同样向下。
- **统计内部活动只认后端 provenance**：Mesa 无头 AI 启动前登记精确 agent+项目路径，usage 事件与项目/模型 DTO 显式携带
  `source/internal`；禁止再按 `/tmp`、`ccode-ai-*` 名称、空模型或 `<synthetic>` 猜测。统计页默认归并 `internal=true`，并提供
  “显示内部活动”开关；开关只改变展示分组，不得改写原始用量索引。
- **会话整理与长回放口径统一**：对话页默认从普通项目树排除 `internal=true`，以及 Mesa 自建的 `ccode-ai-<uuid>` 临时 cwd（无头调用用完即删，登记过期后会话文件还在），归并为单一“Mesa 内部 AI”入口；“显示已归档”
  必须同时作用于全部/agent/项目/内部入口计数。标题先折叠空白并拒绝通用占位值，再回落首条真实用户消息，最终使用“未命名
  对话 · 短 ID”。**纯问候语（“你好”/“hi”/“hello”/“在吗”等整条消息只是打招呼）同样拒识**（v3.93 用户拍板：
  列表里一排“你好”没法区分）——各解析器“title 为空才取”的守卫顺势跳到下一条实质 user 消息；只精确匹配整条
  （折叠大小写、去尾标点），“你好，帮我看看 ××”这类问候+正事同条不误伤；全是问候的会话落 None 走兜底（不做
  agent 首句回答兜底，十家解析器格式太散、全问候会话本身也没内容）。长会话首次只读有界尾窗，向前分页保持滚动位置；
  终端不得用全量回放接口做轮询。
- **usage 长会话必须流式解析并按本机日期聚合**：普通 JSONL 与 Codex zstd 会话逐行消费，禁止因整个文件超过固定大小而跳过；
  “今日/近 7 天/近 30 天”及事件日桶都使用系统本地时区。改变解析或日桶语义时必须升级 usage schema 并自动重建旧索引。
- **最近项目采用 stale-while-revalidate**：后端按仓库聚合各 Agent 会话的最大 updated_at、canonical 去重并降序返回；前端启动
  即预取、本地缓存上次成功结果，首次无缓存时用固定骨架占位。终端最多展示 4 个且排除当前项目，缓存路径在进入前仍必须重新验证。
- **管理列表只展示状态与主路径**：配置、工作区、技能和对话列表的行内只保留识别信息、状态与一到两个高频动作；导入/导出、
  删除、诊断、恢复等低频项进入「⋯」。工作区的 PR 与归档必须在统一全宽评审内确认和执行；唯一例外是正在进行的 merge 冲突，
  必须在工作区行保留直接的「解决冲突」入口，且仍进入同一评审覆盖层。
- **列表行内操作分两级显隐**：每行最多一个常驻主按钮（编辑 / 应用开关 / 评审 / 组头「新版」），其余低频按钮（行内 ⋯、⧉ 复制
  等）统一 hover 才现——行挂 `group`，按钮 `opacity-0 group-hover:opacity-100 focus-visible:opacity-100`；状态聚合成 ●N 计数
  （明细进悬浮 title），无状态不渲染状态点；次级信息 micro 灰字、时间相对主显（`rel-time`，悬浮 `absTime`）；分组层级靠
  hairline + 左侧缩进线（`border-l border-white/5`），不再套卡片外框。工作区/终端/技能/设置四页同一手法；
  **配置页 v3.93 起例外走卡片外框**（用户要求明确物理分界，见上条「配置页结构」）；
  **统计页 KPI 概览 v3.94 起同样卡片化**（统一内容卡底色 + l1 12% 极浅勾边，标签 text-xs font-medium + l4 淡色，
  费用卡高亮最终定为**边框略粗一档**（内联 1px + l1 25% 勾边，介于全站 0.5px 与 2px 之间；
  走内联 style 不带 border 类以免被全站 0.5px 覆写压回）——
  cta-pill 蓝底、warn 琥珀底两版均被用户否为难看；数字一律 tabular-nums；用户拍板取代原「不堆卡片边框」的纯文本平铺）。
  **行内多操作钮的容器统一裸图标钮**（v3.93 曾按页面密度分档：技能页网格行套「raised 底 + hairline 边 + 投影」胶囊栏、
  MCP 页素列表行裸钮；2026-08-24 用户否决技能页胶囊栏，全站统一为裸图标钮 hover 淡入——实体胶囊栏压在列表行上层级脱节）。
- **逐条决定的长列表不用实心强调钮（2026-10-22，「核对待确认篇目」）**：每行一颗 `bg-cta` 会把强调色铺满整列、盖过标题；
  行内的对等决定（纳入 / 排除）同用 `border-field` 描边钮。批量钮「纳入所选」只在勾了篇目时转 `bg-cta`，「全部纳入」不做主按钮
  （这一步要人逐篇拍板）。行内的 DOI、「下载期刊指标表」等次级链接走 `text-l3` 虚线下划线，不染 `cta-pill-text`；
  有 PDF 的标题保持 `text-l1`（「· 有 PDF」记号已说明可点）。强调色留给步进器当前步、选中态、勾选框与当下唯一可做的主动作。
  **逐篇拍板的行原地留着**：点「纳入 / 排除」后该行不从待确认里抽走（抽走下面每篇上窜一行，连点会点错篇），改显
  「✓ 已纳入 / 已排除」+「改为排除 / 改为纳入」、整行降透明度，行高不变（显示用拍板前的理由，避免理由加前缀后折行）；
  重新展开或做批量操作时才归位。计数照真实状态算。
  **工具跟分段头走、不单占一行**：指标表状态 + 排序放在第一个出现的分段头（待确认 → 已纳入）右侧，都没有才单独一行靠右；
  付费墙「待获取」的学校登录（登录学校账号 / 已登录 / 登录好了）放在清单折叠标题右侧。单占一行时左边整块空着（2026-10-22 截图）。
- **评审页压缩（2026-10-22）**：统计行单行不折（分支→主分支合成一段截断、全名进悬停；「多出 N 个保存点」不写——领先的就是要审的东西，
  只在主分支另有新保存点时写）；提交说明框可收缩，◈ 带字「AI 写」；退回意见框默认收成一行「写意见退回修改…」，有字时自展开；
  非 Git 产物说明句进 ⓘ、哈希进悬停只显大小；整份新增文件单栏、不铺绿底（`DiffTable plainAdds`）。
  2026-10-24 再压：「写意见退回修改…」并进基础检查那一行（提示句进悬停），报告免责句进「基础检查 ⓘ」悬停；
  非 Git 产物默认收成一行「附带文件 · 带回 N / M 项（流程要用 K 项）」，展开才列、流程要用排前，右侧「只带流程要用的」一键勾掉其余（AI 过程文件）。
- **开工卡一切进标签列（2026-10-22）**：读入 / 产出 / 执行（思考档并在这一行，它是绑定的一部分）/ 技能 / 权限 / 带上 / 任务书同一列 `KickoffRow` 对齐，
  不再有整宽块打断对齐（「带上」原是整宽 well + 等宽路径折两行）。技能预检分三档：已启用或「开始时启用 N 项」一行小字、不拦开工的提醒一行小字、
  要先处理的才成块（「开工前要处理」+ 打开技能页 / 重新检测）——一条非阻断提醒不得把整块检查摊开。
  读入芯片：单个文件只写文件名，计数只给目录、通配与 included.md 条目（「included.json · 1 篇」读成一篇文献）。
- **工作区项目详情按对象职责分层**：流水线步进器只表达状态与推进（大圆点击 = 开始/恢复/跳终端，见「流水线大圆步进器」条）；终端与
  普通评审统一由下方工作区任务行执行，产物核验在任务行行内手风琴与步进器圆后小方块两处同一面板，目录定位进入步骤「⋯」。编辑流水线、模板替换等项目级操作统一进入项目头
  「⋯」。已保存进项目且没有新提交的任务行只显示左侧「已保存进项目」状态，
  不再重复显示「评审」；新提交后评审入口恢复。
- **流程进度与步骤固定对齐**：流水线使用等分列（minmax(9rem,1fr)），每个步骤一个大圆一一对应；窄窗口整体横向滚动，禁止
  自由换行；进度不再画独立进度线段，由大圆状态色直接表达。
- **终端布局必须有明确高度与滚动边界**：App 容器、页面主区、终端三带均维持 `h-full/min-h-0`，外层裁切溢出；只有文件树、
  对话、diff 等内容区各自滚动。禁止把页面级滚动或无约束 flex 子项带回终端（防窗口缩放/长内容后底部黑屏空白）。
- **终端工作台信息架构**（2026-10-24 起两块）：中间只负责对话 / Agent 终端，右侧成果工作台固定为
  「文件 / 改动」两个窗格（一次一个；文件窗格含树与预览；对话在主工作区聊天层）。默认只显示中间画布；右栏按需滑出。终端启动栏不再放重复的「对话」入口；
  任务审阅仍从改动进入既有全宽覆盖层。右侧可拖拽记忆宽度，不得杀终端或改变 PTY/会话挂载语义。
- **顶栏注意力单入口**：有待办时只出一粒圆点 + 数字，点开按类别列出；文献雷达不进全局 chrome（落项目页）。
- **用量页 KPI**：只强调「总 tokens」与「费用」两张主卡，缓存读写降为卡下微字，不再六张等权卡并列。
- **活跃度热力图（2026-10-12/13 十二轮定稿，2026-10-13 格子改固定边长，2026-10-16 收成单模、色阶重做；2026-10-29 用量页一律卡片：
  卡头「活跃度」+ Agent 筛选改 boxed 分段写法，wide 外壳照旧，色阶与统计口径不变）**：**色阶=cta
  单极梯子（2026-10-16 重做，替换两段式）**——色相经 var(--color-cta) 链透传（同色系；oklch 相对色语法在
  Lightning/WKWebView 链上不跟主题已否决），**全部只向无彩极点（黑/白）做 oklab 混合**：色相恒定、彩度按比例单调，
  不把近中性画布混进色阶（旧「压黑再落回画布」两段式在暖画布上拉色相、塌彩度，七主题里六主题发闷，仅沉浸黑粉色幸存）。
  深色梯子 = cta→黑 50/68/86 + 顶档纯 cta——**凸彩度曲线**（底档收敛成石板色、中档起发力、顶档发亮，参考图口径）；
  **空槽 --heat-0 若隐若现**（inset×canvas 70:30，只比卡底微亮，日历形状在而极安静，活跃格全成焦点）；偏色主题
  覆写——terracotta 画布亮、cta 中亮 → 比例上调 66/78/89，neutral 深蓝 cta 压不满暗底 → **锚点先向白抬 82%**
  （亮 azure）再走同语法；高饱和深色主题 **dracula（洋红）与 shadcn（朱红）**（2026-12-06 收彩）→ 锚点先与无彩中性灰 `#9a9a9a` 按 58% 混合把彩度收到 ~0.105–0.112（色相零漂移），消除大面积铺格刺眼荧光/报错感后再走同语法。浅色梯子（2026-12-06 调轻，撤除旧版 3/4 档 14%/42% 压黑导致的近黑墨块感）= 白→cta 单极梯子（越深越浓）：22% → 44% → 68% → 90%（向白混），各浅色主题顶档落在 4.6–5.4:1 清透克制且全档彩度单调递增；仅明黄系 `ayu-light` 单独压锚 `80% black` 再走 24%/48%/74%/100% 向白混守住非文本 3:1，**空槽仍用 inset**（浅色空格该是可见浅灰，GitHub
  浅色口径）；**黄色系两侧天然成立**（暗侧金烬→纯金，浅侧香槟金→纯金→古铜）。**自定义主题不走 CSS 梯子（2026-10-31）**：强调色任意，「向黑混」对浅淡强调色（粉蓝 #82aee7 一类，C≈0.09）
  底两档塌成灰石板、对暗强调色顶档压不亮——改由 `custom-theme.ts heatRamp` 在 OKLCH 里直接算四档写成
  `--color-heat-1..4`（格子 `var(--color-heat-N, var(--heat-N))`，内置主题落回 CSS 梯子不变）。**深色观感 = 柔和、
  低档不发灰**（2026-10-31 用户三选一拍板；否决「饱和亮蓝」——彩度 ≥0.12、底档贴画布那版，暗强调色出来是深海军蓝 + 电光蓝，
  与同强调色的内置「极简灰蓝」判若两人）：色相恒定；顶档亮度夹 0.74–0.86，底档从卡片底（strip）L+0.14 起、四档等距；
  彩度收在 0.08–0.11 按 0.7/0.8/0.9/1 递增。浅色同一「柔和」口径反向：从「画布 L−0.09」到顶档 ≤0.56（中等深的
  强调色顶档就是它本身；旧版压到 0.5 + 彩度 ≥0.12，青绿强调色顶档成墨绿、底档成亮薄荷，同日否），彩度同样 0.08–0.11 按
  0.6/0.75/0.9/1。出 sRGB 只收彩度、不动亮度，再自上而下压单调；强调色近灰（C<0.03）不补彩度。档差断言（方向单调/步进/彩度单调/
  色相恒定/底档不贴死/顶档 3:1）钉 tests/theme-contrast.test.ts。旧 srgb 直混（灰彩墙）、向画布混色均否决。**格子固定边长**：
  `--heat-cell` 一处决定宽和高，取 9–17px 里当前宽度放得下的最大值（上限 2026-11-05 由 28 收到 17，见下），**按设备像素取整**（2026-10-31：整数倍屏 1/dpr 一档——2x 屏 0.5px，每格每道间距仍落整设备像素、列宽一致，窗口拉伸每档只跳约 28px 而非 57px；非整数缩放 125%/150% 下 3px 间距本就落不到整设备像素，仍按整 CSS px；拖到另一块屏像素比变了要重算。新尺寸必须与卡片**同帧到位**：观察器回调里 flushSync、首算放布局副作用，普通调度晚一帧会在缩窗时闪横向滚动条）（**下限 11→9，2026-10-31 用户拍板**：去年同月 1 日到今天最多 57 周，
  11px 要约 820px，分屏/窄窗即出横向滚动条；缩小时形状不变——仍是正方形、圆角 18%、间距 3px；放不下 9 才滚动，星期列 sticky 钉左；
  表宽公式 22px = 星期列 16 + 周数+2 道间距，旧 20 漏 2px 曾让刚好吃满时多出滚动条）（组件按网格可用宽度写入，
  所有格子同一边长）；~~28px 是上限（16→20→28 两轮上调，格子吃满卡宽）~~ **17px 是上限（2026-11-05 用户「方格子是不是太大了」，同日先 14、再 16，用户要看 17 后定：1440 页实际 ~22px，成片方砖太重；GitHub 贡献图约 10–11px）**。宽卡先给右侧统计栏留 232px，格子在剩下的宽度里取最大（`heatLayout`），仍 ≥12px 才并排：四个数 2×2 大字（`text-lg`），**网格贴卡片左缘，四个数在网格右边剩下那一块里居中**（用户定；同日先后试过整体居中——「左右留白有点大」、统计贴右缘——「格子和数字之间的空有点大」、统计紧跟网格——右端空得比左边大，都否掉）。两列宽写在 `.ccode-heat-side`，不用 `grid-cols-2`（这些规则在 components 层，工具类会盖掉）；不够宽不并排，格子按整卡取、统计照旧写在网格下面一行。间距 3px（整数，2.5px 在非整数缩放下会把相邻列分出 1px 宽窄差）、圆角 18%、
  不逐格描边（仅状态画环）。表格宽度按周列数算死（`--heat-weeks`），不再 `width:100%` 把列分出宽窄、
  也不再让行高把格子拉成长方形。放不下 9px 时出横向滚动，不把格子再缩小。
  无界拉伸与早轮封顶在第二/三轮被否，第十~十二轮的「下限+封顶有界流式」在 2026-10-13 因窗口拉伸出
  长方形、列宽不齐而收回（封顶值历经 16→20→28，「封顶存在」本身从未动摇）。**单模布局（2026-10-16 用户拍板，三档整档撤销）**：卡头一行 =
  标题「活跃度」+「全部/各家」胶囊（窄窗自然换行）+ 窗口范围（去年同月–今年同月，行尾右贴）；主区不再有
  左栏胶囊、头部三列栅格与右挂统计——网格吃满卡内宽度；统计一行（活跃/连续/最长/峰值）与「少 → 多」色阶常驻
  网格下方（色阶原只活在超宽右挂里，随右挂撤销移下来）。
  **时间窗（2026-10-15 用户改口）**：不再按自然年 1 月–12 月，也不翻年。从去年同一个月的 1 日铺到今天，最右一列停在今天；今天是 10 月时即去年 10 月到今年 10 月。
  **主区恒收成内容宽**（不把剩余宽度摊给格子；2026-10-31 起不只 28px 封顶后——分档跳动时余量左右均分、两侧各挪半档，原 `.ccode-heat-hug` 类撤销）并**整体在卡内居中**；卡片本身保持列宽、与页内其他卡对齐——余量左右均分（2026-10-13 下午修订：页面限宽居中后卡片收窄会比兄弟卡「少一截」，原「空白留在卡外」口径作废；同日晚间再修：只留右缘左右不均，改主区居中。注意与否决谱系「单卡居中留白」不同——那是卡片在页面上居中，仍否）。观察器只盯页面满宽哨兵，禁止观察收成内容宽的主区（会和自身宽度互相改、窗口一拉就抖）。
  月份标签在网格下方（tfoot）；星期槽一/三/五/日。否决谱系：srgb 直混色阶、无界流式拉伸、20px 地砖、
  无 16px 封顶（最大化长成地砖，2026-10-13 当场否）、观察 hug/`max-content` 主区（与 ResizeObserver 互改宽度抖动）、
  逐格描边、右侧统计栏（space-between 拉伸）、左侧胶囊栏 / 头部三列栅格 / 右挂统计（≥220 阈值三档布局，
  2026-10-16 单模收口整档撤销——宽屏下左栏左侧出现大片留白被用户点名）、单卡居中留白、整页 1080 阅读列（第八/九轮试行后随宽模式落地反转回
  fluid；2026-10-13 用户收回否决——五资源页以 `wide` 1440 居中落地，限宽居中解禁、1080 阅读列本身仍否）、头部左组统计、网格上方统计、统计栏后缀 .M 数字、胶囊降档 micro 尺寸（十三轮回滚）——均勿回潮。断言钉 tests/theme-contrast.test.ts。
  **口径拍板（2026-10-12，2026-10-26 从 AGENTS.md 迁入，全文见 architecture §10 当日条目）**：着色量纲=四类合计（与 KPI 卡输入+输出口径不同，tooltip 披露）；streak 降权展示+今天宽限；载体 DOM 真表格（手绘不引库）；**口径铁律**——着色/活跃/streak 恒只算非 internal（official 计入），「显示内部活动」开关只加 tooltip 注记不改色不改统计；四分位分档禁线性归一；rebuild 并发锁（`rebuild_locked` 四调用点）修存量双计；点格下钻（`usage_day_detail` → 直跳会话视图 + `sessionScopeReq kind:day` 深链）与按 agent 筛选（`usage_activity_agents` 矩阵+胶囊，口径随胶囊重算）。
- **设置页分区（2026-09-11 定稿，2026-10-17 用户要求「全面优化」后重排）**：左侧常驻分类 + 右侧单分区内容的骨架不变——
  分类分常用 / 管理两组，只用留白分组；选中 `bg-seg-sel`，导航项不描边、不做胶囊，每项带一个 Lucide 图标（未选 `text-l4`、
  选中 `text-nav-accent`，同侧栏）。设置主区宽度达到 48rem 时分类栏固定 11rem、随内容滚动保持可见；不足时导航在内容上方
  自然换行。内容行按自身容器是否达到 40rem 切换两列或上下布局。分区标题是静态标题，标题下一行说明取自 `SETTING_NAV.description`
  （分区「管什么」只写这一处）。**分区清单（十一项）**：常用＝外观（主题/透明度/应用图标/底部状态栏）、终端（渲染/字号/字体/
  调色板/滚动缓冲/Windows 告知底色/外部终端/自定义运行时）、通用（id 仍为 `startup`：启动时进入/默认导航形态/系统通知/
  顶部灵动岛小节）、快捷键；管理＝AI 与 Agent（id 仍为 `integration`：「内置 AI 功能」小节＝AI 专用配置/按功能卡/会话自动命名，
  「对 Agent 的标记」小节＝精确注意力标记卡；想法期只读保护 2026-10-26 收掉）、网络（代理/NO_PROXY/brew 镜像/文献全文小节）、用量（id 仍为
  `stats`；2026-10-17 由「统计」改名，与侧栏页名一致）、更新、诊断、数据与存储、关于。**分区 id 不改**：
  收件箱 / 命令面板 / StepFlow 的深链（diag/update/network/storage）与 localStorage 记忆都按 id 走；改名只改 label。
  `settings-search.ts` 索引与 `SETTING_NAV` 由测试钉住同步，挪行时别名跟着挪。
  **分区内三种结构，各管一件事**：平铺 `Row`（左标签 + 右控件，单项设置）；`SubHeading`（小节标题 + 可选一句说明，只用留白
  和字重分组，不画线不铺底）；`Card` + `CardRow`（成组编辑器：卡头＝标题 + 一句说明 + 右侧动作，卡内行＝名在左控件靠右，宽屏
  双列）。管一整组的总开关 / 保存钮放进卡头 action，不单独悬在卡外一行（快捷键「页面切换」、定价「保存」）。小节里的行标签
  不重复小节名（「顶部灵动岛」下写「自动收起」，不写「顶部岛自动收起」）。`Row.labelTitle` 渲染为标签旁可聚焦的 ⓘ
  （原先只挂 title、没有任何可见提示）。结果横幅在内容列顶部吸顶（`sticky top-14`），可手动关闭；成功提示由一个 effect
  按字数自动收（5–15 秒，带「打开」的 10 秒），错误不自动消失——**禁止各处自己 setTimeout 清横幅**（后一条会被前一条的计时器
  提前抹掉）。主题色卡七列、深浅成列对齐：每张是该主题的小窗（左栏竖条 + 画布 + 强调点），名称写在画布上用该主题自己的
  标题色；选中用 ring，最多七列，每列不窄于 4.5rem，窄时折行（三组不各带横向滚动条）。「关于」顶部是身份卡（图标 + 名称 + 版本构建 + 版权），
  不再拆成「版本」「版权」两行。诊断/存储仅在对应分区可见时读取，更新提示与收件箱直达保留。
- **设置页借鉴 Claude 设置页（2026-10-29，取代下面 10-18「分组卡」的②③④）**：`PageFrame wide` + `PageHeader`「设置」照旧；左分区栏 `PaneNav inline`
  （吸顶、可拖宽 168–320px，`ccode.settings.navWidth`；细边搜索 `PaneSearch`、组名 `<p>` 小灰字、项 h-9 text-sm、选中 `bg-rail-sel` + 图标强调色）+ 右内容
  随页面滚动（`#settings-content` 仍是切分区时 scrollIntoView 的锚，只在内容顶已滚到吸顶页头底下时才拉回）；内容区窄于 48rem（`PaneSplit` 容器查询）时
  分区栏整宽放到内容上方、分组与分区横排折行。分区名不画可见标题（`h2.sr-only`，同日二改：页头 + 左栏选中项已说清，Claude 设置页也没有这一层），
  只留 `text-sm l3` 一行说明；「更新」分区标题旁的「可更新」胶囊随之去掉（左栏与分区内卡片都已写）；
  `SubHeading` / `Card` 头 `text-base font-semibold` + `text-xs l3`；**`RowGroup` 与 `Card` 不再套 `ccode-well` 卡**：上下细线 + 行间 `divide-hairline`，
  Row 去左右内边距，标题 `text-base` 常规字重、说明 `text-sm l3`；`CardRow` 每行底线；按钮统一 `paneOutlineButtonClass`（细边），下拉 / 输入
  `fieldFixed` 改透明底 32px；分段控件 `SegTabs variant="boxed"`；主题区不套卡（标题 + 跟随开关 + 色卡网格）；「关于」身份块为 chat-bubble 色底。
  `tests/content-surfaces.test.ts` SettingsPage 最低卡数 6→2。
- **设置页分组卡（2026-10-18，用户给 Codex 设置页截图「做成这种风格，不需要完全一样」；②③④已被上一条取代）**：骨架（左分类 + 右分区）不变，右侧改成
  「大标题 + 一行灰说明 + 成组圆角卡」。①分区标题 `text-[1.625rem] font-semibold`，说明 `text-sm text-l3`；小节 `SubHeading` 升为
  `text-base font-semibold` + `text-micro text-l3` 说明。②**相邻的 `<Row>` 由 `Section` 自动收成一张 `RowGroup`**（`groupRows`，只认 Section 的
  直接子元素；包在 Fragment/div 里的 Row 不会合并，别这么写）：外框 `ccode-well ccode-card`（well 底 + 14px 圆角 + 1px `hairline` 边，`App.css`；tests/content-surfaces 按 `ccode-well` 计卡，别单用 ccode-card），
  行间 `divide-y divide-hairline`——这取代了旧「行级不铺底色块」：改成**整组一块底**，浅色主题下是一整张卡而不是一块块补丁，旧反馈点（行级白补丁）
  不复现；行 = 左标题（13px medium `l1`）+ 说明（micro `l3`）、控件靠右（`justify-end`，窄了折到标题下），`px-4 py-3.5`。③`Card`（成组编辑器）同用
  `ccode-well ccode-card p-4`，卡头标题 `l1`；`CardRow` 圆角 `lg`。④控件胶囊化：按钮统一 `settingsPillClass`（PageFrame：32px 高、`rounded-lg`、
  `bg-raised` + hairline 边，行内操作与卡头动作不再分 ghost/描边两种）；下拉/输入 `fieldFixed` 36px 高 `rounded-lg` `bg-strip`；主 CTA 同圆角。
  ⑤「数据与存储 → 本机占用」顶部加**占用条形图**（`storageSegments`：按大小取前 5 项，余下并「其他」，色取主题令牌 cta/ok/link/warn/err，图例=圆点+短名+大小，
  `role="img"` 带文字替代）。**同日全站外溢（用户拍板：全站一致，但「锦上添花」不动原有布局观感）**：①**控件圆角全站 6px→8px**（`PageFrame` 的 primary/danger/secondary/row/quiet/ghost/inline/compactPrimary 按钮与 field/compactField/searchField/图标钮由 `rounded-md` 改 `rounded-lg`）——只动半径，高度/内边距/底色/描边一律不变，所以任何页面布局不位移；设置页的「胶囊」（`settingsPillClass`：32px、抬底）是设置页自己的行内手感，不外溢；②**页标题**：~~`PageHeader`（工作台/连接/技能/MCP/用量/设置）全站 `text-2xl`~~（2026-10-29 改为 `text-lg` 粗体，与工作台「项目」节标题、对话管理栏头同一档，见 codex-style-ui §3.4），项目详情页名 `ProjectIdentityHeader` `text-xl`（页头高度不变）；设置页分区标题 `text-xl`，层级 页标题 > 分区标题 > 小节标题；对话页左栏的「对话」是面板标题（挤在 min-h-7 的列头里），不是页标题，不动；③**页级内容卡**：设置页与用量/MCP/技能/连接换 `ccode-well ccode-card`（14px + 发丝边；连接页分组卡 `rounded-xl` 并保留 `border-field ccode-well` 字面量供 content-surfaces 断言），内边距沿用各自原值；工作台/运行/对话/会话的卡片暂保持原样，要同步时走同一手法（只换外框、不动内边距）。弹窗里的小内嵌块（`rounded-sm ccode-well`）不动。借鉴的是层级与手感，不是配色——强调色仍随 Mesa 主题。验收口径：深/浅各至少一套主题 + 窄窗（~760px）截图。
- **设置页细节口径（2026-10-17 逐分区细化，用户「全部都做」）**：分区标题 `text-base font-semibold`，高卡头/行标签一档。
  下拉只留三档宽 `selectSm/Md/Lg`（w-40/64/80 + `max-w-full`），禁宽度跟最长选项走（AI 专用配置曾顶出卡片）。右侧控件
  高于一行（按钮 + 折叠、候选列表、图标块、色条带名）时 `Row align="start"`，左标签不得掉到控件中段。卡内行的条件动作
  （快捷键「恢复」「禁用」）固定占位、不适用时 `invisible`，「禁用」这类低频动作悬停才现。低频成组编辑器默认收起表单
  （自定义运行时：卡头「＋ 添加」才展开）。主题区＝内置十四套 → 「我的配色」同一网格（另存色卡 + 「＋ 自定义」虚线入口）
  → 选中自定义/色卡才展开调色条；取色块是输入框形态（色块 + 名 + 色值），不得与主题小窗同形；「跟随系统深浅」开关在主题
  卡头，窗口外观交还系统（`setTheme(null)`）。**2026-12-24 起深浅各记一套**（`themeDark` / `themeLight`，值是内置 id 或 `card:<色卡 id>`，缺省取同名 twin；
  两排各一个选中框，`theme` 仍是生效值）；自己的配色要存成色卡并选进其中一边才跟随，前端 `themeFollowsSystem` ↔ 后端 `theme_follows_system` 同口径。终端分区
  顶部常驻预览（当前字体/字号/生效调色板）；调色板每套标名。按功能 AI 配置按用途分组、每行一句「用在哪」，选项写 agent 展示名。
  信息性内容不占 Row 右列冒充设置值。「关于」同日二次收拢（用户「看着有点乱」）：正文只答「装的是什么」（身份卡）与「出事找谁」
  （反馈行）；GitHub 主页与开源许可降为身份卡右侧两个 ghost 链接；致谢与文献数据来源并进「开源许可与致谢」浮层（清单前的 dl）；
  隐私压成页脚一句、全文挂悬浮；Apache-2.0 只在身份卡写一次。「本机占用」按归属分组、组头写一次根目录
  （~ 折叠）、行里相对名、卡头总计、统计提前收手标「≥」；就地清理只开白名单（当前仅会话快照，见 settings.rs
  CLEARABLE_STORAGE 注释：备份含「恢复初始状态」原样、Codex 模型目录被全局配置引用，均不可清）。平台不相关的行按平台隐藏
  （brew 镜像不进 Windows），文案按平台写（应用图标说明不在 Mac 上提任务栏）。
- **技能应用列**：已用 = 绿点 +「N 处」；未用 = 浅灰「未用」，不写「0 个 Agent」。导入收进页头 ⋯。
- **MCP 列表「用于」列**：有勾选写「N 个 CLI」，没有写「未用」；页头不解释「为什么有 MCP 页」。
- **聊天输入条**：技能与 MCP 合成一个「插入」菜单；发送钮 tooltip 写 Enter / Shift+Enter，不在条上常驻快捷键文案。

- **开工确认弹层版式（2026-10-17 用户拍板「优化开工卡片」）**：标签列 + 内容（`KickoffRow`，标签 3.25rem、text-micro l4）——
  读入 → 产出 → 执行 → 思考档 → 技能 → 权限 → 任务书，同列对齐；读入/产出与执行组之间只留白不画线。技能预检全部就绪
  只出一行「已启用到 X」，有缺口才展开成块（就绪时整块与技能芯片说同一件事两遍）。工作区名写在标题行右侧，**弹层容器
  不挂 title**（悬浮会压在任务书正文上）。全站 `button { font: inherit }` 吞掉按钮上的 `text-*`：芯片/小按钮字号写在
  外层容器上（内容区 text-xs、芯片行 text-micro）。
- **上手引导（2026-10-20；2026-10-29 改全屏向导）**：入口只有三处——侧栏系统段上方一行（`OnboardingRing` 进度环平滑走弧 + 「下一步：…」，引导进行中才渲染，
  做完 / 收起即消失；收起态只剩进度环，走 `RailTooltip`；点它打开向导）、顶栏帮助菜单首项、⌘K「上手引导」。向导是**全窗口覆盖层**
  （`OnboardingWizard`，`.ccode-wizard-shell` 画布底首帧不透明、内部框架 `.ccode-wizard-enter` 微上浮淡入，纯关闭播退场、带跳转的 commit 动作走 `closeNow` 即时卸载防叠影；`fixed inset-0 z-40 bg-canvas`，自带拖动条与 Mac 红绿灯让位，口径同沉浸阅读区；
  Esc = 稍后再说，展开的 `MenuSelect` 优先接 Esc 收起；Tab 圈在层内并跳过 `inert` 折叠块，Alt+←/→ 快捷切步）：顶部三步导航和完成计数、中间居中一列（max-w 42rem）一次只讲一件事；
  步骤是一行横向步进（圆点 + 名字 + 连线，当前圆点 cta 实心、前一步做完连线从左向右 `scale-x` 着 `ok-text/70`），完成打勾，切步按前后方向带整数像素轻滑（`.ccode-wizard-step`）并回顶聚焦标题；内容卡用 `ccode-well` 不描边，Agent 统一带 `AgentIcon`，折叠区统一走 `Collapse` + `FoldMark`（不用原生 details），
  项目选择整卡可点，二选一（官方账号 / 服务商 API Key）用带一句说明与登录态微标的单选卡（选中 `border-cta bg-cta/10`），不用分段钮；表单下拉统一走 `MenuSelect`、输入框用 `surfaceFieldClass`、报错与状态用 `InlineNotice`。
  **做完的步骤回来还看得到过程**：结果卡在上，原内容照常在下（接上 AI 收在可展开/收起的「再接一个」里，点开走原流程，接好自动收回）；不许做完就只剩一张结果卡。
  底部单行（贯通发丝线）「稍后再说 / 不再显示 · 提示 · 上一步 / 下一步」，未全完成的末屏退出写「先去体验」；引导已完成或点过「不再显示」后从帮助回来看，
  底栏去掉「稍后再说 / 不再显示」，末屏写「关闭」，且**回来看不把引导招回**（侧栏行、提示 toast 不复活；2026-10-29 用户：没用了要能手动永远关掉）。
  账号检测有等待文字，安装 / 接入在途暂时锁切步与关闭。
  主钮只给当前该点的那一个；API Key 表单原生提交、空密钥 / 模型禁提交、在途锁字段与重复提交。向导关着时每做完一步的提示走 toast。**禁止聚光灯遮罩式导览，禁止在别的页面再铺引导横幅
  或页内引导条**。toast 可带动作（`toast(msg, tone, { actions, sticky, key })`）：动作点了先执行再收起这条；sticky 不自动消失；
  同 key 顶替旧的；满员先挤会自动消失的那条；动作区字号挂容器（`text-xs`）。

## 预览组件与步进器

- **项目页减法（2026-11-11 用户拍板，architecture §10 同日条）**：科研任务页的结构——虚线步进器、步骤卡竖排节点、右缘唯一主动作——不动；
  新加信息先找已有载体，不在流程线外另立一块。已定：资料全貌撤掉（在途补料链是步进器卡底部一行，补完且链走完不出）；发出补料单的步骤写「等补料」（空心强调色环）；
  步骤卡「AI 干活」下回头链接与「这一步做过几轮」同一行文字链接；人工事项的长说明进悬停，行上只留它的操作对象；不能用的按钮不画灰的，写一句什么时候可用；
  目标与工作区折进「流程之外」一行（有要你出场的目标时自动展开）。**要你动手的下一步不能只是回头链接里的一个词**：写在「AI 干活」第一行——琥珀短线 + 一句发生了什么 + 唯一一颗强调色按钮，
  同屏别的主按钮（去评审）降成线框（2026-11-11 用户：「没有一个提示给用户点跟进更新……纯文字堆在一块看不出哪个要点」，`StepFlow nudge` / `TaskCardsSection followNudge`）；
  待评审的步骤上游又保存过，进度条也写「待跟进」。否决：「现在该做什么」横幅 + 节点下挂数字的整页重排（用户：要在原样式上优化）。
- **md 阅读模式（RX2a）**：`.md` / `.markdown` / `.mdx` / `.qmd` 预览默认「阅读版式」（marked 渲染，pin 版本、随 FilePreviewEditor 懒加载 chunk，禁进主包）；
  排版样式集中在 App.css `.md-body`（全主题令牌）；「阅读/编辑」切换时 Monaco 保持挂载仅
  隐藏（未保存改动/undo 不丢）；「⛶ 沉浸阅读」为 `fixed inset-0 z-40` 三栏阅读区（Esc 退出，终端/PTY 保持挂载）；外部写盘
  自动刷新沿用现有 watcher 链路，编辑中（dirty）不覆盖。
  标题 ≥3 出浮动目录；围栏代码块语言名 + ⧉ 复制（不做 Shiki 高亮）；````mermaid` 围栏懒加载 mermaid（`securityLevel: 'strict'` + SVG 二次清洗，点图放大）。
- **HTML 预览**：`.html` / `.htm` 默认沙箱 iframe（不透明源，无 `allow-same-origin`，页面经 `mesa-html` 协议带自己的 CSP，脚本照跑），可切回源码；相对 CSS / 脚本内联、本地图走 `read_image_bytes`。
- **表格预览**：xlsx/xls/ods 走 calamine；csv/tsv 前端按 RFC 4180 解析后复用同一套格子（200×256）。
- **认不出的二进制**：失败态给「用系统应用打开 / 在文件夹中显示」，不只报「二进制不支持」。
- **步骤对照（RX2b）**：跨页「文件树切根」走 store 一次性 `enterCwdReq`（终端页消费后复用 enterCwd/externalCwd「真进入」
  机制，文件树根随活动标签 cwd）；`previewReq` 可带可选 `root`（文本预览的后端根约束，缺省回落活动标签 cwd）。产物核验已移到
  任务行手风琴与步进器圆后小方块（见「产物核验清单」条）；大圆悬浮信息（目录/agent/profile）读终端页同一键 `ccode.wsLast.<worktreePath>`。
- **流水线大圆步进器（v3.46，取代 v3.45 胶囊分层与进度段；v3.61 虚线链改为带级一次铺满）**：名称带与步进器带两个同列网格；
  虚线为**带级真实块链**（`StepperChain`：6px 块 + 6px 间隙全是真实元素，块位以圆心为锚按列几何分段现算——
  跨列无边界、每段块数与间隙严格一致、各圆两侧断口等大且间隙 = 块间 6px（`NODE_HALF` = 22px 视觉圆半径 11 + 6；
  按列各自现算会在列缝出大间隙，按全局相位铺排会被圆随机截断，两种都已被用户否决），完成列区间内的块亮灰白（l2）、其余暗（hairline）。
  **大圆 = 纯色实心圆（内部无字符）+ 唯一主推进点击**：done=**中性亮灰（l2）2px 空心圆环**（2026-09-15 用户拍板步进器不要绿色：
  系统语言本就是「同一族形状，空心 → 实心表达进度」，实心留给当前/进行中、已完成是过去时掏空降噪，环与完成段链条块同用 l2；
  末端菱形点亮改高对比 l1，绿色全面退场；StepFlow 流程线完成图标同口径空心小环）；进行中/checking=bg-cta（脉冲用有界
  `animate-pulse-brief`：App.css 自定义 3 周期≈6s 后静止，状态复归重播；无限 animate-pulse 是注意力消耗，项目区工作区状态点同口径）；
  待评审=bg-cta-pill；阻塞=bg-warn-text（v3.85 由 bg-warn 改：底色档在浅色主题是浅黄，铺 22px 实心圆会消失；
  且同为实心圆的 done 本就用 `-text` 档）；pending=bg-l4 实心灰。点击语义按状态：
  pending 无工作区=startStep、已归档=restoreWs、进行中/待评审/阻塞=onOpenTerminal(ws)、done=setPendingTerminal 开主仓 shell 终端。
  状态/目录/agent/profile + 点击动作提示收进**应用内 tooltip**（`useHoverTip`/`HoverTip`，fixed 定位、横向钳制、滚动/缩放/点击即关）：
  原生 title 在 WKWebView 上行为不稳定（不渲染或残留数秒串到相邻控件），圆的悬浮提示**一律走应用内 tooltip，禁再回退原生 title**；
  事件挂包裹 span，禁用态也可悬浮。**大圆右上角不放注意力角标**（2026-09-19 用户拍板：待确认黄点没必要；v3.59 已拿掉「已回复」绿点）。待确认只留运行页标签黄点、聊天层审批条、收件箱。
  **v3.61 步进器精简（用户拍板）**：**圆视觉 22px（按钮保持 28px 热区）**；**圆前/圆后小方块的按钮职责删除**
  （伪装成虚线块可发现性为零、与步骤 ⋯ 重复、误触打开全宽覆盖层代价高），小方块视觉保留为普通虚线块（DashBlock），
  SquareButton 组件移除；「编辑步骤」（openEditor(i) 定位卡片，PipelineEditor `focusStep` prop 滚动 + 聚焦简报框）与
  「产物核验」（strip 下方就地展开 ArtifactChecklist，单开手风琴记步骤 index；root 口径同任务行：done 读项目根、其余读工作树、
  无工作区禁用）**全部收进步骤名称行右侧 hover 才现的 ⋯ 菜单**（hoverRevealClass）。
  **末端菱形终点**：步进器带末尾 9px 旋转 45° **实心**菱形（装饰无点击，与链条同轴、经 6px 间隙接在末块之后——为保证该间隙恒定，
  尾段方块必须贴菱形端排、段内余数沉到末圆旁，余数若沉菱形前间隙最大 17px，已被用户否决；
  名称带末尾有同宽占位保列对齐），全部步骤 done 时点亮相同 done 绿（bg-done，平时 bg-hairline 与未完成链条同暗）。解决冲突/评审/合并统一在下方任务行，步进器不再放第二行动作。
  **圆下状态带（2026-10-17 用户拍板，修订「状态文字只进悬浮」）**：步进器带下方第三条同列同隙网格（末尾同宽占位），每列一行
  text-micro 居中小字：进行中（cta）/ 等你确认（warn，终端注意力 confirm）/ 等你查看（cta，注意力 done）/ 待评审（cta-pill-text）/
  有冲突（warn）/ 已完成（l3）/ 已归档（l4）；**待开始与检查中不写**（一排「待开始」是噪声，检查中一闪而过会跳字），全部不写时整条带不占行。
  文案与色单一出处 `src/stepper-status.ts`（tests/stepper-status.test.ts）。只是文字，不加点击、不加第二套颜色。
- **WebGL 探针的「renderer 不明」保守回退仅限 Windows**：`diagnostics.ts webglUsable`——WKWebView 等平台可能屏蔽
  debug renderer 信息但 GPU 正常，不得全局按软件渲染处理。

## 应用图标

- **定稿（2026-10-17 用户拍板）**：光标 M_——几何无衬线 M（中谷底部削平）+ 基线上一枚琥珀色终端光标，
  承接旧图标 `>_` 的「Agent 控制台」来历。深色外观＝墨底暖白字（`#2b2d39→#17181f` / `#f6f3ed`），
  浅色外观＝纸白底墨字（`#fbf9f5→#ece7de` / `#1f202b`），光标琥珀深浅各一档（`#f5b83d` / `#e39a1c`）。
  品牌粉不进图标；不加渐变场景、星芒、网络节点之类装饰（用户否决「太花哨」，对标 Zotero/EndNote 的单字母瓷砖）。
- **深浅自动切换只在 macOS 26+ 成立**：`src-tauri/icons/source/Mesa.icon`（Icon Composer 文档，按外观特化
  M 与光标图层、底色）预编译成 `icons/Assets.car` 进 `bundle.icon`，tauri 拷进包并写 `CFBundleIconName`；
  旧系统回落 `icon.icns`（墨底版）。Windows/Linux 的 exe、开始菜单、托盘、窗口图标都没有系统级深浅切换，
  打包资源统一用墨底版——墨底在浅色/深色任务栏上都站得住。**运行时可手动换**（2026-10-17 用户要求加设置项）：设置 → 外观 →
  「应用图标」跟随系统 / 深色 / 浅色，`app_icon.rs` 只换运行中的 macOS 程序坞（NSApp applicationIconImage）、Windows/Linux
  主窗与托盘；Finder、启动台、开始菜单不受影响，文案必须如实说明这一点。跟随系统在 macOS 打包运行时交还 nil（回到
  Assets.car），开发态与其余平台用墨底版；macOS 开发态 tauri 会在 RunEvent::Ready 自设一次程序坞图标，lib.rs 在 Ready 后再挂一遍。
- **macOS 菜单栏托盘用单色模板图（2026-10-23 用户指出彩色瓷砖和邻居不一样）**：源 `icons/source/mesa-tray-template.svg`
  ＝M + 光标去底板、纯黑只认透明度，`icon_as_template(true)` 交系统按菜单栏深浅着色（深色菜单栏即白）；字形约占 18pt
  高里的 14pt，光标比瓷砖稿右移 16 单位防小尺寸粘连。不跟「应用图标」深浅换；Windows/Linux 托盘仍用彩色瓷砖。
- **生成物不手改**：设计源在 `src-tauri/icons/source/`（`mesa-dark.svg` 通用、`mesa-dark-windows.svg` 瓷砖撑满
  画布只出 ico 与 Store 方图、`mesa-light.svg` 浅色平面对照稿、`Mesa.icon`），改源后跑 `npm run gen:icons`
  （仅 macOS：rsvg-convert + Xcode 26 的 actool），生成物与源一起提交；同一脚本还出运行时换图用的 `icons/runtime/`
  （程序坞 512 网格版、主窗/托盘 256 撑满版，后者经 include_image! 存原始像素进二进制，别放大；Mac 菜单栏模板图 54 高）与设置页预览 `src/assets/app-icon/`。macOS 版瓷砖按 Apple 网格留 100/1024 边距；
  Windows 版撑满到 24/1024，否则任务栏里比邻居小一圈。
- **不在打包时跑 actool**：tauri 2.11 起 actool 子进程时 stdin 是关着的，actool 读 `.icon` 报 Bad file descriptor
  （2026-10-17 实证，手动跑正常）；预编译还让 CI 不依赖 runner 的 Xcode 版本。`bundle.icon` 里不得改回 `.icon` 目录。

- **聊天正文排版（2026-10-21，对照 Claude / Codex 客户端，与生成中状态那一轮分工：这里只管已落盘内容怎么排）**：
  ①**字号阶梯**：聊天里一切字按正文字号取比例——回答 / 用户气泡 / 实时预览 = 1（`.md-chat` / `.ccode-chat-user` / `.ccode-chat-body`）、
  过程行 / 计划卡 / 过程里的中途说明 = 0.94（`.ccode-chat-meta`）、过程里的命令输出与差异 = 0.86（`.ccode-chat-code`），基准
  `var(--ccode-chat-fs, var(--chat-base))`，`--chat-base` 在 macOS/Linux 上为 `14.5px`、Windows 保持整数 `14px`（2026-12-04 方案 C 精排，原统一 14px）；**聊天里不得再用 `text-sm` / `text-xs` 写正文与过程字号**
  （Mac 根字号 14px 下 text-sm 只有 12.25px、text-xs 10.5px，且不跟「聊天字号」设置走）。**项目页「对话」页签的预览与对话页回放同一套排版，不另设窄版**
  （2026-10-22 用户截图：旧 `compact` 只把用户气泡和过程行压成 text-xs，回答却走 `.md-chat` 照常大，用户的字比回答小一截；过程行是 `<button>`，
  text-xs 还被 `button { font: inherit }` 吃掉；中途说明也不降级——`compact` 已删）。预览在 `.ccode-well` 里，外包 `.ccode-chat-in-well`
  按井的底色重混气泡令牌（`--color-chat-bubble` 是按 canvas 混的，井上看不见）；别的井里要放 ConversationView 也套这个类。
  ②**栏宽按字数并随宽屏舒展（2026-12-08 更新）**：`.ccode-chat-column` = `clamp(字号 × 52 + 1rem, 48cqi, 字号 × 68 + 1rem)`，外层由 `.ccode-chat-host`（`container-type: inline-size`）按当前对话区自身宽度独立测量——常规窗口、分屏或开侧栏时守住约 52 字（Mac 默认 768px），对话区宽于约 1600px（宽屏 / 全屏）时按 48% 平滑放宽，封顶约 68 字（Mac 默认 1000px，对齐大屏全屏约 40%–43% 占比）；对话流、输入框、chat 变体状态栏、项目群、负责人私聊、研讨与对话页回放同一个类，不再写 `max-w-4xl`。③**节奏与层级**：新问题前 1.75rem、连着的用户气泡 0.5rem（`.ccode-chat-user-row`）；做完的一轮里
  **空态例外（2026-12-23）**：还没开聊时输入框是 45rem，上方所有卡片跟它同宽（`.ccode-chat-host[data-empty-layout]`），卡片自己不再写死 `max-w`；顶部卡片区底边淡出，不硬切文字；卡片内部只留外框，分组和条目用底色与分隔线，不再框套框。
  过程中的中途说明降到 l3 + 0.94 档（`.ccode-chat-aside`，还在写时不降）；段距 0.7em、行高 1.68（2026-12-04 方案 C 对照编辑排版本松开行间呼吸感，用户气泡 1.6，取代 2026-10-28 的 1.5）、序号 l3 等宽。④**用户长消息**：超过约 12 行
  （行高 × 13 量出来）收起 + 底部三行渐隐（`.ccode-chat-clamp`）+「展开全部」；**AI 回复不截断**，一律按 Markdown 排（原 4000 字截原文作废）。
  ⑤**中文排版**：`.md-chat` / 气泡 / 预览开 `text-autospace: normal` + `text-wrap: pretty` + `line-break: strict`，代码里 `no-autospace`；
  WKWebView（本机实测）与 WebView2 都认，不认的忽略。不开 `hanging-punctuation`（左缘标点悬挂会和标题对不齐）。
  ⑥**表格**：`decorateMdTables` 套 `.md-table-wrap` 横滚壳，只画横线、表头加粗不铺底、首尾列贴栏边；整列数字（`isNumericCell`）打 `.md-num`
  右对齐等宽数字。只在聊天用——笔记阅读的双击定位按 table 节点配对，不包壳。⑦**代码高亮**：`code-highlight.ts`（highlight.js 核心 +
  二十几种科研常用语言按需 import），只认围栏写明的语言不猜；颜色复用聊天行内代码那四支已校验的强调色（关键字紫、字符串青绿、数字琥珀、
  函数陶红）+ 链接蓝、注释 l4 斜体，深浅各一套。⑧**公式**：聊天 Marked 实例接 `chatMathExtensions`（$ / $$ 之外认 `\( \)` 与 `\[ \]`，
  后者内容须像公式，防「\[1\]」转义括号），笔记全局实例不开。⑨**引用键胶囊**：`[@key]` → `.md-cite-item`（inset 底 0.86em），找到条目写
  「Smith et al. 2020 / 张伟等 2021」、悬停 `HoverTip` 出作者 · 年份 / 题名；bib 里没有的描 `caution-text` 圈。⑩**文件路径**：正文与行内代码里
  后端 `existing_files` 核实在会话目录内的文件加 `.md-file-link`（虚下划线，悬停转实线），点开预览；回复末尾的文件胶囊行删除（同一路径出现两次）。
  ⑪图标：聊天里不再用 emoji / 字符画（🔊→Volume2、🖼→ImageOff、⧉→lucide Copy）。
  ⑫**行内代码（2026-10-30 定色口径 + 2026-12-04 去描边）**：颜色只上字，底一律中性无硬描边——正文色 7% 混透明（随所在气泡 / 卡片底走），不得再用同色薄底或实线框（避免一句里出现一排生硬方框标签）。设置里 off 档改名「墨色」：不上色，l1 + 字重 500。否决「跟随主题强调色」：极简灰蓝强调色是蓝、与链接撞色，琥珀·浅在米白底上太淡。**断行（2026-12-04）**：不含空白、不超过 32 字符的短标识符（`chat-quota`、`5h`）整体换行（`chat-reply.ts isTightCodeSpan` → `md-code-nowrap`，不在连字符后拆成两截底块）；更长的路径、命令照常折行，每一截用 `box-decoration-break: clone` 各带圆角底。
- **「留心但不是报错」用 `--color-caution-text`（2026-10-21）**：完全访问这类状态不用纯警告黄整行染色，取 `warn-text` 与 `l2` 按 62/38 调和出的哑光琥珀（随主题自动成套），只染图标与芯片，正文仍 l1 / l3。真正的警告 / 报错（工作目录不可用、模型异常）仍用 `warn-text` / `err-text`。聊天权限菜单的选中勾用主题 `cta` 色，是菜单类选择态的 Mesa 标记手法。曾试过右侧加四格递增竖条表「放手程度」，像手机信号强度、语义误导，当天撤掉（别再加类似刻度条）。
