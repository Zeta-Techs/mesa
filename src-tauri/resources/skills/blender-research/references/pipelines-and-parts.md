# 渲染管线与构件库

## 两套渲染管线（`scripts/scene_illus.py`）

都是零 AI 像素，用 Standard 色彩管理防洗灰。

- **`style: "illustration"`（顶刊平涂描边风，默认）**：Cycles 相机空间 4 阶平涂 Emission 着色器（关闭降噪保锐利）+ 按印刷栏宽 `fig_width_mm` 自动换算像素宽的双线宽随色 Freestyle 轮廓描边 + 独立扁平接触阴影通道；适合清晰度优先的结构/机理线稿图。
- **`style: "editorial-pbr"`（Nature Energy / Joule 工作室 PBR 质感风，无卡通描边）**：Cycles GPU/CPU 自动探测（Metal/OptiX/CUDA/HIP/CPU）+ 自适应采样 + `OpenImageDenoise` + 均匀中性棚拍环境（零波纹贴图）+ 按场景半径缩放的三点柔和面光 + 透明阴影接收地板；渲染后宿主脚本自动调用 `feather_shadow_edges` 仅羽化画幅外缘极浅阴影像素（`alpha < 50`），确保贴进纯白画布**零隐约灰框接缝**。配套提供 `make_pbr_mat`（缎面金属防白底过曝）、`make_glass_shell_mat`（Fresnel 清透玻璃/蓝宝石窗）、`make_beam_mat`（半透明发光 X 射线/激光束）。
- **成片自检与横竖版防裁边**：`frame_camera` 自动沿屏幕平面二次居中，并按 `sensor_fit="AUTO"` 分别处理横幅（`aspect >= 1`）与竖幅（`aspect < 1`）正交视野，杜绝竖版爆炸图裁顶裁底；渲染完自动用 Pillow 查空图（有效主体 < 0.2%）与四边裁切风险（`edge_clipped`），结果记入 `blender-manifest.json`。

## 9 类构件（`scripts/apparatus_kit.py`）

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

## 锚点文件与一次出多张

- 渲染后由 `world_to_camera_view` 把各构件锚点和自定义 `anchors` 投影成左上角原点的 `[0..1]` 坐标，写进 PNG 旁的 `<图名>.png.json`：`{"anchors": {"site": [nx, ny], ...}}`。
- 几张图共用一批部件时，参数 JSON 顶层写 `"assets": [{"name": "cell", "objects": [...], "anchors": {...}, "camera": {...}}, ...]`，一次出多张，登记在同一份 `blender-manifest.json`。
