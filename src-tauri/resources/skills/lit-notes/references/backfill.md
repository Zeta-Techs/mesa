# 补读、批量和只有补充材料

## 补读写到什么粒度

- **写单篇八段笔记的**：综述、已经有单篇笔记的、大纲或用户点名的核心研究论文。写完在索引改 `reviewStatus: reviewed`、填 `notePath`、去掉 `skimmed`、按补料单的节号填 `forSections`（如 `["3.3"]`）；有定量指标的同步补进 `notes/extraction.md`。
- **只更新表格的**：没被点名的研究论文补到全文后，更新 `notes/skim.md`（「全文」改「有」，补关键发现和代表图）、`notes/extraction.md`（定量指标和页码）和索引的 `fulltextStatus`，保持 `skimmed: true`、`notePath` 为空。
- 点名的篇读了全文，发现速读表、抽取表或交棒文件里原来的数值、单位、事实有错，**当场改对那一行**；没点名的行不动。

## 一次超过 5 篇

分批读，每批 4–5 篇，读完就落盘再读下一批，不攒着。交给子 agent 读的，每篇只要回 400 字以内的卡片（关键数值、测试条件、代表图号、页码），不要把全文传回来。

## 只有补充材料（SI_ONLY）

`pdfs` 或 `extract-text` 报 `supportingOnly` / `SI_ONLY`，说明正文还缺：

- `fulltextStatus` 不改成 `fulltext`；索引写 `"supportingInfoOnly": true` 和 `"supportingInfoFile": "<脚本给的路径>"`，免得下次又派来补读。
- 确实要用 SI 里的实测值，在出处写「见 SI（正文仍缺）」，并在报告里请人补正文。
