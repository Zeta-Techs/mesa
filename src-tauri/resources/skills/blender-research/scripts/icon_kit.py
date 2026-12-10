#!/usr/bin/env python3
"""科研扁平线条图标脚本（blender-research 技能随包；宿主侧运行，只用标准库）。

图标全部由脚本手写 SVG 几何生成：不用图标字体、不下载图标集、不用生成式模型。统一风格：64×64 viewBox、
统一线宽与线色、圆头圆角，填充色与三维素材共用 atoms_blender.ELEMENT_STYLE 的元素色。
SVG 可直接拖进 PowerPoint / Illustrator 改色改线宽；PNG 由 rsvg-convert 转出（没装时只出 SVG 并提示）。

审图要点（脚本画错最常见的几处）：
- 吸脱附等温线（IV 型）要画出滞后环：脱附支在较低相对压力处才陡降，与吸附支在两端闭合，不能两条线重合；
- 雪花（冷冻样品）每条主臂要有分枝，主臂与分枝成 60°，不能画成六芒星号；
- 谱图类图标只画示意峰形，不写数值、不加文字；全套线宽一致，不在单个图标里加粗。

用法：
    python3 icon_kit.py demo <输出目录> [--png-px 512]   # 输出一组通用示例图标
    python3 icon_kit.py lint <目录>                     # 检查 viewBox、统一线宽、无文字 / 无位图 / 无外链
"""
from __future__ import annotations

import math
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Callable, Sequence

INK = "#2B2F36"
SW = 2.4
VIEW = 64
# 填充用浅色调（与元素主色同色相）
TINT = {"S": "#F8EDB8", "Se": "#F1D3BD", "Mg": "#D3EBD5", "N": "#D2DFF6", "C": "#D6D7DA", "metal": "#E3E6EA",
        "glass": "#EAF3F9", "laser": "#E5383B", "xray": "#F08A24"}
EL = {"S": "#E3B505", "Se": "#C0662B", "Mg": "#4FA35B", "N": "#2F66C9", "C": "#3A3D42", "M": "#9AA2AC"}


def svg_doc(body: str, stroke: str = INK, width: float = SW) -> str:
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {VIEW} {VIEW}" width="{VIEW}" height="{VIEW}" '
            f'fill="none" stroke="{stroke}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round">\n'
            f'{body}\n</svg>\n')


def pts(p: Sequence[tuple[float, float]]) -> str:
    return " ".join(f"{x:.2f},{y:.2f}" for x, y in p)


def path_d(p: Sequence[tuple[float, float]]) -> str:
    return "M" + " L".join(f"{x:.2f},{y:.2f}" for x, y in p)


def curve(fn: Callable[[float], float], x0: float, x1: float, n: int = 120) -> list[tuple[float, float]]:
    return [(x0 + (x1 - x0) * k / n, fn(x0 + (x1 - x0) * k / n)) for k in range(n + 1)]


def axes(x0: float = 10, y0: float = 54, x1: float = 56, y1: float = 10) -> str:
    return f'<polyline points="{x0},{y1} {x0},{y0} {x1},{y0}"/>'


def iso_cube(cx: float, cy: float, s: float):
    """等轴测立方体：返回 (顶面, 左面, 右面) 三个四边形顶点表。"""
    dx, dy = s * math.cos(math.radians(30)), s * math.sin(math.radians(30))
    top = [(cx, cy - s - dy), (cx + dx, cy - s), (cx, cy - s + dy), (cx - dx, cy - s)]
    left = [(cx - dx, cy - s), (cx, cy - s + dy), (cx, cy + dy), (cx - dx, cy)]
    right = [(cx, cy - s + dy), (cx + dx, cy - s), (cx + dx, cy), (cx, cy + dy)]
    return top, left, right


def snowflake(cx: float, cy: float, r: float, color: str = EL["N"], branch: float = 0.34, at: float = 0.6) -> str:
    """六臂雪花：每条主臂在 at·r 处向两侧各伸一条长 branch·r 的分枝，与主臂成 60°。"""
    out = []
    for a in range(0, 360, 60):
        ca, sa = math.cos(math.radians(a)), math.sin(math.radians(a))
        out.append(f'<line x1="{cx:.2f}" y1="{cy:.2f}" x2="{cx + r * ca:.2f}" y2="{cy + r * sa:.2f}" stroke="{color}"/>')
        bx, by = cx + at * r * ca, cy + at * r * sa
        for d in (-60, 60):
            cd, sd = math.cos(math.radians(a + d)), math.sin(math.radians(a + d))
            out.append(f'<line x1="{bx:.2f}" y1="{by:.2f}" x2="{bx + branch * r * cd:.2f}" y2="{by + branch * r * sd:.2f}" '
                       f'stroke="{color}"/>')
    return "".join(out)


def isotherm_type_iv(x0: float = 10, y0: float = 54, w: float = 46, h: float = 40,
                     p_ads: float = 0.58, p_des: float = 0.47, n: int = 120):
    """IV 型等温线（H1 滞后环）：吸附支在 p_ads、脱附支在更低的 p_des 处陡升 / 陡降，两端重合闭环。
    返回 (吸附支点列, 脱附支点列)，图标坐标 y 向下。"""
    def q(p: float, step: float, width: float) -> float:
        v = 16 * (1 - math.exp(-p / 0.04)) + 6 * p + 18 / (1 + math.exp(-(p - step) / width)) + 3 * max(0.0, p - 0.9) / 0.1
        return v / 43.0

    ads = [(x0 + w * p, y0 - h * q(p, p_ads, 0.025)) for p in [k / n for k in range(n + 1)]]
    lo = max(0.0, p_des - 0.12)
    des = [(x0 + w * p, y0 - h * q(p, p_des, 0.02)) for p in [1 - k * (1 - lo) / n for k in range(n + 1)]]
    return ads, des


def write_icons(icons: dict[str, str], out_dir: Path, png_px: int = 512) -> list[Path]:
    """写 <名>.svg；有 rsvg-convert 时同时转 <名>.png（png_px 方形）。"""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    rsvg = shutil.which("rsvg-convert")
    if not rsvg and png_px:
        print("rsvg-convert not found: SVG only (macOS: brew install librsvg)", file=sys.stderr)
    written = []
    for name, body in icons.items():
        svg = out_dir / f"{name}.svg"
        svg.write_text(svg_doc(body), encoding="utf-8")
        written.append(svg)
        if rsvg and png_px:
            subprocess.run([rsvg, "-w", str(png_px), "-h", str(png_px), "-o", str(out_dir / f"{name}.png"), str(svg)],
                           check=True)
    return written


def lint(dir_: Path) -> list[str]:
    """统一风格检查：viewBox、根线宽一致、子元素线宽不超过根线宽 1.4 倍、无 <text> / <image> / 外链。"""
    problems = []
    for svg in sorted(Path(dir_).glob("*.svg")):
        t = svg.read_text(encoding="utf-8")
        if f'viewBox="0 0 {VIEW} {VIEW}"' not in t:
            problems.append(f"{svg.name}: viewBox is not 0 0 {VIEW} {VIEW}")
        m = re.search(r'<svg[^>]*stroke-width="([\d.]+)"', t)
        if not m or abs(float(m.group(1)) - SW) > 1e-6:
            problems.append(f"{svg.name}: root stroke-width should be {SW}")
        for w in re.findall(r'<(?!svg)[^>]*stroke-width="([\d.]+)"', t):
            if float(w) > SW * 1.4:
                problems.append(f"{svg.name}: element stroke-width {w} > {SW * 1.4:.2f}")
        if re.search(r"<text|<image|href=\"http", t):
            problems.append(f"{svg.name}: contains text, raster image or external link")
    return problems


def demo_icons() -> dict[str, str]:
    I: dict[str, str] = {}
    top, left, right = iso_cube(32, 40, 20)
    nodes = "".join(f'<circle cx="{x:.2f}" cy="{y:.2f}" r="4.2" fill="{EL["M"] if k % 2 == 0 else EL["N"]}" stroke-width="1.6"/>'
                    for k, (x, y) in enumerate(top + [left[3], left[2], right[2]]))
    I["crystal_rocksalt"] = (f'<polygon points="{pts(top)}" fill="{TINT["N"]}"/><polygon points="{pts(left)}" fill="{TINT["metal"]}"/>'
                             f'<polygon points="{pts(right)}" fill="#F3F4F6"/>' + nodes)
    peak = lambda x: 54 - sum(hh * math.exp(-((x - c) / 1.0) ** 2) for c, hh in ((22, 34), (31, 26), (48, 16)))
    I["xrd_pattern"] = axes() + f'<path d="{path_d(curve(peak, 10, 56, 160))}" stroke="{EL["N"]}"/>'
    edge = lambda x: (48 - 26 / (1 + math.exp(-(x - 28) / 1.6)) - 10 * math.exp(-((x - 31.5) / 2.2) ** 2)
                      + (1.5 * math.sin((x - 34) / 2.5) * math.exp(-(x - 34) / 10) if x > 34 else 0.0))
    I["xas_edge"] = axes() + f'<path d="{path_d(curve(edge, 12, 56, 160))}" stroke="{EL["Se"]}"/>'
    ads, des = isotherm_type_iv()
    I["isotherm_hysteresis"] = (axes() + f'<path d="{path_d(ads)}" stroke="{EL["C"]}"/>'
                                f'<path d="{path_d(des)}" stroke="{EL["C"]}" stroke-dasharray="3 2.4"/>')
    I["frozen_sealed_sample"] = (f'<rect x="6" y="28" width="30" height="26" rx="3" fill="{TINT["Se"]}"/>'
                                 f'<circle cx="21" cy="41" r="7" fill="{EL["C"]}"/>' + snowflake(44, 20, 12))
    I["coin_cell"] = ('<path d="M8 28 v10 a24 9 0 0 0 48 0 v-10" fill="#E9ECEF"/>'
                      '<ellipse cx="32" cy="28" rx="24" ry="9" fill="#F7F8F9"/>'
                      '<ellipse cx="32" cy="27" rx="15" ry="5.4" stroke-width="1.6"/>'
                      '<path d="M8 33 a24 9 0 0 0 48 0" stroke-width="1.4"/>')
    semi = [(30 + 16 * math.cos(math.pi - t), 50 - 14.4 * math.sin(math.pi - t)) for t in [k * math.pi / 60 for k in range(61)]]
    I["eis_nyquist"] = axes() + f'<path d="{path_d(semi)} L56,40" stroke="{EL["N"]}"/>'
    ct = lambda t: 54 - 34 * (t / 14) * math.exp(0.5 * (1 - (t / 14) ** 2)) if t > 0 else 54
    I["nucleation_transient"] = axes() + f'<path d="{path_d(curve(lambda x: ct(x - 10), 10, 56, 160))}" stroke="{EL["Mg"]}"/>'
    return I


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[1] == "demo":
        px = int(argv[argv.index("--png-px") + 1]) if "--png-px" in argv else 512
        files = write_icons(demo_icons(), Path(argv[2]), png_px=px)
        bad = lint(Path(argv[2]))
        print(f"{len(files)} icons written to {argv[2]}")
        print("\n".join(bad) if bad else "lint ok")
        return 1 if bad else 0
    if len(argv) >= 3 and argv[1] == "lint":
        bad = lint(Path(argv[2]))
        print("\n".join(bad) if bad else "lint ok")
        return 1 if bad else 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
