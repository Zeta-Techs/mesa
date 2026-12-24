---
name: review-figures
description: 综述文献图拼板。当综述初稿按大纲用图计划需要从论文 PDF 裁源图、组 panel，或不能拼时改为引用 Fig.n 时使用。裁切 fail-closed；排版用随包脚本，不改源图数据含义。
inputs: [outline.md, notes/, papers/]
outputs: [figures/]
provides: [review-figures]
---

# 综述文献图拼板

> 命令里的 `python3` 指本机 Python 3：**Windows 上改用 `python`**（Windows 的 `python3` 是应用商店占位程序，一运行就失败）；macOS / Linux 用 `python3`。

把别人论文里的图变成综述用图：**先裁准，再排齐**。裁哪一块只认大纲用图计划 + 笔记可引用图。美观用随包脚本（对齐、panel 字母、留白），不重绘曲线、不做非等比拉伸（比例尺会失真）。

## 何时使用

- 综述初稿按 `outline.md` 用图计划出图
- 用户要求从已有 PDF 组文献对比图 / 机制拼图

实验结果图与综述跨文献数据综合重绘图（基于 `notes/extraction.md` 已核验数据）走 figure-forge；机理/总结示意图走 schematic-forge；三维示意走 blender-research。禁止用文生图重画别人的数据图（当示意图草稿可以，不能当定量 panel），也禁止凭眼估曲线重描单篇原图；多篇文献已有核验过的表格/抽取数据时，鼓励按 figure-forge 用脚本统一坐标系重绘跨文献综合图。

## 一张拼图 = 一个论点（2026-10-23 用户拍板）

综述拼图是给**一个论点**（一个逻辑段 / 小节要说的那一件事）找证据：从几篇文献里各取**撑这个论点的那一块子图**，拼成一张图。不是把两篇的整张多联图并排——整张六联图里大半与论点无关，缩到栏宽后字也看不清，原图的 a–f 和新编号还叠在一起（2026-10-23 HER 初稿实证：一张拼图塞进 10 个子图）。

- 一张拼图至少 2 块、至少来自两篇；块数**不设死上限**，系统综述一段论述拼 9 块（3×3）很常见。上限由印出来读不读得清决定：双栏 17 cm 一行放 3 块左右、单栏 8.5 cm 一行 1–2 块，每块印出宽度不少于 3.5 cm，整张不高过 23 cm（还要留图注的位置）。放不下就按子论点拆成两张图，各自一句论点，不要硬挤。每块是一个子图（Fig. 2c、Scheme 1 里的一部分），整张本身就是一幅示意图 / 照片时才用整张。
- 同一篇可以出两块，但要各自撑论点的不同侧面；只靠一篇撑的论点不拼，正文写「见 [@键] Fig. n」。
- 大纲用图计划的写法：`拼 图N（论点一句话）= (a) [@键1] Fig.2c + (b) [@键2] Fig.3a + (c) [@键3] Fig.4d`。新编号按计划顺序 (a)(b)(c)，与原图字母无关。
- **只从研究论文取块**（2026-11-12 用户拍板）：综述 / Account（`papers/included.json` 里 kind=review）里的图不裁不拼——综述的总结图多半本身是转引，照搬显不出综合，审稿人也会问。计划里出现综述的块：要的是原始数据，就追到它引的那篇研究论文，在那篇的笔记可引用图里换块（没有就去掉这一块）；要的是总结思路，交给「自绘」（schematic-forge 画，图注 Summarized from [@键]）。换了什么写进 `figures/README.md`。

## 缺计划就停

大纲没有「用图：拼 / 仅引用」行 → 不扫笔记自行拼图，在报告里写缺计划。用户在对话里直接点名了拼哪几块（哪篇的 Fig. 几哪个子图、拼图要说的论点）的，这就是计划，照着裁拼，不要求先有大纲。笔记未登记该子图、仅摘要、无 PDF → 这一块去掉；剩不到两块 → 整张改「仅引用 [@键] Fig.n」。旧大纲只写整张（`[@键] Fig.2 + [@键] Fig.4`）时，按笔记可引用图和论点自己挑子图，挑法写进 `figures/README.md`。

## 裁切（fail-closed）

**先查全文真路径（含 Zotero 只读附件）**：源论文 PDF 可能在项目根 `papers/`，也可能在 Zotero 库外只读路径（记录在 `papers/included.json` 的 `pdf` 字段）。找某篇论文的 PDF 一律先运行 `lit_records.py pdfs --root <项目根>`（stdout 直接输出含 `bibKey`、`absPath`、`source` 的 JSON，并留意 `supportingOnly` 不是正文）或查 `papers/included.json` 的 `pdf` 字段，**不要只扫 `papers/` 目录就判「无 PDF」**。

技能目录 `scripts/extract_figure.py`：

```bash
python3 scripts/extract_figure.py --pdf <来源PDF> --fig 3 --out figures/src/<bibKey>-fig3.png
python3 scripts/extract_figure.py --pdf <来源PDF> --fig 2 --panel f --out figures/src/<bibKey>-fig2f.png
python3 scripts/extract_figure.py --pdf <来源PDF> --fig 2 --grid --out artifacts/<bibKey>-fig2-grid.jpg
python3 scripts/extract_figure.py --pdf <来源PDF> --fig 2 --box 0.505,0,1,0.49 --erase 0,0,0.11,0.1 --label "Fig. 2(b)" --out figures/src/<bibKey>-fig2b.png
python3 scripts/contact_sheet.py --out artifacts/check-fig3.jpg figures/src/<键1>-fig2b.png figures/src/<键2>-fig3a.png
```

**看图只看小图（2026-11-12）**：图每读一次都整张留在对话里，之后每一步都要带着它重发。原尺寸 PNG 看上二三十张，模型每回一句就要等几分钟，最后断流（当日 HER 初稿实证：27 张约 34 MB，回话从 90 秒涨到 380 秒）。所以：

- `--grid` 预览写 `.jpg`：脚本已缩到长边 1400 像素，坐标是比例，缩小不影响读数。
- 裁完的块不逐张打开原图核对：用 `contact_sheet.py` 把这一张拼图要用的几块缩成一张联系表，一次看完；哪块要重裁，重裁后只把那几块再出一张联系表。拼好的 `figN.png` 也同样出联系表看。
- 题注、页面位置能从 PDF 文本查到的先用文本查，不靠打开整页图去找。一次只看当前要裁的那一张图，不要先把整篇每页都出预览看一遍。
- 同一张预览看过就把读到的坐标写进 README，不反复打开。
- 联系表和预览只用来看，放 `artifacts/` 或临时目录，不进 `figures/`；裁切、拼板、成品一律用原图。

**裁子图的顺序**：

1. `--panel c`：按白缝把整张切成格子、按行数第几块。子图之间没有白缝（坐标轴贴着）就切不出，退出码 6。切出来也要在联系表里看一眼是不是那一块——排版不规整时行优先的顺序和原图字母对不上。
2. 切不出或切错：`--grid` 出一张叠了 0–1 坐标格的整图预览（红线每 0.1 一条，带刻度），看图读出这一块的左上、右下坐标，用 `--box x0,y0,x1,y1` 裁。裁完**出联系表看**（见下「看图只看小图」）：带进了邻块的坐标轴或字母、截掉了自己的轴标题，就微调坐标再裁，直到干净。
3. 原图的子图字母（四角或坐标轴内角的 `(b)`、`e`）用 `--erase` 抹白（相对这一块的坐标，允许左上、右上、左下、右下及坐标框内角的小框，超过 4% 面积脚本拒绝；邻块字母的残边被带进来时可以再给一个 `--erase`）。拼图只留新编号 (a)(b)(c)。抹之前放大看清字母的范围，别抹到刻度数字和框线。字母压在曲线数据区里抹不掉就保留，图注写清新旧对应。
4. 题注认不出（矢量图退出码 5、扫描版没有文本层退出码 3）：`--page <页码> --grid` 看整页，`--box` 框出那一块（框住大半页会被拒绝）。
5. 读坐标读不准、反复裁不干净：这一块去掉，别把整张塞进来。

**脚本替你查框（2026-10-23）**：`--box` 的四条边先各自挪到附近的空白缝上（略微读偏的框自动对正，先往框外找，不截掉自己的轴标题），打印「实际裁框」——把这组数记进 README。挪完某条边还切在曲线 / 文字上（墨迹比例超过 0.08），脚本退出码 7、不出图：框没对准这一块，回 `--grid` 重读；两三次还是 7 就去掉这一块。贴着整张图外沿的边不挪也不查。自动挪边把邻块的字母带进来、或紧凑多联图分界缝很窄时，在 `--grid` 看清精确坐标后加 `--no-snap` 按你给的边裁：边缘墨迹在 `0.08–0.20` 之间会正常出图并打印 `warning:`（必须在联系表里目检四边是否带入邻块残边或截掉本块轴标题），超过 `0.20` 仍退出码 7 拒出。**不要为了过检查把框缩到子图中间的空白里**——那样裁出来的是半块图。

Agent 看不了图（模型只拿到地址、或经第三方看图工具转述）时不要猜坐标：只用 `--panel`，切不出的块去掉，并在 README 写明。2026-10-23 HER 实证：经看图工具读坐标格，子图在 0.505–1.0 读成 0.30–0.60，五张拼图全裁错，README 却写「逐块核验内容正确」。**README 不写「已核验」「内容正确」**，只写裁法和「待人工确认」。

题注认**单独成行、并且以题注开头**的那一行：`Figure n` / `Fig. n` / `图 n`。题注常和上一行正文粘在同一个文本块里，所以不要求整块开头就是题注。行内「Figure n shows」不算。裁切只取该行同一栏、直到相邻题注为止、离题注更近那一侧的**嵌入图像对象**（图可能在题注上，也可能在题注下），再按这些矩形的外沿渲图。过窄的页眉行不当题注。页面上的正文不在图像矩形里，不会进 PNG。没有图像对象的矢量图退出码 5，该板改「见 [@键] Fig.n」，不改回「题注上方切一条页面」。用图计划点名某一块（如 Fig.2f）时只裁那一块（`--panel` 或 `--grid` + `--box`），禁止把整张十几联图放进拼板、图注却写只引用了其中一块。退出码 3 = 无题注，4 = 图像对象接近整页。缺 PyMuPDF 则打印安装提示后停裁，不假装已裁。

禁止：摘要网页截图；整页当 panel；上采样假装分辨率变高。

## 排版

≥2 块都裁到才组图，否则正文只写「见 [@键] Fig. n」。

```bash
python3 scripts/assemble_panels.py --out figures/fig2.png --width-cm 8.5 --inputs figures/src/a.png figures/src/b.png
python3 scripts/assemble_panels.py --out figures/fig4.png --width-cm 17 --align-width --inputs figures/src/wide.png figures/src/square.png
```

默认：白底、300 dpi、间隙 2.5 mm。宽度用 figure-forge 的通用投稿规格（单栏约 8.5 cm / 双栏约 17 cm）。默认同一行按各图宽高比分这块栏宽（同排等高），字母写在图上方，不压在曲线上；仅当扁宽图与近方图必须同排且等高会把近方图挤窄（< 3.5 cm）时才加 `--align-width`（别名 `--grid-cells`）按网格等列宽分配——**触发阈值**：开启 `--align-width` 后若同行子图宽高比极值比 `> 1.5×` 或有效图像面积占比 `< 75%`，脚本会打印 `warning:` 提醒行内存在大片垂直留白，此时应去掉 `--align-width` 改默认等高，或用 `--rows` 把竖高多联谱图与扁宽图拆到不同行。一行最多 4 块；第 5 块起改 `--rows "a.png b.png c.png" "d.png e.png" "g.png h.png i.png"`（9 块排 3×3），字母跨行连续。脚本按 `--width-cm` 查可读性：哪一块印出来不到 3.5 cm 宽、或整张高过 23 cm，退出码 3、不出图（并直接打印不超 23 cm 的最大可行 `--width-cm` 与预留图注的建议 Quarto `width="XX%"`）；整张高在 20.5–23.0 cm 之间虽正常出图，也会提示在 Markdown 中收窄 `width` 以防图注撞击页脚页码。文献拼板**不做 hero 放大某一篇**。脚本不得改源图像素里的曲线或数值。

每张图先写一句论点（这张拼图让读者看见什么），写不出就不要拼。图注进 `figures/figN.md`：先一句论点，再**逐块**写画了什么和来源，写明实际放进拼板的是哪一块——`(a) η₁₀ and η₅₀ of Ru@Ni–B/NF versus controls in 1 M KOH. Adapted from Fig. 2b of [@key1]. (b) … Adapted from Fig. 2e of [@key2].` 用了整张才写整张 Fig. n。论断进图注，不进图内。

## 定稿前：换原图与转载许可（2026-10-24）

拼图里的块是从别人论文的 PDF 裁的，投稿前作者要处理两件事，**许可只能作者本人向出版社申请**，Agent 不代办、不代填状态：

- 定稿步跑 `python3 scripts/figure_permissions.py --figures figures --bib references.bib`，写 `submission/figure-permissions.md`：每块的原文、原图编号、出版社、许可（Crossref 按 DOI 查；出版商的 TDM 文本挖掘许可不是转载许可）、要不要申请、去哪申请、图注出处写法、状态栏。CC BY / CC0 标「无需申请」，带 NC / ND 的和非开放获取的标「待申请」。联网失败时加 `--offline`，全部按待申请写并在报告里说明。
- 期刊要求用出版社原图：作者在文章页下载高清原图，放进项目根 `papers/figure-originals/`。`extract_figure.py --pdf` 直接收图片（png / jpg / tif…），整张就是这张图，按它自己的像素裁，`--grid` / `--box` / `--erase` / `--label` 照用；按 `figures/sources.md` 记的同一块重裁、重拼、重跑两份清单，再重渲。
- 拿到许可后，图注按许可回执改出处（清单里给的是建议写法）。

## 自绘示意图

计划写「自绘」的总结图、机理图、框架图、流程示意，一律按 schematic-forge 技能画（2026-11-12 用户拍板：HER 初稿 Agent 照本节旧写法用脚本拼字符串 / matplotlib 出 SVG，几个方框加 Arial 字，粗糙到不能用）：写立意与事实 → 构思 → 图纸 `figure.json` → 随包脚本渲成 `figures/<图名>/` 下可编辑的 PPTX + SVG 与 PNG，图标用内置图元或出图模型素材板，文字重叠、出框由它的检查脚本拦。**不要**自己写 matplotlib / SVG 字符串脚本画示意图，也不要用 `/tmp` 下的临时脚本——画不出来就照实说缺什么。

- 动手前先定风格参照：用户点名的期刊图、项目里已有的图，或 `figures/style-profile.json`；都没有就在定档那句里问一句「照哪张图的风格」，用户说不用再按默认配色。同一篇综述的几张示意图用同一套 theme。
- schematic-forge 没装或跑不起来（缺 python-pptx 等）：不退回手写脚本，写进 `figures/README.md` 和报告，请用户在 Mesa「设置 → 依赖」补装后再画；正文暂改「见 [@键] Fig.n」，不留空占位。
- 不含任何实验数字；图注写 schematic / 示意与 Summarized from [@键]。
- 自绘图要作为一块拼进拼图时，块里不写 (a)(b) 字母，也不在顶上写整句标题：字母由 `assemble_panels.py` 统一加，标题进图注。块的 SVG 里自带 (a) 一类字母时拼板脚本拒绝出图。

## 跨文献数据重绘综合图（重绘）

高水平综述最出彩的定量图不是单篇截图拼盘，而是把十几到几十篇文献的已核验数据放在**统一坐标系**下重绘出的规律图（如跨电流过电位对比散点、不同亚结构 / 路线的 Tafel 斜率箱线或散点分布、半电池对器件槽压全局对标、稳定性时长—电流密度气泡图）。计划写「重绘 图N（论点一句话）= 数据源 notes/extraction.md（指标：…；涉及 [@键1]、[@键2]…）」时，按 figure-forge 技能由脚本生成：

- **数据只取已核验台账**：每一个数据点都必须来自 `notes/extraction.md`（或精读笔记已核对原文位置的定量行），同步输出配对 `figures/figN.csv`（列含 `bibKey`、材料/体系、指标数值与单位、测试条件、原文位置页码/表号/图号），绝不凭眼量别人曲线凑数、不手抄进脚本硬编码。
- **可复现与登记**：出 `figures/figN.svg` + `.png`（可单独成图，也可作为一块子图拼进 `assemble_panels.py`，做子图时不自带 `(a)` 字母），在 `figures/manifest.json` 登记脚本并跑 `fig_lint.py` + `fig_check.py`。
- **条件可比与图注**：电解液、载量、温度等条件不同时分面或用标记形状区分并在图注写明，不跨条件混算排名；图注写 `Data compiled from [@键1; @键2; ...]`（综述作者基于公开数据自绘，无需转载许可）。

## 写进初稿与复查

- 拼成：`![...](../figures/figN.png)`，图注用 `figN.md`
- 仅引用：不插图，写「见 [@key] Fig. n」
- **禁止**在稿里写「Figure N（待绘制）」充产出。计划是「拼」但裁失败 → 降级为仅引用并记 `figures/README.md`，不要留空占位。
- **来源清单 `figures/sources.md`（2026-10-24）**：拼图是从 PDF 裁的，作者投稿前要去期刊换高清原图、申请转载许可，得知道每块从哪来。裁每块时用 `--label` 写它在原文里的编号（`Fig. 2(b)`、`Scheme 1`），文件名按 `<bib键>-fig2b.png`（或 `--key` 指定）——脚本在每块旁边落一份来源记录 `<块>.json`（bib 键、原图编号、PDF 页码、裁框）；拼板脚本在 `figN.png` 旁边落 `figN.json`（新编号对应哪块）。全部拼完跑 `python3 scripts/figure_sources.py --figures figures --bib references.bib`，生成 `figures/sources.md`：每张图的论点，每块的原文（作者、年份、期刊卷页、题名）、DOI 链接、原图编号与 PDF 页码、裁框、本地 PDF。拼进拼板的本综述自绘示意图（`schematic-forge`）或跨文献重绘数据图（`figure-forge`）会由 `figure_sources.py` 与 `figure_permissions.py` 自动从 `figures/manifest.json`（或同目录 `figure.json`）识别并标为「本综述自绘/重绘（无需申请）」，**禁止**给自绘/重绘子图伪造挂在某篇文献 `bibKey` 下的假 `.json` 来源文件。技能脚本外从文献 PDF 裁的块才手写同格式的 `.json`。
- `figures/README.md` 一张图一节：**每节标题下必须直接嵌入相对路径预览图**（如 `![Figure 3](fig3.png)` 或 `![Figure 1](fig1/fig1.png)`，让人在 Mesa 点开「查图清单」就能逐图目检并点进大图灯箱，绝不只写纯文字文件名），接着写论点一句、每块一行（新编号｜来源 [@键] Fig.n 子图｜裁法：`--panel` / `--box` 坐标 / `--erase`）、去掉的块和原因、**待人工确认**。Agent 读 PNG 经常只拿到地址、看不全一批图，不得把「已目检」写进完成标准。人没看过 PNG，拼图就还是待确认。

## 完成标准

计划里每条「拼」要么有可重跑的 `figN.png` + 源清单，要么已降级并写原因。裁错比漏裁有害。人没看过 PNG 不得把拼图标成定稿。

- 写作约定：不使用彩色 emoji；强调标记用「注意：」或单色 ⚠（U+26A0 U+FE0E）。

---

理念参考：Yuan1z0825/nature-skills（Apache-2.0）nature-figure 的「先立论点 / 多面板对齐 / 人眼终检」；K-Dense-AI/scientific-agent-skills（MIT）scientific-visualization 的「不改数据像素、保留原图、不上采样装细节」；figure-forge 的投稿栏宽与 dpi（本技能不重复那张规格表）。内容按 Mesa 综述裁拼流程重写，不生成他人实验图。
