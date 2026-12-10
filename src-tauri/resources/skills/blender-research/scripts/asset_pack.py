"""素材包模板与示例（blender-research 技能随包；在 Blender 进程内运行，一次只渲一件）。

把本文件复制到项目 analysis/ 下改 REGISTRY 即可做自己的成套素材；由 render_batch.py 逐件起 Blender 子进程调用：

    Blender --background --factory-startup --offline-mode --python-exit-code 1 \\
            --python asset_pack.py -- --root <素材目录> --asset <编号> [--samples 128] [--kit-dir <技能 scripts 目录>]
    Blender ... --python asset_pack.py -- --list          # 只打印全部编号

约定：
- 原子件读 <素材目录>/structures/<名>.json（atom_geom.py 宿主侧算好），按元素合并 bmesh 渲染；
- 介尺度件与装置件全部参数化建模，不导入任何外部模型或图片；
- 产物写 <素材目录>/3d/<编号>.png（透明底）、.blend（可编辑源文件）、.meta.json（视角、单位、来源、局限、
  透明材质自检）；带地面阴影的件 meta 记 floor=true，render_batch.py 只对这些做边缘羽化。

示例编号（演示每类写法，换成自己的课题时整段替换）：
- A01 岩盐球棍 / A02 截角纳米晶空间填充 / A03 八面体螯合配合物（原子件）；
- M01 三行六方棒阵 + 壁锚定颗粒 + 后段半透明填充 / M02 同一棒阵的端面正交视图 / M03 结节状表面膜（介尺度件）；
- D01 低能吸收边荧光 XAS 几何（稀释压片，样品 45°、探测器 90°）/ D02 内壁镀金开窗壳体（逐段材质 lathe）。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path


def _kit_dir(argv: list[str]) -> Path:
    if "--kit-dir" in argv:
        return Path(argv[argv.index("--kit-dir") + 1])
    return Path(__file__).resolve().parent


ARGV = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
sys.path.insert(0, str(_kit_dir(ARGV)))

import asset_kit as K  # noqa: E402
import atoms_blender as AB  # noqa: E402
import scene_illus as SI  # noqa: E402

# 部件配色：与 atoms_blender.ELEMENT_STYLE 同一套色板，全套素材共用
COL = {
    "carbon": "#3B3E44", "particle": "#A5AEBA", "fill": "#E9BE3A", "foil": "#C4C9CF", "film": "#B49A62",
    "steel": "#C7CCD2", "gold": "#D8B45A", "sapphire": "#CFE3F5", "pellet": "#ECEBE4", "holder": "#B9BEC5",
    "black": "#1E1F22", "beam": "#E3B505", "xray": "#F08A24", "window": "#5B5F66",
}
MATS: dict[str, object] = {}


def pbr(key: str, hexc: str, **kw):
    if key not in MATS:
        MATS[key] = SI.make_pbr_mat(key, hexc, **kw)
    return MATS[key]


def glass(key: str, hexc: str, opacity: float = 0.2, ior: float = 1.47):
    """半透明件一律用 glass-shell（Transparent 混合）：透明底下 Principled transmission 会变成不透明。"""
    if key not in MATS:
        MATS[key] = SI.make_glass_shell_mat(key, hexc, opacity=opacity, ior=ior)
    return MATS[key]


def beam(key: str, hexc: str, opacity: float = 0.45, emit: float = 2.0):
    if key not in MATS:
        MATS[key] = SI.make_beam_mat(key, hexc, opacity=opacity, emit_strength=emit)
    return MATS[key]


def steel():
    return pbr("steel", COL["steel"], metallic=0.85, roughness=0.30, coat=0.05)


# ---------------------------------------------------------------- 原子件

ATOMIC = {
    # 编号: (结构名, 方位角, 仰角, 画幅, 额外参数)
    "A01_rocksalt_ball": ("rocksalt_NaCl_2x2x2", -32, 22, (1400, 1400), {}),
    # 离子晶体空间填充用离子半径：默认共价半径会让阳离子比阴离子大，与化学直觉相反
    "A02_nanocrystal_spacefill": ("rocksalt_MgO_truncated", -38, 26, (1400, 1400), {"uv": (32, 16), "radii": "ionic"}),
    "A03_chelate_complex": ("glyme_complex_octahedral", -30, 20, (1400, 1400), {"bond_r": 0.10}),
}


def build_atomic(root: Path, aid: str):
    struct, az, el, size, ex = ATOMIC[aid]
    objs, data = AB.build_atoms(root / "structures" / f"{struct}.json", bond_r=ex.get("bond_r", 0.11),
                                sphere_uv=ex.get("uv", (40, 20)), radii=ex.get("radii"))
    return objs, dict(azim=az, elev=el, size=size, floor=False, units="NONE",
                      provenance=data["note"] + " | coordinates computed by atom_geom.py",
                      limitations="Display radii, not to scale with bond lengths; not a DFT structure unless stated.")


# ---------------------------------------------------------------- 介尺度件

SP, RR, LL = 3.0, 1.0, 9.0  # 棒间距 / 棒半径 / 棒长（任意单位，非按比例）


def build_rods(particles: bool, fill: bool):
    centres = K.hex_rod_centres(rows=3, cols=4, spacing=SP)
    carbon = pbr("carbon", COL["carbon"], roughness=0.58, coat=0.08, bump_scale=16.0, bump_strength=0.22)
    objs = K.rod_array(centres, RR, LL, carbon)
    if particles:
        pm = pbr("particle", COL["particle"], metallic=0.72, roughness=0.30, coat=0.05)
        objs += K.place_particles(K.anchor_particles_on_rods(centres, RR, LL, per_rod=7), pm)
    if fill:
        ring = [(y + (RR + 0.12) * math.cos(t), z + (RR + 0.12) * math.sin(t))
                for (y, z) in centres for t in [2 * math.pi * k / 96 for k in range(96)]]
        hull = K.convex_hull_2d(ring)
        objs.append(K.hull_prism("fill_phase", hull, -LL / 2 + 3.2, LL / 2 + 0.05, glass("fill", COL["fill"], 0.22, 1.9)))
    return objs


def build_film():
    sx, sy = 6.0, 4.0
    foil = pbr("foil", COL["foil"], metallic=0.82, roughness=0.32, coat=0.05)
    film = pbr("film", COL["film"], roughness=0.78, coat=0.0, bump_scale=38.0, bump_strength=0.18)
    H = K.nodular_surface(sx, sy, 300, 200, base=0.30, n_bumps=340, amp=0.26, sigma=(0.10, 0.30), seed=11)
    return [K.box("foil", (sx, sy, 0.9), foil, location=(0, 0, -0.45), bevel=0.05),
            K.heightfield_block("surface_film", sx, sy, H, film, z0=0.0)]


# ---------------------------------------------------------------- 装置件（毫米）


def build_xas_low_edge():
    pellet = K.dilute_pellet(6.5, 1.2, pbr("pellet", COL["pellet"], roughness=0.8, coat=0.0, bump_scale=50, bump_strength=0.12),
                             glass("window_film", "#EEF3F7", opacity=0.22))
    holder = K.box("holder", (34, 26, 2.0), pbr("holder", COL["holder"], metallic=0.75, roughness=0.38, coat=0.03),
                   location=(0, 0, -1.6), bevel=0.3)
    det = [steel(), pbr("black", COL["black"], roughness=0.45, coat=0.1),
           pbr("det_window", COL["window"], metallic=0.6, roughness=0.25)]
    return K.fluorescence_xas([holder] + pellet, beam("beam_in", COL["beam"], 0.55, 2.4), beam("beam_fl", COL["beam"], 0.22, 1.2), det)


def build_window_can():
    gold = pbr("gold", COL["gold"], metallic=0.9, roughness=0.28, coat=0.05)
    r0 = 2.0  # 中心开孔半径
    prof = [(r0, 0.0), (9.7, 0.0), (10.0, 0.3), (10.0, 2.7), (9.75, 2.7), (9.75, 0.45), (9.5, 0.25), (r0, 0.25)]
    can = K.lathe("window_can", prof, [steel(), gold], seg_mat=[0, 0, 0, 0, 1, 1, 1, 0])
    window = K.cylinder("sapphire_window", 3.2, 0.3, glass("sapphire", COL["sapphire"], 0.32, 1.77), location=(0, 0, 0.40))
    import bmesh
    from mathutils import Vector

    import apparatus_kit as AK

    bm = bmesh.new()
    AB.cyl_between(bm, Vector((0, 0, -8)), Vector((0, 0, 10)), 0.9, segs=48, caps=True)
    return [can, window, AK._link_bmesh("xray_beam", bm, beam("xray", COL["xray"], 0.42, 2.2), smooth=True)]


META_MESO = "Schematic, not to scale (units arbitrary)."


def registry():
    R = {}
    R["M01_rods_particles_fill"] = (lambda: build_rods(True, True), dict(
        azim=-34, elev=30, size=(1700, 1100), floor=True, units="NONE",
        provenance="Ordered mesoporous carbon drawn as a 3-row hexagonal rod array with thin bridges; faceted particles "
                   "anchored on rod walls; translucent fill (glass-shell material) over the rear part of the bundle.",
        limitations=META_MESO + " Particle number, size and positions are illustrative."))
    R["M02_rods_endview"] = (lambda: build_rods(True, False), dict(
        azim=-90, elev=0, size=(1500, 1100), floor=False, units="NONE",
        provenance="Same rod array viewed end-on along the rod axis (orthographic) to show hexagonal packing.",
        limitations=META_MESO))
    R["M03_nodular_film"] = (build_film, dict(
        azim=-32, elev=30, size=(1600, 1100), floor=True, units="NONE",
        provenance="Metal foil with a thick nodular surface film (height field with Gaussian nodules).",
        limitations=META_MESO + " Film thickness and morphology are not data."))
    R["D01_xas_fluorescence_low_edge"] = (build_xas_low_edge, dict(
        azim=-58, elev=24, size=(1700, 1100), floor=False, units="METRIC",
        provenance="Fluorescence-mode XAS geometry: incident beam along +x, sample normal at 45 deg, detector at 90 deg; "
                   "sample drawn as a pellet diluted in an inert matrix (low-energy edge). No transmitted beam through the holder.",
        limitations="Distances and detector size illustrative; ion chambers and beamline optics omitted."))
    # 光束伸出壳体下方：阴影地板会垫在光束末端，壳体看起来悬空、影子脱开，所以不配地面阴影
    R["D02_window_can_gold_inner"] = (build_window_can, dict(
        azim=-30, elev=34, size=(1400, 1200), floor=False, units="METRIC",
        provenance="Coin-cell can revolved from an (r, z) profile with per-segment materials: steel outside, gold inner "
                   "surfaces; central hole with a sapphire window (glass-shell) and an axial X-ray beam.",
        limitations="Dimensions approximate; check hole and window sizes against the real cell."))
    return R


# ---------------------------------------------------------------- 渲染一件


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root")
    ap.add_argument("--asset")
    ap.add_argument("--samples", type=int, default=128)
    ap.add_argument("--kit-dir")
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args(ARGV)
    ids = list(ATOMIC) + list(registry())
    if a.list:
        for aid in ids:
            print(f"[asset-id] {aid}")
        return
    if not a.root or a.asset not in ids:
        raise SystemExit(f"need --root and --asset in {ids}")
    import bpy

    root = Path(a.root)
    aid = a.asset
    bpy.ops.wm.read_factory_settings(use_empty=True)
    MATS.clear()
    if aid in ATOMIC:
        objs, cfg = build_atomic(root, aid)
    else:
        fn, cfg = registry()[aid]
        objs = fn()
    w, h = cfg["size"]
    sc = bpy.context.scene
    sc.unit_settings.system = cfg["units"]
    engine = SI.setup_editorial_pbr_scene(sc, width_px=w, height_px=h, transparent=True, samples=a.samples)
    bpy.context.view_layer.update()
    meshes = [o for o in objs if o.type == "MESH"]
    # 取景只算网格包围盒；带地面阴影的件影子会伸出包围盒，留白放大，免得影子贴边被判裁切
    SI.frame_camera(sc, meshes, azim_deg=cfg["azim"], elev_deg=cfg["elev"], ortho=True,
                    margin=0.13 if cfg.get("floor") else 0.07)
    SI.add_studio_lights(sc, meshes)
    if cfg.get("floor"):
        SI.add_pbr_shadow_catcher_floor(sc, meshes, z_offset=-0.02)
    out = root / "3d"
    out.mkdir(parents=True, exist_ok=True)
    warnings = K.audit_transparency(sc)
    sc.render.filepath = str(out / f"{aid}.png")
    bpy.ops.render.render(write_still=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(out / f"{aid}.blend"), compress=True)
    meta = dict(cfg)
    meta.update(asset=aid, kind="schematic", engine=engine, samples=a.samples, blender=bpy.app.version_string,
                objects=len(meshes), faces=sum(len(o.data.polygons) for o in meshes), material_warnings=warnings)
    (out / f"{aid}.meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"[asset-done] {aid}")


main()
