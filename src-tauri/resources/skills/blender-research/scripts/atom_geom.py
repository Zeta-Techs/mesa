#!/usr/bin/env python3
"""原子几何生成器（blender-research 技能随包；宿主侧 numpy 运行，不需要 Blender）。

只按标准结构参数（晶格常数、键长、键角、二面角）计算坐标，不读取任何外部结构文件或图片：
- 晶格：rocksalt（岩盐位点奇偶法，晶胞面闭合）、crystal_block（任意晶格 + 基元）、
  truncate_by_planes + miller_family（按晶面族截角成纳米晶）；
- 环：s8_crown 冠状 S8 解析几何；
- 链：nerf_chain 用 NeRF 内坐标（键长 / 键角 / 二面角）逐原子建链；
- 小分子：relax 用简谐键长 + 简谐键角 + 软排斥弛豫（解析梯度，回溯步长）；
- 氢：add_hydrogens 按四面体方向放 H，只连一个重原子的 XH3 / XH 做转角扫描避碰；
- 输出：write_structure 写 <name>.xyz（VESTA / Avogadro 可开）与 <name>.json
  （Blender 侧 atoms_blender.build_atoms 读），geometry_report 记键长、键角偏差与最近非键距离。

用法：
    python3 atom_geom.py demo <输出目录>     # 生成一组通用示例结构与 geometry_report.txt
    python3 atom_geom.py selftest           # 解析梯度、解析几何与氢放置自检

示例里的数值都是常用教科书 / 晶体学参数，坐标只作示意；图注里写具体数值前须自行核对出处。
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path
from typing import Callable, Iterable, Sequence

import numpy as np

TETRA_DEG = 109.47

# ---------------------------------------------------------------- 输出


def write_structure(
    out_dir: Path,
    name: str,
    elements: Sequence[str],
    positions,
    bonds: Iterable[Sequence[int]],
    mode: str = "ball",
    note: str = "",
    center: bool = True,
) -> dict:
    """写 <name>.xyz 与 <name>.json；mode = ball（球棍）或 spacefill（空间填充）。返回摘要。"""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    pos = np.asarray(positions, float)
    if center:
        pos = pos - pos.mean(axis=0)
    elements = list(elements)
    bonds = [[int(a), int(b)] for a, b in bonds]
    lines = [str(len(elements)), note.replace("\n", " ")]
    lines += [f"{e:2s} {p[0]:10.4f} {p[1]:10.4f} {p[2]:10.4f}" for e, p in zip(elements, pos)]
    (out_dir / f"{name}.xyz").write_text("\n".join(lines) + "\n", encoding="utf-8")
    data = {
        "schema": "mesa-atoms-v1",
        "name": name,
        "mode": mode,
        "note": note,
        "elements": elements,
        "positions": np.round(pos, 4).tolist(),
        "bonds": bonds,
    }
    (out_dir / f"{name}.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return {"name": name, "atoms": len(elements), "bonds": len(bonds), "mode": mode}


def bonds_within(pos, rmax: float, elements: Sequence[str] | None = None, pairs=None, rmin: float = 0.1) -> list[list[int]]:
    """距离在 (rmin, rmax) 内的原子对连键；pairs 为允许成键的元素对集合，如 {frozenset(("Na", "Cl"))}。"""
    pos = np.asarray(pos, float)
    d = np.linalg.norm(pos[:, None, :] - pos[None, :, :], axis=2)
    ii, jj = np.where(np.triu((d > rmin) & (d < rmax), k=1))
    out = []
    for i, j in zip(ii.tolist(), jj.tolist()):
        if pairs is None or frozenset((elements[i], elements[j])) in pairs:
            out.append([i, j])
    return out


# ---------------------------------------------------------------- 晶格


def rocksalt(a: float, sites=(5, 5, 5), cation: str = "Na", anion: str = "Cl", origin=(0, 0, 0)):
    """岩盐结构：边长 a/2 的简单立方位点，按 i+j+k 奇偶交替放阳离子 / 阴离子。
    sites = (5, 5, 5) 即 2×2×2 个惯用晶胞且六个面都闭合，适合展示。"""
    s = a / 2.0
    o = np.asarray(origin, int)
    elems, pos = [], []
    for i in range(o[0], o[0] + sites[0]):
        for j in range(o[1], o[1] + sites[1]):
            for k in range(o[2], o[2] + sites[2]):
                elems.append(cation if (i + j + k) % 2 == 0 else anion)
                pos.append((i * s, j * s, k * s))
    return elems, np.array(pos, float)


def crystal_block(lattice, basis: Sequence[tuple[str, Sequence[float]]], reps=(2, 2, 2), close_faces: bool = True):
    """任意晶格的块体：lattice 三行为 a/b/c 向量（Å），basis = [(元素, 分数坐标), ...]。
    close_faces=True 时补上分数坐标恰为 reps 边界的原子，使块体各面闭合。"""
    A = np.asarray(lattice, float)
    n = np.asarray(reps, int)
    hi = n + (1 if close_faces else 0)
    elems, pts, seen = [], [], set()
    for i in range(hi[0]):
        for j in range(hi[1]):
            for k in range(hi[2]):
                for el, f in basis:
                    fr = np.array([i, j, k], float) + np.asarray(f, float)
                    if np.any(fr > n + 1e-6):
                        continue
                    key = tuple(np.round(fr, 5))
                    if key in seen:
                        continue
                    seen.add(key)
                    elems.append(el)
                    pts.append(fr @ A)
    return elems, np.array(pts, float)


def miller_family(h: int, k: int, l: int) -> list[np.ndarray]:
    """立方晶系晶面族 {hkl} 的全部单位法向（去重），如 {100} → 6 个、{111} → 8 个。"""
    out: list[np.ndarray] = []
    base = (h, k, l)
    import itertools

    for perm in set(itertools.permutations(base)):
        for signs in itertools.product((1, -1), repeat=3):
            v = np.array([p * s for p, s in zip(perm, signs)], float)
            if not v.any():
                continue
            v /= np.linalg.norm(v)
            if not any(np.allclose(v, u) for u in out):
                out.append(v)
    return out


def truncate_by_planes(elements: Sequence[str], pos, planes: Iterable[tuple[np.ndarray, float]], tol: float = 1e-6):
    """保留满足 n·r ≤ d 的原子（坐标先居中）；planes = [(单位法向, 到中心距离), ...]。"""
    pos = np.asarray(pos, float)
    c = pos - pos.mean(axis=0)
    keep = np.ones(len(c), bool)
    for n, d in planes:
        keep &= c @ np.asarray(n, float) <= d + tol
    return [e for e, k in zip(elements, keep) if k], pos[keep]


# ---------------------------------------------------------------- 环与链


def s8_crown(d: float = 2.05, angle_deg: float = 108.0) -> np.ndarray:
    """冠状 S8（D4d）解析几何：8 个原子交替落在 z = ±h 的同一圆周上。
    1–3 原子间距 d13 = R√2，由余弦定理 d13² = 2d²(1 − cosθ) 定 R；相邻原子定 h。"""
    d13 = math.sqrt(2 * d * d * (1 - math.cos(math.radians(angle_deg))))
    R = d13 / math.sqrt(2)
    h = math.sqrt(d * d - 2 * R * R * (1 - math.cos(math.radians(45)))) / 2
    return np.array(
        [(R * math.cos(k * math.pi / 4), R * math.sin(k * math.pi / 4), h if k % 2 == 0 else -h) for k in range(8)]
    )


def torsion(a, b, c, d) -> float:
    """二面角 a-b-c-d（度，带符号）。"""
    a, b, c, d = (np.asarray(x, float) for x in (a, b, c, d))
    b0, b1, b2 = a - b, c - b, d - c
    b1 = b1 / np.linalg.norm(b1)
    v = b0 - np.dot(b0, b1) * b1
    w = b2 - np.dot(b2, b1) * b1
    return math.degrees(math.atan2(np.dot(np.cross(b1, v), w), np.dot(v, w)))


def bond_angle(a, b, c) -> float:
    """键角 a-b-c（度）。"""
    u = np.asarray(a, float) - np.asarray(b, float)
    v = np.asarray(c, float) - np.asarray(b, float)
    cos = np.dot(u, v) / (np.linalg.norm(u) * np.linalg.norm(v))
    return math.degrees(math.acos(float(np.clip(cos, -1.0, 1.0))))


def nerf_chain(
    elements: Sequence[str],
    bond_length: Callable[[str, str], float],
    bond_angle_deg: Callable[[str], float],
    dihedral_deg: float | Callable[[int], float] = 80.0,
) -> np.ndarray:
    """NeRF（Natural Extension Reference Frame）内坐标建链。
    bond_length(上一个元素, 本元素)、bond_angle_deg(顶点元素) 与 dihedral_deg（常数或按原子序号给）决定每个新原子。"""
    n = len(elements)
    if n < 2:
        return np.zeros((n, 3))
    dih = dihedral_deg if callable(dihedral_deg) else (lambda _i: float(dihedral_deg))
    P = [np.zeros(3), np.array([bond_length(elements[0], elements[1]), 0.0, 0.0])]
    if n > 2:
        t = math.radians(bond_angle_deg(elements[1]))
        r = bond_length(elements[1], elements[2])
        P.append(P[1] + r * np.array([-math.cos(t), math.sin(t), 0.0]))
    for i in range(3, n):
        A, B, C = P[i - 3], P[i - 2], P[i - 1]
        r = bond_length(elements[i - 1], elements[i])
        th = math.radians(bond_angle_deg(elements[i - 1]))
        ph = math.radians(dih(i))
        bc = (C - B) / np.linalg.norm(C - B)
        nn = np.cross(B - A, bc)
        nn /= np.linalg.norm(nn)
        m = np.cross(nn, bc)
        d2 = np.array([-r * math.cos(th), r * math.sin(th) * math.cos(ph), r * math.sin(th) * math.sin(ph)])
        P.append(C + d2[0] * bc + d2[1] * m + d2[2] * nn)
    return np.array(P)


# ---------------------------------------------------------------- 弛豫器（简谐键长 / 键角 + 软排斥）

REPULSE_K = 5.0


def _terms(bonds, angles, repulse):
    B = np.array([[b[0], b[1]] for b in bonds], int).reshape(-1, 2)
    Br = np.array([[b[2], b[3]] for b in bonds], float).reshape(-1, 2)
    A = np.array([[a[0], a[1], a[2]] for a in angles], int).reshape(-1, 3)
    Ap = np.array([[math.radians(a[3]), a[4]] for a in angles], float).reshape(-1, 2)
    R = np.array([[r[0], r[1]] for r in repulse], int).reshape(-1, 2)
    Rm = np.array([r[2] for r in repulse], float)
    return B, Br, A, Ap, R, Rm


def energy_and_grad(x, terms):
    """E = Σk_b(r−r0)² + Σk_a(θ−θ0)² + Σ5·max(r_min−r, 0)²，返回 (E, ∂E/∂x)。"""
    B, Br, A, Ap, R, Rm = terms
    g = np.zeros_like(x)
    e = 0.0
    if len(B):
        d = x[B[:, 0]] - x[B[:, 1]]
        r = np.linalg.norm(d, axis=1)
        dr = r - Br[:, 0]
        e += float(np.sum(Br[:, 1] * dr * dr))
        f = (2 * Br[:, 1] * dr / np.maximum(r, 1e-9))[:, None] * d
        np.add.at(g, B[:, 0], f)
        np.add.at(g, B[:, 1], -f)
    if len(A):
        u = x[A[:, 0]] - x[A[:, 1]]
        v = x[A[:, 2]] - x[A[:, 1]]
        nu = np.linalg.norm(u, axis=1)
        nv = np.linalg.norm(v, axis=1)
        c = np.clip(np.sum(u * v, axis=1) / (nu * nv), -0.999999, 0.999999)
        th = np.arccos(c)
        dth = th - Ap[:, 0]
        e += float(np.sum(Ap[:, 1] * dth * dth))
        coef = (2 * Ap[:, 1] * dth) * (-1.0 / np.sqrt(1 - c * c))
        dcu = v / (nu * nv)[:, None] - (c / (nu * nu))[:, None] * u
        dcv = u / (nu * nv)[:, None] - (c / (nv * nv))[:, None] * v
        gi = coef[:, None] * dcu
        gk = coef[:, None] * dcv
        np.add.at(g, A[:, 0], gi)
        np.add.at(g, A[:, 2], gk)
        np.add.at(g, A[:, 1], -(gi + gk))
    if len(R):
        d = x[R[:, 0]] - x[R[:, 1]]
        r = np.linalg.norm(d, axis=1)
        over = np.clip(Rm - r, 0, None)
        e += float(np.sum(REPULSE_K * over * over))
        f = (-2 * REPULSE_K * over / np.maximum(r, 1e-9))[:, None] * d
        np.add.at(g, R[:, 0], f)
        np.add.at(g, R[:, 1], -f)
    return e, g


def relax(x0, bonds, angles=(), repulse=(), steps: int = 20000, max_step: float = 0.05, tol: float = 1e-4):
    """最速下降 + 回溯步长弛豫（单原子最大位移 ≤ max_step Å）。
    bonds = [(i, j, r0, k)]，angles = [(i, j, k, θ0°, k)]（j 为顶点），repulse = [(i, j, r_min)]。
    返回 (坐标, 能量, 迭代步数)。只做示意几何，不是力场或 DFT 结构。"""
    terms = _terms(bonds, angles, repulse)
    x = np.array(x0, float)
    e, g = energy_and_grad(x, terms)
    step = max_step
    it = 0
    for it in range(1, steps + 1):
        gmax = float(np.linalg.norm(g, axis=1).max())
        if gmax < tol:
            break
        trial = x - (step / gmax) * g
        e2, g2 = energy_and_grad(trial, terms)
        if e2 < e:
            x, e, g = trial, e2, g2
            step = min(step * 1.25, max_step)
        else:
            step *= 0.5
            if step < 1e-9:
                break
    return x, e, it


def nonbonded_pairs(n: int, bonds: Iterable[Sequence[int]], exclude_13: bool = True) -> list[tuple[int, int]]:
    """非键原子对（排除 1–2，默认也排除 1–3），供软排斥与最近非键距离统计用。"""
    adj: dict[int, set[int]] = {i: set() for i in range(n)}
    for b in bonds:
        adj[int(b[0])].add(int(b[1]))
        adj[int(b[1])].add(int(b[0]))
    out = []
    for i in range(n):
        near = set(adj[i])
        if exclude_13:
            for k in adj[i]:
                near |= adj[k]
        for j in range(i + 1, n):
            if j not in near:
                out.append((i, j))
    return out


def geometry_report(label: str, x, elements: Sequence[str], bonds=(), angles=()) -> list[str]:
    """键长、键角相对目标值的最大偏差，以及最近非键距离（查碰撞）。"""
    x = np.asarray(x, float)
    lines = [f"{label}: {len(x)} atoms"]
    tb = [b for b in bonds if len(b) >= 3]
    if tb:
        dev = [abs(np.linalg.norm(x[b[0]] - x[b[1]]) - b[2]) for b in tb]
        lines.append(f"  max bond deviation {max(dev):.3f} A over {len(tb)} restrained bonds")
    if angles:
        dev = [abs(bond_angle(x[a[0]], x[a[1]], x[a[2]]) - a[3]) for a in angles]
        lines.append(f"  max angle deviation {max(dev):.1f} deg over {len(angles)} restrained angles")
    pairs = nonbonded_pairs(len(x), [b[:2] for b in bonds]) if bonds else []
    if pairs:
        P = np.array(pairs)
        r = np.linalg.norm(x[P[:, 0]] - x[P[:, 1]], axis=1)
        k = int(np.argmin(r))
        i, j = pairs[k]
        lines.append(f"  closest non-bonded contact {elements[i]}{i}-{elements[j]}{j} = {r[k]:.2f} A")
    return lines


# ---------------------------------------------------------------- 氢原子


def _unit(v):
    v = np.asarray(v, float)
    return v / np.linalg.norm(v)


def _perp(w):
    t = np.array([1.0, 0, 0]) if abs(w[0]) < 0.9 else np.array([0, 1.0, 0])
    return _unit(t - np.dot(t, w) * w)


def add_hydrogens(
    X,
    elements: Sequence[str],
    bonds: Sequence[Sequence],
    sites: Sequence[tuple[int, int]],
    d_xh: float = 1.09,
    rotor_step_deg: float = 5.0,
):
    """按四面体方向给重原子补氢。sites = [(原子序号, 氢数)]，按顺序放，后放的会避开先放的。
    - 3 个重邻居 + 1 H：沿三条键反方向的合向量；
    - 2 个重邻居 + 1–2 H：两条键的外角平分面上，H–X–H 张开约 109.5°；
    - 1 个重邻居 + 1–3 H（甲基、羟基等）：绕 X–邻居键做转角扫描，取离其他原子最远的构象。
    返回 (新坐标, 新元素表, 新键表)。"""
    X = np.asarray(X, float)
    el = list(elements)
    bl = [list(b[:2]) for b in bonds]
    adj: dict[int, list[int]] = {}
    for a, b in bl:
        adj.setdefault(a, []).append(b)
        adj.setdefault(b, []).append(a)
    newH: list[tuple[int, np.ndarray]] = []
    for c, nh in sites:
        nb = [k for k in adj.get(c, []) if el[k] != "H"]
        xc = X[c]
        if len(nb) == 3 and nh == 1:
            dirs = [-_unit(sum(_unit(X[k] - xc) for k in nb))]
        elif len(nb) == 2 and nh in (1, 2):
            u = _unit(_unit(xc - X[nb[0]]) + _unit(xc - X[nb[1]]))
            v = _unit(np.cross(xc - X[nb[0]], xc - X[nb[1]]))
            a = math.radians(TETRA_DEG / 2)
            dirs = [u * math.cos(a) + v * math.sin(a), u * math.cos(a) - v * math.sin(a)][:nh]
        elif len(nb) == 1 and 1 <= nh <= 3:
            w = _unit(xc - X[nb[0]])
            far = [k for k in adj.get(nb[0], []) if k != c and el[k] != "H"]
            p0 = X[far[0]] - X[nb[0]] if far else _perp(w)
            p0 = _unit(p0 - np.dot(p0, w) * w)
            q0 = np.cross(w, p0)
            t = math.radians(180 - TETRA_DEG)
            others = np.vstack([np.delete(X, c, axis=0)] + [h[1][None] for h in newH])
            best = None
            off = 0.0
            while off < 120.0:
                cand = []
                for phi in (60.0, 180.0, 300.0)[:nh]:
                    ang = math.radians(phi + off)
                    cand.append(w * math.cos(t) + math.sin(t) * (p0 * math.cos(ang) + q0 * math.sin(ang)))
                dmin = min(float(np.linalg.norm(others - (xc + d_xh * dv), axis=1).min()) for dv in cand)
                if best is None or dmin > best[0]:
                    best = (dmin, cand)
                off += rotor_step_deg
            dirs = best[1]
        else:
            raise ValueError(f"atom {c} ({el[c]}): {len(nb)} heavy neighbours + {nh} H not supported")
        for dv in dirs:
            newH.append((c, xc + d_xh * _unit(dv)))
    n0 = len(X)
    Xn = np.vstack([X] + [h[1][None] for h in newH]) if newH else X
    eln = el + ["H"] * len(newH)
    bln = bl + [[h[0], n0 + k] for k, h in enumerate(newH)]
    return Xn, eln, bln


# ---------------------------------------------------------------- 碳层


def graphene_patch(radius: float = 10.5, d_cc: float = 1.42) -> np.ndarray:
    """从无限石墨烯片中截取半径 radius 的圆片，迭代删掉少于 2 个邻居的悬挂原子。"""
    a = d_cc * math.sqrt(3)
    a1 = np.array([a, 0, 0])
    a2 = np.array([a / 2, a * math.sqrt(3) / 2, 0])
    n = int(radius / a) + 3
    pts = []
    for i in range(-2 * n, 2 * n + 1):
        for j in range(-2 * n, 2 * n + 1):
            A = i * a1 + j * a2
            pts.extend((A, A + np.array([0, d_cc, 0])))
    pts = np.array(pts)
    pts -= pts[np.argmin(np.linalg.norm(pts - np.array([0, d_cc / 2, 0]), axis=1))]
    pts = pts[np.linalg.norm(pts[:, :2], axis=1) <= radius]
    while True:
        d = np.linalg.norm(pts[:, None] - pts[None], axis=2)
        nb = ((d > 0.1) & (d < d_cc * 1.1)).sum(axis=1)
        if (nb >= 2).all():
            return pts
        pts = pts[nb >= 2]


def vacancy_with_dopants(pos, elements: Sequence[str], center: int, dopant: str, d_nb: float):
    """删去 center 原子，把它的第一近邻换成 dopant（如石墨烯吡啶氮 N3 空位）；坐标不弛豫。"""
    pos = np.asarray(pos, float)
    d = np.linalg.norm(pos - pos[center], axis=1)
    el = list(elements)
    for i in np.where((d > 0.1) & (d < d_nb))[0]:
        el[int(i)] = dopant
    keep = [i for i in range(len(pos)) if i != center]
    return [el[i] for i in keep], pos[keep]


# ---------------------------------------------------------------- 示例：八面体三（乙二醇二甲醚）配合物


def glyme_octahedral_complex(metal: str, d_mo: float, d_oc: float = 1.42, d_cc: float = 1.51, d_ch: float = 1.09):
    """[M(DME)3]ⁿ⁺ 型八面体螯合示意：六个 O 占八面体顶点，重原子用简谐项 + 软排斥弛豫，再按四面体补 H。
    返回 (elements, positions, bonds, report_lines)。M–O 距离由调用方按文献给，结果只作示意。"""
    dirs = {"+x": (1, 0, 0), "-x": (-1, 0, 0), "+y": (0, 1, 0), "-y": (0, -1, 0), "+z": (0, 0, 1), "-z": (0, 0, -1)}
    el, X, bonds, angles, groups = [metal], [np.zeros(3)], [], [], []
    for pa, pb in (("+x", "+y"), ("-x", "+z"), ("-y", "-z")):
        da, db = np.array(dirs[pa], float), np.array(dirs[pb], float)
        m, n = _unit(da + db), _unit(np.cross(da, db))
        idx = {}
        for key, p in (
            ("Oa", d_mo * da),
            ("Ob", d_mo * db),
            ("Ca", d_mo * da + 1.2 * m + 0.4 * n + 0.3 * (da - db)),
            ("Cb", d_mo * db + 1.2 * m - 0.4 * n + 0.3 * (db - da)),
            ("Ma", d_mo * da + d_oc * _unit(da - 0.6 * db + 0.4 * n)),
            ("Mb", d_mo * db + d_oc * _unit(db - 0.6 * da - 0.4 * n)),
        ):
            idx[key] = len(X)
            X.append(p)
            el.append(key[0] if key[0] != "M" else "C")
        g = idx
        groups.append(g)
        k = 300.0
        bonds += [(0, g["Oa"], d_mo, k), (0, g["Ob"], d_mo, k), (g["Oa"], g["Ca"], d_oc, k), (g["Ob"], g["Cb"], d_oc, k),
                  (g["Ca"], g["Cb"], d_cc, k), (g["Oa"], g["Ma"], d_oc, k), (g["Ob"], g["Mb"], d_oc, k)]
        angles += [(g["Oa"], 0, g["Ob"], 78.0, 20.0), (0, g["Oa"], g["Ca"], 114.0, 50.0), (0, g["Ob"], g["Cb"], 114.0, 50.0),
                   (0, g["Oa"], g["Ma"], 124.0, 50.0), (0, g["Ob"], g["Mb"], 124.0, 50.0),
                   (g["Ca"], g["Oa"], g["Ma"], 112.0, 50.0), (g["Cb"], g["Ob"], g["Mb"], 112.0, 50.0),
                   (g["Oa"], g["Ca"], g["Cb"], 107.5, 50.0), (g["Ob"], g["Cb"], g["Ca"], 107.5, 50.0)]
    X = np.array(X)
    Os = [g["Oa"] for g in groups] + [g["Ob"] for g in groups]
    chelate = {frozenset((g["Oa"], g["Ob"])) for g in groups}
    for i in range(len(Os)):
        for j in range(i + 1, len(Os)):
            if frozenset((Os[i], Os[j])) in chelate:
                continue
            trans = np.dot(_unit(X[Os[i]]), _unit(X[Os[j]])) < -0.5
            angles.append((Os[i], 0, Os[j], 178.0 if trans else 92.0, 20.0))
    member = {i: gi for gi, g in enumerate(groups) for i in g.values()}
    repulse = []
    for i, j in nonbonded_pairs(len(X), bonds):
        inter = member.get(i, -1) != member.get(j, -1) and el[i] == "C" and el[j] == "C" and i in member and j in member
        repulse.append((i, j, 3.8 if inter else 2.9))
    X, _, _ = relax(X, bonds, angles, repulse)
    report = geometry_report(f"[{metal}(DME)3] heavy atoms", X, el, bonds, angles)
    sites = []
    for g in groups:
        sites += [(g["Ca"], 2), (g["Cb"], 2), (g["Ma"], 3), (g["Mb"], 3)]
    Xh, elh, blh = add_hydrogens(X, el, bonds, sites, d_xh=d_ch)
    report += geometry_report("  with H", Xh, elh, blh)[1:]
    return elh, Xh, blh, report


# ---------------------------------------------------------------- 示例与自检


def demo(out: Path) -> list[str]:
    """一组通用示例：岩盐块体、截角纳米晶、冠状 S8、NeRF 链、含吡啶氮空位的碳层、八面体螯合配合物。"""
    rep: list[str] = []

    def put(name, elems, pos, bonds, mode, note):
        s = write_structure(out, name, elems, pos, bonds, mode, note)
        rep.append(f"{s['name']}: {s['atoms']} atoms, {s['bonds']} bonds, mode={s['mode']}")

    a_nacl = 5.640
    e, p = rocksalt(a_nacl, (5, 5, 5), "Na", "Cl")
    put("rocksalt_NaCl_2x2x2", e, p, bonds_within(p, a_nacl / 2 * 1.05), "ball",
        f"NaCl rocksalt, a = {a_nacl} A, 2x2x2 conventional cells (illustrative)")

    a_mgo = 4.212
    e, p = rocksalt(a_mgo, (11, 11, 11), "Mg", "O", origin=(-5, -5, -5))
    planes = [(n, 11.5 * (a_mgo / 2) / math.sqrt(3)) for n in miller_family(1, 1, 1)]
    e, p = truncate_by_planes(e, p, planes)
    put("rocksalt_MgO_truncated", e, p, [], "spacefill",
        f"MgO rocksalt nanocrystal, a = {a_mgo} A, {{100}} faces with {{111}}-truncated corners; morphology illustrative")

    s8 = s8_crown(2.05, 108.0)
    tor = abs(torsion(*s8[:4]))
    put("cyclo_S8_crown", ["S"] * 8, s8, [[k, (k + 1) % 8] for k in range(8)], "ball",
        f"cyclo-S8 crown (D4d), S-S 2.05 A, S-S-S 108 deg, torsion {tor:.1f} deg (computed)")
    rep.append(f"  S8 torsion computed {tor:.1f} deg")

    chain = nerf_chain(["S"] * 6, lambda a, b: 2.06, lambda c: 108.0, 80.0)
    put("S6_chain", ["S"] * 6, chain, [[k, k + 1] for k in range(5)], "ball",
        "S6 chain from internal coordinates: S-S 2.06 A, S-S-S 108 deg, dihedral 80 deg; idealized")

    g = graphene_patch(10.5, 1.42)
    centre = int(np.argmin(np.linalg.norm(g, axis=1)))
    el, gp = vacancy_with_dopants(g, ["C"] * len(g), centre, "N", 1.42 * 1.1)
    put("graphene_N3_vacancy", el, gp, bonds_within(gp, 1.42 * 1.1), "ball",
        "graphene fragment (C-C 1.42 A) with one C vacancy whose three neighbours are pyridinic N; unrelaxed, edges unsaturated")

    el, X, bl, lines = glyme_octahedral_complex("Mg", 2.08)
    rep += lines
    put("glyme_complex_octahedral", el, X, bl, "ball",
        "[M(DME)3] octahedral chelate, M-O 2.08 / O-C 1.42 / C-C 1.51 / C-H 1.09 A; heavy atoms relaxed with harmonic terms, "
        "H placed tetrahedrally with methyl rotor scan; illustrative, not DFT")

    (Path(out) / "geometry_report.txt").write_text("\n".join(rep) + "\n", encoding="utf-8")
    return rep


def selftest() -> None:
    rng = np.random.default_rng(3)
    x = rng.normal(size=(6, 3)) * 1.5
    terms = _terms([(0, 1, 1.5, 10.0), (1, 2, 1.4, 8.0)], [(0, 1, 2, 109.0, 5.0), (2, 3, 4, 100.0, 3.0)], [(0, 5, 3.0), (3, 4, 9.0)])
    _, g = energy_and_grad(x, terms)
    num = np.zeros_like(x)
    h = 1e-6
    for i in range(x.shape[0]):
        for k in range(3):
            xp, xm = x.copy(), x.copy()
            xp[i, k] += h
            xm[i, k] -= h
            num[i, k] = (energy_and_grad(xp, terms)[0] - energy_and_grad(xm, terms)[0]) / (2 * h)
    assert np.allclose(g, num, atol=1e-4), np.abs(g - num).max()

    s8 = s8_crown(2.05, 108.0)
    for k in range(8):
        assert abs(np.linalg.norm(s8[k] - s8[(k + 1) % 8]) - 2.05) < 1e-9
        assert abs(bond_angle(s8[k - 1], s8[k], s8[(k + 1) % 8]) - 108.0) < 1e-6
    ch = nerf_chain(["S"] * 6, lambda a, b: 2.06, lambda c: 108.0, 80.0)
    assert abs(np.linalg.norm(ch[4] - ch[5]) - 2.06) < 1e-9
    assert abs(bond_angle(ch[2], ch[3], ch[4]) - 108.0) < 1e-6
    assert abs(abs(torsion(ch[1], ch[2], ch[3], ch[4])) - 80.0) < 1e-6

    e, p = rocksalt(4.0, (3, 3, 3), "A", "B")
    assert len(e) == 27 and e.count("A") == 14
    assert len(miller_family(1, 1, 1)) == 8 and len(miller_family(1, 0, 0)) == 6

    el, X, bl, lines = glyme_octahedral_complex("Mg", 2.08)
    assert el.count("H") == 30 and len(el) == 49, (len(el), el.count("H"))
    rep = "\n".join(lines)
    dev = float(rep.split("max bond deviation ")[1].split(" ")[0])
    assert dev < 0.05, rep
    P = np.array(nonbonded_pairs(len(X), bl))
    dmin = np.linalg.norm(X[P[:, 0]] - X[P[:, 1]], axis=1).min()
    assert dmin > 1.6, dmin
    print("atom_geom selftest ok")


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[1] == "selftest":
        selftest()
        return 0
    if len(argv) >= 3 and argv[1] == "demo":
        for line in demo(Path(argv[2])):
            print(line)
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
