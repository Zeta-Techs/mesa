---
name: quarto-render
description: Quarto 稿件渲染规范。当用户要求把 manuscript/ 下的 .md/.qmd 渲染为 PDF/docx/html，或论文流水线中「渲染成稿」一步时使用。先 quarto check 确认环境，渲染产物写入产物目录（不进 git），缺依赖按序引导安装，报错按归属处理并走修复-验证闭环，渲染成功后验收产物并在 Mesa 改动面板「登记产物」记入提货单。
outputs: [output/]
provides: [quarto-render]
---

# Quarto 稿件渲染

把 `manuscript/` 下的 `.md` / `.qmd` 渲成能交给人看的 PDF 和 Word。成品可以重出，**一律写进 `output/`、不进 git**；git 里只留源稿和配置。语法拿不准，以本机 `quarto --version` 对应的官方文档为准。

按需再读：`references/troubleshooting.md`（缺依赖、报错、卡住、PDF 里缺字或乱码时）。

## 1. 渲之前

- 跑 `quarto check`，quarto、pandoc、PDF 引擎缺哪个先装哪个（顺序见参考文件），不带病渲染。
- **字体在第一次渲染前定好**：默认英文 Times New Roman、中文宋体，用户指定过就用指定的，不为这个停下来问；交付时写一句用了什么、怎么换。用 `scripts/manuscript_font.py` 写进 YAML，它同时生成 `manuscript/reference.docx`（Word 样式）、`manuscript/typeface.md`、参考文献过滤器 `references.lua`，并设好 xelatex、三线表和首行缩进。第一次渲染就用这套，不要先用默认字体渲完再重渲。后面的步骤读 `typeface.md` 沿用，不重问；商量任务书的对话里不写这些文件。本机没有指定字体就停下说明，不私自换。
- 旧稿的 YAML 缺 `reference-doc`、`filters` 或 `include-in-header`，重跑一次字体脚本就补上。

YAML 里关于引用的几行：

```yaml
bibliography: ../references.bib
csl: citation.csl
link-citations: true
```

**引用样式由人在流程线上选**：编号 `[1]`、上标 `¹`、GB/T 7714（随包 `gbt7714-numeric.csl`）、作者-年，或某本期刊的要求。选了就换 `citation.csl`；没选就沿用稿子已有的（初稿是编号制，随包 `ieee.csl`）照常渲，不因没选样式停下。只有人确认了目标期刊，才写 `submission/target-journal.md`。文末文献表自动生成，不手写。

## 2. 渲

```bash
quarto render manuscript/<稿件>.md --to docx --output-dir ../output
quarto render manuscript/<稿件>.md --to pdf --output-dir ../output
```

- 目录写 **`../output`**：它相对稿件所在目录解析，少了 `../` 会落进 `manuscript/output/`，还会把上一份清掉。稿件就在项目根时照步骤里给的脚本写 `output`，并且**必须带 `--no-clean`**，否则 Quarto 会先清空整个 `output/`，前面步骤的成品一起没。
- 不加 `--output <文件名>`；项目根不放 `_quarto.yml`（需要配置就放 `manuscript/_quarto.yml`）。两种都会把成品写到别处。`output/` 要在 `.gitignore` 里，没有就补上。
- **先 Word 后 PDF**，Word 不走 LaTeX，能先交出可审的稿。
- 首次渲 PDF 会现装宏包，看到 `installing …` 就等它装完。

稿件写法（标题不带序号、`@fig-N` 前不加 Figure、材料名 `\@`、上下标）不对会渲坏，规则见 review-writing 技能的 `references/markdown-rules.md`；图写成 `![说明](../figures/figN.png){#fig-N out-width="100%"}`，表题末尾写 `{#tbl-N}`。

**目录用自动目录，不手写**（手写的没有页码）。两种写法选一种：目录就在题名后面的，YAML 写 `toc: true`；学位论文要排在摘要之后的，YAML 里不写 `toc: true`（两个都写，目录会印在封面上、摘要后面那份是空的），在那里放下面两段，PDF 和 Word 各认自己那段；标题和 `\@starttoc` 之间不加 `\clearpage`（加了条目会挤到下一页）：

````markdown
# 目录 {.unnumbered .unlisted}

```{=latex}
\makeatletter\@starttoc{toc}\makeatother
```

```{=openxml}
<w:p><w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r><w:r><w:instrText xml:space="preserve">TOC \o "1-2" \h \z \u</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>在 Word 里按 F9 更新目录</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
```
````

## 3. 出错时

环境和依赖问题直接修；内容问题（引用键、交叉引用、语法）改源稿，不在命令行加参数掩盖。

- `citation not found`：回 `references.bib` 补条目或改键，**不删引用来消错**。
- **`Failed to spawn … Invalid handle`**（Codex 在 Windows 沙箱里）：不是没装好，Quarto 在这里起不了子进程。别重装、别自己写渲染脚本，改跑 `scripts/render_without_quarto.py <稿件>.md --to docx,pdf`（在项目根跑，成品落 `output/`）：同一份源稿和 YAML，交叉引用、字体、文献表照常。交付时写一句用了它。
- 缺 LaTeX 包：装包，不删图表、不改格式、不去公式来躲。
- 改一轮就完整重渲一次，数一数还剩几个错：变少继续；不变就换思路，不重复同一种修法；变多就撤回。三轮还不干净就停下，报告剩下的错误和试过的办法。引用类警告常在完整重渲后自己消失，重渲后还在的才算真错。

## 4. 验收

有文件不等于能读。逐项看过才算：

- 成品在 `output/`、不是零字节。
- **打开 PDF 第一页**，标题和正文能读。乱码、空心方框、目录页码变成字母都算失败：改 xelatex 重渲，或只交 Word 并写明原因。
- 看一眼正文里的化学式和单位（H₂、cm⁻²）、最宽的那张表和文献表：没有空方块，没有两列叠字或单词被逐字截断，元素符号大小写对，没有「待补」。这些查文字查不出，只能看图。
- 打开 Word：样式套上了（正文是等线就是没套上），引用样子和选定的一致。
- 跑 `scripts/check_pdf_text.py output/<稿件>.pdf`。退出码 1 说明文字层有坏字符（看着正常，但复制、检索、查重都会出错），按参考文件修，不放行。
- 数一数残留的 undefined citation / reference 警告。

然后请用户在 Mesa 改动面板点「登记产物」；你不直接改 `artifacts.yaml`。

## 完成标准

- 上面的验收都过，或如实写明哪项没过、为什么。
- 报告里一句话写：渲染命令、成品路径、警告条数（没有写「无警告」）。
- 修复没有删内容。
- 不用彩色 emoji，强调写「注意：」。

命令里的 Python：macOS / Linux 用 `python3`，Windows 用 `python`；脚本在本技能目录里。
