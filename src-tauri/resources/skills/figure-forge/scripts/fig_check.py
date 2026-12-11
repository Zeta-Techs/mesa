#!/usr/bin/env python3
"""图重建与证据包核验（figure-forge 技能随包）：每张图用登记的脚本重跑并核对原始数据指纹、面板像素来源与人工改稿保护。

图登记在 figures/manifest.json：
  {"figures": [{"file": "figures/fig2-ablation.pdf", "script": "figures/make_figures.py", "args": ["fig2"]}]}
  可选证据字段（由 fig_evidence.py record 自动补全）：
  - output_hashes: 生成时刻的输出 SHA-256；若磁盘文件被人手工改过，默认跳过重跑防止覆盖（加 --force-rebuild 才重跑）；
  - inputs: 原始数据路径与 SHA-256（缺文件拦下，内容变更标待你判断）；
  - panels: 逐面板像素来源分类（data / photo / reprint / schematic / ai_generated）及照片裁剪缩放记录；
  - source_data: 导出的期刊格式 Source Data (.xlsx) 路径。
  - kind 为 schematic 的（示意图，由图纸 figure.json 生成）不在这里重跑，见 schematic-forge 的 schematic_check.py；--coverage 照样算已登记。
  - script 按扩展名运行：.py 用当前 Python，.R 用 Rscript，.jl 用 julia；在工作目录下运行，单张最多 5 分钟；
  - 同一脚本出多张图时各登记一行（args 可空，重复的脚本 + 参数只跑一次）。
结论：脚本失败或没生成该文件 → 拦下；重跑后与原文件逐字节一致 → 通过；生成了但字节不同（PDF/PNG 常带时间戳）→ 待你判断，
请人目视对比。
--coverage 另列出稿件里引用了、但没登记脚本的图（交人看）。

结果写进 <工作目录>/.ccode/checks/fig-check.jsonl。退出码：0 没有拦下的；1 有拦下的；2 缺 manifest。
Windows 上把 python3 换成 python。
"""
import argparse
import hashlib
import importlib.util
import json
import re
import shutil
import subprocess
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
CHECKER = "script:fig_check"
TIMEOUT = 300
IMAGE_REF = re.compile(r"!(?:\[(?:[^[\]]|\[[^[\]]*\])*\])\(\s*<?([^)\s>]+)>?|\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}")
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
SIBLING_EXTS = (".svg", ".png", ".pdf", ".eps", ".tif", ".tiff", ".webp", ".jpg", ".jpeg")
VALID_PANEL_CATEGORIES = ("data", "photo", "reprint", "schematic", "ai_generated")
FORBIDDEN_PHOTO_EDIT_RE = re.compile(
    r"(?:inpaint|clone|splice|erase|remove\s+band|generative|ai[-_\s]?(?:gen|edit|fill|upscale)|局部|抹除|擦除|补画|克隆|拼接|文生图|图生图)",
    re.I,
)
JOURNAL_TASK_RE = re.compile(
    r"(?:投期刊|目标期刊|Nature|Science|Cell|Elsevier|Springer|Joule|Chem|ACS|RSC|Wiley|EER|journal\s+submission)",
    re.I,
)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def detect_journal_submission(root):
    task = root / "TASK.md"
    if not task.is_file():
        return None
    try:
        text = task.read_text(encoding="utf-8", errors="replace")[:8000]
    except OSError:
        return None
    m = JOURNAL_TASK_RE.search(text)
    return m.group(0) if m else None


def find_user_edited_outputs(root, fig):
    """比对 manifest 记下的 output_hashes 与当前磁盘文件，返回被人手改过的文件列表。"""
    recorded = fig.get("output_hashes")
    if not isinstance(recorded, dict) or not recorded:
        return []
    edited = []
    for rel_out, expected in recorded.items():
        if not expected:
            continue
        p = root / str(rel_out)
        if p.is_file() and sha256(p) != str(expected):
            edited.append(str(rel_out))
    return edited


def check_figure_provenance(root, fig, file, journal_hit, items):
    """核对一张图登记的原始输入指纹、面板像素来源与 Source Data 附件（无对应字段时静默跳过，兼容老清单）。"""
    inputs = fig.get("inputs")
    if isinstance(inputs, list) and inputs:
        missing = []
        changed = []
        verified = 0
        for raw in inputs:
            if isinstance(raw, str):
                rel, expected = raw, None
            elif isinstance(raw, dict):
                rel, expected = str(raw.get("path", "")), raw.get("sha256")
            else:
                continue
            if not rel:
                continue
            p = root / rel
            if not p.is_file():
                missing.append(rel)
            elif expected and sha256(p) != str(expected):
                changed.append(rel)
            else:
                verified += 1
        if missing:
            items.append(C.item(CHECKER, f"INPUT-MISS-{file}", "figure_provenance", "blocked",
                                f"{file} 登记的原始数据缺失（{len(missing)} 个）", file,
                                source=", ".join(missing[:4]), detail="缺失文件：" + "、".join(missing)))
        if changed:
            items.append(C.item(CHECKER, f"INPUT-CHG-{file}", "figure_provenance", "needs_human",
                                f"{file} 的原始数据在出图后发生变动（{len(changed)} 个）", file,
                                source=", ".join(changed[:4]),
                                detail="指纹与出图时记录不一致，请复核变动并重新跑图更新证据：" + "、".join(changed)))
        if not missing and not changed and verified:
            items.append(C.item(CHECKER, f"INPUT-{file}", "figure_provenance", "passed",
                                f"{file} 原始数据指纹核对一致（{verified} 个文件）", file))

    panels = fig.get("panels")
    if isinstance(panels, list) and panels:
        panel_issue = False
        has_ai_pixel = False
        for idx, panel in enumerate(panels, 1):
            if not isinstance(panel, dict):
                continue
            lbl = str(panel.get("label") or idx)
            cat = str(panel.get("category") or "")
            if cat not in VALID_PANEL_CATEGORIES:
                panel_issue = True
                items.append(C.item(CHECKER, f"PIXEL-CAT-{file}-{lbl}", "figure_provenance", "blocked",
                                    f"{file} 面板 {lbl} 来源类别不合法（{cat or '空'}）", file,
                                    detail=f"必须标明为：{' / '.join(VALID_PANEL_CATEGORIES)}"))
                continue
            edits = [str(e) for e in (panel.get("edits") or []) if str(e).strip()]
            ai_model = str(panel.get("ai_model") or "").strip()
            if cat == "photo":
                bad_edits = [e for e in edits if FORBIDDEN_PHOTO_EDIT_RE.search(e)]
                if ai_model or bad_edits:
                    panel_issue = True
                    items.append(C.item(CHECKER, f"PIXEL-PHOTO-{file}-{lbl}", "figure_provenance", "blocked",
                                        f"{file} 实拍/显微面板 {lbl} 含禁止的局部或生成式 AI 改动", file,
                                        detail="照片类面板仅允许有记录的整体缩放、裁剪与全局亮度/对比度调整；发现："
                                        + ("、".join(bad_edits) if bad_edits else f"ai_model={ai_model}")))
                elif edits:
                    panel_issue = True
                    items.append(C.item(CHECKER, f"PIXEL-PHOTO-EDIT-{file}-{lbl}", "figure_provenance", "needs_human",
                                        f"{file} 实拍/显微面板 {lbl} 做了裁剪/整体调整，请人工核对原图一致", file,
                                        detail="已记录操作：" + "；".join(edits)))
            elif cat == "ai_generated" or ai_model:
                panel_issue = True
                has_ai_pixel = True
                if journal_hit and not fig.get("ai_policy_confirmed"):
                    items.append(C.item(CHECKER, f"AI-POLICY-{file}-{lbl}", "figure_disclosure", "blocked",
                                        f"{file} 面板 {lbl} 含生成式 AI 像素，但未确认目标期刊允许", file,
                                        detail=f"TASK.md 含正式投稿信息（{journal_hit}）；如确已核实期刊政策并经人批准，在 manifest 该图加 \"ai_policy_confirmed\": true"))
                else:
                    items.append(C.item(CHECKER, f"AI-DISC-{file}-{lbl}", "figure_disclosure", "needs_human",
                                        f"{file} 面板 {lbl} 含生成式 AI 图像元素，须在图注与声明中披露", file,
                                        detail=f"模型：{ai_model or '未注明'}"))
            elif cat == "reprint" and not panel.get("source"):
                panel_issue = True
                items.append(C.item(CHECKER, f"REPRINT-SRC-{file}-{lbl}", "figure_provenance", "needs_human",
                                    f"{file} 转载面板 {lbl} 缺少原文出处与许可登记", file))
        if not panel_issue and not has_ai_pixel:
            items.append(C.item(CHECKER, f"PIXEL-{file}", "figure_provenance", "passed",
                                f"{file} 面板像素来源合规已登记（{len(panels)} 个面板，无生成式 AI 像素）", file))

    sd = fig.get("source_data")
    if sd:
        sd_rel = str(sd)
        sd_path = root / sd_rel
        if not sd_path.is_file():
            items.append(C.item(CHECKER, f"SD-MISS-{file}", "figure_provenance", "blocked",
                                f"{file} 登记的源数据表不存在：{sd_rel}", file, source=sd_rel))
        else:
            sd_expected = fig.get("source_data_sha256")
            if sd_expected and sha256(sd_path) != str(sd_expected):
                items.append(C.item(CHECKER, f"SD-CHG-{file}", "figure_provenance", "needs_human",
                                    f"{file} 的源数据表在登记后有变动，请核对与图中数据一致", file, source=sd_rel))
            else:
                items.append(C.item(CHECKER, f"SD-{file}", "figure_provenance", "passed",
                                    f"{file} 期刊源数据表完备（{sd_rel}）", file, source=sd_rel))


def runner(script):
    ext = script.suffix.lower()
    if ext == ".py":
        return [sys.executable]
    if ext == ".r":
        exe = shutil.which("Rscript")
        return [exe] if exe else None
    if ext == ".jl":
        exe = shutil.which("julia")
        return [exe] if exe else None
    return None


def run_script(root, script, args):
    cmd = runner(script)
    if cmd is None:
        return None, f"不认识或本机没装 {script.suffix} 脚本的运行程序"
    try:
        done = subprocess.run(cmd + [str(script)] + [str(a) for a in args], cwd=root, capture_output=True,
                              text=True, encoding="utf-8", errors="replace", timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        return False, f"运行超过 {TIMEOUT // 60} 分钟，已停"
    except OSError as err:
        return False, str(err)
    tail = (done.stderr or done.stdout or "").strip().splitlines()[-3:]
    return done.returncode == 0, "；".join(tail)


def main():
    C.utf8_stdio()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=".", help="工作目录（figures/ 与出图脚本所在）")
    ap.add_argument("--manifest", default="figures/manifest.json")
    ap.add_argument("--coverage", action="store_true", help="另列出稿件引用了但没登记脚本的图")
    ap.add_argument("--files", nargs="*", help="--coverage 查哪些稿件（相对 --root，可带通配）；默认递归 manuscript/")
    ap.add_argument("--force-rebuild", action="store_true", help="忽略人手修改保护，强制按脚本重跑覆盖")
    args = ap.parse_args()
    root = Path(args.root).resolve()
    items = []
    mpath = root / args.manifest
    if not mpath.is_file():
        items.append(C.item(CHECKER, "MANIFEST", "figure_rebuild", "blocked", f"没有图登记文件 {args.manifest}", args.manifest,
                            detail="每张图登记生成它的脚本，见 figure-forge 技能「图登记」"))
        out = C.write_items(root, "fig-check.jsonl", items)
        C.summary(items, out)
        raise SystemExit(2)
    try:
        data = json.loads(mpath.read_text(encoding="utf-8"))
        figures = [f for f in (data.get("figures", []) if isinstance(data, dict) else data) if isinstance(f, dict)]
    except (ValueError, OSError) as err:
        items.append(C.item(CHECKER, "MANIFEST", "figure_rebuild", "blocked", f"图登记文件读不了：{err}", args.manifest))
        out = C.write_items(root, "fig-check.jsonl", items)
        C.summary(items, out)
        raise SystemExit(2)
    journal_hit = detect_journal_submission(root)
    before = {}
    edited_map = {}
    for fig in figures:
        rel_f = str(fig.get("file", ""))
        f = root / rel_f
        before[rel_f] = sha256(f) if f.is_file() else None
        edited_map[rel_f] = find_user_edited_outputs(root, fig)

    # 若同一脚本+参数对应的任一输出被人手改过（且未指定 --force-rebuild），整组跳过运行，防止覆盖手工成品
    protected_keys = set()
    if not args.force_rebuild:
        for fig in figures:
            rel_f = str(fig.get("file", ""))
            if edited_map.get(rel_f) and fig.get("script"):
                protected_keys.add((str(fig.get("script")), tuple(str(a) for a in fig.get("args", []))))

    ran = {}
    for n, fig in enumerate(figures, 1):
        file = str(fig.get("file", ""))
        kind = str(fig.get("kind") or "")
        if kind == "schematic":
            continue  # 示意图由图纸生成，schematic-forge 的 schematic_check.py 负责重建核对（人改过的以人改的为准）
        check_figure_provenance(root, fig, file, journal_hit, items)
        script_rel = str(fig.get("script", ""))
        iid = f"FIG-{file or n}"
        if not script_rel and kind in ("photo", "reprint"):
            target = root / file
            if not file or not target.is_file():
                items.append(C.item(CHECKER, iid, "figure_rebuild", "blocked", f"登记的非脚本图不存在：{file}", file))
            else:
                items.append(C.item(CHECKER, iid, "figure_rebuild", "needs_human",
                                    f"{file} 为 {kind} 类图像（非脚本生成），请按原图与出处清单人工核对", file))
            continue
        if not file or not script_rel:
            items.append(C.item(CHECKER, iid, "figure_rebuild", "needs_human", f"第 {n} 条图登记缺文件或脚本", args.manifest))
            continue
        edited_files = edited_map.get(file) or []
        key = (script_rel, tuple(str(a) for a in fig.get("args", [])))
        if not args.force_rebuild and (edited_files or key in protected_keys):
            who = "、".join(edited_files) if edited_files else "同脚本关联输出"
            items.append(C.item(CHECKER, f"EDITED-{file}", "figure_rebuild", "needs_human",
                                f"{file} 已被人手工修改，跳过重建以防覆盖", file, source=script_rel,
                                detail=f"检测到改动：{who}。以人改过的文件为准；确需推倒重来请加 --force-rebuild，如需把新风格沉淀给后续图可跑 style_profile.py --update"))
            continue
        script = root / script_rel
        if not script.is_file():
            items.append(C.item(CHECKER, iid, "figure_rebuild", "blocked", f"{file} 登记的脚本不存在", file, source=script_rel))
            continue
        if key not in ran:
            ran[key] = run_script(root, script, fig.get("args", []))
        ok, log = ran[key]
        if ok is None:
            items.append(C.item(CHECKER, iid, "figure_rebuild", "needs_human", f"{file} 没法重跑", file, source=script_rel, detail=log))
            continue
        if not ok:
            items.append(C.item(CHECKER, iid, "figure_rebuild", "blocked", f"{file} 的脚本重跑失败", file, source=script_rel, detail=log))
            continue
        target = root / file
        if not target.is_file():
            items.append(C.item(CHECKER, iid, "figure_rebuild", "blocked", f"脚本跑完了，但没有生成 {file}", file, source=script_rel,
                                detail="输出文件名与登记对不上"))
            continue
        old = before.get(file)
        if old == sha256(target):
            items.append(C.item(CHECKER, iid, "figure_rebuild", "passed", f"{file} 重跑后逐字节一致", file, source=script_rel))
        elif old is None:
            items.append(C.item(CHECKER, iid, "figure_rebuild", "passed", f"{file} 由脚本重新生成（原来没有这个文件）", file,
                                source=script_rel))
        else:
            items.append(C.item(CHECKER, iid, "figure_rebuild", "needs_human", f"{file} 重跑出了图，但与原文件字节不同", file,
                                source=script_rel, detail="PDF / PNG 常带生成时间；请目视对比，确认数据与画面一致"))
    if args.coverage:
        registered = set()
        reg_hashes = set()
        for f in figures:
            primary = str(f.get("file", "")).lstrip("./")
            outs = [primary] + [str(o).lstrip("./") for o in (f.get("outputs") or []) if o]
            if primary and (f.get("script") or f.get("spec")):
                stem = Path(primary).with_suffix("")
                outs.extend(f"{stem.as_posix()}{ext}" for ext in SIBLING_EXTS)
            for rel_out in outs:
                if not rel_out:
                    continue
                registered.add(rel_out)
                p = root / rel_out
                if p.is_file():
                    reg_hashes.add(sha256(p))
        seen_cov = set()
        for path in C.manuscript_files(root, C.MANUSCRIPT_HELPER_RE, args.files):
            rel = path.relative_to(root).as_posix()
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
                    if ref.startswith(("http://", "https://")):
                        continue
                    norm = (path.parent / ref).resolve()
                    try:
                        ref_rel = norm.relative_to(root).as_posix()
                    except ValueError:
                        ref_rel = ref
                    if ref_rel in registered or ref.lstrip("./") in registered or ref_rel in seen_cov:
                        continue
                    if norm.is_file() and sha256(norm) in reg_hashes:
                        continue
                    panel_spec = norm.with_suffix(".json")
                    if panel_spec.is_file():
                        try:
                            pdata = json.loads(panel_spec.read_text(encoding="utf-8"))
                            if isinstance(pdata, dict) and isinstance(pdata.get("panels"), list) and pdata["panels"]:
                                continue
                        except (ValueError, OSError):
                            pass
                    seen_cov.add(ref_rel)
                    items.append(C.item(CHECKER, f"COV-{ref_rel}", "figure_rebuild", "needs_human",
                                        f"稿件引用的 {ref_rel} 没登记生成脚本", rel, no,
                                        detail="数据图要登记脚本；示意图、转载图写明来源即可"))
    out = C.write_items(root, "fig-check.jsonl", items)
    raise SystemExit(C.summary(items, out))


if __name__ == "__main__":
    main()
