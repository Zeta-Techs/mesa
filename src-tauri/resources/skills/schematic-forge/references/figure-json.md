# figure.json 语法与图元

写图纸时查这一份。两份范例可以直接改着用。

**范例 A（顶刊零 AI 像素机理图：Blender 3D 底图 + 自动 `.png.json` 锚点 + 极简无框叠层）**：

```json
{
  "name": "her-mechanism",
  "canvas": {"width_mm": 183, "height_mm": 100, "purpose": "journal", "background": "#FFFFFF"},
  "theme": {"palette": "nature-reviews", "base_pt": 6.8, "line_pt": 0.6},
  "elements": [
    {"id": "p-hero", "type": "hero_panel", "x": 3, "y": 4, "w": 112, "h": 92,
     "src": "assets/interface_illus.png", "fill": "none", "stroke": "none",
     "hero_margin_mm": [8, 4, 8, 6],
     "source": {"kind": "blender", "script": "analysis/build_scene.py"}},
    {"id": "lbl-a", "type": "text", "x": 4, "y": 4, "w": 80, "h": 5, "pt": 7.5, "align": "left",
     "text": "**a**  Interfacial H_{2}O cleavage & H^{*} spillover"},
    {"id": "sp-arrow", "type": "arrow", "from": "p-hero@mo_site", "to": "p-hero@ni_site",
     "bend": 0.28, "stroke": "accent", "stroke_pt": 1.0, "label": "H^{*} spillover",
     "coupled_in": [{"label": "H_{2}O + e^{-}", "t": 0.22, "side": -1, "stroke": "primary"}],
     "coupled_out": [{"label": "OH^{-}", "t": 0.42, "side": -1, "stroke": "secondary"}]},
    {"id": "c-mo", "type": "callout", "x": 6, "y": 82, "w": 38, "h": 8, "target": "p-hero@mo_site",
     "stroke": "primary", "stroke_pt": 0.55, "text": "**MoO_{2} terrace**\nH_{2}O cleavage", "pt": 6.2},
    {"id": "div-v", "type": "line", "from": [117, 6], "to": [117, 94], "stroke": "#D5DBE0", "stroke_pt": 0.45},
    {"id": "p-dg", "type": "energy_steps", "x": 120, "y": 4, "w": 60, "h": 46, "fill": "none", "box_stroke": "none",
     "title": "**b**  Free-energy profile", "ylabel": "ΔG (eV)", "xlabel": "Reaction coordinate",
     "step_labels": ["H_{2}O^{*}", "TS", "H^{*}", "1/2 H_{2}"], "smooth_ts": true,
     "series": [
       {"label": "MoO_{2}", "levels": [0, 0.86, -0.38, 0], "color": "muted", "dash": "dash"},
       {"label": "Ni/MoO_{2}", "levels": [0, 0.34, -0.09, 0], "color": "accent"}
     ],
     "barrier": {"series": 1, "step": 1, "text": "0.34 eV"}}
  ]
}
```

**范例 B（顶刊纯白留白精修风 `editorial-minimal`：细灰横线 + 精致色标条 + 细竖分割，零灰框模板感）**：

```json
{
  "name": "editorial-dual-column",
  "canvas": {"width_mm": 183, "height_mm": 64, "purpose": "journal", "background": "#FFFFFF"},
  "theme": {"palette": "editorial-indigo", "base_pt": 6.8, "line_pt": 0.55},
  "elements": [
    {"id": "ha-rule", "type": "line", "decorative": true, "from": [2, 4], "to": [88, 4], "stroke": "#DCE3EA", "stroke_pt": 0.65},
    {"id": "ha-tab", "type": "box", "decorative": true, "x": 2, "y": 3.45, "w": 11, "h": 1.1, "fill": "accent", "stroke": "none"},
    {"id": "ha-ttl", "type": "text", "x": 2, "y": 6, "w": 86, "h": 5.2, "pt": 7.4, "align": "left", "color": "accent", "text": "**a**  Baseline Mechanism"},
    {"id": "card1", "type": "box", "x": 2, "y": 14, "w": 84, "h": 42, "fill": "#FFFFFF", "stroke": "#DCE3EA", "stroke_pt": 0.55, "radius": 1.4, "text": "Open-air pure white card"},
    {"id": "div-mid", "type": "line", "decorative": true, "from": [91.5, 4], "to": [91.5, 58], "stroke": "#DCE3EA", "stroke_pt": 0.5},
    {"id": "hb-rule", "type": "line", "decorative": true, "from": [95, 4], "to": [181, 4], "stroke": "#DCE3EA", "stroke_pt": 0.65},
    {"id": "hb-tab", "type": "box", "decorative": true, "x": 95, "y": 3.45, "w": 11, "h": 1.1, "fill": "primary", "stroke": "none"},
    {"id": "hb-ttl", "type": "text", "x": 95, "y": 6, "w": 86, "h": 5.2, "pt": 7.4, "align": "left", "color": "primary", "text": "**b**  Operando Verification"},
    {"id": "card2", "type": "box", "x": 95, "y": 14, "w": 84, "h": 42, "fill": "#FFFFFF", "stroke": "#DCE3EA", "stroke_pt": 0.55, "radius": 1.4, "text": "Pure white panel with thin border"},
    {"id": "arr12", "type": "arrow", "from": "card1:right", "to": "card2:left", "stroke": "primary", "stroke_pt": 0.75}
  ]
}
```

## 语法

- **单位与叠放**：坐标、宽高一律**毫米**；字号、线宽用 pt；列表后画的在上。富文本支持 `\n` 分段、`**粗体**`、`_{下标}`、`^{上标}`（粗体里可套上下标）。
- **6 套顶刊验证配色（`theme.palette`）**：
  - `editorial-indigo`（深海靛蓝 `#173A5E` + 琥珀金 `#C87D23` + 矿物青绿 `#217E74` + 钴灰蓝 `#2E6F9E` + 极细灰线 `#DCE3EA`，适合纯白极简精修风与 PBR 3D 混排）
  - `nature-reviews`（深海蓝 `#1B4F72` + 珊瑚橙 `#D35400` + 鼠尾草绿 `#2E8B57` + 暖灰底 `#F7F9FA`）
  - `chem-rev-mineral`（岩青 `#2C3E50` + 琥珀金 `#D4AC0D` + 绛紫 `#7D3C98` + 青瓷 `#148F77`）
  - `jacs-vibrant`、`cell-pastel`、`science-clean`（`python3 scripts/style_profile.py --list-palettes` 查看详情，`--preset <名>` 可导出）。颜色支持 `primary@12`（12% 浅色衬底）；大面积背板只用 8%–15% 淡色，高饱和色留给活性中心与主反应流。
- **三明治主视觉面板（`hero_panel`）**：
  - 支持纯白无框嵌入或柔和圆角背板 + 居中留边嵌入无字底图 `src`（`hero_margin_mm` 留出四周标注空白）。
  - `anchors` 定义底图上的 `0.00..1.00` 归一化位点坐标（按图片实际落点换算毫米坐标）；若同目录存在伴生锚点文件 `<src>.json`（例如 `blender-research` 自动导出的 `assets/cell.png.json`），脚本自动合入其中的 `anchors`（图纸内手写同名键优先）。
- **连线端点与端口语法（`from` / `to` / `target`）**：
  - `元素 id`（如 `"z1"`）：自动选最近边中点；
  - `元素 id:side`（如 `"z1:bottom"` / `"z1:top"` / `"z1:left"` / `"z1:right"` / `"z1:center"`）：指定连接该元素某条边中点或中心（等效于 `from_side`/`to_side`）；
  - `hero_id@锚点名` 或 `["hero_id", nx, ny]`：精准指向 `hero_panel` / `image` 底图上的原子、界面或气泡位点；
  - `[x, y]`：直接毫米坐标。
- **弯曲贝塞尔与反应耦合箭头（`arrow` / `coupled_arrow` / `curve`）**：
  - `"bend": 0.25`（或 `"curve": 0.25`）：二次贝塞尔弧线（正数向上/左拱起，负数向下/右弯曲；也可显式给控制点 `"via": [cx, cy]`），用于电子转移、中间体溢流、催化循环与闭环反馈；独立曲线元素 `"type": "curve"` 可接 `from`/`to` 或 `points`（3 点二次贝塞尔、4 点三次贝塞尔、≥5 点平滑样条，配 `"head": "end"` 可带箭头）；
  - `"coupled_in"` / `"coupled_out"`：在主反应箭头 `t`（`0..1`）处按切向顺滑汇入反应物或分叉脱附副产物，每项可配 `label`、`t`、`side`（`1` 或 `-1` 选分叉侧）、`len_mm`、`stroke`。
- **闭合多边形与任意矢量路径（`polygon` / `path`）**：
  - `"type": "polygon"`：给 `"points": [[x1, y1], [x2, y2], ...]`（毫米，`x/y/w/h` 可省），支持 `fill`、`gradient`、`shading: "radial"`、`stroke`、`shadow`，适合画晶胞切面、多面体晶面与能带填充区；
  - `"type": "path"`：给标准 SVG `"d": "M ... C ... Q ... A ... Z"`（毫米坐标，`x/y/w/h` 可省），支持 `fill`、`gradient`、`stroke`、`dash`、`head`，渲染时 SVG 出 `<path>`、PPTX 自动转为原生可编辑 `<a:custGeom>` Freeform 自由曲线（可用数学公式精确生成火山曲线、电子云包络面与势能面）。
- **科学函数曲线与谱峰（`energy_steps` / `volcano_curve` / `dos_lobe` / `spectrum`，或 `sci_curve` + `kind`）**：
  - `energy_steps`：传 `series: [{"label": "...", "levels": [0, 0.42, -0.1, 0], "color": "accent", "ts_peaks": {"0": 0.65}}]`；设 `smooth_ts: true` 自动生成三次贝塞尔平滑过渡态钟形峰，`barrier` 自动画半透明能垒阴影带与数值标注；
  - `volcano_curve`：传 `points`（或左右支斜率）自动生成平滑样条火山曲线，支持曲线下方渐变填充 `fill_under: "primary@16"` 与 3D 径向高光催化剂散点 `markers`；
  - `dos_lobe` / `spectrum`：传高斯或洛伦兹峰 `peaks`（或 `lobes`）：`[{"center": 0.35, "width": 0.08, "amp": 0.72, "shape": "gaussian"|"lorentzian", "color": "accent", "label": "BO_{x}"}]`；`spectrum` 默认极简无纵轴底基线（`minimal: true`、无费米线），直接绘制 *Nature* 风格 XPS / UPS / Raman 谱峰并在 SVG 与 PPTX 双端可编辑；`dos_lobe` 支持费米能级虚线 `ef_x` 与带中心标尺 `d_centers`。
- **3D 径向高光球体与晶格阵列（`sphere` / `shading: "radial"` / `lattice`）**：
  - `ellipse` 加 `"shading": "radial"` 或直接用 `"type": "sphere"` 生成左上高光 3D 立体球（SVG `<radialGradient>` + PPTX 原生径向渐变形状）；
  - `"type": "lattice"`：`"mode": "grid"` 一行铺出 2.5D 周期晶格基底（`nx`, `ny`, `species`, `vacancies`, `dopants`, `bonds: true`），`"mode": "cluster"` 铺出非晶纳米团簇（`count`, `seed`, `bonds: true`）。
- **胶囊标题卡片、渐变、微阴影与色带横幅（`header_card` / `gradient` / `shadow` / `chevron`）**：
  - `box` 或 `header_card` 支持 `"header": {"text": "Stage I", "fill": "primary", "h": 6}`、线性渐变 `"gradient": ["primary@12", "#FFFFFF"]`（或 `{"from": ..., "to": ..., "angle": 90}`）及柔和投影 `"shadow": "soft"`；
  - `"type": "chevron"`：阶段时间线与流程横幅箭头（首块设 `"lead_in": false` 左端平齐，后续块自动带燕尾凹槽互锁）。
- **45° 圆点引出线（`callout`）**：图元居中、文字放四周空白处，给定文字框 `x, y, w, h` 与目标点 `target`（`[tx, ty]` 或 `"hero@site"`），自动绘制白晕圆点锚头 + 45° 斜线 + 水平托线（`●───╱─── Label`）。

## 内置图元

89 个内置 `lib:*`。先查 `scripts/icons/index.json` 或 `python3 scripts/render_figure.py --list-icons`：
- **晶体与表面**：`lib:crystal-slab`、`lib:core-shell-cutaway`、`lib:porous-sponge`、`lib:ni-foam-mesh`、`lib:mof-octahedron`、`lib:single-atom-vacancy`、`lib:catalyst-surface`、`lib:adsorption-site`、`lib:crystal-lattice`、`lib:layered-structure`；
- **反应与物理场**：`lib:h2o-molecule`、`lib:oh-species`、`lib:h2-dimer`、`lib:bubble-cluster`、`lib:built-in-efield`、`lib:electron-arc`、`lib:orbital-hybrid`、`lib:molecule-ball-stick`；
- **装置与表征**：`lib:three-electrode-cell`、`lib:mea-exploded`、`lib:operando-raman-cone`、`lib:fuel-cell`、`lib:reactor`、`lib:fixed-bed-reactor`、`lib:beaker`。

同一张图里用 `colors: {"C1": "#…", "C2": "#…", "C3": "#…"}` 统一到 `theme` 配色。
