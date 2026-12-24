---
name: review-figures
description: 综述文献图拼板。当综述初稿按大纲用图计划需要从论文 PDF 裁源图、组 panel，或不能拼时改为引用 Fig.n 时使用。裁切 fail-closed；排版用随包脚本，不改源图数据含义。
inputs: [outline.md, notes/, papers/]
outputs: [figures/]
provides: [review-figures]
---

# 综述文献图拼板

把别人论文里的子图变成综述用图：**先裁准，再排齐**。裁哪一块只认大纲的用图计划和笔记登记过的可引用图。不重绘曲线、不做非等比拉伸（比例尺会失真）、不改源图像素。裁错比漏裁有害。

按需再读：

- `references/cropping.md`：动手裁图前读——脚本顺序、退出码、怎么看图不把对话撑爆。
- `references/permissions.md`：定稿步写转载许可清单，或人放来出版社原图要重裁时读。

命令里的 `python3` 在 Windows 上换成 `python`。

## 按计划分四种

| 计划 | 怎么做 | 图注怎么写 |
|---|---|---|
| 拼 | 本技能：从研究论文裁子图拼成一张 | 逐块 `Adapted from Fig. 2b of [@键]` |
| 重绘 | figure-forge：从 `notes/extraction.md` 用脚本画跨文献综合图 | `Data compiled from [@键1; @键2]` |
| 自绘 | schematic-forge 画示意图；三维结构用 blender-research | 写明 schematic，`Summarized from [@键]` |
| 仅引用 | 不插图，正文写「见 [@键] Fig. n」 | — |

没有计划行就停，在报告里写缺计划，不扫笔记自行拼。用户在对话里点名了哪篇哪块、说什么论点，那就是计划。旧大纲只写了整张的，按可引用图和论点自己挑子图，挑法写进 `figures/README.md`。

## 一张拼图说一个论点

- 每张先写一句论点：读者看完相信什么。写不出就不拼。
- 至少 2 块、至少来自两篇，各取**撑这个论点的那一块**，不把几篇的整张多联图并排。只靠一篇撑的论点不拼。
- 上限由印出来读不读得清决定：双栏 17 cm 一行约 3 块、单栏 8.5 cm 一行 1–2 块，每块不窄于 3.5 cm，整张不高过 23 cm。9 块排 3×3；放不下就按子论点拆成两张。
- **只从研究论文取块**。综述（`kind=review`）里的图多半是转引，不裁不拼：要数据就追到原始论文，要总结思路就改自绘。换了什么写进 README。

## 裁

源 PDF 可能在项目根 `papers/`，也可能在 Zotero 的只读路径。先跑 `lit_records.py pdfs --root <项目根>` 拿真实路径，或查 `papers/included.json` 的 `pdf` 字段，不要只扫 `papers/` 就判「没有 PDF」。只有补充材料的不算正文。

用 `scripts/extract_figure.py`，步骤见 `references/cropping.md`。拿不准就不要猜：裁不准、题注对不上、会裁成整页的那一块去掉；剩不到两块，整张改成「见 [@键] Fig. n」，原因写进 README。不截网页，不靠放大假装清楚，不用文生图重画别人的数据图，也不凭眼估曲线重描。

原图的子图字母用 `--erase` 抹掉，只留新编号 (a)(b)(c)；抹不掉就保留，图注写清对应关系。

## 排

```bash
python3 scripts/assemble_panels.py --out figures/fig2.png --width-cm 17 --inputs figures/src/a.png figures/src/b.png figures/src/c.png
python3 scripts/assemble_panels.py --out figures/fig4.png --width-cm 17 --rows "a.png b.png c.png" "d.png e.png f.png"
```

一行最多 4 块，第 5 块起用 `--rows`。默认同一行等高。扁宽图和近方图非同排不可、近方图会被挤到 3.5 cm 以下时才加 `--align-width`；它警告留白过大，就改回默认或分行。退出码 3 是印出来读不清：少放几块，或拆成两张；提示收窄 `width` 就照做，免得图注压到页脚。不给某一篇特意放大。

图注写进 `figures/figN.md`：先一句论点，再逐块写画了什么和来源——`(a) η₁₀ of Ru@Ni–B versus controls in 1 M KOH. Adapted from Fig. 2b of [@key1].` 论断进图注，不进图内。

## 重绘和自绘的底线

- **重绘**是综述里最有分量的图：把多篇已核验的数据放进同一坐标系。每个点都来自 `notes/extraction.md` 或已核对原文位置的笔记，同时输出 `figures/figN.csv`（键、体系、数值与单位、测试条件、原文位置）。条件不同的分面或用标记区分，不混在一起排名。登记进 `figures/manifest.json`，跑 `fig_lint.py` 和 `fig_check.py`。
- **自绘**按 schematic-forge 出可编辑的 PPTX + SVG，不自己写 matplotlib 或 SVG 字符串脚本凑。先定风格参照：用户点名的图、项目里已有的图或 `figures/style-profile.json`，都没有就问一句；同一篇综述用同一套配色。不含实验数字。缺依赖就请人在「设置 → 依赖」补装，不退回手写脚本。
- 自绘图作为一块拼进拼图时，块里不带 (a)(b) 字母和标题。

## 收尾

- 裁每块时用 `--label` 写它在原文里的编号，文件名写 `<bib键>-fig2b.png`。拼完跑 `python3 scripts/figure_sources.py --figures figures --bib references.bib`，生成 `figures/sources.md`。自绘和重绘的块脚本会自动标「无需申请」，不要给它们伪造来源记录。
- `figures/README.md` 一张图一节：标题下**直接嵌预览图**（`![Figure 3](fig3.png)`），接着写论点、每块来源和裁法、去掉的块和原因、「待人工确认」。
- 正文插 `![图注](../figures/figN.png)`。不写「Figure N（待绘制）」。

## 完成标准

- 每条计划都有着落：有图、有来源；做不成的已改成引用并写了原因。
- 你读图不能代替人看图：不写「已核验」「内容正确」，人没看过之前都是待确认。
- 不用彩色 emoji，强调写「注意：」。

---

理念参考：Yuan1z0825/nature-skills（Apache-2.0）nature-figure 的「先立论点 / 多面板对齐 / 人眼终检」；K-Dense-AI/scientific-agent-skills（MIT）scientific-visualization 的「不改数据像素、保留原图、不上采样装细节」；figure-forge 的投稿栏宽与 dpi。内容按 Mesa 综述裁拼流程重写，不生成他人实验图。
