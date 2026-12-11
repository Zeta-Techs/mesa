#!/usr/bin/env python3
"""投稿前图像完整性防误用初筛（figure-forge 技能随包）：
扫描稿件引用及 figures/ 下的位图，检查：
  1. 同一张图在稿件不同位置被重复引用；
  2. 不同文件名的完全重复图（SHA-256 逐字节一致）；
  3. 明显缩放、重压缩、旋转、水平/垂直翻转复用（8 向感知哈希 dHash）；
  4. 明显的子块裁切复用（含跨图与单张多联图内部四象限明显重复粘贴）。

定位说明：本脚本是投稿前「防手滑误贴」的本地初筛，所有疑似项均标为「待你判断」交由作者核对原图，
不打分、不替代期刊采用的 Proofig / ImageTwin 等专业图像取证模型。

用法（Windows 上把 python3 换成 python）：
  python3 fig_integrity.py [--root .] [--files manuscript/*.md] [--extra-dirs submission]
结果写进 <工作目录>/.ccode/checks/fig-integrity.jsonl。退出码：0 无拦下；1 有损坏图片等拦下项。
"""
import argparse
import hashlib
import importlib.util
import json
import math
import re
import sys
from pathlib import Path


def load_common():
    here = Path(__file__).resolve()
    for path in (here.parent / "mesa_checks.py", here.parents[3] / "mesa_checks.py"):
        if path.is_file():
            spec = importlib.util.spec_from_file_location("mesa_checks", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod
    raise FileNotFoundError("找不到 mesa_checks.py（应与本脚本同目录）。在技能页更新 figure-forge 技能后再试")


C = load_common()
CHECKER = "script:fig_integrity"
IMAGE_REF = re.compile(r"!(?:\[(?:[^[\]]|\[[^[\]]*\])*\])\(\s*<?([^)\s>]+)>?|\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}")
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
RASTER_EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}
SKIP_PARTS = {".git", ".ccode", ".history", "concepts", "node_modules", "target", "__pycache__"}
SKIP_NAME_RE = re.compile(r"(?:contact[_-]?sheet|preview_contact_sheet|-gray|-grid)\.", re.I)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def norm_rel(root, p):
    try:
        return Path(p).resolve().relative_to(Path(root).resolve()).as_posix()
    except ValueError:
        return Path(p).as_posix()


def load_sibling_groups(root, manifest_rel):
    """读取 figures/manifest.json，将同一登记条目的主图与衍生副本归为同源组，避免同图多格式副本误报重复。"""
    mpath = root / manifest_rel
    groups = []
    if not mpath.is_file():
        return groups
    try:
        data = json.loads(mpath.read_text(encoding="utf-8"))
        figs = data.get("figures", []) if isinstance(data, dict) else data
    except (OSError, ValueError):
        return groups
    for f in figs:
        if not isinstance(f, dict):
            continue
        members = set()
        primary = str(f.get("file") or "").lstrip("./")
        if primary:
            members.add(primary)
            stem = Path(primary).with_suffix("").as_posix()
            for ext in RASTER_EXTS:
                members.add(stem + ext)
        for o in (f.get("outputs") or []):
            if o:
                members.add(str(o).lstrip("./"))
        if members:
            groups.append(members)
    return groups


def are_known_siblings(rel_a, rel_b, groups):
    if rel_a == rel_b:
        return True
    for g in groups:
        if rel_a in g and rel_b in g:
            return True
    return False


def collect_manuscript_refs(root, explicit_files):
    """返回 {rel_img_path: [(manuscript_rel, line_no), ...]}。"""
    refs = {}
    for path in C.manuscript_files(root, C.MANUSCRIPT_HELPER_RE, explicit_files):
        mrel = path.relative_to(root).as_posix()
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            continue
        fence = None
        for no, text in enumerate(lines, 1):
            m_fence = FENCE_RE.match(text)
            if m_fence:
                tok = m_fence.group(1)
                if fence is None:
                    fence = tok
                    continue
                if tok[0] == fence[0] and len(tok) >= len(fence):
                    fence = None
                    continue
            if fence is not None:
                continue
            for a, b in IMAGE_REF.findall(text):
                ref = (a or b).strip()
                if not ref or ref.startswith(("http://", "https://")):
                    continue
                target = (path.parent / ref).resolve()
                rel = norm_rel(root, target)
                refs.setdefault(rel, []).append((mrel, no))
    return refs


def collect_candidate_images(root, refs, extra_dirs):
    seen = {}
    scan_dirs = [root / "figures"] + [root / d for d in (extra_dirs or [])]
    for d in scan_dirs:
        if not d.is_dir():
            continue
        for p in sorted(d.rglob("*")):
            if not p.is_file() or p.suffix.lower() not in RASTER_EXTS:
                continue
            if any(part in SKIP_PARTS for part in p.parts) or SKIP_NAME_RE.search(p.name):
                continue
            rel = norm_rel(root, p)
            seen[rel] = p
    for rel in refs:
        p = root / rel
        if p.is_file() and p.suffix.lower() in RASTER_EXTS and not SKIP_NAME_RE.search(p.name):
            seen[rel] = p
    return seen


def gray_stddev(gray_im):
    pixels = list(gray_im.getdata())
    if not pixels:
        return 0.0
    mean = sum(pixels) / len(pixels)
    var = sum((px - mean) ** 2 for px in pixels) / len(pixels)
    return math.sqrt(var)


def dhash64(gray_im):
    """64 位横向差分感知哈希（9×8 灰度图相邻像素比较）。"""
    small = gray_im.resize((9, 8))
    px = list(small.getdata())
    bits = 0
    bit_pos = 0
    for row in range(8):
        base = row * 9
        for col in range(8):
            if px[base + col] > px[base + col + 1]:
                bits |= (1 << bit_pos)
            bit_pos += 1
    return bits


def hamming(a, b):
    return (a ^ b).bit_count()


def dihedral_hashes(gray_im, Image):
    """返回 8 种旋转/镜像变换的名称与 dHash。"""
    t = Image.Transpose
    ops = [
        ("原向", gray_im),
        ("旋转 90°", gray_im.transpose(t.ROTATE_90)),
        ("旋转 180°", gray_im.transpose(t.ROTATE_180)),
        ("旋转 270°", gray_im.transpose(t.ROTATE_270)),
        ("水平镜像", gray_im.transpose(t.FLIP_LEFT_RIGHT)),
        ("垂直镜像", gray_im.transpose(t.FLIP_TOP_BOTTOM)),
        ("镜像+90°", gray_im.transpose(t.FLIP_LEFT_RIGHT).transpose(t.ROTATE_90)),
        ("镜像+270°", gray_im.transpose(t.FLIP_LEFT_RIGHT).transpose(t.ROTATE_270)),
    ]
    return [(label, dhash64(im)) for label, im in ops]


def informative_tiles(gray_im, min_std=16.0):
    """切出 4 个非重叠象限 + 1 个中心裁剪块（跳过单调空白/纯色块）。"""
    w, h = gray_im.size
    if w < 120 or h < 120:
        return []
    boxes = [
        ("左上象限", (0, 0, w // 2, h // 2)),
        ("右上象限", (w // 2, 0, w, h // 2)),
        ("左下象限", (0, h // 2, w // 2, h)),
        ("右下象限", (w // 2, h // 2, w, h)),
        ("中心区域", (w // 4, h // 4, (3 * w) // 4, (3 * h) // 4)),
    ]
    out = []
    for name, box in boxes:
        crop = gray_im.crop(box)
        std = gray_stddev(crop.resize((32, 32)))
        if std >= min_std:
            out.append((name, dhash64(crop), std))
    return out


def main():
    C.utf8_stdio()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=".")
    ap.add_argument("--manifest", default="figures/manifest.json")
    ap.add_argument("--files", nargs="*", help="指定扫描的稿件文件（相对 --root）；默认递归 manuscript/")
    ap.add_argument("--extra-dirs", nargs="*", help="除 figures/ 外额外扫描的图片目录")
    ap.add_argument("--threshold", type=int, default=6, help="整图感知哈希汉明距离阈值（默认 6）")
    ap.add_argument("--crop-threshold", type=int, default=4, help="子块裁切匹配汉明距离阈值（默认 4）")
    a = ap.parse_args()

    root = Path(a.root).resolve()
    items = []
    sibling_groups = load_sibling_groups(root, a.manifest)
    refs = collect_manuscript_refs(root, a.files)

    # 1. 稿件内同一图片路径在多处被重复引用
    for rel, locs in sorted(refs.items()):
        if len(locs) > 1:
            loc_str = "、".join(f"{f}:{ln}" for f, ln in locs[:6])
            items.append(C.item(
                CHECKER, f"MS-DUP-{rel}", "figure_integrity", "needs_human",
                f"稿件中多处引用了同一图片文件 {rel}（共 {len(locs)} 处）",
                locs[0][0], locs[0][1],
                detail=f"出现位置：{loc_str}。请确认是有意复用还是误填了相同文件名",
            ))

    candidates = collect_candidate_images(root, refs, a.extra_dirs)
    if not candidates:
        items.append(C.item(
            CHECKER, "INTEGRITY-EMPTY", "figure_integrity", "needs_human",
            "未在 figures/ 或稿件引用中找到可扫描的位图文件",
            detail="若稿件仅含矢量 SVG/PDF，建议导出一套 PNG 预览后再做投稿前图像防重复自查",
        ))
        out = C.write_items(root, "fig-integrity.jsonl", items)
        raise SystemExit(C.summary(items, out))

    # 2. 逐字节 SHA-256 完全重复检测
    by_hash = {}
    for rel, path in sorted(candidates.items()):
        try:
            digest = sha256(path)
        except OSError as err:
            items.append(C.item(CHECKER, f"READ-{rel}", "figure_integrity", "blocked", f"无法读取图片 {rel}：{err}", rel))
            continue
        by_hash.setdefault(digest, []).append(rel)

    exact_pairs = set()
    for digest, rels in by_hash.items():
        if len(rels) < 2:
            continue
        for i in range(len(rels)):
            for j in range(i + 1, len(rels)):
                ra, rb = rels[i], rels[j]
                if are_known_siblings(ra, rb, sibling_groups):
                    continue
                exact_pairs.add((ra, rb))
                items.append(C.item(
                    CHECKER, f"EXACT-DUP-{digest[:10]}-{i}-{j}", "figure_integrity", "needs_human",
                    f"发现完全相同的两张图片：{ra} 与 {rb}",
                    ra, source=rb,
                    detail=f"两文件 SHA-256 完全一致（{digest[:16]}…），且不在 manifest 同图多格式副本组内，请核查是否误插同一张图",
                ))

    # 3. 感知哈希（缩放/重压缩/旋转/镜像/裁切复用）
    try:
        from PIL import Image, UnidentifiedImageError
        has_pil = True
    except ImportError:
        has_pil = False
        items.append(C.item(
            CHECKER, "INTEGRITY-NOPIL", "figure_integrity", "needs_human",
            "本机缺少 Pillow，仅完成了逐字节重复查重，未做缩放/翻转/裁切相似度初筛",
            detail="安装 Pillow（pip install Pillow）后重跑 fig_integrity.py 即可启用感知哈希与子块初筛",
        ))

    if has_pil:
        features = {}
        for rel, path in sorted(candidates.items()):
            try:
                with Image.open(path) as raw_im:
                    gray = raw_im.convert("L")
                    w, h = gray.size
                    std = gray_stddev(gray.resize((32, 32)))
                    dhashes = dihedral_hashes(gray, Image) if std >= 14.0 else []
                    tiles = informative_tiles(gray) if std >= 14.0 else []
                    features[rel] = {"w": w, "h": h, "std": std, "dhashes": dhashes, "tiles": tiles}
            except (OSError, UnidentifiedImageError) as err:
                items.append(C.item(
                    CHECKER, f"CORRUPT-{rel}", "figure_integrity", "blocked",
                    f"图片文件损坏或格式异常：{rel}", rel, detail=str(err),
                ))

        # 3a. 跨图整图（8 向）与裁切块比对
        rels = sorted(features.keys())
        for i in range(len(rels)):
            ra = rels[i]
            fa = features[ra]
            if not fa["dhashes"]:
                continue
            orig_a = fa["dhashes"][0][1]
            for j in range(i + 1, len(rels)):
                rb = rels[j]
                if (ra, rb) in exact_pairs or are_known_siblings(ra, rb, sibling_groups):
                    continue
                fb = features[rb]
                if not fb["dhashes"]:
                    continue
                # 整图 8 向比对
                best = None
                for orient, hb in fb["dhashes"]:
                    dist = hamming(orig_a, hb)
                    if dist <= a.threshold and (best is None or dist < best[0]):
                        best = (dist, orient)
                if best is not None:
                    dist, orient = best
                    items.append(C.item(
                        CHECKER, f"SIM-FULL-{i}-{j}", "figure_integrity", "needs_human",
                        f"疑似复用图（{orient}，差异 {dist}/64）：{ra} ↔ {rb}",
                        ra, source=rb,
                        detail="整图感知哈希高度接近（可能是缩放、重压缩、旋转或镜像后的同一张图）；请人工对照原图核实（初筛不替代 Proofig）",
                    ))
                    continue

                # 裁切复用：图 A 的子块 vs 图 B 整图（或反向），以及图 A 非中心子块 vs 图 B 非中心子块
                crop_hit = None
                for tname, th, _ in fa["tiles"]:
                    for orient, hb in fb["dhashes"]:
                        d = hamming(th, hb)
                        if d <= a.crop_threshold:
                            crop_hit = (d, f"{ra} 的{tname} 匹配 {rb}（{orient}）")
                            break
                    if crop_hit:
                        break
                if not crop_hit:
                    for tname, th, _ in fb["tiles"]:
                        for orient, ha in fa["dhashes"]:
                            d = hamming(th, ha)
                            if d <= a.crop_threshold:
                                crop_hit = (d, f"{rb} 的{tname} 匹配 {ra}（{orient}）")
                                break
                        if crop_hit:
                            break
                if not crop_hit:
                    # 仅对高纹理象限（std >= 22）互查，避免普通折线图空白坐标框误报
                    qa = [(n, h) for n, h, s in fa["tiles"] if n != "中心区域" and s >= 22.0]
                    qb = [(n, h) for n, h, s in fb["tiles"] if n != "中心区域" and s >= 22.0]
                    for na, ha in qa:
                        for nb, hb in qb:
                            d = hamming(ha, hb)
                            if d <= max(2, a.crop_threshold - 1):
                                crop_hit = (d, f"{ra} 的{na} 与 {rb} 的{nb} 高度相似")
                                break
                        if crop_hit:
                            break
                if crop_hit:
                    dist, desc = crop_hit
                    items.append(C.item(
                        CHECKER, f"SIM-CROP-{i}-{j}", "figure_integrity", "needs_human",
                        f"疑似局部裁切复用（差异 {dist}/64）：{desc}",
                        ra, source=rb,
                        detail="检测到局部子块高度相似，请人工对照原始未裁切数据/显微原图确认（本初筛不替代专业取证工具）",
                    ))

        # 3b. 单张大图内部 4 象限自查（防多联图内部误把同一张显微照片贴两次）
        for idx, ra in enumerate(rels):
            fa = features[ra]
            if min(fa["w"], fa["h"]) < 240:
                continue
            quads = [(n, h) for n, h, s in fa["tiles"] if n != "中心区域" and s >= 22.0]
            for qi in range(len(quads)):
                for qj in range(qi + 1, len(quads)):
                    d = hamming(quads[qi][1], quads[qj][1])
                    if d <= 3:
                        items.append(C.item(
                            CHECKER, f"INTRA-DUP-{idx}-{qi}-{qj}", "figure_integrity", "needs_human",
                            f"单图内部疑似重复粘贴：{ra} 的{quads[qi][0]}与{quads[qj][0]}高度相似（差异 {d}/64）",
                            ra,
                            detail="请检查多联图内部是否误贴了同一张照片或子图",
                        ))

    if not items:
        items.append(C.item(
            CHECKER, "INTEGRITY-CLEAN", "figure_integrity", "passed",
            f"投稿前图像防重复初筛完成：扫描 {len(candidates)} 张图，未检出完全重复或明显翻转/裁切复用",
            detail="本检查为本地防手滑初筛，不可替代期刊使用的 Proofig / ImageTwin 等专业图像取证工具；实拍与显微类图请同时保留未裁切原图备查",
        ))

    out = C.write_items(root, "fig-integrity.jsonl", items)
    raise SystemExit(C.summary(items, out))


if __name__ == "__main__":
    main()
