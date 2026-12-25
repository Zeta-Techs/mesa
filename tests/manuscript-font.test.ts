import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const python = process.platform === "win32" ? "python" : "python3";
const zipXml = (docx: string) =>
  spawnSync(
    python,
    ["-c", "import sys; sys.stdout.reconfigure(encoding='utf-8'); import zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.read('word/styles.xml').decode())", docx],
    { encoding: "utf8" },
  );

const script = resolve("src-tauri/resources/skills/quarto-render/scripts/manuscript_font.py");

/** `quarto --version` 输出版本号才算能用（与 dep_check.rs quarto_status 同口径） */
const quartoWorks = () => /\d/.test(spawnSync("quarto", ["--version"], { encoding: "utf8" }).stdout ?? "");

/** 不经 quarto，直接调脚本的 YAML 改写函数。Windows 上 Python 的 print 会把 \n 写成 \r\n，统一还原再断言 */
const rewriteYaml = (front: string, reference = "reference.docx") => {
  const r = spawnSync(
    python,
    [
      "-c",
      "import sys, importlib.util; sys.stdout.reconfigure(encoding='utf-8'); spec = importlib.util.spec_from_file_location('mf', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print(m.ensure_docx_reference(m.ensure_pdf(sys.argv[2]), sys.argv[3]))",
      script,
      front,
      reference,
    ],
    { encoding: "utf8" },
  );
  return { ...r, stdout: (r.stdout ?? "").replace(/\r\n/g, "\n") };
};

test("初稿字体写入 YAML：英文新罗马，中文宋体", () => {
  // 指定一个本机真有的中文宋体：脚本找得到 fc-list 时会核对字体在不在（Windows 上 TinyTeX 自带 fc-list）
  const cjkFont = process.platform === "win32" ? "SimSun" : "Songti SC";
  const root = mkdtempSync(join(tmpdir(), "mesa-font-"));
  try {
    mkdirSync(join(root, "manuscript"));
    const md = join(root, "manuscript/draft.md");
    writeFileSync(
      md,
      "---\ntitle: Draft\nformat:\n  pdf:\n    pdf-engine: xelatex\n    mainfont: \"TeX Gyre Termes\"\n---\n\n正文。\n",
    );
    const result = spawnSync(
      python,
      [script, "--root", root, "--markdown", "manuscript/draft.md", "--latin", "Times New Roman", "--cjk", cjkFont],
      // 脚本会打印中文：与 Mesa 调脚本时一致设 UTF-8 输出，英文 Windows 默认 cp1252 会 UnicodeEncodeError
      { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
    );
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (result.status !== 0 && /quarto not found|本机没有 quarto/.test(output)) return;
    // 装了但跑不起来的 quarto（如 conda 里缺 deno 的壳）同样视作本机没有，不算脚本失败
    if (result.status !== 0 && !quartoWorks()) return;
    assert.equal(result.status, 0, result.stderr);
    const text = readFileSync(md, "utf8");
    assert.match(text, /mainfont: "Times New Roman"/);
    assert.match(text, new RegExp(`CJKmainfont: "${cjkFont}"`));
    assert.match(text, /booktabs/);
    assert.match(text, /parindent\}\{2em\}/);
    assert.ok(text.includes("\\XeTeXgenerateactualtext=1"), "header 应带 ActualText 开关");
    assert.match(readFileSync(join(root, "manuscript/typeface.md"), "utf8"), /英文：Times New Roman/);
    // 参考文献过滤器拷到源稿旁边、写进 filters
    assert.match(text, /filters:\r?\n  - references\.lua/);
    assert.match(readFileSync(join(root, "manuscript/references.lua"), "utf8"), /function Pandoc/);
    // Word 主题的标题/正文字体槽真的换过（2026-10-18：旧写法从没生效，Word 一直是 Aptos / 等线）
    const theme = spawnSync(
      python,
      ["-c", "import sys; sys.stdout.reconfigure(encoding='utf-8'); import zipfile; print(zipfile.ZipFile(sys.argv[1]).read('word/theme/theme1.xml').decode())", join(root, "manuscript/reference.docx")],
      { encoding: "utf8" },
    );
    assert.match(theme.stdout, /<a:latin typeface="Times New Roman"\/>/);
    assert.match(theme.stdout, new RegExp(`<a:ea typeface="${cjkFont}"/>`));
    assert.doesNotMatch(theme.stdout, /typeface="Aptos/);
    const styles = zipXml(join(root, "manuscript/reference.docx"));
    assert.match(styles.stdout, /Heading1/);
    assert.match(styles.stdout, /outlineLvl w:val="0"/);
    assert.match(styles.stdout, /firstLineChars="200"/);
    assert.match(styles.stdout, /w:line="360"/);
    // 首行缩进只挂 BodyText，不污染根样式 Normal；表格单元格 Compact / Caption / Heading1 均归零缩进，Table 样式带 9pt 字号与三线表边框
    const normalBlock = styles.stdout.match(/<w:style[^>]*w:styleId="Normal"[^>]*>[\s\S]*?<\/w:style>/)?.[0] ?? "";
    const bodyBlock = styles.stdout.match(/<w:style[^>]*w:styleId="BodyText"[^>]*>[\s\S]*?<\/w:style>/)?.[0] ?? "";
    const compactBlock = styles.stdout.match(/<w:style[^>]*w:styleId="Compact"[^>]*>[\s\S]*?<\/w:style>/)?.[0] ?? "";
    const tableBlock = styles.stdout.match(/<w:style[^>]*w:styleId="Table"[^>]*>[\s\S]*?<\/w:style>/)?.[0] ?? "";
    assert.doesNotMatch(normalBlock, /firstLineChars="200"/, "Normal 不得带首行缩进以免污染表格与标题");
    assert.match(bodyBlock, /firstLineChars="200"/, "BodyText 须带首行缩进 2 字符");
    assert.match(compactBlock, /w:firstLine="0" w:firstLineChars="0"/, "Compact（表格单元格）首行缩进须归零");
    assert.match(tableBlock, /w:sz w:val="18"/, "Table 样式须设 9pt 字号防窄列断词");
    assert.match(tableBlock, /w:left w:w="60"/, "Table 样式须收紧单元格边距");
    const docXml = spawnSync(
      python,
      ["-c", "import sys, zipfile; sys.stdout.reconfigure(encoding='utf-8'); print(zipfile.ZipFile(sys.argv[1]).read('word/document.xml').decode())", join(root, "manuscript/reference.docx")],
      { encoding: "utf8" },
    );
    assert.match(docXml.stdout, /w:pgSz w:w="11906" w:h="16838"/, "reference.docx 须声明 A4 页面尺寸");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("字体脚本把 reference-doc 写进 YAML 的 format.docx：任何入口出 Word 都套模板", () => {
  const added = rewriteYaml("title: Draft\nformat:\n  pdf:\n    pdf-engine: xelatex");
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /\n  docx:\n    reference-doc: reference\.docx/);
  // `docx: default` 标量改成映射再挂参数
  const scalar = rewriteYaml("title: D\nformat:\n  docx: default\n  pdf:\n    pdf-engine: xelatex");
  assert.match(scalar.stdout, /\n  docx:\n    reference-doc: reference\.docx\n  pdf:/);
  // 人已写的 reference-doc 不动
  const kept = rewriteYaml("title: D\nformat:\n  docx:\n    reference-doc: custom.docx\n  pdf:\n    pdf-engine: xelatex");
  assert.match(kept.stdout, /reference-doc: custom\.docx/);
  assert.doesNotMatch(kept.stdout, /reference-doc: reference\.docx/);
});

test("PDF 头写入标签按字面比较：图注里的希腊字母不再让 xelatex 跑满 9 轮", () => {
  const booktabs = (front: string) => {
    const r = spawnSync(
      python,
      [
        "-c",
        "import sys, importlib.util; sys.stdout.reconfigure(encoding='utf-8'); spec = importlib.util.spec_from_file_location('mf', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print(m.ensure_booktabs(m.ensure_booktabs(sys.argv[2])))",
        script,
        front,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return (r.stdout ?? "").replace(/\r\n/g, "\n");
  };
  const fresh = booktabs("format:\n  pdf:\n    pdf-engine: xelatex\n");
  assert.match(fresh, /\\def\\@testdef#1#2#3\{.*\\detokenize/);
  assert.equal(fresh.match(/\\@testdef/g)?.length, 1);
  assert.equal(fresh.match(/parindent/g)?.length, 1);
  // 旧稿已有 booktabs + 缩进，只补标签这段
  const old = booktabs(
    "format:\n  pdf:\n    include-in-header:\n      text: |\n        \\usepackage{booktabs}\n        \\usepackage{indentfirst}\n        \\setlength{\\parindent}{2em}\n    pdf-engine: xelatex\n",
  );
  assert.equal(old.match(/\\@testdef/g)?.length, 1);
  assert.equal(old.match(/parindent/g)?.length, 1);
  assert.match(old, /\\usepackage\{booktabs\}\n        % Mesa: compare labels/);
});

test("Word 主题字体槽按闭合标签整段替换（不依赖 quarto）", () => {
  const theme =
    '<a:fontScheme><a:majorFont><a:latin typeface="Aptos Display" panose="1"/><a:ea typeface=""/><a:font script="Hans" typeface="等线 Light"/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Aptos"/><a:ea typeface=""/><a:font script="Hans" typeface="等线"/></a:minorFont></a:fontScheme>';
  const out = spawnSync(
    python,
    [
      "-c",
      "import sys, importlib.util; sys.stdout.reconfigure(encoding='utf-8'); spec = importlib.util.spec_from_file_location('mf', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print(m.theme_fonts(sys.argv[2], 'Times New Roman', '宋体'))",
      script,
      theme,
    ],
    { encoding: "utf8" },
  );
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.match(/<a:latin typeface="Times New Roman"\/>/g)?.length, 2);
  assert.equal(out.stdout.match(/typeface="宋体"/g)?.length, 4);
  assert.doesNotMatch(out.stdout, /Aptos|等线/);
});

/** 不经 quarto，直接调脚本里的函数；表达式里用 m 代表脚本模块 */
const callScript = (expr: string, ...args: string[]) => {
  const r = spawnSync(
    python,
    [
      "-c",
      `import sys, importlib.util; sys.stdout.reconfigure(encoding='utf-8'); spec = importlib.util.spec_from_file_location('mf', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print(${expr})`,
      script,
      ...args,
    ],
    { encoding: "utf8" },
  );
  return { ...r, stdout: (r.stdout ?? "").replace(/\r\n/g, "\n") };
};

const ACTUALTEXT = "\\ifdefined\\XeTeXgenerateactualtext\\XeTeXgenerateactualtext=1\\fi";
const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

test("字体脚本给 xelatex 补 ActualText：Times New Roman 下分号不再变成 U+037E", () => {
  // 新稿：booktabs 之后紧跟开关，缩进与上一行一致
  const fresh = callScript(
    "m.ensure_actualtext(m.ensure_booktabs(m.ensure_pdf(sys.argv[2])))",
    "title: D\nformat:\n  pdf:\n    pdf-engine: xelatex",
  );
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.ok(fresh.stdout.includes(`\\usepackage{booktabs}\n        ${ACTUALTEXT}\n`), fresh.stdout);
  assert.equal(occurrences(fresh.stdout, ACTUALTEXT), 1);
  // 旧稿：已有 booktabs + parindent 但没有开关，重跑也补上；再跑一遍不重复
  const old =
    "title: D\nformat:\n  pdf:\n    include-in-header:\n      text: |\n        \\usepackage{booktabs}\n        \\usepackage{indentfirst}\n        \\setlength{\\parindent}{2em}\n    pdf-engine: xelatex";
  const patched = callScript("m.ensure_actualtext(m.ensure_booktabs(sys.argv[2]))", old);
  assert.equal(occurrences(patched.stdout, ACTUALTEXT), 1);
  const again = callScript("m.ensure_actualtext(m.ensure_booktabs(sys.argv[2]))", patched.stdout.trimEnd());
  assert.equal(occurrences(again.stdout, ACTUALTEXT), 1);
  // 守卫：\ifdefined 包住，换成 lualatex 也不会因未定义的控制序列报错
  assert.ok(ACTUALTEXT.startsWith("\\ifdefined") && ACTUALTEXT.endsWith("\\fi"));
});

const checkScript = resolve("src-tauri/resources/skills/quarto-render/scripts/check_pdf_text.py");
const hasPyMuPdf = spawnSync(python, ["-c", "import pymupdf"], { encoding: "utf8" }).status === 0;

test("PDF 码位抽检脚本：干净的 PDF 退出 0，打不开的文件退出 2，判定表点名 U+037E", { skip: !hasPyMuPdf }, () => {
  const root = mkdtempSync(join(tmpdir(), "mesa-pdfcheck-"));
  try {
    const pdf = join(root, "ok.pdf");
    const made = spawnSync(
      python,
      ["-c", "import sys, pymupdf; d = pymupdf.open(); p = d.new_page(); p.insert_text((72, 72), 'Hello; world'); d.save(sys.argv[1])", pdf],
      { encoding: "utf8" },
    );
    assert.equal(made.status, 0, made.stderr);
    const clean = spawnSync(python, [checkScript, pdf], { encoding: "utf8" });
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    const bad = join(root, "bad.pdf");
    writeFileSync(bad, "not a pdf");
    assert.equal(spawnSync(python, [checkScript, bad], { encoding: "utf8" }).status, 2);
    // 目录标题那页一条都没有：条目多半印到封面上了；正常目录页不报
    const toc = join(root, "toc.pdf");
    const tocMade = spawnSync(
      python,
      [
        "-c",
        "import sys, pymupdf; d = pymupdf.open(); a = d.new_page(); a.insert_text((72, 72), 'Contents'); a.insert_text((300, 800), '6'); b = d.new_page(); b.insert_text((72, 72), 'Contents'); b.insert_text((72, 100), '1 Introduction . . . 7'); d.save(sys.argv[1])",
        toc,
      ],
      { encoding: "utf8" },
    );
    assert.equal(tocMade.status, 0, tocMade.stderr);
    const emptyToc = spawnSync(python, [checkScript, toc], { encoding: "utf8" });
    assert.equal(emptyToc.status, 1, emptyToc.stdout + emptyToc.stderr);
    assert.match(emptyToc.stdout, /第 1 页的目录是空的/);
    assert.doesNotMatch(emptyToc.stdout, /第 2 页的目录是空的/);
    // 条目挤到下一页、手写没页码要分开说：只报「空」会让 AI 去删不相干的 toc: true（2026-12-25 毕业论文走查）
    const tocCases = spawnSync(
      python,
      [
        "-X",
        "utf8",
        "-c",
        [
          "import sys, json, importlib.util",
          "spec = importlib.util.spec_from_file_location('c', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
          "auto = '第 1 章 绪论\\n7\\n研究背景 . . . . . 7\\n第 2 章 综述\\n8\\n结论\\n20'",
          "print(json.dumps([m.toc_problem('目录\\n5', auto), m.toc_problem('目录\\n5', '第 1 章 绪论\\n正文第一段。\\n6'), m.toc_problem('目录\\n第 1 章 绪论\\n第 2 章 综述\\n参考文献\\n附录\\n5'), m.toc_problem('目录\\n' + auto + '\\n5'), m.toc_problem('第 1 章 绪论\\n目录')]))",
        ].join("\n"),
        checkScript,
      ],
      { encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(tocCases.stdout), ["split", "empty", "bare", "", ""], tocCases.stderr);
    // 判定表本身：U+037E / U+FFFF / U+FFFD / 私有区都要点名，普通分号和字母不算
    const labels = spawnSync(
      python,
      [
        "-c",
        "import sys, importlib.util; spec = importlib.util.spec_from_file_location('c', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print([m.label(c) is not None for c in (0x37E, 0xFFFF, 0xFFFD, 0xE001, 0x3B, 0x41)])",
        checkScript,
      ],
      { encoding: "utf8" },
    );
    assert.equal(labels.stdout.trim(), "[True, True, True, True, False, False]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
// 2026-10-23 HER 初稿：参考文献表里元素符号被改小写（Ru → ru）、印出 Zotero 题名前的【74】和「p. 待补」、没有 References 标题
test("参考文献过滤器：YAML 挂上 filters，已挂不重复，行内写法改成列表", () => {
  const plain = callScript("m.ensure_filter(sys.argv[2])", "title: Draft\nformat:\n  pdf:\n    pdf-engine: xelatex");
  assert.match(plain.stdout, /\nfilters:\n  - references\.lua\n?$/);
  const twice = callScript("m.ensure_filter(m.ensure_filter(sys.argv[2]))", "title: Draft");
  assert.equal(twice.stdout.match(/references\.lua/g)?.length, 1);
  const inline = callScript("m.ensure_filter(sys.argv[2])", "title: Draft\nfilters: [other.lua]\nformat: docx");
  assert.match(inline.stdout, /filters:\n  - other\.lua\n  - references\.lua\nformat: docx/);
});

const luaFilter = process.env.MESA_LUA_FILTER ?? resolve("src-tauri/resources/skills/quarto-render/scripts/references.lua");

test("参考文献过滤器：标题保住大小写、去人手编号、「待补」不印、补 References 标题", { skip: !quartoWorks() }, () => {
  const root = mkdtempSync(join(tmpdir(), "mesa-refs-lua-"));
  try {
    writeFileSync(
      join(root, "refs.bib"),
      "@article{a,\n  title = {【74】Monolithic Ni-Mo-B Bifunctional Electrode},\n  author = {Liu, Hao},\n  year = {2022},\n  journal = {Adv. Funct. Mater.},\n  pages = {待补},\n}\n" +
        "@article{b,\n  title = {19~.Single atom Ru doping 2H-MoS2 on Si},\n  author = {Wang, Jing},\n  year = {2021},\n  journal = {Appl. Catal. B},\n  number = {无期号},\n}\n",
    );
    writeFileSync(join(root, "doc.md"), "---\nbibliography: refs.bib\n---\n\n## Intro\n\nText [@a; @b].\n");
    const r = spawnSync("quarto", ["pandoc", "doc.md", "--lua-filter", luaFilter, "--citeproc", "-t", "markdown"], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /Monolithic Ni-Mo-B Bifunctional Electrode/);
    assert.match(out, /Single atom Ru doping 2H-MoS2 on Si/);
    assert.doesNotMatch(out, /【74】|19~|19 \.|待补|无期号/);
    assert.match(out, /## References \{#references \.unnumbered\}/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 2026-11-12 HER 初稿：Times New Roman 没有 Unicode 上下标码位，xelatex 把 H₂、cm⁻²、V₀.₃ 印成空方块（全文 294 处），表格五列等宽、长词压到隔壁列
test("参考文献过滤器：Unicode 上下标换成真上下标（正文与引文库题名），下标里的小数点跟着走", { skip: !quartoWorks() }, () => {
  const root = mkdtempSync(join(tmpdir(), "mesa-refs-script-"));
  try {
    writeFileSync(join(root, "refs.bib"), "@article{a,\n  title = {Se Incorporation in NbB₂ Nanorods},\n  author = {Burse, S},\n  year = {2026},\n  journal = {Adv. Sci.},\n}\n");
    writeFileSync(join(root, "doc.md"), "---\nbibliography: refs.bib\n---\n\nV₀.₃Mo₀.₇B₂ at 1 A cm⁻² gives H₂ [@a]. Done ₁.\n");
    const r = spawnSync("quarto", ["pandoc", "doc.md", "--lua-filter", luaFilter, "--citeproc", "-t", "native"], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /Str "V"\s*, Subscript \[ Str "0\.3" \]/);
    assert.match(out, /Str "cm"\s*, Superscript \[ Str "\\8722\\&2" \]/, "上标减号换成普通减号 U+2212");
    assert.match(out, /Str "NbB"\s*, Subscript \[ Str "2" \]/, "引文库题名里的下标也换");
    assert.doesNotMatch(out, /[₀-₉⁻]/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 2026-11-23 硼化物定稿：Zotero 导出的题名带 NbB<sub>2</sub>，PDF 与 Word 文献表原样印出标签
test("参考文献过滤器：引文库题名里的 HTML 富文本标记换成真上下标与斜体", { skip: !quartoWorks() }, () => {
  const root = mkdtempSync(join(tmpdir(), "mesa-refs-html-"));
  try {
    writeFileSync(
      join(root, "refs.bib"),
      "@article{a,\n  title = {Tailoring NbB<sub>2</sub> Nanorods for <i>in situ</i> H<sup>+</sup> Studies},\n  author = {Burse, S},\n  year = {2026},\n  journal = {Adv. Sci.},\n}\n",
    );
    writeFileSync(join(root, "doc.md"), "---\nbibliography: refs.bib\n---\n\nText [@a].\n");
    const r = spawnSync("quarto", ["pandoc", "doc.md", "--lua-filter", luaFilter, "--citeproc", "-t", "native"], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /Str "NbB"\s*, Subscript \[ Str "2" \]/);
    assert.match(out, /Superscript \[ Str "\+" \]/);
    assert.match(out, /Emph \[ Str "in" , Space , Str "situ" \]/);
    assert.doesNotMatch(out, /<\/?(sub|sup|i)>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("参考文献过滤器：PDF 与 Word 宽表均按内容分列宽；PDF 补斜杠断词与小一号字；窄表不动", { skip: !quartoWorks() }, () => {
  const root = mkdtempSync(join(tmpdir(), "mesa-refs-table-"));
  try {
    const wide = "| System | Current density and duration | Diagnostics | iR and FE status | Ref |\n|---|---|---|---|---|\n" +
      "| a-Ni/c-MoO2 | 500 mA cm-2, 600 h with an extended stability hold | XRD/XPS/TEM/Raman | iR not stated; no FE | [1] |\n";
    writeFileSync(join(root, "doc.md"), `${wide}\n| a | b |\n|---|---|\n| 1 | 2 |\n`);
    const tex = spawnSync("quarto", ["pandoc", "doc.md", "--lua-filter", luaFilter, "-t", "latex"], { cwd: root, encoding: "utf8" });
    assert.equal(tex.status, 0, tex.stderr);
    assert.match(tex.stdout, /\\begingroup\\small/);
    assert.match(tex.stdout, /XRD\/\\hspace\{0pt\}XPS\/\\hspace\{0pt\}TEM\/\\hspace\{0pt\}Raman/);
    const widths = [...tex.stdout.matchAll(/\(\\linewidth - \d+\\tabcolsep\) \* \\real\{([\d.]+)\}/g)].map((m) => Number(m[1]));
    assert.equal(widths.length, 5, "只有宽表给列宽");
    assert.ok(widths[1] > widths[4] && widths[2] > 0.1, `按内容分：${widths.join(", ")}`);
    const native = spawnSync("quarto", ["pandoc", "doc.md", "--lua-filter", luaFilter, "-t", "native"], { cwd: root, encoding: "utf8" });
    assert.doesNotMatch(native.stdout, /begingroup|hspace/);
    // Word 宽表同样按内容比例分配 gridCol 列宽（第 2 列长文字宽于第 5 列短引用），且不带 LaTeX 原文
    const outDocx = join(root, "out.docx");
    const docxRun = spawnSync("quarto", ["pandoc", "doc.md", "--lua-filter", luaFilter, "-t", "docx", "-o", outDocx], { cwd: root, encoding: "utf8" });
    assert.equal(docxRun.status, 0, docxRun.stderr);
    const docXml = spawnSync(
      python,
      ["-c", "import sys, zipfile; print(zipfile.ZipFile(sys.argv[1]).read('word/document.xml').decode())", outDocx],
      { encoding: "utf8" },
    ).stdout;
    assert.doesNotMatch(docXml, /begingroup|hspace/);
    const firstGrid = docXml.match(/<w:tblGrid>[\s\S]*?<\/w:tblGrid>/)?.[0] ?? "";
    const cols = [...firstGrid.matchAll(/w:w="(\d+)"/g)].map((m) => Number(m[1]));
    assert.equal(cols.length, 5);
    assert.ok(cols[1] > cols[4], `Word 宽表应按内容分列宽而非等宽：${cols.join(", ")}`);
    const total = cols.reduce((a, b) => a + b, 0);
    assert.ok(Math.min(...cols) / total >= 0.08, `短列不得被压得过窄：${cols.join(", ")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
