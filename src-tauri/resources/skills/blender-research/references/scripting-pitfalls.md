# 手写 Blender 脚本的避坑（4.x / 5.x）

自己写或改建模、着色、渲染脚本时逐条照做；只用随包脚本和参数 JSON 的，脚本里已经处理好了。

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
