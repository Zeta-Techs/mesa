# 引文条目口径

引文库由脚本从 `included.json` 写。只有清单里没有、精读中才发现的篇要手写；有 DOI 先向 Crossref 取正式发表版，不用预印本顶替。

- 键：第一作者姓 + 年份，重名加 a、b。
- `author` 写全名，`姓, 名`，用 `and` 分隔；被截短或有重复的名单换成 Crossref 完整名单。
- `year`、`title`、`journal`、`doi`；`volume`、`number`（期）、`pages`（`起始--结束`，只有文章号就写文章号）。
- `date` 出版日期；`epubdate`（与出版日期不同才写）；`journalabbreviation`（ISO 4，每个缩写词后加句点，一词刊名不缩，与全称不同才写）；`issn`、`abstract`、`keywords`（分号分隔）。
- 缺的写「待补」，写了但没和 Crossref 对过的写「待核」，不编，不拿卷号或页码填期。清单里期是「无期号」的，不写 `number`，也不当缺口报。
- 标题里从 Zotero 带来的 `<sub>` / `<sup>` 是原始格式，留着或统一转成 Unicode 上下标都行，同库一致即可。

## 用 PDF 改正题录

读首页和摘要页（只有补充材料的跳过）。标题、化学式上下标、摘要与引文库不一致，或摘要是「待补」，以 PDF 为准改 `title` 和 `abstract`。抽不出字、对不上 DOI、首页标题和 DOI 不是同一篇的，保持原样，在笔记里记「题录未按 PDF 改」。不改作者键，不改人改过的作者和标题。不重写 RIS，导入文件由 Mesa 按引文库生成。
