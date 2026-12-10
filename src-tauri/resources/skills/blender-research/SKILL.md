---
name: blender-research
description: 用户明确需要科研结构、装置或机制三维示意、或正式期刊投稿 / 基金标书需零生成式 AI 像素三维主视觉底图与成套素材时使用 Blender。内置两套顶刊着色管线（illustration 4 阶平涂描边 + editorial-pbr 工作室真实光影 PBR）、9 类科研构件库、自动像素锚点导出（.png.json 直接对接 schematic-forge），以及成套素材批量管线（numpy 原子几何生成器、按元素合并的原子渲染、介尺度与测量装置工具、逐件子进程出图 + manifest + 白底预览拼图、SVG 线条图标脚本）。不替代统计图，不生成伪实验图，不对重要个人工程操作。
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

## 成套素材批量管线（手写脚本模式，随包 `scripts/`）

一套图要很多件零 AI 像素素材（原子模型、介尺度示意、测量装置、流程图标）、并由人自己拼图加字时，走这条管线；单张图或参数 JSON 能描述的场景仍用 `build_scene.py`。

1. **原子几何（宿主侧 numpy，`atom_geom.py`）**：只按标准结构参数算坐标，不读外部结构文件或图片。
   - 晶格：`rocksalt`（位点奇偶法，晶胞面闭合）、`crystal_block`（任意晶格 + 基元）、`miller_family` + `truncate_by_planes` 截角纳米晶；
   - 冠状 S₈：`s8_crown` 解析几何（由键长、键角定半径与上下层高度，二面角算出来约 98.8°）；
   - 链：`nerf_chain` 用 NeRF 内坐标（键长、键角、二面角）逐原子建链；
   - 小分子：`relax` 用简谐键长 + 简谐键角 + 软排斥弛豫（解析梯度、回溯步长），只作示意几何，不是力场或 DFT 结构；
   - 氢：`add_hydrogens` 按四面体方向放 H，只连一个重原子的甲基、羟基做转角扫描避碰；
   - 输出 `<名>.xyz`（VESTA / Avogadro 可开）+ `<名>.json`，`geometry_report` 写键长、键角最大偏差与最近非键距离（查碰撞）。`python3 atom_geom.py demo <目录>` 出一组通用示例，`selftest` 自检解析梯度与几何。
2. **原子渲染（Blender 侧，`atoms_blender.py`）**：`build_atoms` 按元素把全部球合并成一个网格，键从中点劈成两段、各随端点元素着色并同样按元素合并——上千个原子也只有十来个对象，比逐个建对象快一个数量级。合并用 `instance_mesh`：模板球 / 模板圆柱只建一次，numpy 复制顶点后一次写入网格，耗时随原子数线性增长。`ELEMENT_STYLE` 是全套素材共用的元素配色与显示半径，已避开常见撞色（如 Mg 绿、N 蓝，不让两者都是蓝色）；同一张图里的元素先跑 `python3 atoms_blender.py <元素...>` 查色差过近的组合，撞了用 `colors` 覆盖。
3. **介尺度与装置工具（`asset_kit.py`）**：`lathe`（(r, z) 轮廓旋转体，`seg_mat` 逐段指定材质，做外钢内镀金的壳体等）、`heightfield_block` + `nodular_surface`（高度场块体与结节状表面，做钝化层、沉积层）、`convex_hull_2d` + `hull_prism`（孔道填充相的凸包棱柱）、`hex_rod_centres` + `rod_array` + `anchor_particles_on_rods` + `place_particles`（有序介孔碳棒阵与壁锚定颗粒）、`dilute_pellet` + `fluorescence_xas`（测量几何）、`box` / `cylinder` / `place_at`（原点建模再设 `matrix_world`）、`audit_transparency`（透明底材质自检）。
4. **逐件出图（`asset_pack.py` 模板 + `render_batch.py`）**：把 `asset_pack.py` 复制到项目 `analysis/`，改 `REGISTRY` 与 `ATOMIC`；`python3 render_batch.py --root <素材目录> --script analysis/asset_pack.py [编号...]` 每件单独起一个无头 Blender 子进程，渲完只对带地面阴影（`floor=true`）的件做边缘羽化，跑空图 / 裁边自检，统一写 `3d/blender-manifest.json`（哈希、来源、局限、`generative_ai_pixels: false`、`human_review: pending`），最后把每张透明 PNG **合成到白底**拼成 `3d/preview_contact_sheet.png` 供人工审图。
5. **SVG 线条图标（`icon_kit.py`）**：脚本手写几何，64×64 viewBox、统一线宽与线色、元素色与三维素材一致；`write_icons` 用 `rsvg-convert` 转 PNG，`lint` 查 viewBox、线宽统一、无文字 / 位图 / 外链。审图时注意：吸脱附等温线要画出滞后环（`isotherm_type_iv`），雪花每条主臂要有 60° 分枝（`snowflake`），不能画成星号。

交付时每件素材都附可编辑源文件（`.blend`、`.svg`、几何与出图脚本），素材本身不写标注文字，标注由作者在拼图时加。

### 一套素材的设计思路（先定规范，再出图）
1. **先把素材清单对位到图**：每件写清用在哪张图、哪个位置、要说明什么关系（结构、测量几何、对照差异），没有落点的不做；同一结构要用在多处时出多个视角，不复制多份模型。
2. **全套统一四件事**：
   - 配色：同一元素、同一部件全套同色（`ELEMENT_STYLE` + 项目 `COL` 一张表）；
   - 视角族：等轴测件统一方位角约 −30° 至 −35°、仰角 20° 至 30°，正交相机；端面、俯视等特写单列；
   - 光照：同一套 `setup_editorial_pbr_scene` + `add_studio_lights`；
   - 比例语义：原子件 `units=NONE`、显示半径；装置件用毫米并注明「尺寸为示意」。

   四件事统一了，拼到一张图里才不显得东拼西凑。
3. **几何先在宿主侧算完、测完**：结构生成与自检是 0.1 秒级，一次 Blender 渲染要半分钟以上。键长偏差、碰撞（最近非键距离）、颗粒穿插这类问题都在宿主侧调到报告无异常，再进 Blender。
4. **选能说明关系的视角，不选单纯好看的视角**：六方堆积用沿棒轴的端面正交视图；测量几何用能同时看见入射束、样品倾角和探测器的斜俯视；内壁镀层用能看见内壁的高仰角。
5. **素材不写字、不加箭头**：文字、引出线、箭头留到拼图时用矢量加（`schematic-forge` 或作者自己），素材只交透明 PNG 和可编辑源文件。
6. **通用与课题专属分开**：通用建模函数留在技能脚本；课题的结构、尺寸、配图编号只写在项目自己的 `asset_pack.py` 副本里。

### 审图清单（看白底预览拼图，逐件过）
- **原子件**：配色与图例一致，并跑过 `palette_conflicts`；离子晶体的空间填充用 `radii="ionic"`——默认共价半径会让阳离子比阴离子大（MgO 里 Mg 球比 O 球大一倍），与化学直觉相反；半键颜色随端点元素；`geometry_report` 的最近非键距离没有异常小的。
- **介尺度件**：棒阵至少 3 行；颗粒在主视角里看得见（随机放置后数一下可见数量，太少就换种子或加密度）；填充相真透明，能透过它看见骨架。
- **装置件**：束流起止合理（荧光法不画透射束，开窗件的束流穿过窗口）；角度关系正确（样品 45°、探测器 90°）；**带伸出光束或悬空部件的件不配地面阴影**——阴影地板会垫在最低的光束末端，主体悬空、影子脱开。
- **全部**：meta 里的 `check.warnings` 与 `material_warnings` 为空。`edge_clipped` 若是地面阴影贴边，就放大取景留白（`asset_pack.py` 对带阴影件用 0.13），不要忽略；人审完再把 manifest 里的 `human_review` 改成已审。

### 耗时与排障
- 参考耗时：1400–1700 px、64 采样、Cycles，单件约 35–60 秒（同机另有 Blender 在渲时）。审稿阶段用 32–64 采样，定稿再升到 128 以上。
- **一件久久不出图，先看它卡在哪**，不要盲等，也不要反复重启：macOS 用 `sample <pid> 1`，Linux / Windows 用 `py-spy dump --pid <pid>`。栈停在 `bmesh` 操作里，是建模阶段的算法问题（见下方「大批同形件」一条）；停在 `ccl::`、Metal、CUDA 里，才是渲染本身慢。同机还有别的 Blender 在渲时会互相抢 GPU。
- 每件都是独立子进程：卡住的那件可以单独结束，批次会接着渲下一件；修好后 `render_batch.py --root <目录> <编号>` 只重渲这一件，manifest 和预览拼图随之重出。

### 介尺度表现约定
- 有序介孔碳（棒状复型）画成**至少 3 行**六方排列的棒阵；只画 2 行像一堆圆木，读不出六方堆积（`hex_rod_centres` 对 `rows < 3` 直接报错）。
- 孔道里的颗粒悬在孔道正中会被前排棒挡住：改为**锚定在棒壁上**（略嵌入壁面、法向朝外），并对「插进相邻棒」和「颗粒互相穿插」做拒绝判定。
- 另出一张沿棒轴的**端面正交视图**（`azim=-90, elev=0`, 正交相机），专门展示六方堆积。
- 填充相（熔融扩散的活性物等）用凸包棱柱 + glass-shell 半透明材质，只填后段，前段留空露出骨架与颗粒。

### 测量几何约定
- **荧光 XAS**：入射束止于样品，样品法向与入射束成 45°，探测器与入射束成 90°；不要画穿过不透明样品架的透射束（透射法另画电离室与穿过样品的束流）。
- **低能吸收边**（如 S K 边约 2.47 keV）的样品画成与惰性稀释剂混匀的**稀释压片**，不画成厚电极原片——与标书正文「刮粉稀释压片以抑制自吸收」的测量方案保持一致。

## Blender 4.x / 5.x 避坑规范（手写自定义脚本时必守）

- **透明底下的半透明件**：`film_transparent = True` 时，Principled BSDF 的 transmission 会对着世界背景渲染，输出 PNG 里反而是不透明的。需要真实 alpha 的半透明物（薄膜、液体、填充相、玻璃、窗口）一律用 `scene_illus.make_glass_shell_mat`（Transparent 混合）；渲染前可跑 `asset_kit.audit_transparency(scene)` 查出漏网材质（`asset_pack.py` 会写进 meta 的 `material_warnings`）。
- **倒角件的旋转**：`apparatus_kit.make_bevel_box` / `make_bevel_cylinder` 把 `center` 烘焙进了顶点，对象原点仍在世界原点；之后直接设 `rotation_euler` 会绕世界原点转、整件飞走。要旋转的件**在原点建模，再设 `matrix_world = 平移 @ 旋转`**（直接用 `asset_kit.box` / `cylinder` / `place_at`）。
- **大批同形件别在一个 bmesh 里循环建**：`bmesh.ops.create_uvsphere` / `create_cone` 每调用一次都会扫一遍整个 bmesh，往同一个 bmesh 里循环加球和键，耗时随数量超线性增长（实测约 300 个原子要 4 分钟，1171 个原子 25 分钟仍未出图）。改为模板实例化：单位球、单位圆柱各只建一次模板，用 numpy 按每个实例的变换批量算顶点、面索引按偏移拼接，一次 `mesh.from_pydata` 建网格再整体设平滑——同一张 1171 原子的图整件约 16 秒渲完。上百个同形件用 `atoms_blender.instance_mesh`；几十个以内（连接桥、光束）直接建无妨。
- **审图前先合成白底**：透明 PNG 在不少查看器（含部分 IDE 与聊天预览）里显示成黑底，会误判颜色、阴影和边缘；审图一律看合成到白底的预览或拼图（`render_batch.py` 自动出）。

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
- 成套素材走上面的批量管线时，素材目录按 `structures/`（`.xyz` + `.json` + `geometry_report.txt`）、`3d/`（`.png` + `.blend` + `.meta.json` + `blender-manifest.json` + `preview_contact_sheet.png` + `render.log`）、`icons/`（`.svg` + `.png`）、`src/`（项目自己的几何、素材与图标脚本）组织，并附一份素材说明：每件的用途、局限（如「坐标未弛豫」「尺寸为示意」「须与实物核对」）与结构参数出处。素材由 AI 编写的脚本生成这一事实，交给作者写进 AI 使用事实清单。
- 工程和大二进制放 `TASK.md` 产物目录，小成图、锚点文件与 `blender-manifest.json` 放 `figures/` 并登记提货单。
- 人工核对结构/标尺/图注/素材来源，确认「示意」标签及与稿件论断一致，再记科研验收。

复跑验证参数和关键几何关系；不同渲染器/硬件不承诺逐像素一致。未跑成功或未审图如实记未验证。
