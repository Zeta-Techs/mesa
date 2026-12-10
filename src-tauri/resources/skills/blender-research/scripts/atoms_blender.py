#!/usr/bin/env python3
"""Blender 侧原子球棍 / 空间填充渲染与统一元素配色（blender-research 技能随包）。

- build_atoms 读 atom_geom.py 写的 <name>.json，**按元素合并成一个网格**：同元素的球合成一个对象，
  每根键从中点劈成两段、各随端点元素着色，半键也按元素合并。几百上千个原子只生成十来个对象，
  比逐个原子建对象快一个数量级，.blend 也小得多。
  合并时只建一次模板球 / 模板圆柱，再用 numpy 平移缩放复制顶点、一次写进网格（instance_mesh）。
  不要在同一个 bmesh 里循环调 bmesh.ops.create_uvsphere / create_cone：每次调用都会扫一遍整个网格，
  耗时随原子数超线性增长（实测约 300 个原子 4 分钟、1171 个原子 25 分钟仍未出图；实例化后整件约 16 秒）。
- ELEMENT_STYLE 是全套素材共用的元素配色与显示半径。配色避开常见撞色（如 Mg 用绿、N 用蓝，
  不让两者都是蓝色）；同一张图里用到的元素可先跑 palette_conflicts 查色差过近的组合。
- 本模块顶层不导入 bpy，配色表与色差检查可在宿主 Python 里直接用（python3 atoms_blender.py H C N O Mg S）。

半径是显示半径，不按键长比例。空间填充默认用共价半径；**离子晶体要传 radii="ionic"**（IONIC_RADII，
Shannon 六配位离子半径）：共价半径下阳离子大、阴离子小（如 MgO 里 Mg 球比 O 球大一倍），与化学直觉正好相反。
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path
from typing import Any, Iterable

# 元素: (颜色, 球棍模型球半径 Å, 空间填充半径 Å)。空间填充半径取常用共价半径。
ELEMENT_STYLE: dict[str, tuple[str, float, float]] = {
    "H": ("#EDEDED", 0.20, 0.31),
    "Li": ("#A48AD9", 0.42, 1.28),
    "B": ("#E8A07A", 0.32, 0.84),
    "C": ("#3A3D42", 0.30, 0.76),
    "N": ("#2F66C9", 0.34, 0.71),
    "O": ("#D2453A", 0.33, 0.66),
    "F": ("#9ED36A", 0.30, 0.57),
    "Na": ("#8E44AD", 0.48, 1.66),
    "Mg": ("#4FA35B", 0.46, 1.41),
    "Al": ("#C9B3A8", 0.44, 1.21),
    "Si": ("#D9A86C", 0.42, 1.11),
    "P": ("#F08A24", 0.40, 1.07),
    "S": ("#E3B505", 0.40, 1.05),
    "Cl": ("#3BB0A0", 0.38, 1.02),
    "K": ("#8F40D4", 0.52, 2.03),
    "Ca": ("#8AB6D6", 0.50, 1.76),
    "Ti": ("#A3A8B5", 0.46, 1.60),
    "V": ("#9AA2AC", 0.46, 1.53),
    "Mn": ("#9C5FA5", 0.44, 1.50),
    "Fe": ("#7A4B2A", 0.44, 1.42),
    "Co": ("#E07AA0", 0.43, 1.38),
    "Ni": ("#9AA36B", 0.42, 1.24),
    "Cu": ("#B87333", 0.42, 1.32),
    "Zn": ("#7D80B0", 0.42, 1.22),
    "Se": ("#C0662B", 0.44, 1.20),
    "Br": ("#A52A2A", 0.42, 1.20),
    "Mo": ("#5C7FA6", 0.46, 1.54),
    "Ag": ("#C0C0C8", 0.46, 1.45),
    "I": ("#940094", 0.46, 1.39),
    "W": ("#2E6F9E", 0.46, 1.62),
    "Pt": ("#D0D0E0", 0.45, 1.36),
    "Au": ("#E2B84C", 0.45, 1.36),
}

# 离子晶体空间填充用的显示半径（Å，Shannon 六配位离子半径，常见价态）；阴阳离子半径和约等于最近邻距离。
IONIC_RADII: dict[str, float] = {
    "Li": 0.76, "Na": 1.02, "K": 1.38, "Mg": 0.72, "Ca": 1.00, "Zn": 0.74, "Al": 0.535, "Ti": 0.605,
    "Fe": 0.645, "Co": 0.545, "Ni": 0.69, "Cu": 0.73, "Mn": 0.645, "V": 0.64,
    "O": 1.40, "S": 1.84, "Se": 1.98, "F": 1.33, "Cl": 1.81, "Br": 1.96, "I": 2.20, "N": 1.46,
}


# ---------------------------------------------------------------- 色差检查（宿主可用）


def _hex_rgb(h: str) -> tuple[float, float, float]:
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))  # type: ignore[return-value]


def hex_to_lab(h: str) -> tuple[float, float, float]:
    """sRGB 十六进制 → CIE L*a*b*（D65）。"""
    lin = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in _hex_rgb(h)]
    r, g, b = lin
    x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883

    def f(t: float) -> float:
        return t ** (1 / 3) if t > 0.008856 else 7.787 * t + 16 / 116

    fx, fy, fz = f(x), f(y), f(z)
    return 116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)


def delta_e(h1: str, h2: str) -> float:
    """CIE76 色差 ΔE*ab；小于约 25 时并排的小球很难分清。"""
    a, b = hex_to_lab(h1), hex_to_lab(h2)
    return math.sqrt(sum((p - q) ** 2 for p, q in zip(a, b)))


def palette_conflicts(elements: Iterable[str], min_delta_e: float = 25.0, overrides: dict | None = None) -> list[str]:
    """同一张图里用到的元素两两比色差，返回过近的组合（需换色时用 overrides={"Ni": "#xxxxxx"}）。"""
    els = sorted(set(elements))
    style = {e: (overrides or {}).get(e, ELEMENT_STYLE.get(e, ("#FF00FF", 0, 0))[0]) for e in els}
    out = []
    for i, a in enumerate(els):
        if a not in ELEMENT_STYLE and a not in (overrides or {}):
            out.append(f"{a}: not in ELEMENT_STYLE, add a colour")
        for b in els[i + 1:]:
            de = delta_e(style[a], style[b])
            if de < min_delta_e:
                out.append(f"{a}/{b}: delta E {de:.0f} < {min_delta_e:.0f} ({style[a]} vs {style[b]})")
    return out


# ---------------------------------------------------------------- Blender 侧


def z_to(direction: Any) -> Any:
    """把 +z 轴转到 direction 的 4×4 旋转矩阵。"""
    from mathutils import Vector

    return Vector((0, 0, 1)).rotation_difference(direction.normalized()).to_matrix().to_4x4()


def cyl_between(bm: Any, a: Any, b: Any, r: float, segs: int = 20, caps: bool = False) -> None:
    """在 bmesh 里加一段 a→b 的圆柱（不单独建对象，方便同材质批量合并）。"""
    import bmesh
    from mathutils import Matrix

    d = b - a
    if d.length < 1e-9:
        return
    bmesh.ops.create_cone(bm, cap_ends=caps, cap_tris=False, segments=segs, radius1=r, radius2=r,
                          depth=d.length, matrix=Matrix.Translation((a + b) / 2) @ z_to(d))


def element_material(el: str, overrides: dict | None = None, cache: dict | None = None) -> Any:
    """元素统一材质：缎面非金属 + 薄清漆（scene_illus.make_pbr_mat）。"""
    import scene_illus as SI

    hexc = (overrides or {}).get(el) or ELEMENT_STYLE.get(el, ("#FF00FF", 0.4, 1.2))[0]
    key = f"el_{el}"
    if cache is not None and key in cache:
        return cache[key]
    mat = SI.make_pbr_mat(key, hexc, metallic=0.0, roughness=0.30, coat=0.35)
    if cache is not None:
        cache[key] = mat
    return mat


def _template(kind: str, segs: tuple[int, int]):
    """单位模板网格（numpy 顶点 + 面索引表）：sphere 半径 1；cylinder 半径 1、沿 z 从 0 到 1、不封口。"""
    import bmesh
    import numpy as np
    from mathutils import Matrix

    bm = bmesh.new()
    if kind == "sphere":
        bmesh.ops.create_uvsphere(bm, u_segments=segs[0], v_segments=segs[1], radius=1.0)
    else:
        bmesh.ops.create_cone(bm, cap_ends=False, cap_tris=False, segments=segs[0], radius1=1.0, radius2=1.0,
                              depth=1.0, matrix=Matrix.Translation((0, 0, 0.5)))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.verts.index_update()
    V = np.array([v.co[:] for v in bm.verts], float)
    F = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    return V, F


def instance_mesh(name: str, V, F, linear, offset, mat: Any) -> Any:
    """把模板 (V, F) 按每个实例的 3×3 线性变换 linear[n] 与平移 offset[n] 复制成一个网格对象（线性耗时）。"""
    import bpy
    import numpy as np

    linear = np.asarray(linear, float)
    offset = np.asarray(offset, float)
    verts = (np.einsum("nij,vj->nvi", linear, V) + offset[:, None, :]).reshape(-1, 3)
    nv = len(V)
    faces = [tuple(i + k * nv for i in f) for k in range(len(offset)) for f in F]
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts.tolist(), [], faces)
    mesh.update()
    if hasattr(mesh, "shade_smooth"):
        mesh.shade_smooth()
    else:
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    if mat is not None:
        obj.data.materials.append(mat)
    return obj


def build_atoms(
    json_path: Path,
    mode: str | None = None,
    bond_r: float = 0.11,
    sphere_uv: tuple[int, int] = (40, 20),
    bond_segs: int = 20,
    radii: dict | str | None = None,
    colors: dict | None = None,
    name_prefix: str = "",
) -> tuple[list[Any], dict]:
    """读结构 JSON 建原子：每种元素一个球对象 + 一个半键对象。返回 (对象列表, 结构数据)。
    mode 缺省取 JSON 里的 mode；radii={"S": 1.5} 覆盖显示半径，radii="ionic" 用 IONIC_RADII（离子晶体）；
    colors 覆盖配色。"""
    import numpy as np

    if radii == "ionic":
        radii = dict(IONIC_RADII)
    data = json.loads(Path(json_path).read_text(encoding="utf-8"))
    mode = mode or data.get("mode", "ball")
    P = np.asarray(data["positions"], float).reshape(-1, 3)
    E = data["elements"]
    cache: dict = {}
    objs = []
    Vs, Fs = _template("sphere", sphere_uv)
    for e in sorted(set(E)):
        style = ELEMENT_STYLE.get(e, ("#FF00FF", 0.4, 1.2))
        r = (radii or {}).get(e) or (style[2] if mode == "spacefill" else style[1])
        idx = [k for k, ee in enumerate(E) if ee == e]
        lin = np.repeat((np.eye(3) * r)[None], len(idx), axis=0)
        objs.append(instance_mesh(f"{name_prefix}atoms_{e}", Vs, Fs, lin, P[idx], element_material(e, colors, cache)))
    if mode != "spacefill" and data.get("bonds"):
        Vc, Fc = _template("cylinder", (bond_segs, 1))
        halves: dict[str, list] = {}
        for i, j in data["bonds"]:
            mid = (P[i] + P[j]) / 2
            halves.setdefault(E[i], []).append((P[i], mid))
            halves.setdefault(E[j], []).append((P[j], mid))
        for e, segs in sorted(halves.items()):
            lin, off = [], []
            for a, b in segs:
                d = b - a  # 把 +z 转到键方向（Rodrigues），再按半径 / 长度缩放
                L = float(np.linalg.norm(d))
                if L < 1e-9:
                    continue
                z = d / L
                v = np.cross([0.0, 0.0, 1.0], z)
                c = float(z[2])
                if np.linalg.norm(v) < 1e-9:
                    R = np.eye(3) if c > 0 else np.diag([1.0, -1.0, -1.0])
                else:
                    vx = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
                    R = np.eye(3) + vx + vx @ vx * (1.0 / (1.0 + c))
                lin.append(R @ np.diag([bond_r, bond_r, L]))
                off.append(a)
            if off:
                objs.append(instance_mesh(f"{name_prefix}bonds_{e}", Vc, Fc, lin, off, element_material(e, colors, cache)))
    return objs, data


if __name__ == "__main__":
    els = sys.argv[1:] or ["H", "C", "N", "O", "Mg", "S"]
    bad = palette_conflicts(els)
    print("\n".join(bad) if bad else f"no colour conflicts among {', '.join(els)}")
    sys.exit(1 if bad else 0)
