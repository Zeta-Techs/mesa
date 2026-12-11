#!/usr/bin/env python3
"""通用课题组风格卡与顶刊配色库（schematic-forge 与 figure-forge 共用）：
从项目已有的论文图（SVG / PDF / PNG / JPG）提取配色、字体、字号、线宽以及数据图边框/刻度/图例/面板字母习惯，
生成统一的 figures/style-profile.json（同时含示意图 theme 与数据图 data_plot）以及可直接加载的 matplotlib .mplstyle。

用法（Windows 上把 python3 换成 python）：
  python3 style_profile.py figures/ [更多目录或文件…] --out figures/style-profile.json --mplstyle figures/group-style.mplstyle
  python3 style_profile.py --list-palettes
  python3 style_profile.py --preset nature-reviews --out figures/style-profile.json --mplstyle figures/group-style.mplstyle
  python3 style_profile.py hand_tuned_fig5.svg --update figures/style-profile.json --mplstyle figures/group-style.mplstyle

说明：
- 目录扫描时跳过同目录含 render.json 的 Mesa 自动渲染输出，免得自己学自己；
- 但通过 --update 显式传入单张已由人手调优的成品图时，会读取并回写更新课题组风格卡。
"""
import argparse
import colorsys
import datetime
import json
import re
import sys
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import figlib as _figlib  # noqa: E402
    PALETTES = _figlib.PALETTES
except ImportError:
    PALETTES = {
        "nature-reviews": {
            "text_color": "#1C2833",
            "colors": {
                "primary": "#1B4F72", "accent": "#D35400", "secondary": "#2E8B57",
                "tertiary": "#2874A6", "highlight": "#B7950B", "muted": "#5D6D7E",
                "panel_bg": "#F7F9FA", "border": "#D6EAF8",
            },
        },
        "chem-rev-mineral": {
            "text_color": "#1F2A36",
            "colors": {
                "primary": "#2C3E50", "accent": "#D4AC0D", "secondary": "#7D3C98",
                "tertiary": "#148F77", "highlight": "#CA6F1E", "muted": "#7F8C8D",
                "panel_bg": "#F8F9F9", "border": "#D5D8DC",
            },
        },
        "jacs-vibrant": {
            "text_color": "#17202A",
            "colors": {
                "primary": "#1A5276", "accent": "#CB4335", "secondary": "#117864",
                "tertiary": "#2E86C1", "highlight": "#D68910", "muted": "#566573",
                "panel_bg": "#F4F7FA", "border": "#D4E6F1",
            },
        },
        "cell-pastel": {
            "text_color": "#24292E",
            "colors": {
                "primary": "#3B5998", "accent": "#D96B52", "secondary": "#459373",
                "tertiary": "#7E6BC4", "highlight": "#C99A2E", "muted": "#7A7A7A",
                "panel_bg": "#FAF8F5", "border": "#E8E2D9",
            },
        },
        "science-clean": {
            "text_color": "#1B2631",
            "colors": {
                "primary": "#0F3D5E", "accent": "#B03A2E", "secondary": "#2874A6",
                "tertiary": "#1E8449", "highlight": "#9A7D0A", "muted": "#616A6B",
                "panel_bg": "#F6F8FA", "border": "#D6DBDF",
            },
        },
        "editorial-indigo": {
            "text_color": "#1A2433",
            "colors": {
                "primary": "#173A5E", "accent": "#C87D23", "secondary": "#217E74",
                "tertiary": "#2E6F9E", "highlight": "#B6821E", "muted": "#64748B",
                "panel_bg": "#F8FAFC", "border": "#DCE3EA",
            },
        },
    }

MM_PER_PT = 25.4 / 72
UNIT_MM = {"mm": 1, "cm": 10, "in": 25.4, "pt": 25.4 / 72, "px": 25.4 / 96, "": 25.4 / 96}
GENERIC = {"sans-serif", "serif", "monospace", "dejavu sans", "inherit", "system-ui"}
CJK_RE = re.compile(r"[\u4e00-\u9fff]|hei|song|kai|han|yahei|pingfang|noto sans cjk|source han", re.I)
PANEL_LBL_RE = re.compile(r"^(\(?[a-hA-H]\)?)$")


def utf8_stdio():
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(encoding="utf-8", errors="replace")


def chromatic(hex6):
    r, g, b = (int(hex6[i:i + 2], 16) / 255 for i in (0, 2, 4))
    _, l, s = colorsys.rgb_to_hls(r, g, b)
    return s > 0.2 and 0.12 < l < 0.93


def svg_unit_pt(text):
    tag = re.search(r"<svg\b[^>]*>", text[:4000], re.S)
    if not tag:
        return None
    t = tag.group(0)
    w = re.search(r'\bwidth="([\d.]+)\s*([a-z]*)"', t)
    vb = re.search(r'viewBox="[\d.\-]+[ ,]+[\d.\-]+[ ,]+([\d.]+)', t)
    if w and vb:
        return float(w.group(1)) * UNIT_MM.get(w.group(2), UNIT_MM["px"]) / float(vb.group(1)) / MM_PER_PT
    return UNIT_MM["px"] / MM_PER_PT


def norm_color(v):
    v = v.strip()
    m = re.fullmatch(r"#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})", v)
    if m:
        h = m.group(1)
        return (h if len(h) == 6 else "".join(c * 2 for c in h)).upper()
    m = re.fullmatch(r"rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)", v)
    if m:
        return "%02X%02X%02X" % tuple(int(x) for x in m.groups())
    return None


def clean_pdf_font(name):
    if not name:
        return ""
    # 去掉 PDF 子集前缀（如 ABCDEF+Arial-BoldMT -> Arial）
    name = re.sub(r"^[A-Z]{6}\+", "", name.strip())
    name = re.sub(r"[-,](?:Bold|Italic|Oblique|Regular|Medium|Light|MT|PSMT|BoldMT|ItalicMT)+$", "", name, flags=re.I)
    return name.strip()


def classify_panel_format(text):
    s = text.strip()
    if re.fullmatch(r"\([a-h]\)", s):
        return "(a)"
    if re.fullmatch(r"\([A-H]\)", s):
        return "(A)"
    if re.fullmatch(r"[a-h]\)", s):
        return "a)"
    if re.fullmatch(r"[A-H]\)", s):
        return "A)"
    if re.fullmatch(r"[a-h]", s):
        return "a"
    if re.fullmatch(r"[A-H]", s):
        return "A"
    return None


def inspect_svg_plot_cues(text, unit_pt, cues):
    """从 SVG 结构里推断数据图边框、刻度朝向、图例框与面板字母格式。"""
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return

    def local(tag):
        return tag.split("}", 1)[-1] if "}" in tag else tag

    def style_map(el):
        out = {}
        st = el.attrib.get("style", "")
        for part in st.split(";"):
            if ":" in part:
                k, v = part.split(":", 1)
                out[k.strip()] = v.strip()
        for k in ("stroke", "fill", "stroke-width", "font-weight", "font-size"):
            if k in el.attrib and k not in out:
                out[k] = el.attrib[k]
        return out

    # 1. 检测边框样式：检查轴 spine（matplotlib 导出的 SVG 或常规矩形/四边线）
    h_lines, v_lines = [], []
    has_box_rect = False
    for el in root.iter():
        tag = local(el.tag)
        el_id = el.attrib.get("id", "").lower()
        sm = style_map(el)
        stroke = sm.get("stroke", "none")
        if tag == "g" and "legend" in el_id:
            for sub in el.iter():
                if local(sub.tag) in ("rect", "path"):
                    sub_sm = style_map(sub)
                    if sub_sm.get("stroke") and sub_sm.get("stroke") != "none":
                        cues["legend_frame"][True] += 1
                        break
            else:
                cues["legend_frame"][False] += 1

        if tag == "rect" and stroke != "none":
            try:
                w = float(el.attrib.get("width", "0"))
                h = float(el.attrib.get("height", "0"))
                if w > 40 and h > 40 and sm.get("fill", "none") in ("none", "transparent", "#ffffff", "#fff", "white"):
                    has_box_rect = True
            except ValueError:
                pass

        if tag == "line" and stroke != "none":
            try:
                x1, y1 = float(el.attrib["x1"]), float(el.attrib["y1"])
                x2, y2 = float(el.attrib["x2"]), float(el.attrib["y2"])
                dx, dy = abs(x2 - x1), abs(y2 - y1)
                if dy < 0.5 and dx > 40:
                    h_lines.append((min(x1, x2), max(x1, x2), (y1 + y2) / 2))
                elif dx < 0.5 and dy > 40:
                    v_lines.append((min(y1, y2), max(y1, y2), (x1 + x2) / 2))
            except (KeyError, ValueError):
                pass

        if tag == "path" and stroke != "none":
            d = el.attrib.get("d", "")
            # 简单两段直线路径 M x1 y1 L x2 y2（matplotlib spine 常见写法）
            m = re.fullmatch(r"\s*M\s*([\d.\-]+)[ ,]+([\d.\-]+)\s*L\s*([\d.\-]+)[ ,]+([\d.\-]+)\s*", d)
            if m:
                x1, y1, x2, y2 = (float(x) for x in m.groups())
                dx, dy = abs(x2 - x1), abs(y2 - y1)
                if dy < 0.5 and dx > 40:
                    h_lines.append((min(x1, x2), max(x1, x2), (y1 + y2) / 2))
                elif dx < 0.5 and dy > 40:
                    v_lines.append((min(y1, y2), max(y1, y2), (x1 + x2) / 2))

        if tag == "text":
            txt = "".join(el.itertext()).strip()
            fmt = classify_panel_format(txt) if PANEL_LBL_RE.match(txt) else None
            if fmt:
                cues["panel_label"][fmt] += 1
                fw = str(sm.get("font-weight", "")).lower()
                if fw in ("bold", "700", "800", "900"):
                    cues["panel_bold"][True] += 1
                elif fw:
                    cues["panel_bold"][False] += 1
                fs = sm.get("font-size", "")
                m_fs = re.match(r"([\d.]+)", fs)
                if m_fs:
                    cues["panel_pt"][round(float(m_fs.group(1)) * unit_pt * 2) / 2] += 1

    # 判断四边全框 vs 去掉上右框（open_top_right）
    if has_box_rect:
        cues["frame"]["full_box"] += 1
    elif h_lines and v_lines:
        ys = sorted({round(y, 1) for _, _, y in h_lines})
        xs = sorted({round(x, 1) for _, _, x in v_lines})
        if len(ys) >= 2 and len(xs) >= 2:
            cues["frame"]["full_box"] += 1
        elif len(ys) == 1 and len(xs) == 1:
            cues["frame"]["open_top_right"] += 1

    # 2. 刻度朝向推断：统计短垂直刻度相对底部水平轴的上下位置（SVG y 轴向下，y_end < y_axis 表示朝内）
    if h_lines:
        bottom_y = max(y for _, _, y in h_lines)
        bx0 = min(x0 for x0, _, y in h_lines if abs(y - bottom_y) < 1.5)
        bx1 = max(x1 for _, x1, y in h_lines if abs(y - bottom_y) < 1.5)
        for el in root.iter():
            tag = local(el.tag)
            if tag == "line":
                try:
                    x1, y1 = float(el.attrib["x1"]), float(el.attrib["y1"])
                    x2, y2 = float(el.attrib["x2"]), float(el.attrib["y2"])
                except (KeyError, ValueError):
                    continue
                if abs(x2 - x1) < 0.5 and bx0 - 1 <= x1 <= bx1 + 1:
                    length = abs(y2 - y1)
                    if 1.0 <= length <= 12.0 and min(abs(y1 - bottom_y), abs(y2 - bottom_y)) < 1.5:
                        other_y = y2 if abs(y1 - bottom_y) < abs(y2 - bottom_y) else y1
                        cues["ticks"]["in" if other_y < bottom_y else "out"] += 1


def inspect_pdf_file(path, colors, fonts, sizes, widths, cues):
    """可选 PyMuPDF (fitz) 解析 PDF 矢量论文图的字体、字号、线宽、主色与边框。"""
    try:
        import fitz  # type: ignore
    except ImportError:
        return False
    doc = fitz.open(path)
    try:
        for page_idx in range(min(len(doc), 6)):
            page = doc[page_idx]
            for block in page.get_text("dict").get("blocks", []):
                for line in block.get("lines", []):
                    for span in line.get("spans", []):
                        fam = clean_pdf_font(span.get("font", ""))
                        if fam and fam.lower() not in GENERIC:
                            fonts[fam] += 1
                        sz = round(float(span.get("size", 0)) * 2) / 2
                        if 4.0 <= sz <= 36.0:
                            sizes[sz] += 1
                        txt = str(span.get("text", "")).strip()
                        fmt = classify_panel_format(txt) if PANEL_LBL_RE.match(txt) else None
                        if fmt:
                            cues["panel_label"][fmt] += 1
                            is_bold = bool(span.get("flags", 0) & 16) or "bold" in str(span.get("font", "")).lower()
                            cues["panel_bold"][is_bold] += 1
                            if 5.0 <= sz <= 18.0:
                                cues["panel_pt"][sz] += 1
            h_ys, v_xs = set(), set()
            for dr in page.get_drawings():
                w = dr.get("width")
                if w and 0.15 <= float(w) <= 6.0:
                    widths[round(float(w), 2)] += 1
                for key in ("color", "fill"):
                    col = dr.get(key)
                    if isinstance(col, (tuple, list)) and len(col) == 3:
                        hx = "%02X%02X%02X" % tuple(max(0, min(255, int(round(c * 255)))) for c in col)
                        if chromatic(hx):
                            colors[hx] += 1
                rect = dr.get("rect")
                if rect and rect.width > 40 and rect.height > 40 and dr.get("color") and not dr.get("fill"):
                    cues["frame"]["full_box"] += 1
                for item in dr.get("items", []):
                    if item and item[0] == "l":
                        p1, p2 = item[1], item[2]
                        if abs(p1.y - p2.y) < 0.8 and abs(p1.x - p2.x) > 40:
                            h_ys.add(round(p1.y, 1))
                        elif abs(p1.x - p2.x) < 0.8 and abs(p1.y - p2.y) > 40:
                            v_xs.add(round(p1.x, 1))
            if len(h_ys) >= 2 and len(v_xs) >= 2:
                cues["frame"]["full_box"] += 1
            elif len(h_ys) == 1 and len(v_xs) == 1:
                cues["frame"]["open_top_right"] += 1
    finally:
        doc.close()
    return True


def build_data_plot_profile(theme, cues, overrides=None):
    overrides = overrides or {}
    base_pt = float(theme.get("base_pt") or 7.5)
    line_pt = float(theme.get("line_pt") or 1.2)
    spine_pt = round(min(1.0, max(0.5, line_pt * 0.65)), 2)

    # 优先挑彩色系列色（跳过 panel_bg / border / muted）
    cols_dict = theme.get("colors") or {}
    palette = [v for k, v in cols_dict.items() if k not in ("panel_bg", "border", "muted")]
    if not palette:
        palette = list(cols_dict.values())

    frame = overrides.get("frame") or (cues["frame"].most_common(1)[0][0] if cues["frame"] else "full_box")
    ticks = overrides.get("ticks") or (cues["ticks"].most_common(1)[0][0] if cues["ticks"] else "in")
    panel_fmt = overrides.get("panel_label") or (cues["panel_label"].most_common(1)[0][0] if cues["panel_label"] else "a")
    panel_bold = cues["panel_bold"].most_common(1)[0][0] if cues["panel_bold"] else True
    panel_pt = cues["panel_pt"].most_common(1)[0][0] if cues["panel_pt"] else round(max(8.0, base_pt + 1.0), 1)
    legend_frame = cues["legend_frame"].most_common(1)[0][0] if cues["legend_frame"] else False

    latin = list(theme.get("font") or ["Arial", "Helvetica"])
    cjk = list(theme.get("font_cjk") or ["PingFang SC", "Microsoft YaHei", "Source Han Sans SC"])
    return {
        "frame": frame,
        "tick_direction": ticks,
        "minor_ticks": True,
        "spine_pt": spine_pt,
        "line_pt": round(max(0.9, line_pt), 2),
        "font_family": latin,
        "font_cjk": cjk,
        "axis_label_pt": round(max(7.0, base_pt + 0.5), 1),
        "tick_label_pt": round(max(6.0, base_pt), 1),
        "legend_pt": round(max(6.0, base_pt - 0.5), 1),
        "legend_frame": bool(legend_frame),
        "panel_label_format": panel_fmt,
        "panel_label_bold": bool(panel_bold),
        "panel_label_pt": float(panel_pt),
        "palette": palette,
    }


def render_mplstyle(dp):
    """生成可直接 plt.style.use('figures/group-style.mplstyle') 加载的样式表。"""
    fonts = list(dp.get("font_family") or ["Arial"]) + list(dp.get("font_cjk") or ["PingFang SC", "Microsoft YaHei"])
    # 去重保序
    seen, font_list = set(), []
    for f in fonts:
        if f and f not in seen:
            seen.add(f)
            font_list.append(f)
    pal = [c.lstrip("#") for c in (dp.get("palette") or ["1B4F72", "D35400", "2E8B57", "2874A6"])]
    cycle = ", ".join(f"'{c}'" for c in pal)
    full_box = dp.get("frame", "full_box") == "full_box"
    tick_dir = dp.get("tick_direction", "in")
    spine_pt = dp.get("spine_pt", 0.75)
    line_pt = dp.get("line_pt", 1.2)
    lines = [
        "# Mesa 课题组数据图样式表（由 style_profile.py 自动生成，可在脚本中 plt.style.use(...) 加载）",
        f"font.family: sans-serif",
        f"font.sans-serif: {', '.join(font_list)}",
        f"axes.unicode_minus: False",
        f"svg.fonttype: none",
        f"pdf.fonttype: 42",
        f"savefig.dpi: 300",
        f"savefig.bbox: tight",
        f"axes.prop_cycle: cycler('color', [{cycle}])",
        f"axes.linewidth: {spine_pt}",
        f"axes.spines.top: {'True' if full_box else 'False'}",
        f"axes.spines.right: {'True' if full_box else 'False'}",
        f"axes.labelsize: {dp.get('axis_label_pt', 8.0)}",
        f"xtick.labelsize: {dp.get('tick_label_pt', 7.0)}",
        f"ytick.labelsize: {dp.get('tick_label_pt', 7.0)}",
        f"xtick.direction: {tick_dir}",
        f"ytick.direction: {tick_dir}",
        f"xtick.top: {'True' if full_box and tick_dir == 'in' else 'False'}",
        f"ytick.right: {'True' if full_box and tick_dir == 'in' else 'False'}",
        f"xtick.major.width: {spine_pt}",
        f"ytick.major.width: {spine_pt}",
        f"xtick.minor.visible: {'True' if dp.get('minor_ticks', True) else 'False'}",
        f"ytick.minor.visible: {'True' if dp.get('minor_ticks', True) else 'False'}",
        f"lines.linewidth: {line_pt}",
        f"legend.fontsize: {dp.get('legend_pt', 7.0)}",
        f"legend.frameon: {'True' if dp.get('legend_frame', False) else 'False'}",
    ]
    return "\n".join(lines) + "\n"


def save_outputs(out_obj, out_path, mplstyle_path):
    text = json.dumps(out_obj, ensure_ascii=False, indent=2) + "\n"
    if out_path:
        p = Path(out_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
        print(f"saved: {p.resolve()}")
    if mplstyle_path:
        mp = Path(mplstyle_path)
        mp.parent.mkdir(parents=True, exist_ok=True)
        mp.write_text(render_mplstyle(out_obj.get("data_plot") or {}), encoding="utf-8")
        print(f"saved mplstyle: {mp.resolve()}")


def main():
    utf8_stdio()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("paths", nargs="*", help="参考图目录或文件（支持 SVG / PDF / PNG / JPG）")
    ap.add_argument("--out", help="输出 style-profile.json 路径")
    ap.add_argument("--mplstyle", help="同步导出可直接 plt.style.use(...) 加载的 .mplstyle 路径")
    ap.add_argument("--update", help="读取已有 style-profile.json，按新传入的人手精修成品图回写更新风格卡")
    ap.add_argument("--max-colors", type=int, default=6)
    ap.add_argument("--list-palettes", action="store_true", help="列出内置的 6 套顶刊配色方案")
    ap.add_argument("--preset", help="直接选用内置顶刊配色（如 nature-reviews / editorial-indigo / chem-rev-mineral / jacs-vibrant / cell-pastel / science-clean）")
    ap.add_argument("--frame", choices=("full_box", "open_top_right"), help="显式指定数据图边框风格")
    ap.add_argument("--ticks", choices=("in", "out"), help="显式指定刻度朝向")
    ap.add_argument("--panel-label", dest="panel_label", choices=("a", "(a)", "a)", "A", "(A)", "A)"), help="显式指定面板字母格式")
    a = ap.parse_args()

    overrides = {k: v for k, v in (("frame", a.frame), ("ticks", a.ticks), ("panel_label", a.panel_label)) if v}

    if a.list_palettes:
        for name, pal in PALETTES.items():
            cols = " ".join(f"{k}={v}" for k, v in pal["colors"].items())
            print(f"{name}\ttext={pal['text_color']}\t{cols}")
        return 0

    if a.preset:
        if a.preset not in PALETTES:
            print(f"✗ 不认识的预设配色 {a.preset!r}（可用：{', '.join(PALETTES)}）", file=sys.stderr)
            return 2
        pal = PALETTES[a.preset]
        theme = {"palette": a.preset, "base_pt": 7, "line_pt": 0.75, "text_color": pal["text_color"], "colors": dict(pal["colors"])}
        empty_cues = {"frame": Counter(), "ticks": Counter(), "panel_label": Counter(), "panel_bold": Counter(), "panel_pt": Counter(), "legend_frame": Counter()}
        dp = build_data_plot_profile(theme, empty_cues, overrides)
        out = {
            "theme": theme,
            "data_plot": dp,
            "preset": a.preset,
            "note": f"内置顶刊配色 {a.preset}；示意图在 figure.json 的 theme 写 \"palette\": \"{a.preset}\"，数据图可直接加载配套 .mplstyle",
        }
        save_outputs(out, a.out, a.mplstyle)
        print(json.dumps(theme, ensure_ascii=False, indent=2))
        return 0

    if not a.paths:
        print("✗ 要给参考图目录/文件，或用 --preset <配色名> / --list-palettes", file=sys.stderr)
        return 2

    explicit_files = set()
    files = []
    for raw_p in a.paths:
        p = Path(raw_p)
        if p.is_dir():
            files += [f for f in p.rglob("*") if f.suffix.lower() in (".svg", ".pdf", ".png", ".jpg", ".jpeg")]
        elif p.is_file():
            files.append(p)
            explicit_files.add(p.resolve())

    # 目录扫到的跳过 Mesa 自己渲的图（避免自己学自己）；但 --update 显式传入的成品图放行，以便人手精修后反哺风格卡
    filtered = []
    for f in files:
        if a.update and f.resolve() in explicit_files:
            filtered.append(f)
            continue
        if (f.parent / "render.json").is_file() or ".history" in f.parts or "concepts" in f.parts:
            continue
        filtered.append(f)

    colors, fonts, sizes, widths, used = Counter(), Counter(), Counter(), Counter(), []
    cues = {
        "frame": Counter(),
        "ticks": Counter(),
        "panel_label": Counter(),
        "panel_bold": Counter(),
        "panel_pt": Counter(),
        "legend_frame": Counter(),
    }
    pdf_skipped = 0

    for f in sorted(filtered):
        ext = f.suffix.lower()
        if ext == ".svg":
            text = f.read_text(encoding="utf-8", errors="replace")
            unit = svg_unit_pt(text) or 1
            for v in re.findall(r'(?:fill|stroke)(?:="|:\s*)([^";)]+\)?)', text):
                c = norm_color(v)
                if c and chromatic(c):
                    colors[c] += 1
            for v in re.findall(r"font-family(?:=\"|:\s*)([^\";]+)", text) + re.findall(r"font:\s*(?:[a-z]+\s+)*[\d.]+px\s+([^;\"]+)", text):
                for fam in v.split(","):
                    fam = fam.strip().strip("'\"")
                    if fam and fam.lower() not in GENERIC:
                        fonts[fam] += 1
                        break
            for v in re.findall(r'font-size(?:="|:\s*)([\d.]+)', text) + re.findall(r"font:\s*(?:[a-z]+\s+)*([\d.]+)px", text):
                sizes[round(float(v) * unit * 2) / 2] += 1
            for v in re.findall(r'stroke-width(?:="|:\s*)([\d.]+)', text):
                w = round(float(v) * unit, 2)
                if w > 0:
                    widths[w] += 1
            inspect_svg_plot_cues(text, unit, cues)
            used.append(str(f.as_posix()))
        elif ext == ".pdf":
            if inspect_pdf_file(f, colors, fonts, sizes, widths, cues):
                used.append(str(f.as_posix()))
            else:
                pdf_skipped += 1
        else:
            from PIL import Image
            im = Image.open(f).convert("RGB")
            im.thumbnail((300, 300))
            q = im.quantize(colors=16)
            pal = q.getpalette()
            for count, idx in sorted(q.getcolors(), reverse=True):
                c = "%02X%02X%02X" % tuple(pal[idx * 3: idx * 3 + 3])
                if chromatic(c) and count > im.width * im.height * 0.004:
                    colors[c] += max(1, count // 200)
            used.append(str(f.as_posix()))

    if not used:
        extra = "（检测到 PDF 但本机未安装 PyMuPDF/fitz，可改用 SVG/PNG 或安装 pymupdf）" if pdf_skipped else ""
        print(f"✗ 没找到可以归纳的图（SVG / PDF / PNG / JPG；Mesa 自己渲染的不算）{extra}", file=sys.stderr)
        return 2

    # 相近颜色合并（每通道差 < 24 算一种）
    picked = []
    for c, n in colors.most_common():
        rgb = [int(c[i:i + 2], 16) for i in (0, 2, 4)]
        if all(max(abs(rgb[i] - int(p[i * 2:i * 2 + 2], 16)) for i in range(3)) >= 24 for p, _ in picked):
            picked.append((c, n))
        if len(picked) >= a.max_colors:
            break

    cjk = [f for f, _ in fonts.most_common() if CJK_RE.search(f)]
    latin = [f for f, _ in fonts.most_common() if f not in cjk]
    theme = {"colors": {f"c{i + 1}": "#" + c for i, (c, _) in enumerate(picked)}}
    if latin:
        theme["font"] = latin[:2]
    if cjk:
        theme["font_cjk"] = cjk[:2]
    if sizes:
        els = sorted(sizes.elements())
        theme["base_pt"] = els[len(els) // 2]
    if widths:
        wels = sorted(widths.elements())
        theme["line_pt"] = wels[len(wels) // 2]

    dp = build_data_plot_profile(theme, cues, overrides)
    evidence = {
        "files": used,
        "colors": {("#" + c): n for c, n in picked},
        "fonts": dict(fonts.most_common(6)),
        "font_sizes_pt": dict(sorted(sizes.items())),
        "line_widths_pt": dict(sorted(widths.items())[:12]),
        "plot_cues": {k: dict(v) for k, v in cues.items() if v},
    }

    if a.update:
        upd_path = Path(a.update)
        base_doc = json.loads(upd_path.read_text(encoding="utf-8")) if upd_path.is_file() else {}
        merged_theme = dict(base_doc.get("theme") or {})
        if theme.get("colors"):
            merged_theme["colors"] = theme["colors"]
        for k in ("font", "font_cjk", "base_pt", "line_pt"):
            if k in theme:
                merged_theme[k] = theme[k]

        merged_dp = dict(base_doc.get("data_plot") or {})
        merged_dp.update(dp)
        # 若新图是纯位图没检出字体/边框，保留旧卡里已确认的排版项，不退回默认值
        if not cues["frame"] and "frame" not in overrides and "frame" in (base_doc.get("data_plot") or {}):
            merged_dp["frame"] = base_doc["data_plot"]["frame"]
        if not cues["ticks"] and "ticks" not in overrides and "tick_direction" in (base_doc.get("data_plot") or {}):
            merged_dp["tick_direction"] = base_doc["data_plot"]["tick_direction"]
        if not cues["panel_label"] and "panel_label" not in overrides and "panel_label_format" in (base_doc.get("data_plot") or {}):
            merged_dp["panel_label_format"] = base_doc["data_plot"]["panel_label_format"]
        if not latin and "font_family" in (base_doc.get("data_plot") or {}):
            merged_dp["font_family"] = base_doc["data_plot"]["font_family"]

        out = dict(base_doc)
        out["theme"] = merged_theme
        out["data_plot"] = merged_dp
        out["evidence"] = evidence
        out["updated_from"] = used
        out["updated_at"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        out["note"] = "已根据人手调优成品图更新课题组风格卡；后续数据图与示意图默认沿用"
        save_outputs(out, a.out or a.update, a.mplstyle)
        print(json.dumps(merged_dp, ensure_ascii=False, indent=2))
        return 0

    out = {
        "theme": theme,
        "data_plot": dp,
        "evidence": evidence,
        "note": "从已有图归纳，只是建议；给用户确认一次后再用。用户认可的保存在 figures/style-profile.json（并记进项目知识「已定」）",
    }
    save_outputs(out, a.out, a.mplstyle)
    print(json.dumps(theme, ensure_ascii=False, indent=2))
    print(f"note: 依据 {len(used)} 个文件；数据图风格 frame={dp['frame']}, ticks={dp['tick_direction']}, panel={dp['panel_label_format']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
