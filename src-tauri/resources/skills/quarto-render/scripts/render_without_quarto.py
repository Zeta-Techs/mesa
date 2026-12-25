#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Quarto 起不了子进程时的替代渲染：直接调它自带的 Pandoc 和 xelatex，读同一份源稿和 YAML。

只在 `quarto render` 报 `Failed to spawn … Invalid handle` 时用（Codex 在 Windows 上的沙箱会这样）。
交叉引用、字体、参考文献过滤器、Word 样式都照 YAML 来；不执行代码块，也不认 Quarto 的 shortcode。

用法（项目根目录运行）：
  python render_without_quarto.py manuscript/draft.md --to docx,pdf --output-dir output
退出码：0 成功；1 渲染失败；2 参数、环境或稿件不适用。
"""
import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
RERUN = re.compile(r"Label\(s\) may have changed|Rerun to get|Table widths have changed")
MAX_PASSES = 5


def find_pandoc():
    """优先 Quarto 自带的那份，版本和正常渲染一致。"""
    names = ["pandoc.exe", "pandoc"]
    quarto = shutil.which("quarto")
    if quarto:
        for base in {Path(quarto).parent, Path(quarto).resolve().parent}:
            for sub in ("tools", "tools/x86_64", "tools/aarch64"):
                for name in names:
                    if (base / sub / name).is_file():
                        return str(base / sub / name)
    return shutil.which("pandoc")


def front_matter(text):
    m = re.match(r"\ufeff?---\r?\n(.*?)\r?\n(?:---|\.\.\.)\r?\n", text, re.S)
    return m.group(1).replace("\r\n", "\n") if m else ""


def yaml_value(yaml, key):
    m = re.search(rf"^[ \t]*{re.escape(key)}:[ \t]*([^\n#]+?)[ \t]*(?:#.*)?$", yaml, re.M)
    return m.group(1).strip("\"'") if m else ""


def yaml_list(yaml, key):
    m = re.search(rf"^{re.escape(key)}:[ \t]*\n((?:[ \t]*-[^\n]*\n?)+)", yaml, re.M)
    return [x.strip().lstrip("-").strip().strip("\"'") for x in m.group(1).splitlines()] if m else []


def header_tex(yaml):
    """include-in-header 里 `text: |` 的原文，按缩进还原。"""
    start = re.search(r"^([ \t]*)include-in-header:[ \t]*\n", yaml, re.M)
    if not start:
        return ""
    out, block = [], None
    for line in yaml[start.end():].split("\n"):
        indent = len(line) - len(line.lstrip())
        if line.strip() and indent <= len(start.group(1)):
            break
        if block is not None and (not line.strip() or indent > block):
            out.append(line)
            continue
        m = re.match(r"([ \t]*)(?:-[ \t]*)?text:[ \t]*\|[-+]?[ \t]*$", line)
        block = len(m.group(1)) if m else None
    pad = min((len(x) - len(x.lstrip()) for x in out if x.strip()), default=0)
    return "\n".join(x[pad:] for x in out).strip()


def run(cmd, cwd, log):
    """输出写文件：沙箱里嵌套管道同样可能被拒。"""
    with open(log, "ab") as stream:
        start = stream.tell()
        code = subprocess.run(cmd, cwd=cwd, stdin=subprocess.DEVNULL, stdout=stream, stderr=subprocess.STDOUT).returncode
    return code, log.read_bytes()[start:].decode("utf-8", "replace")


def say(out, seen=set()):
    """Pandoc 没带中文词条的提示与成品无关，不往外报；两种格式报同一句只说一次。"""
    for line in out.splitlines():
        if line.strip() and "translation" not in line and line not in seen:
            seen.add(line)
            print(line)


def fail(message, detail=""):
    print(message, file=sys.stderr)
    if detail:
        print(detail[-3000:], file=sys.stderr)
    return 1


def to_pdf(base, source, yaml, work, log):
    engine = shutil.which(yaml_value(yaml, "pdf-engine") or "xelatex")
    if not engine:
        return fail("找不到 xelatex：先装 TinyTeX（quarto install tinytex）")
    header = header_tex(yaml)
    if yaml_value(yaml, "lang").startswith("zh"):
        header += "\n\\AtBeginDocument{\\renewcommand{\\figurename}{图}\\renewcommand{\\tablename}{表}}"
    (work / "header.tex").write_text(header + "\n", encoding="utf-8")
    tex = work / f"{source.stem}.tex"
    code, out = run([*base, "-H", str(work / "header.tex"), "-t", "latex", "-o", str(tex)], source.parent, log)
    if code:
        return fail("Pandoc 没能生成 LaTeX", out)
    say(out)
    cmd = [engine, "-interaction=nonstopmode", "-halt-on-error", f"-output-directory={work}", str(tex)]
    for count in range(1, MAX_PASSES + 1):
        code, out = run(cmd, source.parent, log)
        if code:
            missing = re.search(r"File `([^']+\.(?:sty|cls))' not found", out)
            return fail(f"缺宏包 {missing.group(1)}：tlmgr install {Path(missing.group(1)).stem} 后重跑" if missing else "xelatex 编译失败", out)
        if count >= 2 and not RERUN.search(out):
            break
    for line in dict.fromkeys(re.findall(r"^.*(?:LaTeX Warning: (?:Reference|Citation)|Missing character|Overfull \\hbox).*$", out, re.M)):
        print(line)
    return 0


def scratch_dir(prefix):
    """新建临时目录，用完自己删。Windows 上不用 tempfile 建：Python 3.12.4 起那样建的目录只有本人和系统进得去，
    Codex 沙箱里连自己都写不进。"""
    if os.name != "nt":
        return Path(tempfile.mkdtemp(prefix=prefix))
    path = Path(tempfile.gettempdir()) / f"{prefix}{os.urandom(6).hex()}"
    path.mkdir()
    return path


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("source", type=Path)
    ap.add_argument("--to", default="docx,pdf", help="docx、pdf，或逗号隔开两种")
    ap.add_argument("--output-dir", type=Path, default=Path("output"), help="相对当前目录（与 quarto 不同，不相对稿件）")
    args = ap.parse_args()
    formats = [x.strip() for x in args.to.split(",") if x.strip()]
    if not formats or set(formats) - {"docx", "pdf"}:
        ap.error("--to 只支持 docx 和 pdf")
    source, pandoc = args.source.resolve(), find_pandoc()
    if not source.is_file():
        ap.error(f"找不到稿件：{args.source}")
    if not pandoc:
        ap.error("找不到 Pandoc：先装 Quarto（自带 Pandoc）")
    text = source.read_text(encoding="utf-8")
    if re.search(r"^```\{(?:python|r|julia|ojs)\b", text, re.M | re.I) or "{{<" in text:
        ap.error("稿件里有要执行的代码块或 Quarto shortcode，这个脚本不支持，请在 Mesa 里点渲染脚本")
    yaml = front_matter(text)
    base = [pandoc, source.name, "--from", "markdown", "--standalone", "--lua-filter", str(HERE / "quarto_compat.lua")]
    for name in yaml_list(yaml, "filters"):
        if (source.parent / name).is_file():
            base += ["--lua-filter", name]
    if yaml_value(yaml, "bibliography"):
        base.append("--citeproc")
    for key in ("number-sections", "toc"):
        if yaml_value(yaml, key) == "true":
            base.append(f"--{key}")
    out_dir = args.output_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    work = scratch_dir("mesa-render-")
    log = work / "render.log"
    try:
        for fmt in formats:
            made = work / f"{source.stem}.{fmt}"
            if fmt == "docx":
                reference = yaml_value(yaml, "reference-doc")
                extra = ["--reference-doc", reference] if reference and (source.parent / reference).is_file() else []
                code, out = run([*base, *extra, "-o", str(made)], source.parent, log)
                if code:
                    return fail("Pandoc 没能生成 Word", out)
                say(out)
            elif to_pdf(base, source, yaml, work, log):
                return 1
            shutil.copyfile(made, out_dir / made.name)
            print(f"已生成 {os.path.relpath(out_dir / made.name)}")
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
