#!/usr/bin/env python3
"""将 PDF / Word / PPT 文档的指定页渲染为高清 PNG，供各家 CLI 做视觉排版自检。

只读源文档，不修改原文件；优先用 PyMuPDF (fitz)，缺省回退 pypdfium2 或 pdftoppm。
Office 文档（.docx / .pptx 等）先经本机 LibreOffice（独立临时配置目录）转为 PDF。
输出一行结构化 JSON 到 stdout，报错时同样输出 JSON 并以非零退出码结束。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

OFFICE_EXTS = {".docx", ".doc", ".pptx", ".ppt", ".odt", ".odp", ".rtf"}
DEFAULT_DPI = 150
DEFAULT_MAX_PAGES = 12


def fail(message: str, code: int = 1) -> None:
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    sys.exit(code)


def parse_pages(spec: str, total: int, max_pages: int) -> tuple[list[int], bool]:
    """解析页码表达式（如 '1-8'、'1,3,5-7'、'all'），返回 1-based 有序去重页码及是否截断。"""
    if total <= 0:
        return [], False
    raw = (spec or "").strip().lower()
    if not raw or raw == "all":
        all_pages = list(range(1, total + 1))
        if max_pages > 0 and len(all_pages) > max_pages:
            return all_pages[:max_pages], True
        return all_pages, False

    chosen: list[int] = []
    seen: set[int] = set()
    for part in raw.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            pieces = token.split("-", 1)
            try:
                start = int(pieces[0].strip()) if pieces[0].strip() else 1
                end = int(pieces[1].strip()) if pieces[1].strip() else total
            except ValueError:
                fail(f"无效页码范围：{token}")
            if start > end:
                start, end = end, start
            for p in range(max(1, start), min(total, end) + 1):
                if p not in seen:
                    seen.add(p)
                    chosen.append(p)
        else:
            try:
                p = int(token)
            except ValueError:
                fail(f"无效页码：{token}")
            if 1 <= p <= total and p not in seen:
                seen.add(p)
                chosen.append(p)

    chosen.sort()
    truncated = len(chosen) < total
    if max_pages > 0 and len(chosen) > max_pages:
        chosen = chosen[:max_pages]
        truncated = True
    return chosen, truncated


def find_soffice() -> str | None:
    for name in ("soffice", "libreoffice"):
        found = shutil.which(name)
        if found:
            return found
    candidates = [
        Path("/Applications/LibreOffice.app/Contents/MacOS/soffice"),
        Path.home() / "Applications" / "LibreOffice.app" / "Contents" / "MacOS" / "soffice",
        Path("/usr/bin/soffice"),
        Path("/usr/lib/libreoffice/program/soffice"),
        Path("/opt/libreoffice/program/soffice"),
    ]
    for env_key in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"):
        pf = os.environ.get(env_key)
        if pf:
            candidates.append(Path(pf) / "LibreOffice" / "program" / "soffice.exe")
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    return None


def convert_office_to_pdf(src: Path, work_dir: Path) -> Path:
    soffice = find_soffice()
    if not soffice:
        fail("未找到 LibreOffice：请先安装免费的 LibreOffice，才能把 Word / PPT 渲染成页面图片做视觉自检", 2)
    out_dir = work_dir / "_office_pdf"
    out_dir.mkdir(parents=True, exist_ok=True)
    pdf_path = out_dir / f"{src.stem}.pdf"
    try:
        if pdf_path.is_file() and pdf_path.stat().st_mtime >= src.stat().st_mtime:
            return pdf_path
    except OSError:
        pass
    if pdf_path.exists():
        try:
            pdf_path.unlink()
        except OSError:
            pass
    profile_dir = out_dir / "lo-profile"
    profile_url = "file:///" + str(profile_dir.resolve()).replace("\\", "/").lstrip("/")
    cmd = [
        soffice,
        f"-env:UserInstallation={profile_url}",
        "--headless",
        "--norestore",
        "--nolockcheck",
        "--convert-to",
        "pdf",
        "--outdir",
        str(out_dir),
        str(src),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
    except subprocess.TimeoutExpired:
        fail("LibreOffice 转换超时（超过 3 分钟），已停止", 2)
    except OSError as exc:
        fail(f"启动 LibreOffice 失败：{exc}", 2)
    if not pdf_path.is_file():
        err = (proc.stderr or proc.stdout or "").strip()
        suffix = f"：{err}" if err else ""
        fail(f"LibreOffice 未生成 PDF{suffix}", 2)
    return pdf_path


def render_with_pymupdf(
    pdf_path: Path, out_dir: Path, pages_spec: str, dpi: int, max_pages: int
) -> dict | None:
    try:
        import fitz  # type: ignore
    except ImportError:
        return None

    doc = fitz.open(str(pdf_path))
    try:
        total = len(doc)
        pages, truncated = parse_pages(pages_spec, total, max_pages)
        zoom = dpi / 72.0
        matrix = fitz.Matrix(zoom, zoom)
        images = []
        for p in pages:
            page = doc[p - 1]
            pix = page.get_pixmap(matrix=matrix, alpha=False)
            out_file = out_dir / f"page-{p:02d}.png"
            pix.save(str(out_file))
            text_len = len((page.get_text("text") or "").strip())
            images.append(
                {
                    "page": p,
                    "path": str(out_file.resolve()),
                    "width": int(pix.width),
                    "height": int(pix.height),
                    "chars": text_len,
                }
            )
        return {
            "renderer": "pymupdf",
            "totalPages": total,
            "renderedPages": pages,
            "images": images,
            "truncated": truncated,
        }
    finally:
        doc.close()


def render_with_pypdfium2(
    pdf_path: Path, out_dir: Path, pages_spec: str, dpi: int, max_pages: int
) -> dict | None:
    try:
        import pypdfium2 as pdfium  # type: ignore
    except ImportError:
        return None

    pdf = pdfium.PdfDocument(str(pdf_path))
    try:
        total = len(pdf)
        pages, truncated = parse_pages(pages_spec, total, max_pages)
        scale = dpi / 72.0
        images = []
        for p in pages:
            page = pdf[p - 1]
            bitmap = page.render(scale=scale)
            pil_img = bitmap.to_pil()
            out_file = out_dir / f"page-{p:02d}.png"
            pil_img.save(str(out_file), format="PNG")
            w, h = pil_img.size
            images.append(
                {
                    "page": p,
                    "path": str(out_file.resolve()),
                    "width": int(w),
                    "height": int(h),
                    "chars": 0,
                }
            )
            page.close()
        return {
            "renderer": "pypdfium2",
            "totalPages": total,
            "renderedPages": pages,
            "images": images,
            "truncated": truncated,
        }
    finally:
        pdf.close()


def png_dimensions(path: Path) -> tuple[int, int]:
    try:
        with path.open("rb") as f:
            head = f.read(24)
        if len(head) >= 24 and head[:8] == b"\x89PNG\r\n\x1a\n":
            w = int.from_bytes(head[16:20], "big")
            h = int.from_bytes(head[20:24], "big")
            return w, h
    except OSError:
        pass
    return 0, 0


def pdf_total_pages_via_pdfinfo(pdf_path: Path) -> int | None:
    pdfinfo = shutil.which("pdfinfo")
    if not pdfinfo:
        return None
    try:
        proc = subprocess.run(
            [pdfinfo, str(pdf_path)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
        if proc.returncode == 0:
            m = re.search(r"^Pages:\s+(\d+)", proc.stdout, re.MULTILINE)
            if m:
                return int(m.group(1))
    except Exception:
        pass
    return None


def render_with_pdftoppm(
    pdf_path: Path, out_dir: Path, pages_spec: str, dpi: int, max_pages: int
) -> dict | None:
    pdftoppm = shutil.which("pdftoppm")
    if not pdftoppm:
        return None

    total = pdf_total_pages_via_pdfinfo(pdf_path)
    if total is not None:
        pages, truncated = parse_pages(pages_spec, total, max_pages)
    else:
        # 缺 pdfinfo 时按 spec 解析上限，最多按 max_pages 逐页试渲染
        pages, truncated = parse_pages(pages_spec, max_pages, max_pages)

    images = []
    rendered: list[int] = []
    for p in pages:
        prefix = out_dir / f"_ppm-{p:02d}"
        cmd = [
            pdftoppm,
            "-png",
            "-r",
            str(dpi),
            "-f",
            str(p),
            "-l",
            str(p),
            "-singlefile",
            str(pdf_path),
            str(prefix),
        ]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        except Exception:
            break
        raw_png = out_dir / f"_ppm-{p:02d}.png"
        if proc.returncode != 0 or not raw_png.is_file():
            if total is None:
                truncated = False
                break
            continue
        final_png = out_dir / f"page-{p:02d}.png"
        if final_png.exists():
            final_png.unlink()
        raw_png.rename(final_png)
        w, h = png_dimensions(final_png)
        rendered.append(p)
        images.append(
            {
                "page": p,
                "path": str(final_png.resolve()),
                "width": w,
                "height": h,
                "chars": 0,
            }
        )

    effective_total = total if total is not None else len(rendered)
    return {
        "renderer": "pdftoppm",
        "totalPages": effective_total,
        "renderedPages": rendered,
        "images": images,
        "truncated": truncated if total is not None else False,
    }


def default_out_dir(src: Path) -> Path:
    digest = hashlib.sha256(str(src.resolve()).encode("utf-8")).hexdigest()[:12]
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", src.stem).strip("_")[:32] or "doc"
    return Path(tempfile.gettempdir()) / "mesa-doc-visual" / f"{safe_stem}-{digest}"


def main() -> None:
    parser = argparse.ArgumentParser(description="将 PDF / Word / PPT 渲染为逐页 PNG 供视觉自检")
    parser.add_argument("--input", required=True, help="输入文档路径（.pdf / .docx / .pptx 等）")
    parser.add_argument("--pages", default="1-8", help="页码范围，如 1-8、1,3,5-7 或 all（默认 1-8）")
    parser.add_argument("--dpi", type=int, default=DEFAULT_DPI, help="渲染分辨率 DPI（72-300，默认 150）")
    parser.add_argument("--max-pages", type=int, default=DEFAULT_MAX_PAGES, help="单次最多渲染页数（默认 12）")
    parser.add_argument("--out", default="", help="输出目录（默认使用临时目录）")
    args = parser.parse_args()

    src = Path(args.input).expanduser()
    if not src.is_file():
        fail(f"找不到输入文件：{src}", 2)
    src = src.resolve()

    dpi = max(72, min(300, int(args.dpi)))
    max_pages = max(1, min(50, int(args.max_pages)))
    out_dir = Path(args.out).expanduser().resolve() if args.out.strip() else default_out_dir(src)
    out_dir.mkdir(parents=True, exist_ok=True)

    # 清理旧的 page-*.png，避免修改文档页数变少后残留上次的旧页面图
    for old in out_dir.glob("page-*.png"):
        try:
            old.unlink()
        except OSError:
            pass

    ext = src.suffix.lower()
    if ext == ".pdf":
        pdf_path = src
    elif ext in OFFICE_EXTS:
        pdf_path = convert_office_to_pdf(src, out_dir)
    else:
        fail(f"不支持视觉自检的文件类型：{ext or '无扩展名'}（仅支持 PDF / Word / PPT）", 2)

    result = (
        render_with_pymupdf(pdf_path, out_dir, args.pages, dpi, max_pages)
        or render_with_pypdfium2(pdf_path, out_dir, args.pages, dpi, max_pages)
        or render_with_pdftoppm(pdf_path, out_dir, args.pages, dpi, max_pages)
    )
    if result is None:
        fail(
            "当前 Python 环境未安装 PyMuPDF（fitz），本机也没有 pdftoppm。请到 Mesa「设置 → 诊断 → 依赖体检」一键安装 PyMuPDF 后重试。",
            2,
        )

    payload = {
        "ok": True,
        "inputPath": str(src),
        "sourcePdf": str(pdf_path),
        "outputDir": str(out_dir),
        **result,
    }
    print(json.dumps(payload, ensure_ascii=False))


if __name__ == "__main__":
    main()
