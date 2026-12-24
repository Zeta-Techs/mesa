# 换原图与转载许可

拼图里的块裁自别人论文的 PDF，投稿前作者要换成出版社原图、申请转载许可。**许可只能作者本人申请**，你不代办，也不代填状态。

- 定稿步跑 `python3 scripts/figure_permissions.py --figures figures --bib references.bib`，写 `submission/figure-permissions.md`：每块的原文、原图编号、出版社、许可、要不要申请、去哪申请、图注出处写法、状态栏。CC BY / CC0 标「无需申请」；带 NC、ND 的和非开放获取的标「待申请」。出版商的文本挖掘许可（TDM）不是转载许可。没有拼图也写这份，注明无需申请。联网失败加 `--offline`，全部按待申请写并在报告里说明。
- 作者下载的高清原图放项目根 `papers/figure-originals/`。`extract_figure.py --pdf` 可以直接收图片（png / jpg / tif），按 `figures/sources.md` 记的同一块重裁、重拼，再重跑来源和许可两份清单，重渲稿件。
- 拿到许可后，图注按许可回执改出处，清单里给的只是建议写法。
- 不是用脚本从文献 PDF 裁的块，手写同格式的 `<块>.json`（bib 键、原图编号、PDF 页码、裁框）。
