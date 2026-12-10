#!/usr/bin/env python3
"""素材包批量出图（blender-research 技能随包；宿主侧运行）。

每件素材单独起一个无头 Blender 子进程（一件崩了不连坐、场景互不串味），渲完后：
1. 只对 meta.floor=true（带地面阴影）的件做边缘羽化（scene_illus.feather_shadow_edges），其余不动；
2. 跑 scene_illus.check_render_image 查空图与裁边，结果写回 <编号>.meta.json；
3. 汇总 3d/blender-manifest.json（文件哈希、来源、局限、零生成式像素、待人工审图）；
4. 把每张透明 PNG 先**合成到白底**再拼成 3d/preview_contact_sheet.png——透明 PNG 在不少查看器里显示成黑底，
   直接审图会误判颜色与边缘。

用法：
    python3 render_batch.py --root <素材目录> [--script asset_pack.py] [--blender <路径>] [--samples 128] [编号 ...]
    python3 render_batch.py --root <素材目录> --preview-only     # 不渲染，只重出 manifest 与预览拼图
不写编号时先用 --list 问素材脚本要全部编号。Windows 上用 python 代替 python3。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import scene_illus as SI  # noqa: E402

BLENDER_FLAGS = ["--background", "--factory-startup", "--offline-mode", "--python-exit-code", "1"]


def find_blender(explicit: str | None) -> str:
    """--blender > MESA_BLENDER / BLENDER 环境变量 > PATH 里的 blender > 各平台默认安装位置。"""
    cands = [explicit, os.environ.get("MESA_BLENDER"), os.environ.get("BLENDER"), shutil.which("blender"),
             "/Applications/Blender.app/Contents/MacOS/Blender"]
    if sys.platform == "win32":
        base = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Blender Foundation"
        cands += [str(p / "blender.exe") for p in sorted(base.glob("Blender*"), reverse=True)] if base.is_dir() else []
    for c in cands:
        if c and Path(c).is_file():
            return c
    raise SystemExit("Blender not found: pass --blender <absolute path>")


def list_ids(blender: str, script: Path, kit: Path) -> list[str]:
    r = subprocess.run([blender, *BLENDER_FLAGS, "--python", str(script), "--", "--list", "--kit-dir", str(kit)],
                       capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
    ids = [ln.split("]", 1)[1].strip() for ln in r.stdout.splitlines() if ln.startswith("[asset-id]")]
    if not ids:
        raise SystemExit(f"--list returned no ids (rc={r.returncode}):\n{r.stderr[-2000:]}")
    return ids


def render_one(blender: str, script: Path, kit: Path, root: Path, aid: str, samples: int, timeout: int) -> dict:
    out = root / "3d"
    t0 = time.time()
    cmd = [blender, *BLENDER_FLAGS, "--python", str(script), "--", "--root", str(root), "--asset", aid,
           "--samples", str(samples), "--kit-dir", str(kit)]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
        rc, so, se = r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired:
        rc, so, se = -1, "", f"timeout after {timeout}s"
    with (out / "render.log").open("a", encoding="utf-8") as f:
        f.write(f"===== {aid} rc={rc} {time.time() - t0:.1f}s\n{so[-3000:]}\n{se[-3000:]}\n")
    png, meta_p = out / f"{aid}.png", out / f"{aid}.meta.json"
    if rc != 0 or not png.is_file() or not meta_p.is_file():
        return {"asset": aid, "ok": False, "rc": rc}
    meta = json.loads(meta_p.read_text(encoding="utf-8"))
    if meta.get("floor"):
        SI.feather_shadow_edges(png)
    meta["check"] = SI.check_render_image(png)
    meta["render_seconds"] = round(time.time() - t0, 1)
    meta_p.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    return {"asset": aid, "ok": True, "seconds": meta["render_seconds"], "warnings": meta["check"].get("warnings", [])
            + meta.get("material_warnings", [])}


def write_manifest(root: Path) -> Path:
    out = root / "3d"
    items = []
    for meta_p in sorted(out.glob("*.meta.json")):
        m = json.loads(meta_p.read_text(encoding="utf-8"))
        aid = m["asset"]
        files = {}
        for ext in ("png", "blend"):
            fp = out / f"{aid}.{ext}"
            if fp.is_file():
                files[ext] = {"path": f"3d/{aid}.{ext}", "sha256": hashlib.sha256(fp.read_bytes()).hexdigest()}
        keep = ("units", "provenance", "limitations", "blender", "engine", "samples", "check", "material_warnings")
        items.append({"asset": aid, "files": files, **{k: m[k] for k in keep if k in m},
                      "kind": "schematic", "generative_ai_pixels": False, "human_review": "pending"})
    path = out / "blender-manifest.json"
    path.write_text(json.dumps({"assets": items}, ensure_ascii=False, indent=1), encoding="utf-8")
    return path


def contact_sheet(root: Path, cell: int = 360, cols: int = 4) -> Path | None:
    """透明 PNG 合成到白底后拼成网格预览，每格下方写编号。"""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        print("Pillow missing: skip preview contact sheet", file=sys.stderr)
        return None
    pngs = [p for p in sorted((root / "3d").glob("*.png")) if p.name != "preview_contact_sheet.png"]
    if not pngs:
        return None
    label_h = 28
    rows = (len(pngs) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * cell, rows * (cell + label_h)), "white")
    draw = ImageDraw.Draw(sheet)
    for k, p in enumerate(pngs):
        with Image.open(p) as im:
            rgba = im.convert("RGBA")
        flat = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        flat.alpha_composite(rgba)
        flat = flat.convert("RGB")
        flat.thumbnail((cell - 12, cell - 12))
        x0, y0 = (k % cols) * cell, (k // cols) * (cell + label_h)
        sheet.paste(flat, (x0 + (cell - flat.width) // 2, y0 + (cell - flat.height) // 2))
        draw.rectangle([x0 + 2, y0 + 2, x0 + cell - 3, y0 + cell + label_h - 3], outline=(220, 220, 220))
        draw.text((x0 + 8, y0 + cell + 6), p.stem[:44], fill=(40, 40, 40))
    out = root / "3d" / "preview_contact_sheet.png"
    sheet.save(out)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--root", required=True, type=Path)
    ap.add_argument("--script", type=Path, default=HERE / "asset_pack.py")
    ap.add_argument("--blender")
    ap.add_argument("--samples", type=int, default=128)
    ap.add_argument("--timeout", type=int, default=1800)
    ap.add_argument("--preview-only", action="store_true")
    a = ap.parse_args()
    root = a.root.resolve()
    (root / "3d").mkdir(parents=True, exist_ok=True)
    failed = []
    if not a.preview_only:
        blender = find_blender(a.blender)
        script = a.script.resolve()
        ids = a.ids or list_ids(blender, script, HERE)
        for aid in ids:
            res = render_one(blender, script, HERE, root, aid, a.samples, a.timeout)
            if res["ok"]:
                print(f"ok {aid} {res['seconds']}s warnings={res['warnings']}", flush=True)
            else:
                failed.append(aid)
                print(f"FAIL {aid} rc={res['rc']} (see 3d/render.log)", flush=True)
    print("manifest", write_manifest(root))
    sheet = contact_sheet(root)
    if sheet:
        print("preview", sheet)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
