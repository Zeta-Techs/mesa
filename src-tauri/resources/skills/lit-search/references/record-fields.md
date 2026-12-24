# 题录字段口径

脚本 `lit_records.py` 已经实现下面的规则。只有要手填「待补」，或 Python 跑不起来（如实记进覆盖缺口）时才照这里手工做。

## 每条要有的字段

`authors`（数组，`姓, 名`，一人一条）、`year`、`venue`（期刊全称）、`volume`、`issue`、`pages`、`date`、`epubDate`、`articleType`、`issn`、`journalAbbreviation`、`abstract`、`keywords`、`language`、`doi`、`url`；已有全文的另有 `pdf`（项目根相对路径，Zotero 的写绝对路径）。`id` 稳定，不用改 id 的办法隐藏旧记录；空清单写 `[]`。

- 未知写「待补」，不留空、不猜、不拿卷号或页码去填空着的期。只按卷编排、Crossref 有正式记录却没有期的刊，期写「无期号」，不算缺口。
- 有 DOI 就以 Crossref 为准（`https://api.crossref.org/works/<DOI>`）；`venue` 必须是期刊全称（书章除外）。没有摘要再用 OpenAlex。
- **标题**用 Crossref 的 `title`，不用 OpenAlex 的 `display_name`。`<sub>` / `<sup>` 转成 Unicode 上下标；纯文本丢了下标的化学式（`Zr1-TMB2`）按出版商页面写回（`Zr₁₋ₓTMₓB₂`），不删字母。
- **作者**用 Crossref 的 `family` / `given`；来源名单被截成前三人或有重复时，换成完整名单。
- **期刊缩写**用 ISO 4，每个缩写词后加句点（`Adv. Mater.`）。查 JabRef 缩写表（`https://abbrv.jabref.org/journals/`）、期刊官网或 CASSI。不用 NLM 的 ISSN 结果，也不用 Crossref 的 `short-container-title`（常常就是全称）。一词刊名（*Nature*、*Small*）不缩。对不上就写「待补」，不自己编。

## 待获取清单 to-fetch.md

只列已纳入、没拿到全文的，编号列表 `N. 标题 — DOI`，从 1 连续，和 `to-fetch.ris` 同序；补齐的在编号后加 `✓`，用户跳过的带 `[仅摘要]` 前缀。编号不重排，新篇接在后面。没有待获取就注明为空。

## 两份 RIS

同一批篇目、标签不同；CRLF 换行，`ER  - ` 带尾随空格，以 `check` 为准，不用 `git diff --check` 拦。没有的标签不写；不写筛选日期、来源、出版商。

- `to-fetch.ris` 给 Zotero：`AU` 一人一条，全称写 `T2`，缩写与全称不同才写 `J2`，再写 `PY VL IS SP EP SN DO KW AB UR`。不写 `JO JF JA N1 N2 M1`（Zotero 会放错格子）。
- `endnote-import.ris` 给 EndNote 2025（RefMan RIS）：全称 `T2`，缩写 `J2`，页 `SP`、`EP`，起始页另写 `M2`，文章类型 `M3`（没有就写 `Journal Article`），再写 `PY DA ET VL IS SN DO KW AB LA UR`。不写 `JO JF JA M1 N1`。

人把待确认改成纳入时，Mesa 把那条原样追加进两份 RIS，所以待确认的题录也要一次查全。

## 按影响因子或分区筛

人提了门槛才做。先跑 `lit_records.py impact`，它按 Mesa 的期刊指标表写 `impactFactor` / `casQuartile` / `casTop`，和界面上是同一份。**只认这一列，不凭记忆、不从网页抄**；`screening.md` 的门槛写明「影响因子按 Mesa 期刊指标表」。

- 「表中无此刊」不算达标，也不排除：标待确认，理由写「表中无此刊，影响因子待人核」。
- 命令报 `没有 MESA_JOURNAL_TOOL` 或「期刊指标表还没就绪」：不按影响因子筛，写一条人工请求说明原因。
- 新补进的篇写进 json 后再跑一次。
