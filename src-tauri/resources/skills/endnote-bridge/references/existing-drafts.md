# 人改过的稿与已有稿

## 把人在 Word 里的增删写回源稿

人点过 Update、在 EndNote 里增删引用或另存 `manuscript/source.docx` 之后，Agent 读这份 Word，不改源稿，先写报告：

```bash
python3 <技能目录>/scripts/sync_docx.py --root <项目根> --markdown manuscript/review-final.md
```

科研论文改 `--markdown manuscript/paper-final.md`，学位论文用 `manuscript/thesis-final.md`，期刊格式用 `submission/formatted.md`。优先读 `manuscript/source.docx`，没有才读 `output/endnote.docx`。

报告在 `papers/endnote-sync-report.md`。人把每条决定写成接受或拒绝。然后：

```bash
python3 <技能目录>/scripts/sync_docx.py --root <项目根> --markdown manuscript/review-final.md --apply
```

接受的删除才从源稿去掉 `[@键]`。接受的新文献才追加进 `references.bib`，缺字段标待补。正文里要新加的引用等人指出位置再写。拒绝的不改。

Export Traveling Library 在 Word 的 EndNote 菜单里：把嵌在这篇 Word 里的文献抄进你指定的 EndNote 库。Agent 不代点。只排这一篇时不必做。

## 已有 Word + EndNote 稿的只读体检

别人写好、在 EndNote 里维护的稿件（导师改过的稿、合作者发来的稿、自己以前的稿），Agent 只读不写引文域。改正文文字时只动域外的文字，
引文域原样留在原位；要换文献、删多余条目、合并重复记录，都写进清单交人在 EndNote 里改，改完点一次 Update Citations and Bibliography。

```bash
python3 <技能目录>/scripts/audit_docx.py marks <稿件.docx> --root <项目根>
python3 <技能目录>/scripts/audit_docx.py cites <稿件.docx> --root <项目根>
```

- `marks`：列出标黄 / 高亮、修订（谁插入、谁删除）、批注（锚定的原文与内容）、文档属性里的作者与最后修改者、修订模式开没开，写 `output/docx-marks.md`。
  审改前用它读出人标过的地方；交付前对改好的新文件再跑一次，确认修订和批注清零、没留下别人或 AI 工具的名字。同目录有 `~$` 锁文件说明稿件正在 Word 里打开，改动另存新文件名。
- `cites`：逐条体检引文域，结果写 `.ccode/checks/cite-docx.jsonl`（三档），清单写 `output/endnote-audit.md`（「在 EndNote 里怎么改」）。
  - 拦下：域数据解不开、被截断、换行是 LF（提示别再在 Word 里保存，从备份恢复或在 EndNote 里删了重插）；句中点名的作者（Smith et al. / Smith and co-workers）
    在这句所有引文里都找不到——点名后先插一条佐证引文、点名那篇在句子后面的，算对上。
  - 待你判断：混用多个 EndNote 库（看 `db-id`；同一记录号在两个库里可能是两篇不同的文献）、同一库里的疑似重复记录、一条域里的篇数和显示的编号数不一致、
    编号不按首次出现（可能改过引用没点 Update，从第一处往后看）、参考文献表条数与正文引用篇数对不上、正文或图注里手写的 `Ref. N`。
  - 通过：域数据完好、编号顺序一致、点名作者对上——这些是字符串层面的事实；所引文献的内容是否支撑这句话，脚本不判断，交人核对。
- 体检报告和清单写在项目里，不改原稿，也不另存一份「修好引文」的 docx。
