#!/usr/bin/env python3
"""数据图证据包、期刊 Source Data Excel / Origin 数据包导出与合规声明汇总（figure-forge 技能随包）。

三个子命令（Windows 上把 python3 换成 python）：
  1. record       把单张图的原始输入指纹、处理参数、人工科学决策、面板像素来源、软件版本与输出哈希写入 figures/manifest.json
  2. source-data  按「一图一文件、每面板一页」导出期刊格式 Source Data (.xlsx)，可选同步输出 Mac 友好 Origin 导入包
  3. disclose     汇总 figures/manifest.json、示意图 render.json、blender-manifest.json 与 .ccode/record.jsonl，
                  生成方法段绘图说明、代码与源数据可用性声明及逐图 AI 使用事实清单草稿

也可在出图脚本里直接 import 本文件调用 record_figure / export_source_data / export_origin_pack。
"""
import argparse
import csv
import datetime
import hashlib
import importlib.metadata
import json
import os
import platform
import re
import sys
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

VALID_KINDS = ("data", "schematic", "photo", "reprint", "ai_generated")
VALID_PANEL_CATEGORIES = ("data", "photo", "reprint", "schematic", "ai_generated")
TRACKED_PACKAGES = ("matplotlib", "numpy", "scipy", "pandas", "seaborn", "Pillow", "openpyxl")
SKIP_WALK_DIRS = {".git", "node_modules", "target", "__pycache__", ".venv", "venv"}


def utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def norm_rel(root, p):
    p = Path(p)
    if p.is_absolute():
        try:
            return p.resolve().relative_to(Path(root).resolve()).as_posix()
        except ValueError:
            return p.as_posix()
    return p.as_posix().lstrip("./")


def collect_software_info(script_path=None, origin_version=None):
    info = {
        "python": platform.python_version(),
        "platform": platform.system(),
    }
    pkgs = {}
    for name in TRACKED_PACKAGES:
        try:
            pkgs[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            continue
    if pkgs:
        info["packages"] = pkgs
    if origin_version:
        info["origin"] = str(origin_version)
    if script_path and Path(script_path).is_file():
        info["script_sha256"] = sha256_file(script_path)
    return info


def load_manifest(mpath):
    if not mpath.is_file():
        return {"figures": []}
    raw = json.loads(mpath.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        return {"figures": [x for x in raw if isinstance(x, dict)]}
    if isinstance(raw, dict):
        figs = raw.get("figures")
        if not isinstance(figs, list):
            raw["figures"] = []
        return raw
    return {"figures": []}


def save_manifest(mpath, data):
    mpath.parent.mkdir(parents=True, exist_ok=True)
    tmp = mpath.with_suffix(f".tmp{os.getpid()}")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, mpath)


def parse_input_spec(root, raw):
    """解析 'path' 或 'path::role::note'，自动算 SHA-256 与字节大小。"""
    if isinstance(raw, dict):
        rel = norm_rel(root, raw.get("path", ""))
        item = dict(raw)
        item["path"] = rel
    else:
        parts = str(raw).split("::")
        rel = norm_rel(root, parts[0].strip())
        item = {"path": rel}
        if len(parts) > 1 and parts[1].strip():
            item["role"] = parts[1].strip()
        if len(parts) > 2 and parts[2].strip():
            item["note"] = parts[2].strip()
    fpath = Path(root) / rel
    if fpath.is_file():
        item["sha256"] = sha256_file(fpath)
        item["bytes"] = fpath.stat().st_size
    else:
        item.setdefault("missing", True)
    return item


def parse_decision_spec(raw):
    if isinstance(raw, dict):
        d = dict(raw)
        d.setdefault("decided_by", "author")
        d.setdefault("at", utc_now()[:10])
        return d
    text = str(raw).strip()
    if text.startswith("{"):
        d = json.loads(text)
        d.setdefault("decided_by", "author")
        d.setdefault("at", utc_now()[:10])
        return d
    parts = [p.strip() for p in text.split("|")]
    out = {
        "topic": parts[0] if len(parts) > 0 else "",
        "decision": parts[1] if len(parts) > 1 else "",
        "reason": parts[2] if len(parts) > 2 else "",
        "decided_by": parts[3] if len(parts) > 3 and parts[3] else "author",
        "at": utc_now()[:10],
    }
    return out


def parse_panel_spec(root, raw):
    if isinstance(raw, dict):
        p = dict(raw)
    else:
        text = str(raw).strip()
        if text.startswith("{"):
            p = json.loads(text)
        else:
            parts = [x.strip() for x in text.split(":", 3)]
            p = {
                "label": parts[0] if len(parts) > 0 else "",
                "category": parts[1] if len(parts) > 1 and parts[1] else "data",
            }
            if len(parts) > 2 and parts[2]:
                p["source"] = norm_rel(root, parts[2])
            if len(parts) > 3 and parts[3]:
                p["edits"] = [e.strip() for e in parts[3].split(";") if e.strip()]
    cat = p.get("category", "data")
    if cat not in VALID_PANEL_CATEGORIES:
        raise ValueError(f"不认识的面板来源类别 {cat!r}（允许：{', '.join(VALID_PANEL_CATEGORIES)}）")
    if p.get("source"):
        src_path = Path(root) / str(p["source"])
        if src_path.is_file() and not p.get("source_sha256"):
            p["source_sha256"] = sha256_file(src_path)
    return p


def record_figure(
    root,
    file,
    *,
    manifest="figures/manifest.json",
    script=None,
    args=None,
    title=None,
    kind="data",
    outputs=None,
    inputs=None,
    params=None,
    decisions=None,
    panels=None,
    source_data=None,
    ai_used=None,
    ai_policy_confirmed=False,
    origin_version=None,
):
    root = Path(root).resolve()
    mpath = root / manifest
    data = load_manifest(mpath)
    file_rel = norm_rel(root, file)
    if kind not in VALID_KINDS:
        raise ValueError(f"不认识的图类别 {kind!r}（允许：{', '.join(VALID_KINDS)}）")

    existing = None
    for entry in data["figures"]:
        if norm_rel(root, entry.get("file", "")) == file_rel:
            existing = entry
            break
    if existing is None:
        existing = {"file": file_rel}
        data["figures"].append(existing)

    existing["file"] = file_rel
    if title:
        existing["title"] = title
    if kind:
        existing["kind"] = kind
    if script is not None:
        existing["script"] = norm_rel(root, script)
    if args is not None:
        existing["args"] = [str(a) for a in args]

    all_outs = []
    for o in [file_rel] + [norm_rel(root, x) for x in (outputs or existing.get("outputs") or []) if x]:
        if o and o not in all_outs:
            all_outs.append(o)
    if len(all_outs) > 1:
        existing["outputs"] = [o for o in all_outs if o != file_rel]

    # 记生成时刻的输出哈希，供 fig_check 识别「人手改过」防止静默覆盖
    hashes = dict(existing.get("output_hashes") or {})
    for rel_out in all_outs:
        p = root / rel_out
        if p.is_file():
            hashes[rel_out] = sha256_file(p)
    if hashes:
        existing["output_hashes"] = hashes

    if inputs:
        parsed_inputs = [parse_input_spec(root, x) for x in inputs]
        existing["inputs"] = parsed_inputs
    if params:
        merged_params = dict(existing.get("params") or {})
        merged_params.update(params)
        existing["params"] = merged_params
    if decisions:
        cur_dec = list(existing.get("decisions") or [])
        cur_dec.extend(parse_decision_spec(d) for d in decisions)
        existing["decisions"] = cur_dec
    if panels:
        existing["panels"] = [parse_panel_spec(root, p) for p in panels]
    if source_data:
        sd_rel = norm_rel(root, source_data)
        existing["source_data"] = sd_rel
        sd_path = root / sd_rel
        if sd_path.is_file():
            existing["source_data_sha256"] = sha256_file(sd_path)
    if ai_used:
        existing["ai_used"] = ai_used
    if ai_policy_confirmed:
        existing["ai_policy_confirmed"] = True

    script_abs = (root / existing["script"]) if existing.get("script") else None
    existing["software"] = collect_software_info(script_abs, origin_version=origin_version)
    existing["recorded_at"] = utc_now()

    save_manifest(mpath, data)
    return existing


# ---------------- 期刊 Source Data (.xlsx) 与 Mac Origin 导入包 ----------------

def sanitize_sheet_name(name, used):
    cleaned = re.sub(r"[:\\/?*\[\]]", "_", str(name).strip()) or "Sheet"
    cleaned = cleaned[:31]
    base = cleaned
    i = 2
    while cleaned.lower() in used:
        suffix = f"_{i}"
        cleaned = base[: 31 - len(suffix)] + suffix
        i += 1
    used.add(cleaned.lower())
    return cleaned


def coerce_cell(val):
    if val is None:
        return ""
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return val
    s = str(val).strip()
    if s == "":
        return ""
    # 避免把前导 0 编码或长 ID 当数字破坏；普通科学计数法/小数转数值以便 Excel 与 Origin 直接作图
    if re.fullmatch(r"[+-]?(?:\d+\.\d+|\d+(?:[eE][+-]?\d+)|0|[1-9]\d{0,11})", s):
        try:
            f = float(s)
            return int(s) if re.fullmatch(r"[+-]?(?:0|[1-9]\d{0,11})", s) else f
        except ValueError:
            return s
    return s


def read_table_file(path):
    p = Path(path)
    ext = p.suffix.lower()
    if ext == ".json":
        obj = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(obj, list) and obj and isinstance(obj[0], dict):
            cols = list(obj[0].keys())
            rows = [cols] + [[row.get(c, "") for c in cols] for row in obj]
            return rows
        if isinstance(obj, list) and all(isinstance(r, list) for r in obj):
            return obj
        if isinstance(obj, dict) and isinstance(obj.get("columns"), list) and isinstance(obj.get("rows"), list):
            return [obj["columns"]] + obj["rows"]
        raise ValueError(f"无法把 JSON 转为二维表：{p}")
    delim = "\t" if ext == ".tsv" else ","
    with p.open("r", encoding="utf-8-sig", newline="") as fh:
        sample = fh.read(4096)
        fh.seek(0)
        if ext not in (".csv", ".tsv") and "\t" in sample and "," not in sample:
            delim = "\t"
        return list(csv.reader(fh, delimiter=delim))


def col_letter(idx):
    out = ""
    n = idx + 1
    while n:
        n, rem = divmod(n - 1, 26)
        out = chr(65 + rem) + out
    return out


def write_xlsx_minimal(sheets, out_path):
    """纯标准库最小 OOXML .xlsx 写出器（无 openpyxl 时的零依赖兜底）。"""
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        ct_sheets = "".join(
            f'<Override PartName="/xl/worksheets/sheet{i}.xml" '
            f'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            for i in range(1, len(sheets) + 1)
        )
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            f"{ct_sheets}</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
            'Target="xl/workbook.xml"/></Relationships>',
        )
        wb_sheets = "".join(
            f'<sheet name="{xml_escape(name)}" sheetId="{i}" r:id="rId{i}"/>'
            for i, (name, _) in enumerate(sheets, 1)
        )
        zf.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f"<sheets>{wb_sheets}</sheets></workbook>",
        )
        wb_rels = "".join(
            f'<Relationship Id="rId{i}" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
            f'Target="worksheets/sheet{i}.xml"/>'
            for i in range(1, len(sheets) + 1)
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f"{wb_rels}</Relationships>",
        )
        for i, (_, rows) in enumerate(sheets, 1):
            row_xml = []
            for r_idx, row in enumerate(rows, 1):
                cells = []
                for c_idx, raw_v in enumerate(row):
                    v = coerce_cell(raw_v)
                    ref = f"{col_letter(c_idx)}{r_idx}"
                    if isinstance(v, (int, float)) and not isinstance(v, bool):
                        cells.append(f'<c r="{ref}"><v>{v}</v></c>')
                    else:
                        cells.append(f'<c r="{ref}" t="inlineStr"><is><t>{xml_escape(str(v))}</t></is></c>')
                row_xml.append(f'<row r="{r_idx}">{"".join(cells)}</row>')
            zf.writestr(
                f"xl/worksheets/sheet{i}.xml",
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                f'<sheetData>{"".join(row_xml)}</sheetData></worksheet>',
            )


def write_xlsx(sheets, out_path):
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        import openpyxl
        from openpyxl.styles import Font
    except ImportError:
        write_xlsx_minimal(sheets, out_path)
        return "stdlib-ooxml"

    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    bold = Font(bold=True)
    for name, rows in sheets:
        ws = wb.create_sheet(title=name)
        widths = {}
        for r_idx, row in enumerate(rows, 1):
            for c_idx, raw_v in enumerate(row, 1):
                val = coerce_cell(raw_v)
                cell = ws.cell(row=r_idx, column=c_idx, value=val)
                if r_idx == 1:
                    cell.font = bold
                widths[c_idx] = min(48, max(widths.get(c_idx, 8), len(str(val)) + 3))
        for c_idx, w in widths.items():
            ws.column_dimensions[col_letter(c_idx - 1)].width = w
    wb.save(out_path)
    return "openpyxl"


def normalize_panel_rows(panel_obj, root):
    """返回 (rows, has_origin_3row_header, source_rel, source_sha)。"""
    src_rel = ""
    src_sha = ""
    if panel_obj.get("rows") is not None:
        raw_rows = list(panel_obj["rows"])
    elif panel_obj.get("file"):
        fpath = Path(root) / str(panel_obj["file"])
        if not fpath.is_file():
            raise FileNotFoundError(f"面板数据文件不存在：{panel_obj['file']}")
        src_rel = norm_rel(root, fpath)
        src_sha = sha256_file(fpath)
        raw_rows = read_table_file(fpath)
    else:
        raise ValueError(f"面板 {panel_obj.get('name')} 缺少 file 或 rows")

    long_names = panel_obj.get("long_names")
    units = panel_obj.get("units")
    comments = panel_obj.get("comments")
    has_3row = bool(units or comments)
    if long_names or has_3row:
        header = long_names or (raw_rows[0] if raw_rows else [])
        data_rows = raw_rows if long_names else raw_rows[1:]
        ncol = max(len(header), len(units or []), len(comments or []))
        row_ln = list(header) + [""] * (ncol - len(header))
        row_u = list(units or []) + [""] * (ncol - len(units or []))
        row_c = list(comments or []) + [""] * (ncol - len(comments or []))
        return [row_ln, row_u, row_c] + data_rows, True, src_rel, src_sha
    return raw_rows, False, src_rel, src_sha


def export_source_data(root, figure_label, panel_defs, out_xlsx, *, origin_pack_dir=None, extra_meta=None):
    root = Path(root).resolve()
    used_names = set()
    sheets = []
    panel_records = []

    for pdef in panel_defs:
        sname = sanitize_sheet_name(pdef["name"], used_names)
        rows, has_3row, src_rel, src_sha = normalize_panel_rows(pdef, root)
        sheets.append((sname, rows))
        panel_records.append({
            "sheet": sname,
            "source": src_rel,
            "source_sha256": src_sha,
            "rows": max(0, len(rows) - (3 if has_3row else 1)),
            "origin_3row_header": has_3row,
            "note": pdef.get("note", ""),
        })

    # 附一张 README_Metadata 汇总页，方便审稿人与编辑一眼看到溯源信息
    meta_name = sanitize_sheet_name("README_Metadata", used_names)
    meta_rows = [
        ["Field", "Value"],
        ["Figure", figure_label],
        ["Generated At (UTC)", utc_now()],
        ["Header Convention", "Each panel sheet contains plot-ready numerical data (3-row Origin header Long Name / Units / Comments when provided)."],
    ]
    if extra_meta:
        for k, v in extra_meta.items():
            meta_rows.append([str(k), json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else str(v)])
    meta_rows.append([])
    meta_rows.append(["Sheet", "Source File", "SHA-256", "Data Rows", "Origin 3-Row Header", "Note"])
    for pr in panel_records:
        meta_rows.append([
            pr["sheet"], pr["source"], pr["source_sha256"], pr["rows"],
            "yes" if pr["origin_3row_header"] else "no", pr["note"],
        ])
    sheets.insert(0, (meta_name, meta_rows))

    out_path = root / out_xlsx if not Path(out_xlsx).is_absolute() else Path(out_xlsx)
    engine = write_xlsx(sheets, out_path)

    origin_out = None
    if origin_pack_dir:
        origin_out = export_origin_pack(root, figure_label, sheets[1:], panel_records, origin_pack_dir)

    return {
        "xlsx": norm_rel(root, out_path),
        "sha256": sha256_file(out_path),
        "engine": engine,
        "panels": panel_records,
        "origin_pack": norm_rel(root, origin_out) if origin_out else None,
    }


def export_origin_pack(root, figure_label, panel_sheets, panel_records, out_dir):
    """生成 Mac/跨平台友好的 Origin 数据导入包（UTF-8-BOM CSV + 三行表头 + 课题组风格参数 + 导入指引）。"""
    root = Path(root).resolve()
    dest = root / out_dir if not Path(out_dir).is_absolute() else Path(out_dir)
    dest.mkdir(parents=True, exist_ok=True)
    exported = []
    for (sname, rows), rec in zip(panel_sheets, panel_records):
        csv_name = f"{re.sub(r'[^A-Za-z0-9._-]+', '_', sname)}.csv"
        csv_path = dest / csv_name
        out_rows = list(rows)
        # 若原本只有单行表头，为 Origin 补齐 Long Name / Units / Comments 三行头方便一键识别
        if not rec["origin_3row_header"] and out_rows:
            hdr = list(out_rows[0])
            units = []
            long_names = []
            for h in hdr:
                m = re.match(r"^(.*?)\s*[（(]([^()（）]+)[）)]\s*$", str(h).strip())
                if m:
                    long_names.append(m.group(1).strip())
                    units.append(m.group(2).strip())
                else:
                    long_names.append(str(h).strip())
                    units.append("")
            comments = [sname] + [""] * max(0, len(hdr) - 1)
            out_rows = [long_names, units, comments] + out_rows[1:]
        with csv_path.open("w", encoding="utf-8-sig", newline="") as fh:
            csv.writer(fh).writerows(out_rows)
        exported.append({"sheet": sname, "csv": csv_name, "sha256": sha256_file(csv_path)})

    style_path = root / "figures" / "style-profile.json"
    style_hint = None
    if style_path.is_file():
        try:
            sp = json.loads(style_path.read_text(encoding="utf-8"))
            style_hint = sp.get("data_plot") or sp.get("theme")
        except (OSError, ValueError):
            style_hint = None

    params_doc = {
        "figure": figure_label,
        "generated_at": utc_now(),
        "origin_csv_header_rows": {"row_1": "Long Name", "row_2": "Units", "row_3": "Comments"},
        "files": exported,
        "style": style_hint,
    }
    (dest / "plot-params.json").write_text(json.dumps(params_doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    guide = [
        f"# Origin 导入数据包 · {figure_label}",
        "",
        "本目录面向 macOS / 无 Origin 环境的跨平台交接：所有面板数据已整理为带 UTF-8-BOM 与标准三行表头（第 1 行 Long Name、第 2 行 Units、第 3 行 Comments）的 CSV，拖入 Windows 版 Origin 即可直接识别轴名与单位。",
        "",
        "## 包含文件",
        "",
        "| 面板 | CSV 文件 | SHA-256（前 12 位） |",
        "|---|---|---|",
    ]
    for e in exported:
        guide.append(f"| {e['sheet']} | `{e['csv']}` | `{e['sha256'][:12]}` |")
    guide.extend([
        "",
        "## Origin 导入步骤",
        "1. 在 Origin 中选择 **Data → Connect to File → Text/CSV**（或直接拖入 CSV）；",
        "2. 在导入设置确认前 3 行为 **Long Name / Units / Comments**；",
        "3. 配色、字号、边框与刻度方向参考同目录 `plot-params.json`（与课题组风格卡一致）。",
        "",
    ])
    (dest / "origin-import-guide.md").write_text("\n".join(guide), encoding="utf-8")
    return dest


# ---------------- 声明与方法段离线汇总 ----------------

def collect_project_figure_evidence(root):
    root = Path(root).resolve()
    manifest_figs = []
    mpath = root / "figures" / "manifest.json"
    if mpath.is_file():
        try:
            manifest_figs = load_manifest(mpath).get("figures", [])
        except (OSError, ValueError):
            manifest_figs = []

    schematics = []
    fig_dir = root / "figures"
    if fig_dir.is_dir():
        for rec in sorted(fig_dir.glob("*/render.json")):
            try:
                rdata = json.loads(rec.read_text(encoding="utf-8"))
                spec_p = rec.parent / "figure.json"
                spec = json.loads(spec_p.read_text(encoding="utf-8")) if spec_p.is_file() else {}
                ai_els = [
                    {"id": el.get("id"), "model": (el.get("source") or {}).get("model", "unknown")}
                    for el in (spec.get("elements") or [])
                    if isinstance(el, dict) and (el.get("source") or {}).get("kind") == "image-model"
                ]
                schematics.append({
                    "dir": norm_rel(root, rec.parent),
                    "name": spec.get("name") or rec.parent.name,
                    "purpose": (spec.get("canvas") or {}).get("purpose", ""),
                    "ai_elements": ai_els,
                    "ai_policy_confirmed": bool(spec.get("ai_policy_confirmed")),
                    "render": rdata,
                })
            except (OSError, ValueError):
                continue

    blenders = []
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_WALK_DIRS]
        for fn in files:
            if fn == "blender-manifest.json":
                p = Path(base) / fn
                try:
                    bdata = json.loads(p.read_text(encoding="utf-8"))
                    blenders.append({"path": norm_rel(root, p), "data": bdata})
                except (OSError, ValueError):
                    continue

    runs = []
    rpath = root / ".ccode" / "record.jsonl"
    if rpath.is_file():
        for line in rpath.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                runs.append(json.loads(line))
            except ValueError:
                continue
    return {"manifest": manifest_figs, "schematics": schematics, "blenders": blenders, "runs": runs}


def render_disclosures_markdown(root, ev=None):
    root = Path(root).resolve()
    if ev is None:
        ev = collect_project_figure_evidence(root)
    figs = ev["manifest"]
    schematics = ev["schematics"]
    blenders = ev["blenders"]
    runs = ev["runs"]

    lines = [
        f"# 图表合规与 AI 使用说明草稿（{root.name}）",
        "",
        f"> 生成时间（UTC）：{utc_now()}。本草稿根据项目内登记的图表证据（`figures/manifest.json`、示意图 `render.json`、`blender-manifest.json` 与 `.ccode/record.jsonl`）自动汇总，供作者核对、润色后写入稿件方法段与投稿声明；Mesa 之外使用过的软件或手工处理请由作者自行补全。",
        "",
        "## 一、逐图合规与像素来源总表",
        "",
        "| 图文件 | 类别 / 面板来源 | 生成式 AI 像素 | 原始输入（已留指纹） | Source Data | 人工科学决策 |",
        "|---|---|---|---|---|---|",
    ]

    any_gen_ai = False
    software_versions = set()
    photo_edits = []
    script_list = []
    source_data_list = []
    raw_inputs_index = []

    for f in figs:
        file_rel = f.get("file", "")
        kind = f.get("kind") or ("schematic" if f.get("spec") else "data")
        panels = f.get("panels") or []
        if panels:
            cats = sorted({p.get("category", "data") for p in panels})
            cat_text = f"{kind}（面板：{', '.join(cats)}）"
        else:
            cat_text = kind

        ai_used = f.get("ai_used") or {}
        has_gen = bool(ai_used.get("generative_pixels")) or kind == "ai_generated" or any(
            p.get("category") == "ai_generated" or p.get("ai_model") for p in panels
        )
        if has_gen:
            any_gen_ai = True
        gen_text = "有（须按期刊政策披露）" if has_gen else "无（0%）"

        inputs = f.get("inputs") or []
        hashed_n = sum(1 for inp in inputs if isinstance(inp, dict) and inp.get("sha256"))
        inp_text = f"{len(inputs)} 个（{hashed_n} 个含 SHA-256）" if inputs else "未登记"
        for inp in inputs:
            if isinstance(inp, dict) and inp.get("path"):
                raw_inputs_index.append((file_rel, inp["path"], inp.get("sha256", "")))

        sd = f.get("source_data") or "—"
        if f.get("source_data"):
            source_data_list.append((file_rel, f["source_data"]))
        if f.get("script"):
            script_list.append(f["script"])

        decs = f.get("decisions") or []
        dec_text = "；".join(f"{d.get('topic', '')}: {d.get('decision', '')}" for d in decs[:3]) or "—"

        sw = f.get("software") or {}
        if sw.get("python"):
            pkgs = sw.get("packages") or {}
            pkg_str = ", ".join(f"{k} {v}" for k, v in sorted(pkgs.items()) if k in ("matplotlib", "numpy", "scipy", "pandas"))
            software_versions.add(f"Python {sw['python']}" + (f" ({pkg_str})" if pkg_str else ""))
        if sw.get("origin"):
            software_versions.add(f"Origin {sw['origin']}")

        for p in panels:
            if p.get("category") == "photo":
                edits = p.get("edits") or []
                photo_edits.append(f"{file_rel} panel {p.get('label', '?')}: " + (", ".join(edits) if edits else "未登记裁剪/缩放细节，请作者核对"))

        lines.append(f"| `{file_rel}` | {cat_text} | {gen_text} | {inp_text} | `{sd}` | {dec_text} |")

    for s in schematics:
        ai_els = s["ai_elements"]
        if ai_els:
            any_gen_ai = True
        gen_text = f"有 {len(ai_els)} 处（" + ", ".join(e["model"] for e in ai_els) + "）" if ai_els else "无（纯矢量/3D 零 AI）"
        lines.append(f"| `{s['dir']}` | schematic（图纸） | {gen_text} | 图纸 `figure.json` | — | — |")

    for b in blenders:
        bd = b["data"]
        bver = bd.get("blender_version") or bd.get("version") or ""
        if bver:
            software_versions.add(f"Blender {bver}")
        gen_flag = bd.get("generative_ai_pixels") is True
        if gen_flag:
            any_gen_ai = True
        lines.append(f"| `{b['path']}` | 3D 素材（Blender） | {'有' if gen_flag else '无（0%）'} | 脚本与 `.blend` | — | — |")

    if not figs and not schematics and not blenders:
        lines.append("| （尚未登记任何图表证据） | — | — | — | — | — |")

    sw_desc = "；".join(sorted(software_versions)) if software_versions else "项目已登记出图脚本（请核对具体软件版本号）"
    sw_desc_en = "; ".join(sorted(software_versions)) if software_versions else "the documented plotting scripts (verify software versions)"
    no_gen_zh = "成品图表未包含任何生成式 AI 生成或篡改的实验数据与图像像素。" if not any_gen_ai else "注意：上表标有生成式 AI 图像元素的非数据面板须按目标期刊要求逐项披露，不得用于实验数据图或实拍照片。"
    no_gen_en = (
        "No generative AI tools were used to generate, alter, or manipulate experimental data or image pixels in the final figures."
        if not any_gen_ai
        else "Note: Non-data panels flagged above as containing generative AI visual elements must be disclosed in accordance with the target journal policy."
    )

    lines.extend([
        "",
        "## 二、方法部分绘图与图像处理说明草稿（Methods）",
        "",
        "### 中文",
        f"本研究的数据可视化与图表制作使用 {sw_desc} 通过可复现脚本完成。所有数据处理参数（拟合区间、归一化方式与异常点判定等）均经作者确认并记录于图表清单（`figures/manifest.json`）。{no_gen_zh}",
    ])
    if photo_edits:
        lines.append("实拍/显微图像仅进行了有记录的整体处理：" + "；".join(photo_edits) + "。")
    lines.extend([
        "",
        "### English",
        f"Data analysis and figure generation were performed using reproducible scripts with {sw_desc_en}. All scientific processing parameters (such as fitting ranges, normalization definitions, and data exclusions) were approved by the authors and logged in `figures/manifest.json`. {no_gen_en}",
    ])
    if photo_edits:
        lines.append("Microscopy/photographic panels underwent only logged global adjustments or cropping: " + "; ".join(photo_edits) + ".")

    scripts_unique = sorted(set(script_list))
    lines.extend([
        "",
        "## 三、代码与源数据可用性声明草稿（Code & Data Availability）",
        "",
        "### 中文",
        f"用于复现本文全部数据图的脚本（共 {len(scripts_unique)} 个）及原始数据 SHA-256 指纹清单已随项目归档。"
        + (f"各数据图对应的逐面板源数据表（共 {len(source_data_list)} 份）可随稿作为 Source Data 提交。" if source_data_list else "（尚未导出 Source Data Excel，建议投稿前用 `fig_evidence.py source-data` 补齐。）"),
        "",
        "### English",
        f"The reproducible scripts ({len(scripts_unique)} script file(s)) and SHA-256 checksums of the underlying raw datasets used to generate the figures are archived with the study."
        + (f" Source Data workbooks ({len(source_data_list)} file(s), organized by figure and panel) are provided alongside the manuscript." if source_data_list else " (Source Data workbooks have not yet been exported.)"),
    ])

    lines.extend([
        "",
        "## 四、AI 使用事实清单（自动汇总，不靠事后回忆）",
        "",
    ])
    fig_ai_rows = []
    for f in figs:
        ai_u = f.get("ai_used") or {}
        if ai_u:
            roles = ", ".join(ai_u.get("roles") or []) or "—"
            models = ", ".join(ai_u.get("models") or []) or "—"
            fig_ai_rows.append(f"- `{f.get('file', '')}`：环节 `{roles}`，模型 `{models}`，生成式像素 `{'是' if ai_u.get('generative_pixels') else '否'}`")
    if fig_ai_rows:
        lines.append("### 逐图 AI 参与记录")
        lines.extend(fig_ai_rows)
        lines.append("")

    if runs:
        lines.append("### Mesa 项目运行记录摘要（来自 `.ccode/record.jsonl`）")
        lines.append("")
        lines.append("| 环节/用途 | AI 工具 | 模型 | 次数 |")
        lines.append("|---|---|---|---:|")
        grouped = {}
        for r in runs:
            key = (r.get("purpose", ""), r.get("agent", ""), "、".join(r.get("models") or []) or "（未记录）")
            grouped[key] = grouped.get(key, 0) + 1
        for (purpose, agent, models), cnt in sorted(grouped.items()):
            lines.append(f"| {purpose} | {agent} | {models} | {cnt} |")
    elif not fig_ai_rows:
        lines.append("（未检测到 `.ccode/record.jsonl` 或图级 `ai_used` 记录；若在 Mesa 之外使用了 AI 辅助编写脚本或润色，请由作者如实补充。）")

    if raw_inputs_index:
        lines.extend([
            "",
            "## 附：原始数据文件指纹索引",
            "",
            "| 图文件 | 原始输入路径 | SHA-256 |",
            "|---|---|---|",
        ])
        for fig_f, inp_p, digest in raw_inputs_index:
            lines.append(f"| `{fig_f}` | `{inp_p}` | `{digest or '（未计算）'}` |")

    return "\n".join(lines) + "\n"


def _parse_kv_params(pairs, json_arg):
    out = {}
    if json_arg:
        raw = json_arg.strip()
        if raw.startswith("@"):
            out.update(json.loads(Path(raw[1:]).read_text(encoding="utf-8")))
        else:
            out.update(json.loads(raw))
    for pair in pairs or []:
        if "=" not in pair:
            raise ValueError(f"--param 必须是 key=value 格式：{pair!r}")
        k, v = pair.split("=", 1)
        k = k.strip()
        try:
            out[k] = json.loads(v)
        except ValueError:
            out[k] = v
    return out


def main():
    utf8_stdio()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_rec = sub.add_parser("record", help="登记单张图的原始输入指纹、参数、人工决策、面板分类与输出哈希")
    p_rec.add_argument("--root", default=".")
    p_rec.add_argument("--manifest", default="figures/manifest.json")
    p_rec.add_argument("--file", required=True)
    p_rec.add_argument("--script")
    p_rec.add_argument("--args", nargs="*", default=None)
    p_rec.add_argument("--title")
    p_rec.add_argument("--kind", default="data", choices=VALID_KINDS)
    p_rec.add_argument("--outputs", nargs="*")
    p_rec.add_argument("--input", dest="inputs", action="append", help="原始数据路径，或 '路径::角色::说明'")
    p_rec.add_argument("--param", dest="params", action="append", help="关键处理参数 key=value（可重复）")
    p_rec.add_argument("--params-json", help="处理参数 JSON 字符串或 @文件.json")
    p_rec.add_argument("--decision", dest="decisions", action="append", help="人工科学决策：主题|结论|理由[|拍板人] 或 JSON")
    p_rec.add_argument("--panel", dest="panels", action="append", help="面板分类：字母:类别:来源[:处理1;处理2] 或 JSON")
    p_rec.add_argument("--source-data", help="已导出的期刊 Source Data Excel 路径")
    p_rec.add_argument("--ai-role", action="append", help="AI 参与环节（如 plotting_script）")
    p_rec.add_argument("--ai-model", action="append", help="AI 模型名")
    p_rec.add_argument("--generative-pixels", action="store_true")
    p_rec.add_argument("--ai-policy-confirmed", action="store_true")
    p_rec.add_argument("--origin-version")

    p_sd = sub.add_parser("source-data", help="导出期刊格式 Source Data (.xlsx) 及可选 Mac Origin 导入包")
    p_sd.add_argument("--root", default=".")
    p_sd.add_argument("--figure", required=True, help="图编号或标题，如 'Figure 5'")
    p_sd.add_argument("--out", required=True, help="输出 .xlsx 路径（如 figures/source-data/fig5-source-data.xlsx）")
    p_sd.add_argument("--panel", dest="panels", action="append", help="面板数据：Sheet名=csv/tsv/json路径（可重复）")
    p_sd.add_argument("--spec", help="高级 JSON 规格文件（支持 Origin 三行表头 long_names/units/comments）")
    p_sd.add_argument("--origin-pack", help="可选：同时导出 Mac 友好 Origin 数据包到此目录")
    p_sd.add_argument("--manifest", default="figures/manifest.json")
    p_sd.add_argument("--file", help="可选：自动把导出路径回写到 manifest 中对应的 file 条目")

    p_dis = sub.add_parser("disclose", help="按项目内图表与运行记录自动汇总方法说明与 AI 使用清单草稿")
    p_dis.add_argument("--root", default=".")
    p_dis.add_argument("--out", help="写出 Markdown 文件路径；不填则输出到标准输出")

    a = ap.parse_args()
    if a.cmd == "record":
        params = _parse_kv_params(a.params, a.params_json)
        ai_used = None
        if a.ai_role or a.ai_model or a.generative_pixels:
            ai_used = {
                "roles": a.ai_role or [],
                "models": a.ai_model or [],
                "generative_pixels": bool(a.generative_pixels),
            }
        entry = record_figure(
            a.root,
            a.file,
            manifest=a.manifest,
            script=a.script,
            args=a.args,
            title=a.title,
            kind=a.kind,
            outputs=a.outputs,
            inputs=a.inputs,
            params=params or None,
            decisions=a.decisions,
            panels=a.panels,
            source_data=a.source_data,
            ai_used=ai_used,
            ai_policy_confirmed=a.ai_policy_confirmed,
            origin_version=a.origin_version,
        )
        print(json.dumps(entry, ensure_ascii=False, indent=2))
        return 0

    if a.cmd == "source-data":
        panel_defs = []
        extra_meta = {}
        if a.spec:
            spec = json.loads((Path(a.root) / a.spec if not Path(a.spec).is_absolute() else Path(a.spec)).read_text(encoding="utf-8"))
            panel_defs.extend(spec.get("panels") or [])
            extra_meta.update(spec.get("metadata") or {})
        for item in a.panels or []:
            if "=" not in item:
                raise SystemExit(f"✗ --panel 必须是 面板名=文件路径：{item!r}")
            name, frel = item.split("=", 1)
            panel_defs.append({"name": name.strip(), "file": frel.strip()})
        if not panel_defs:
            raise SystemExit("✗ 至少提供一个 --panel 或 --spec")
        res = export_source_data(a.root, a.figure, panel_defs, a.out, origin_pack_dir=a.origin_pack, extra_meta=extra_meta)
        if a.file:
            record_figure(a.root, a.file, manifest=a.manifest, source_data=res["xlsx"])
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if a.cmd == "disclose":
        md = render_disclosures_markdown(a.root)
        if a.out:
            out_p = Path(a.root) / a.out if not Path(a.out).is_absolute() else Path(a.out)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_text(md, encoding="utf-8")
            print(f"saved: {out_p.resolve()}")
        else:
            print(md, end="")
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
