# 拼组图、复刻、课题组风格

## 组图（拼版）

把数据图、示意图、照片拼成一张 (a)(b)(c)：图纸里每块写 `{"id": "pa", "type": "figure", "x": …, "y": …, "w": …, "h": …, "src": "../fig2-ablation.svg", "label": "a"}`；顶层 `"panel_labels": {"pt": 8, "bold": true}` 统一面板字母。检查脚本会按缩放后的尺寸查每块里最小字号、同排字母是否在一条线上。照片与已发表数据图块**只许整体缩放、`crop: [x, y, w, h]`（像素）裁去扫描黑边或外缘空白，严禁涂抹修改数据区像素**；若原图自带内部 `(a)(b)` 字母，裁切或编号时避免与新面板标签重影。画布宽按目标期刊栏宽。
单张数据图要进组会 PPT：`python3 scripts/render_figure.py --wrap figures/fig2.svg`（出 `figures/fig2-slide/`，SVG 嵌在 PPTX 里、标题和图注是文本框）。

## 复刻：把已有图拆成可编辑（用户给一张图要「拆开能改」）

只有能看图的模型才做，看不了图就直接说做不了。
1. `python3 scripts/measure_text.py <原图.png> --width-mm <成品宽>` 量出每行文字的位置、字号（按墨迹高度换算，同级聚成一组统一字号）→ `figures/<图名>/measure.json`；文字内容由你看图读出，填进图纸。
2. 图标：`asset_sheet.py` 的思路——让出图模型改图「把原图里的图标原样摆到品红底素材板上，不美化、不加字」，再 split；纯色 / 渐变背景用框重建，不调模型。
3. 渲染后 `python3 scripts/overlay.py <原图.png> figures/<图名>/<图名>.png` 出叠图对比与偏差最大的区域，只修对不上的那几处。
4. 复刻别人已发表的图只作风格参考或附出处，不当原创交付。

## 课题组风格（与数据图共用）

`python3 scripts/style_profile.py figures/ --out figures/style-profile.json --mplstyle figures/group-style.mplstyle` 从项目已有的论文图（SVG / PDF / PNG / JPG）归纳配色、字体、字号、线宽以及数据图边框/刻度/面板字母风格，同时生成示意图可用的 `theme`、数据图可用的 `data_plot` 与 `.mplstyle`；也可 `--preset nature-reviews` 直接选用顶刊预设。用户手调完满意的成品图后，可用 `python3 scripts/style_profile.py <成品图> --update figures/style-profile.json --mplstyle figures/group-style.mplstyle` 反哺更新风格卡。拿给用户确认；用户觉得对，可以在 Mesa 里把它记进项目知识「已定」——你不能自己写项目知识。
