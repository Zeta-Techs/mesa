---
name: endnote-bridge
description: EndNote 格式桥接规范。当用户必须把项目文献导入 EndNote 库、收尾存量「Word + EndNote」稿件、或组内流程绑定 EndNote 时使用。只做文件交换：references.bib → EndNote XML / RIS；定稿 Markdown [@键] → 带引文域的 Word；EndNote 导出 → 解析回流 references.bib；已有 Word + EndNote 稿只读体检，出修改清单。不代点 Word 插件、不写假花括号引用。新稿写作可按需选择 Zotero 线（zotero-sync），两者互补不互斥。
inputs: [references.bib]
outputs: [papers/endnote-report.json, output/endnote.docx, papers/endnote-cite-report.md, output/endnote-audit.md, output/docx-marks.md]
provides: [endnote-bridge]
---

# EndNote 格式桥接（endnote-bridge）

在项目 `references.bib`、EndNote 库、Word 稿之间交换文件。脚本写好能刷新的稿子，人打开后点一次 Update。没有 EndNote 约束时可以走 Zotero 线（zotero-sync，照样要用户同意）。

> `python3` 指本机 Python 3，**Windows 上改用 `python`**。脚本在本技能目录的 `scripts/` 下。

用到时再读：

| 遇到什么 | 读哪份 |
|---|---|
| 核对导入字段、上下标、DOI 匹配不上 | `references/import-file.md` |
| 引文报 INVALID CITATION、绑定不上、图表题不对 | `references/docx-fields.md` |
| 人在 Word 里改过引用；别人发来的 Word + EndNote 稿 | `references/existing-drafts.md` |

## 不能做

- **不代点 Word 插件**：不用 Word COM / VBA 或模拟键鼠点「插入引文」「Update」。EndNote 导入由 Mesa 的「同步到 EndNote」调官方接口完成；Agent 只产出文件，不操控桌面窗口。
- **不写 `{Author, Year}` 假临时引用**，可见正文里不留花括号：EndNote 会拿它去库里搜，弹「Select Matching Reference」。
- **已有稿件的引文域不改写**：人在 EndNote 里维护的稿件，不重编号、不增删引文、不改域数据和参考文献表，只体检、出清单。
- **不猜绑定**：不扫磁盘挑库，不编库编号和记录号。
- 要人在 Word 里做的事明说清楚，不假装已经刷新过。

## 1. 导入 EndNote（references.bib → XML / RIS）

```bash
python3 <技能目录>/scripts/bridge.py --input references.bib --output papers/imports/<新文件>.xml --report papers/imports/<新报告>.json
```

- 输出后缀定格式：`.xml`（首选，标题里的真上下标、PDF 链接都保得住）/ `.ris` / `.bib`。只用标准库，不联网、不碰个人库。输出必须是新路径；遇到未展开的宏、坏记录、空标题会失败，不静默丢记录。
- 先放 `papers/imports/`，人看过报告再作为正式文件（`papers/endnote-import.xml`，报告 `papers/endnote-report.json`）。检索时排除的篇不导（加 `--skip-excluded papers/included.json`）。**不改 `papers/endnote-import.ris`**，那是检索步维护的。
- bib 里有的字段都写进去，没有的留空，不编造；期刊缩写对不上就留空。
- 导入由人做：在 Mesa 点「同步到 EndNote」，或在 EndNote 里 File → Import，XML 选「EndNote generated XML」、RIS 选「Reference Manager (RIS)」。导入后核对附件有没有挂上。

## 2. 定稿域稿（Markdown → output/endnote.docx）

只在定稿、学位论文格式与定稿、期刊格式适配时出，不是初稿每一轮。同一份源稿还要交 `output/zotero.docx`（zotero-sync 的 `zotero_docx.py`），两份都交。LaTeX 稿不出这两份。

```bash
python3 <技能目录>/scripts/cite_docx.py \
  --input manuscript/review-final.md \
  --bib references.bib \
  --output output/endnote.docx \
  --report papers/endnote-cite-report.md
```

科研论文用 `manuscript/paper-final.md`，学位论文用 `manuscript/thesis-final.md`。输出是新路径，不覆盖 `manuscript/source.docx` 和 Quarto 的 `output/*.docx`。

- 每个 `[@键]` 写成一条真正的引文域。有键对不上时，只写报告、不出 docx、退出码非 0；把键补对再跑。找不到图也会停。
- **绑定到库**：人指定的 `.enl` 绝对路径写在 `papers/endnote-library.path`（在 Mesa 里同步成功会自动写），或加 `--endnote-library`，从项目根跑时再加 `--project-root`。没指定、打不开、同一 DOI 有几条时不绑定，报告「库绑定」会点名。
- **库里删过或重新导入过记录，要重新生成域稿再 Update**，旧稿绑的记录号已经作废。
- 正文字体读 `manuscript/typeface.md`，不手改 docx 里的字体。

零未匹配后，写进人工事项：打开 `output/endnote.docx` → EndNote 工具栏点一次 **Update Citations and Bibliography** → 需要时换 Output Style 再刷新 → 合意后另存 `manuscript/source.docx`。正文里的 `{110}` 这类晶面花括号弹窗时，点「全部忽略」。

## 3. 从 EndNote 回流（导出的 XML → references.bib）

用户把 EndNote 导出的 XML 放进 `papers/imports/` 或指定路径后：

1. 跑 `bridge.py --input <导出.xml> --output <新候选.bib> --existing references.bib --report <新报告.json>`，只写候选，不动主库。
2. **逐条列差异**（新增、字段旧值 → 新值），用户确认后才合并。既有条目的键不改，正文引用靠它；EndNote 的记录号只用来对账，不当键。
3. 合并后按 bib-check 跑一次引用闭环，断键马上报告。

## 4. 人改过的稿、别人发来的稿

命令和判定规则见 `references/existing-drafts.md`：

- 人在 Word 里增删过引用 → `scripts/sync_docx.py` 先出报告，人逐条接受或拒绝，再带 `--apply` 写回源稿。
- 别人维护的 Word + EndNote 稿 → `scripts/audit_docx.py marks` 读标黄 / 修订 / 批注，`cites` 体检引文域；只出清单，由人在 EndNote 里改。

## 完成标准

- 导入文件条数与 `references.bib` 对得上，成功数、缺字段、附件挂接逐条写进报告。
- 域稿要么零未匹配，要么不交 docx；人工步骤（导入 / Update 一次 / 换 Style）写清楚。
- 回流走「列差异 → 用户确认 → 合并」，没有静默覆盖。
