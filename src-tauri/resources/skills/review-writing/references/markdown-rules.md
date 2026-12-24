# 稿件写法规则

稿子由 Quarto / Pandoc 渲成 PDF 和 Word。下面的写错了，渲出来会断引用、少字或显示成 `Table Table 1`。

- **标题**不手写序号：写 `## Introduction`，不写 `## 1. Introduction`（Quarto 会再编一次）。
- **引用**写 `[@键]`、`[@a; @b]`，不手写 `(Author, year)`。交稿前把键名对一遍 `references.bib`，拼错的改键，不删那句话。
- **材料名里的 `@`** 写成 `\@`，否则会被当成引用。
- **交叉引用**只写 `@fig-N`、`@tbl-N`、`@sec-名`，前面不加 Figure、Fig.、Table、Section。子图写 `@fig-2(a–c)`，不写 `@fig-2a`。提到别的章节，给那节标题加 `{#sec-名}`，不手写「Section 3.3」。
- **上下标**：`ΔG~H\*~`、`η~10~`、`mA cm^−2^`、`mV dec^−1^`。不写 `ΔG_H*`（下划线会原样显示，`*` 会被当成斜体吃掉）。约等于用 `≈`，不用 `~`。交稿前在 PDF 文字里搜一遍残留的 `_`。
- **表格**用 markdown 真表，单元格里的 `|` 要转义；列表前空一行。
- **图**写 `![图注](../figures/figN.png){#fig-N}`；图里的论断放图注，不放图内。
- 文末不手写文献表，YAML 写 `bibliography` 和 `csl: citation.csl`。
- 不留本机绝对路径。
