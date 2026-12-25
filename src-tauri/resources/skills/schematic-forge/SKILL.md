---
name: schematic-forge
description: 科研示意图规范：机理图、装置 / 实验流程示意、技术路线图、概念图、图形摘要（TOC 图）、组会大图，以及把几张图拼成 (a)(b)(c) 组图、把已有图复刻成可编辑版。先写立意和事实，再写图纸 figure.json，渲成可编辑 PPTX + SVG（文字是真文字）和 PNG 预览；三维主视觉可嵌 blender-research 的渲染图，能画反应箭头、自由能台阶、火山线、DOS / 谱峰示意曲线和晶格。数据曲线 / 统计图归 figure-forge，照片级三维归 blender-research，从文献 PDF 裁图拼板归 review-figures。
outputs: [figures/]
provides: [schematic-forge]
---

# 科研示意图（schematic-forge）

交给人的是**能改的源文件**：`figures/<图名>/<图名>.pptx`、`.svg`、`.png`（预览），外加生成它们的图纸 `figure.json`。文字永远是真文字。

> `python3` 指本机 Python 3，**Windows 上改用 `python`**。脚本在本技能目录的 `scripts/` 下（运行时写全路径），在项目 / 工作区根目录运行。

用到时再读：

| 要做什么 | 读哪份 |
|---|---|
| 写图纸：范例、语法、配色、内置图元 | `references/figure-json.md` |
| 定版式、几个阶段怎么排、调观感 | `references/layout-styles.md` |
| 用出图模型画无字底图或图标 | `references/image-model.md` |
| 拼 (a)(b)(c) 组图、复刻已有图、提取课题组风格 | `references/compose-and-replicate.md` |

## 0. 先确认能用

- `python3 -c "import PIL, pptx"`：缺 python-pptx 时请用户在 Mesa「设置 → 依赖」装，或 `python3 -m pip install python-pptx`。
- `$MESA_FIGURE_TOOL` 不为空：PNG / PDF 由它从 SVG 转；为空时脚本退用 LibreOffice，都没有就只出 SVG / PPTX——照实告诉用户。

## 1. 定档（第一句回复就写）

一行写清按什么定的：

- **用途**：`journal` 期刊示意图 / `graphical-abstract` 图形摘要 / `roadmap` 技术路线 / `slide` 组会 / `poster`。
- **成品尺寸**：单栏 89 mm、双栏 183 mm、16:9 幻灯片 254×143 mm。用户给了物理尺寸就按尺寸选用途：栏宽用 `journal` 或 `graphical-abstract`，`slide` 只配 16:9 整页、字号下限 14 pt。
- **语言、配色**（`theme.palette`）、**像素来源**（零 AI 像素 / 允许生图）。
- **深度**：草稿＝一个构思，检查和冷读通过就交；标准＝2–3 个构思让人挑，再加逐条核对事实。没说按标准。

**期刊对 AI 图像的限制，动笔前先查 `TASK.md` 去向和目标期刊。** 去向是投期刊，或目标期刊属于 Springer Nature（含 Nature Portfolio / EER）、Elsevier（含 Cell / Joule / Chem）、ACS、RSC、Wiley、Science 等限制生成式 AI 图像的，成品里不放 `$MESA_IMAGE_TOOL` 画的任何像素（`schematic_check.py` 按 `AI-POLICY` 拦）：三维装置 / 界面 / 晶体用 `blender-research` 渲透明底插画，机制、决策树、路线图用纯矢量原语。组会、海报、科普，或用户核实过期刊允许（图纸顶层写 `"ai_policy_confirmed": true`）时才可以用出图模型，见参考文件。

**三维主视觉先看本机有没有 Blender**：静默探一次（macOS `/Applications/Blender.app/Contents/MacOS/blender`，Windows `C:\Program Files\Blender Foundation\Blender*\blender.exe`，或在 PATH 里找）。没有不算报错，也不停工。

- **单独作图**（没有 `TASK.md`，或不是 `auto_continue`）：把路线和风格参照合成一句问用户，并告诉用户有没有检测到 Blender。有：A. Blender 插画 + 矢量叠层（投稿最稳，推荐）/ B. 纯矢量极简 / C. 出图模型无字底图 + 矢量叠层（组会、海报或期刊已允许）。没有：A. 纯矢量极简（马上能出，推荐）/ B. 出图模型无字底图（先核期刊政策）/ C. 装好免费的 Blender 再出三维。可以顺带给参照图或选内置配色。
- **`TASK.md` 且 `decision_mode = auto_continue`**（如综述初稿批量出图）：「已定方向」写了路线就照办；没写也不问、不出多个构思等人挑——有 `figures/style-profile.json` 照它，没有用 `nature-reviews` 无框极简。没装 Blender 就用纯矢量直接交付，并在验收摘要里注明「本机未检测到 Blender，已按纯矢量完成；想要三维质感，装好后可指定单张重渲」。同一篇的几张示意图共用一套 `theme`。

## 2. 立意 `figures/<图名>/brief.md`

- 一句话要点（读者看完带走什么）；3–6 条要点（用户原话优先，照抄）；**不能暗示什么**；范围。
- 规格卡：尺寸；视觉主角是什么、占哪块面板的 60%–75%；面板分工与占比；元素表——标签原文、外观、**来源**（矢量原语 / 内置图元 / 无字底图 / 真实数据算，附理由）；关系；颜色与箭头约定（直角折线表流程，弯曲弧线表电子转移 / 溢流 / 循环，分叉箭头表反应物汇入与副产物脱附）；不能出现什么。

## 3. 事实 `figures/<图名>/facts.md`

每个要画的东西：是什么、顺序、方向、数量、谁作用于谁，**每条带出处**（笔记 / 论文 [@键] / 用户原话 / 项目文件路径）。没出处的写「不确定」：要么问用户，要么故意画模糊（数量写 N 或省略号）。

- 图上出现的科学主张、核心术语、定量数值都要写进 brief.md 或 facts.md，检查脚本按关键词和数值核对，没有出处的拦下；不必逐字照抄。自动放行：≤ 4 字符的微标签、纯化学式 / 离子 / 反应式、标准坐标轴物理量、阶段序号，以及标了 `"decorative": true` 的装饰元素。
- 连线关系一行一条：`- 关系：<元素 id 或标题原文> → <元素 id 或标题原文>（出处）`，脚本核对箭头有没有、方向对不对。
- 画这项工作的具体实例，不画教科书通用版；只画手上有的数字；示意曲线结构要对、精度不能高过实际，图注写明是示意。

## 4. 构思

- 单独作图：草稿档一个，标准档 2–3 个**布局真不一样**的，各写 `figures/<图名>/concepts/c1.json`（`name` 写 `<图名>-c1`、`-c2`…），用 `render_figure.py <图纸> --formats svg,png --no-record` 出缩略图，把 PNG 路径一起给用户，**停下等用户挑**。除定档那一问外，这是唯一的停点。
- `auto_continue` 的流水线：直接写主图纸。

## 5. 图纸 `figures/<图名>/figure.json`

语法、范例、图元查 `references/figure-json.md`，版式查 `references/layout-styles.md`。每张图都要守：

- **主角优先**：有结构、界面、机理可画时，让它占主面板 60%–75%，不把图做成一排文字框。纯白底、细线、留白分组，不层层套边框。
- **分阶段的图，变化画在物体上**：同一个物体每格位置、大小不变；变了的部分画出来，并带到下一格（停机时长出的氧化层，重启那格还在）。证据没说清后来怎样的，用浅色或虚线表示，不画回变化前的样子。
- **不重复写字**：每个阶段的核心信息只在图元旁标一次，不在图下再列一遍。文字密度建议 0.20–0.45 words/cm²（`> 0.50` 告警，`> 0.70` 拦下）。
- **引线只指真实物体**：`callout` 的圆点落在画面里存在的构件或位点上；iR 补偿、空白对照这类条件写成旁注，不拉引线。
- **不重复编号**：用了面板字母 `a–f`，就不再叠彩色圆圈 `①–⑤`。
- **反馈箭头指回重新验证的地方**：回到审核节点或上游流程，不跳过审核直接指向「通过」。
- **文字格式**：只支持 `**粗体**`、`_{下标}`、`^{上标}`，单星号会原样印出来；避开字体常缺的符号（如 `⌀`，写「直径」）。

## 6. 渲染、检查、冷读（必做）

1. **渲染**：`python3 scripts/render_figure.py figures/<图名>/figure.json --pdf output/figures/<图名>.pdf` → `.svg` `.pptx` `.png`、`render.json`，并登记进 `figures/manifest.json`。`note:` 行要读并转告。
2. **检查**：`python3 scripts/schematic_check.py figures/<图名>/figure.json`，**拦下的逐条改到 0**；待判断的逐条说明。结果进 Mesa 评审页，成品旁会生成 360 px 缩略图 `<图名>-thumb360.png`。
3. **冷读**：能看图的，每次渲染后都**自己打开成品 PNG 和 360 px 缩略图看**，有问题改图纸重渲：
   - 缩到 360 px，标题和主标签还清楚吗？字多不多、框套框吗？
   - 遮住文字，每一格和上一格差在哪还看得出来吗？
   - 主角够大吗？有没有突兀的空白、没对齐的底部文字、贴着圆边的字？
   - 圆点指对物体了吗？连线穿过别的图元吗？反馈弧回到哪里？
   - 只看图说出的意思和 `brief.md` 一致吗？反应方向、计量数、能垒数值和 `facts.md` 一样吗？

   不能看图的照实声明没做冷读，交人核验。几何检查全过不等于图好看、准确。

## 7. 交付

回复里写：PNG 的完整路径（Mesa 聊天会直接显示）、PPTX / SVG 路径、配色与字体、检查结果（拦下 0、待判断几条及处理）、冷读结论；图注草稿（写明示意 / schematic，能单独读懂）；用了出图模型的，写一句 AI 使用说明（模型名、哪些元素），并提醒查目标期刊政策。

## 8. 人改过之后

`render.json` 记着每次输出的哈希。人在 PPT / Illustrator 里改过的，**只在那份文件上局部改**，不从图纸重新生成（渲染器会拒绝覆盖，退出码 4）：
`python3 scripts/pptx_edit.py list|set-text|move|style|image|delete|add-text|preview figures/<图名>/<图名>.pptx --shape <名字> …`（形状名就是图纸里的元素 id；改前自动备份到 `.history/`）。用户明说「推倒重来」才 `render_figure.py … --force`。

Mesa 聊天里点 PNG「接着改」发来的消息带 `原图：` `图纸：` `可编辑文件：` 三行（标过还有 `标注图：`，①② 对应消息里的话）：先看 `render.json` 判断人改过没有——没改过就改图纸重渲，改过就用 pptx_edit 在那份上改；标注图只用来看位置。

## 红线

- 出图模型不写字、不画箭头和坐标轴；不生成冒充实验数据的图（显微照片、谱图、电泳条带）。
- 不打总分、不用模型给图评分当门槛；检查只分通过 / 拦下 / 待你判断。
- 人改过的文件为准；不把 PNG 当唯一交付；不在 Mesa 外另找编辑器装插件。
