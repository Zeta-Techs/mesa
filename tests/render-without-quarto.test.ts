import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const python = process.platform === "win32" ? "python" : "python3";
const script = resolve("src-tauri/resources/skills/quarto-render/scripts/render_without_quarto.py");
const py = (code: string, ...args: string[]) =>
  spawnSync(
    python,
    ["-X", "utf8", "-c", `import sys, importlib.util; spec = importlib.util.spec_from_file_location('r', sys.argv[1]); r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)\n${code}`, script, ...args],
    { encoding: "utf8" },
  );

const DRAFT = `---
title: T
lang: zh
number-sections: true
filters:
  - references.lua
format:
  pdf:
    pdf-engine: xelatex
    include-in-header:
      text: |
        \\usepackage{booktabs}
        % 注释后面这一行不能被吃掉
        \\usepackage{indentfirst}
    mainfont: "Times New Roman"
  docx:
    reference-doc: reference.docx
---

# 引言 {#sec-a}

见 @fig-one、@tbl-one、@eq-one，方法在 @sec-b，缺 @fig-none。<!-- C001 -->

![电压曲线](x.png){#fig-one out-width="60%"}

$$
E = mc^2
$$ {#eq-one}

## 方法 {#sec-b}

| 甲 | 乙 |
|---|---|
| 1 | 2 |

: 两列 {#tbl-one}
`;

test("替代渲染：按原文取出 PDF 导言区，读到过滤器和 Word 样式", () => {
  const r = py(
    "y = r.front_matter(sys.argv[2]); print(r.header_tex(y)); print(r.yaml_list(y, 'filters'), r.yaml_value(y, 'reference-doc'), r.yaml_value(y, 'mainfont'), r.yaml_value(y, 'number-sections'))",
    DRAFT,
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
    "\\usepackage{booktabs}",
    "% 注释后面这一行不能被吃掉",
    "\\usepackage{indentfirst}",
    "['references.lua'] reference.docx Times New Roman true",
  ]);
});

test("替代渲染：交叉引用编号、题注和注释与 Quarto 一致；有代码块的稿件拒绝处理", (t) => {
  if (py("print(r.find_pandoc() or '')").stdout.trim() === "") return t.skip("本机没有 Pandoc");
  const dir = mkdtempSync(join(tmpdir(), "mesa-render-"));
  try {
    mkdirSync(join(dir, "manuscript"));
    const draft = join(dir, "manuscript", "a.md");
    writeFileSync(draft, DRAFT);
    const r = spawnSync(python, [script, "manuscript/a.md", "--to", "docx", "--output-dir", "output"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout + r.stderr, /找不到 @fig-none/);
    const text = py(
      "import zipfile, re; x = zipfile.ZipFile(sys.argv[2]).read('word/document.xml').decode('utf8'); print(' '.join(re.findall(r'<(?:w|m):t[^>]*>([^<]*)', x)).replace('\\u00a0', ' '))",
      join(dir, "output", "a.docx"),
    ).stdout.replace(/\s+/g, " ");
    for (const part of ["图 1 、", "表 1 、", "式 1", "章节 1.1", "图 1: 电压曲线", "表 1: 两列", "?@fig-none"]) assert.ok(text.includes(part), `${part} ← ${text}`);
    assert.ok(!text.includes("C001"), "注释不进成品");

    writeFileSync(draft, "---\ntitle: T\n---\n\n```{python}\nprint(1)\n```\n");
    const refused = spawnSync(python, [script, "manuscript/a.md", "--output-dir", "output"], { cwd: dir, encoding: "utf8" });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /代码块/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
