#!/usr/bin/env python3
"""素材包建模工具（blender-research 技能随包）：介尺度示意、旋转体壳件与测量几何。

宿主可直接用（只依赖 numpy / 标准库，便于先算再进 Blender）：
- nodular_surface：高度场上叠高斯结节，做钝化层、沉积层的粗糙表面；
- convex_hull_2d：二维凸包（填充相棱柱的截面）；
- hex_rod_centres：六方排列的棒阵中心（有序介孔碳等，默认 3 行）；
- anchor_particles_on_rods：把颗粒锚定在棒壁上，带「插进别的棒」与「颗粒互相穿插」的拒绝判定。

Blender 进程内用（函数内部才导入 bpy / bmesh）：
- place_at / box / cylinder：**先在原点建模，再设 matrix_world**。apparatus_kit.make_bevel_box /
  make_bevel_cylinder 会把 center 烘焙进顶点，之后直接改 rotation_euler 会绕世界原点转、整件飞走；
- lathe：(r, z) 轮廓绕 z 轴旋转成体，seg_mat 给每段轮廓指定材质序号（外壳钢、内壁镀金等）；
- heightfield_block：高度场顶面 + 侧壁 + 底面的封闭块体；
- hull_prism：沿 x 轴拉伸凸包截面成棱柱（孔道填充相）；
- rod_array / place_particles：介孔碳棒阵与锚定颗粒；
- fluorescence_xas：荧光 XAS 几何（样品 45°、探测器 90°，不画穿过不透明样品架的透射束）；
- dilute_pellet：低能吸收边样品画成稀释压片；
- audit_transparency：透明底渲染时查出用了 Principled transmission 的材质（这类材质会对着世界背景
  渲染、在 PNG 里变成不透明），提示改用 scene_illus.make_glass_shell_mat。
"""
from __future__ import annotations

import math
from typing import Any, Sequence

import numpy as np

# ---------------------------------------------------------------- 宿主可用的纯计算


def nodular_surface(
    sx: float,
    sy: float,
    nx: int,
    ny: int,
    base: float,
    n_bumps: int,
    amp: float,
    sigma: tuple[float, float] = (0.06, 0.3),
    seed: int = 0,
    ripple: float = 0.08,
) -> np.ndarray:
    """(ny+1)×(nx+1) 高度场：基础厚度 base + n_bumps 个随机高斯结节 + 少量方向性起伏；不低于 base/2。"""
    rng = np.random.default_rng(seed)
    x = np.linspace(-sx / 2, sx / 2, nx + 1)[None, :]
    y = np.linspace(-sy / 2, sy / 2, ny + 1)[:, None]
    H = np.full((ny + 1, nx + 1), float(base))
    for _ in range(int(n_bumps)):
        cx, cy = rng.uniform(-sx / 2, sx / 2), rng.uniform(-sy / 2, sy / 2)
        s = rng.uniform(*sigma)
        H += rng.uniform(0.3, 1.0) * amp * np.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s))
    for _ in range(4):
        a, f = rng.uniform(0, math.pi), rng.uniform(3, 9)
        H += ripple * amp * np.sin(f * (x * math.cos(a) + y * math.sin(a)) + rng.uniform(0, 2 * math.pi))
    return np.clip(H, base * 0.5, None)


def convex_hull_2d(points: Sequence[Sequence[float]]) -> list[tuple[float, float]]:
    """Andrew 单调链凸包，逆时针返回顶点（不含重复首点）。"""
    P = sorted(set((round(float(a), 6), round(float(b), 6)) for a, b in points))
    if len(P) <= 2:
        return P

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lo: list = []
    up: list = []
    for p in P:
        while len(lo) >= 2 and cross(lo[-2], lo[-1], p) <= 0:
            lo.pop()
        lo.append(p)
    for p in reversed(P):
        while len(up) >= 2 and cross(up[-2], up[-1], p) <= 0:
            up.pop()
        up.append(p)
    return lo[:-1] + up[:-1]


def hex_rod_centres(rows: int = 3, cols: int = 4, spacing: float = 3.0) -> list[tuple[float, float]]:
    """六方排列棒阵的 (y, z) 中心，奇数行错开半个间距。
    只画 2 行时看上去像一堆圆木，读不出六方堆积，因此 rows < 3 直接报错。"""
    if rows < 3:
        raise ValueError("hex rod arrays need at least 3 rows; 2 rows read as a pile of logs")
    return [(spacing * (j + 0.5 * (k % 2)), spacing * k * math.sqrt(3) / 2) for k in range(rows) for j in range(cols)]


def anchor_particles_on_rods(
    centres: Sequence[tuple[float, float]],
    rod_r: float,
    length: float,
    per_rod: int = 7,
    size: tuple[float, float] = (0.40, 0.56),
    embed: float = 0.40,
    end_margin: float = 0.5,
    gap: float = 0.04,
    tries: int = 80,
    seed: int = 7,
) -> list[dict]:
    """把立方颗粒锚定在棒壁上（不悬浮在孔道正中，免得被前排棒挡住看不见）。
    颗粒中心在棒轴外 rod_r + embed·s 处（略嵌入棒壁）；用外接球半径 √3/2·s 做两条拒绝判定：
    不得插进相邻的棒，不得与已放置的颗粒互相穿插。返回 [{center, normal, size, twist}]，x 为棒轴方向。"""
    rng = np.random.default_rng(seed)
    placed: list[dict] = []
    for (y, z) in centres:
        n = 0
        for _ in range(tries):
            if n >= per_rod:
                break
            th = rng.uniform(0, 2 * math.pi)
            x = rng.uniform(-length / 2 + end_margin, length / 2 - end_margin)
            s = rng.uniform(*size)
            rb = s * math.sqrt(3) / 2
            ny, nz = math.cos(th), math.sin(th)
            cy, cz = y + (rod_r + embed * s) * ny, z + (rod_r + embed * s) * nz
            if any(math.hypot(cy - y2, cz - z2) < rod_r + rb + gap for (y2, z2) in centres if (y2, z2) != (y, z)):
                continue
            if any(
                math.dist((x, cy, cz), q["center"]) < rb + q["size"] * math.sqrt(3) / 2 + gap for q in placed
            ):
                continue
            placed.append({"center": (x, cy, cz), "normal": (0.0, ny, nz), "size": s, "twist": rng.uniform(0, math.pi / 2)})
            n += 1
    return placed


# ---------------------------------------------------------------- Blender 侧：放置与基本体


def place_at(obj: Any, location=(0.0, 0.0, 0.0), rotation: Any = None) -> Any:
    """设 matrix_world = 平移 @ 旋转；rotation 可为 3×3 / 4×4 Matrix 或欧拉角元组（弧度）。
    只对**在原点建模**的对象用（见模块说明里 make_bevel_box / make_bevel_cylinder 的坑）。"""
    from mathutils import Euler, Matrix

    if rotation is None:
        R = Matrix.Identity(4)
    elif isinstance(rotation, (tuple, list)):
        R = Euler(rotation).to_matrix().to_4x4()
    else:
        R = rotation.to_4x4() if len(rotation) == 3 else rotation
    obj.matrix_world = Matrix.Translation(location) @ R
    return obj


def box(name: str, size, mat: Any, location=(0.0, 0.0, 0.0), rotation: Any = None, bevel: float = 0.045) -> Any:
    """倒角方块：原点建模后 place_at。"""
    import apparatus_kit as AK

    return place_at(AK.make_bevel_box(name, size, (0.0, 0.0, 0.0), mat, bevel_width=bevel), location, rotation)


def cylinder(name: str, radius: float, depth: float, mat: Any, location=(0.0, 0.0, 0.0), rotation: Any = None,
             axis: str = "Z", segments: int = 96, bevel: float = 0.02) -> Any:
    """端面微倒角圆柱：原点建模后 place_at。"""
    import apparatus_kit as AK

    obj = AK.make_bevel_cylinder(name, radius, depth, (0.0, 0.0, 0.0), mat, segments=segments, bevel_w=bevel, axis=axis)
    return place_at(obj, location, rotation)


def lathe(name: str, profile: Sequence[tuple[float, float]], mats: Sequence[Any], seg_mat: Sequence[int] | None = None,
          segs: int = 144, closed: bool = True, split_deg: float = 30.0) -> Any:
    """(r, z) 轮廓绕 z 轴旋转成体。seg_mat[k] 是第 k 段轮廓（点 k → k+1，闭合时含最后一点 → 首点）的材质序号，
    对应 mats 的下标；r≈0 的点收成轴上单点。轮廓按逆时针走（外侧 → 内侧）时法线朝外。"""
    import bmesh

    import apparatus_kit as AK

    bm = bmesh.new()
    rings = []
    for r, z in profile:
        if r < 1e-6:
            rings.append([bm.verts.new((0.0, 0.0, z))])
        else:
            rings.append([bm.verts.new((r * math.cos(2 * math.pi * k / segs), r * math.sin(2 * math.pi * k / segs), z))
                          for k in range(segs)])
    n = len(rings)
    pairs = [(k, k + 1) for k in range(n - 1)] + ([(n - 1, 0)] if closed else [])
    if seg_mat is not None and len(seg_mat) != len(pairs):
        raise ValueError(f"seg_mat needs {len(pairs)} entries, got {len(seg_mat)}")
    for si, (ia, ib) in enumerate(pairs):
        a, b = rings[ia], rings[ib]
        if len(a) == 1 and len(b) == 1:
            continue
        mi = seg_mat[si] if seg_mat else 0
        for k in range(segs):
            k2 = (k + 1) % segs
            if len(a) == 1:
                f = bm.faces.new((a[0], b[k], b[k2]))
            elif len(b) == 1:
                f = bm.faces.new((a[k], a[k2], b[0]))
            else:
                f = bm.faces.new((a[k], a[k2], b[k2], b[k]))
            f.material_index = mi
    obj = AK.link_crisp_bmesh(name, bm, None, split_deg=split_deg)
    for m in mats:
        obj.data.materials.append(m)
    return obj


def heightfield_block(name: str, sx: float, sy: float, H: np.ndarray, mat: Any, z0: float = 0.0,
                      split_deg: float = 55.0) -> Any:
    """高度场 H[(ny+1)×(nx+1)] 为顶面、z0 为底面的封闭块体（钝化层、沉积层、粗糙涂层）。"""
    import bmesh

    import apparatus_kit as AK

    ny, nx = H.shape[0] - 1, H.shape[1] - 1
    bm = bmesh.new()
    top = [[bm.verts.new((-sx / 2 + sx * i / nx, -sy / 2 + sy * j / ny, z0 + float(H[j, i]))) for i in range(nx + 1)]
           for j in range(ny + 1)]
    for j in range(ny):
        for i in range(nx):
            bm.faces.new((top[j][i], top[j][i + 1], top[j + 1][i + 1], top[j + 1][i]))
    loop = ([top[0][i] for i in range(nx + 1)] + [top[j][nx] for j in range(1, ny + 1)]
            + [top[ny][i] for i in range(nx - 1, -1, -1)] + [top[j][0] for j in range(ny - 1, 0, -1)])
    bot = [bm.verts.new((v.co.x, v.co.y, z0)) for v in loop]
    m = len(loop)
    for k in range(m):
        bm.faces.new((loop[k], bot[k], bot[(k + 1) % m], loop[(k + 1) % m]))
    bm.faces.new(bot[::-1])
    return AK.link_crisp_bmesh(name, bm, mat, split_deg=split_deg)


def hull_prism(name: str, hull_yz: Sequence[tuple[float, float]], x0: float, x1: float, mat: Any,
               split_deg: float = 20.0) -> Any:
    """沿 x 轴把 (y, z) 凸包截面从 x0 拉到 x1 成封闭棱柱（孔道填充相、包覆层）。"""
    import bmesh

    import apparatus_kit as AK

    bm = bmesh.new()
    A = [bm.verts.new((x0, y, z)) for y, z in hull_yz]
    B = [bm.verts.new((x1, y, z)) for y, z in hull_yz]
    n = len(hull_yz)
    for k in range(n):
        bm.faces.new((A[k], A[(k + 1) % n], B[(k + 1) % n], B[k]))
    bm.faces.new(A[::-1])
    bm.faces.new(B)
    return AK.link_crisp_bmesh(name, bm, mat, split_deg=split_deg)


def rod_array(centres: Sequence[tuple[float, float]], rod_r: float, length: float, mat: Any,
              bridges_per_pair: int = 2, bridge_r: float = 0.13, seed: int = 7, prefix: str = "rod") -> list[Any]:
    """沿 x 轴的棒阵 + 相邻棒之间的细连接桥（介孔碳复型的连通结构）。"""
    import bmesh
    from mathutils import Vector

    import apparatus_kit as AK
    from atoms_blender import cyl_between

    rng = np.random.default_rng(seed)
    objs = [AK.make_bevel_cylinder(f"{prefix}_{n}", rod_r, length, (0.0, y, z), mat, segments=120, bevel_w=0.07, axis="X")
            for n, (y, z) in enumerate(centres)]
    if bridges_per_pair > 0:
        sp = min(math.dist(a, b) for i, a in enumerate(centres) for b in centres[i + 1:])
        bm = bmesh.new()
        for i in range(len(centres)):
            for j in range(i + 1, len(centres)):
                a, b = centres[i], centres[j]
                if abs(math.dist(a, b) - sp) < 1e-3:
                    for x in rng.uniform(-length / 2 + 0.8, length / 2 - 0.8, size=bridges_per_pair):
                        cyl_between(bm, Vector((x, *a)), Vector((x, *b)), bridge_r, segs=16, caps=True)
        objs.append(AK._link_bmesh(f"{prefix}_bridges", bm, mat, smooth=True))
    return objs


def place_particles(placements: Sequence[dict], mat: Any, prefix: str = "particle", bevel: float = 0.04) -> list[Any]:
    """按 anchor_particles_on_rods 的结果放倒角立方颗粒：+z 对齐壁面法向，再绕法向随机扭转。"""
    from mathutils import Matrix, Vector

    objs = []
    for n, p in enumerate(placements):
        s = p["size"]
        nrm = Vector(p["normal"])
        align = Vector((0, 0, 1)).rotation_difference(nrm).to_matrix().to_4x4()
        twist = Matrix.Rotation(p["twist"], 4, nrm)
        objs.append(box(f"{prefix}_{n}", (s, s, s), mat, location=p["center"], rotation=twist @ align, bevel=bevel))
    return objs


# ---------------------------------------------------------------- 测量几何


def dilute_pellet(radius: float, thickness: float, pellet_mat: Any, film_mat: Any | None = None,
                  prefix: str = "pellet") -> list[Any]:
    """低能吸收边样品：粉末与惰性稀释剂混匀压成的薄片（可选覆盖一层窗口膜）。在原点建模、法向 +z。"""
    objs = [cylinder(f"{prefix}_body", radius, thickness, pellet_mat, location=(0, 0, 0), bevel=0.15)]
    if film_mat is not None:
        objs.append(cylinder(f"{prefix}_film", radius * 1.38, 0.08, film_mat, location=(0, 0, thickness / 2 + 0.05),
                             bevel=0.0))
    return objs


def fluorescence_xas(sample_parts: Sequence[Any], beam_mat: Any, fluo_mat: Any, det_mats: Sequence[Any],
                     beam_len: float = 75.0, beam_r: float = 1.1, det_dist: float = 24.0) -> list[Any]:
    """荧光模式 XAS 几何：入射束沿 +x 止于样品；样品法向转到 (−1, −1, 0)/√2，与入射束、探测器各成 45°；
    探测器在 −y 方向（与入射束成 90°），荧光锥从样品指向探测器窗。不画透射束——样品架不透明，
    透射法要另画电离室与穿过样品的束流。sample_parts 必须以原点为中心、法向 +z 建好。"""
    import bmesh
    from mathutils import Matrix, Vector

    import apparatus_kit as AK
    from atoms_blender import cyl_between, z_to

    rot = Vector((0, 0, 1)).rotation_difference(Vector((-1, -1, 0)).normalized()).to_matrix().to_4x4()
    for o in sample_parts:
        o.matrix_world = rot @ o.matrix_world
    objs = list(sample_parts)
    bm = bmesh.new()
    cyl_between(bm, Vector((-beam_len, 0, 0)), Vector((0, 0, 0)), beam_r, segs=48, caps=True)
    objs.append(AK._link_bmesh("incident_beam", bm, beam_mat, smooth=True))
    cone_len = det_dist - 1.0
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=False, cap_tris=False, segments=64, radius1=6.0, radius2=0.4, depth=cone_len,
                          matrix=Matrix.Translation((0, -(1.0 + cone_len / 2), 0)) @ z_to(Vector((0, 1, 0))))
    objs.append(AK._link_bmesh("fluorescence_cone", bm, fluo_mat, smooth=True))
    body, snout, window = (list(det_mats) + [det_mats[-1]] * 3)[:3]
    objs.append(cylinder("detector_window", 4.5, 0.4, window, location=(0, -det_dist - 0.2, 0), axis="Y", bevel=0.05))
    objs.append(cylinder("detector_snout", 6.5, 12.0, snout, location=(0, -det_dist - 6.4, 0), axis="Y", bevel=0.3))
    objs.append(cylinder("detector_body", 9.0, 30.0, body, location=(0, -det_dist - 27.4, 0), axis="Y", bevel=0.4))
    return objs


def audit_transparency(scene: Any) -> list[str]:
    """透明底（film_transparent）下，Principled 的 transmission 会对着世界背景渲染、在 PNG 里不透明。
    列出这类材质，提示改用 scene_illus.make_glass_shell_mat（Transparent 混合，alpha 真实）。"""
    import bpy

    if not getattr(scene.render, "film_transparent", False):
        return []
    out = []
    for mat in bpy.data.materials:
        if not mat.use_nodes or mat.users == 0:
            continue
        for node in mat.node_tree.nodes:
            if node.type == "BSDF_PRINCIPLED":
                inp = node.inputs.get("Transmission Weight") or node.inputs.get("Transmission")
                if inp is not None and not inp.is_linked and float(inp.default_value) > 0.01:
                    out.append(f"{mat.name}: Principled transmission under film_transparent renders opaque; "
                               "use scene_illus.make_glass_shell_mat")
    return out
