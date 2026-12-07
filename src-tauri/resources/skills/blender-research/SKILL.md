---
name: blender-research
description: 用户明确需要科研结构、装置或机制三维示意、或正式期刊投稿需零生成式 AI 像素三维主视觉底图时使用 Blender。内置两套顶刊着色管线（illustration 4 阶平涂描边 + editorial-pbr 工作室真实光影 PBR）、9 类科研构件库与自动像素锚点导出（.png.json 直接对接 schematic-forge）。不替代统计图，不生成伪实验图，不对重要个人工程操作。
outputs: [analysis/build_scene.py, figures/blender-manifest.json]
provides: [blender-research]
---

# 科研 Blender 示意（零 AI 像素 3D + 顶刊插画管线）

> 命令里的 `python3` 指本机 Python 3：**Windows 上改用 `python`**（Windows 的 `python3` 是应用商店占位程序，一运行就失败）；macOS / Linux 用 `python3`。

## 科学与授权边界

- 先确认图要说明什么、数据或结构来源、单位、比例、素材许可和哪些部分仅为示意。
- 没有真实尺寸时明确「非按比例」（`units: "NONE"`），没有原子坐标/网格时不可凭视觉合理性虚构分子或仿真结构。
- 不自动拆工；使用当前步骤或用户声明的子任务。复杂结构须专用脚本和领域人员核对。
- **MCP 与无头 CLI 回落策略**：MCP 仅用于用户明确许可的交互调整，官方 MCP 执行模型代码无 OS 沙箱，禁止默认对个人打开的场景执行。**若 Blender MCP（`localhost:9876`）未启动或连接失败，不要反复重试，立即静默回落无头 CLI 执行**，且**始终**带上 `--background --factory-startup --offline-mode --python-exit-code 1`（绝不接管现有 GUI 场景）。

## 顶刊双渲染管线与科研构件库（随包 `scripts/`）

正式期刊投稿（如 Springer Nature / EER / Elsevier 等限制生成式 AI 图像的期刊）或高质感基金标书需要三维装置/结构/界面主视觉时，优先走本技能产出零 AI 像素透明底 PNG，再交给 `schematic-forge` 的 `hero_panel` 叠加真矢量文字、圆点引出线与反应箭头：

1. **双渲染管线（`scripts/scene_illus.py`，均保持零 AI 像素 + Standard 色彩管理防洗灰）**：
   - **`style: "illustration"`（顶刊平涂描边风，默认）**：Cycles 相机空间 4 阶平涂 Emission 着色器（关闭降噪保锐利）+ 按印刷栏宽 `fig_width_mm` 自动换算像素宽的双线宽随色 Freestyle 轮廓描边 + 独立扁平接触阴影通道；适合清晰度优先的结构/机理线稿图。
   - **`style: "editorial-pbr"`（Nature Energy / Joule 工作室 PBR 质感风，无卡通描边）**：Cycles GPU/CPU 自动探测（Metal/OptiX/CUDA/HIP/CPU）+ 自适应采样 + `OpenImageDenoise` + 均匀中性棚拍环境（零波纹贴图）+ 按场景半径缩放的三点柔和面光 + 透明阴影接收地板；渲染后宿主脚本自动调用 `feather_shadow_edges` 仅羽化画幅外缘极浅阴影像素（`alpha < 50`），确保贴进纯白画布**零隐约灰框接缝**。配套提供 `make_pbr_mat`（缎面金属防白底过曝）、`make_glass_shell_mat`（Fresnel 清透玻璃/蓝宝石窗）、`make_beam_mat`（半透明发光 X 射线/激光束）。
   - **成片自检与横竖版防裁边**：`frame_camera` 自动沿屏幕平面二次居中，并按 `sensor_fit="AUTO"` 分别处理横幅（`aspect >= 1`）与竖幅（`aspect < 1`）正交视野，杜绝竖版爆炸图裁顶裁底；渲染完自动用 Pillow 查空图（有效主体 < 0.2%）与四边裁切风险（`edge_clipped`），结果记入 `blender-manifest.json`。
2. **高频科研构件库与纯 `bmesh` 精密原语（`scripts/apparatus_kit.py`）**：
   - 内置 **9 类**纯 `bmesh` 参数化构件，全部自动返回命名 3D 锚点：
     - `three_electrode_cell`（三电极电解池：`we_tip`、`ce_tip`、`re_tip`、`electrolyte_surface`、`bubbles`）
     - `flow_cell`（流动池 / AEMWE 膜电极展开堆叠：`anode_plate`、`membrane`、`catalyst_layer`、`cathode_plate`、`inlet`、`outlet`）
     - `vacuum_chamber`（CF 法兰原位表征腔体：`chamber_core`、`cf_flange_top`、`optical_window`、`uhv_transfer`、`sample_stage`）
     - `sample_vial`（电解液取样瓶 / ICP 进样瓶：`vial_body`、`liquid`、`cap`，配合电化学/ICP 溶出检测物理指代）
     - `operando_coin_cell`（原位 XAS/XRD 开窗纽扣电池爆炸图：`top_case`、`optical_window`、`cathode`、`separator`、`anode`、`spacer`、`wave_spring`、`bottom_case`、`xray_beam`）
     - `layered_tmd_interface`（2H-MX2 阴离子空位层状材料 / 掺氮石墨烯异质结界面：`graphene_base`、`tmd_layer`、`vacancy_site`、`substitution_site`）
     - `layered_stack`（多层异质结/核壳阶梯剖面，自定义 `options.layers`，自动输出各层与界面锚点）
     - `electrode_interface`（固-液催化界面 + 表面活性位 + 吸附物种：`substrate`、`active_site`、`adsorbate`、`electrolyte`）
     - `crystal_lattice`（三维周期球棍晶格，支持 `nx`/`ny`/`nz`、`vacancies`、`dopants`）
   - 手写自定义脚本可直接复用公共纯 `bmesh` 机加工/原子构建函数：`link_crisp_bmesh`（二面角切分防波纹）、`make_bevel_box`（先缩放后倒角）、`make_bevel_cylinder`、`make_washer_ring`（满环或扇形剖切中空环）、`make_wave_spring`、`make_torus_ring`、`make_hex_graphene_sheet`、`make_layered_tmd_sheet`。
3. **自动像素锚点交接（无缝对接 `schematic-forge`）**：
   - 渲染完成后，脚本调用 `world_to_camera_view` 自动把所有构件锚点与自定义 `anchors` 投影为左上角原点 `[0..1]` 归一化坐标，写出同目录 `<图名>.png.json`（格式 `{"anchors": {"site": [nx, ny], ...}}`）。
   - 在 `schematic-forge` 的 `figure.json` 中把 `hero_panel.src` 指向该 PNG（且同目录带着 `<图名>.png.json`）后，**无需手读坐标网格**，连线和 `callout` 可直接写 `"p-hero@we_tip"` 精准锁点。
4. **多图复用批量资产清单（`assets` 数组）**：
   - 当一篇论文有多张示意图共用一批 3D 部件时，在参数 JSON 里用顶层 `"assets": [{"name": "cell", "objects": [...], "anchors": {...}, "camera": {...}}, ...]` 一次批量产出多张透明底 `<name>.png`、配对 `<name>.png.json` 与 `<name>.blend`，统一登记到同一份 `blender-manifest.json`。

## Blender 4.x / 5.x 避坑规范（手写自定义脚本时必守）

- 剖切/挖槽**禁止**叠加 `SOLIDIFY` + `BOOLEAN`（Blender 5.x 布尔静默失效且易产生非流形破面），一律改用纯 `bmesh` 删面、半圆柱/阶梯层或 `apparatus_kit.make_washer_ring(..., theta0=..., theta1=...)` 构造。
- **平端面平滑发黑/径向波纹伪影修复**：机加工金属壳、圆柱电极和玻璃管在整网 `use_smooth = True` 时会在平端面出现星形条纹，必须走 `apparatus_kit.link_crisp_bmesh(name, bm, mat, split_deg=32.0)`（先 `recalc_face_normals`，再按 30°–35° 二面角 `split_edges`），平端面绝对平直、弧面丝滑。
- **先缩放后倒角**：非等比长方体做 `bmesh.ops.bevel` 前必须先把顶点坐标乘以实际 `(sx, sy, sz)` 再倒角（直接复用 `apparatus_kit.make_bevel_box`），否则倒角会被各向异性压扁。
- **白底 PBR 金属与玻璃参数**：纯白画布下金属（如 Mg/Al/不锈钢/溅射金）不宜用极低粗糙度镜面（容易过曝成刺眼白块），推荐缎面拉丝感（`roughness = 0.28–0.40`, `metallic = 0.58–0.88`, `coat = 0.04–0.06`）；玻璃管/蓝宝石窗优先用 `scene_illus.make_glass_shell_mat`（Fresnel `LayerWeight` + `Transparent` 混合），透视清晰且边缘立体。
- **纯白画布阴影底板防灰框接缝**：Cycles `is_shadow_catcher` 渲染出的透明 PNG 在画幅最外缘可能带极淡的 `alpha = 5–25` 地板噪点，嵌入纯白画布会露出隐约方框；渲染后务必调用 `scene_illus.feather_shadow_edges(png)` 仅对边缘极浅阴影（`alpha < 50`）平滑羽化归零。
- 调用 `bpy.ops.object.modifier_apply` 前必须先绑定 `bpy.context.view_layer.objects.active = obj` 并选中该对象（直接复用 `apparatus_kit.apply_modifier_safe(obj, mod_name)`）。
- 环境光**禁止**使用 `ShaderNodeTexWave` 等条纹程序纹理（会在金属和玻璃表面产生斑马纹反射伪影），统一用纯浅灰/中性白均匀背景光 + 三点柔和面光/日光。
- 相机优先使用 `scene_illus.frame_camera(..., ortho=True, margin=0.16)` 按包围盒投影二次居中并兼容竖版 `aspect < 1` 留白构图，杜绝主体裁边。

## 可重建交付

- 简单示意或多部件批量资产可从随包 `scripts/build_scene.py`（搭配 `scene_illus.py`、`apparatus_kit.py`）开始，复制至项目 `analysis/` 并按已批准参数调整。
- 参数 JSON 必含 `kind="schematic"`、`units`（`METRIC`/`IMPERIAL`/`NONE`）、`provenance`、`limitations`，以及单场景 `objects` 或批量 `assets`。
- 先 `python3 analysis/build_scene.py --params scene.json --validate`，这仅验证参数结构，不表示科研内容正确。
- 确认后用 `--params scene.json --blender <绝对路径> --output <新的工作区产物目录>` 后台运行；不覆盖旧运行目录。
- 交付脚本、冻结参数、`.blend`、`.png`、`.png.json`（锚点）、`render.log` 和 `blender-manifest.json`（来源、单位、版本、哈希、边缘裁切自检与待人工项）。
- 工程和大二进制放 `TASK.md` 产物目录，小成图、锚点文件与 `blender-manifest.json` 放 `figures/` 并登记提货单。
- 人工核对结构/标尺/图注/素材来源，确认「示意」标签及与稿件论断一致，再记科研验收。

复跑验证参数和关键几何关系；不同渲染器/硬件不承诺逐像素一致。未跑成功或未审图如实记未验证。
