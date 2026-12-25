"""按节取材料（section-pack）。由 lit_records.py 调用。

一百多篇的综述，写每一节前把全部笔记读一遍，上下文先被撑满，写到后面反而记不住前面的条件（2026-12-25 百篇压测：
笔记、速读表、抽取表合计约 0.6 MB）。大纲已经写明每节用哪几篇，这里照着把那几篇的笔记路径、抽取行、摘要和证据表行取出来；
不带 --section 时给全篇一览，并点名「读过全文、没有一节用到」的篇——按节读就不会再碰到它们，得有人看一眼。
"""
from __future__ import annotations

import re
from pathlib import Path

ABSTRACT_CHARS = 1500


def headings(L, lines):
    """[(级, 标题, 编号, 起行, 止行)]，止行不含；代码块里的 # 不算标题。"""
    found, fence = [], False
    for i, raw in enumerate(lines):
        if re.match(r"^\s*(```|~~~)", raw):
            fence = not fence
        hit = None if fence else L._OUTLINE_HEADING_RE.match(raw)
        if hit:
            title = hit.group(2).strip()
            found.append((len(hit.group(1)), title, L._outline_lead_number(title), i))
    out = []
    for n, (level, title, number, start) in enumerate(found):
        end = next((s for lv, _, _, s in found[n + 1:] if lv <= level), len(lines))
        out.append((level, title, number, start, end))
    return out


def cited(L, lines):
    keys = []
    for raw in lines:
        for k in L._outline_cited_keys_line(raw):
            if k.casefold() not in {x.casefold() for x in keys}:
                keys.append(k)
    return keys


def planner(L, lines):
    """哪些节算正文节：挂了「拟引用」的。大纲是别的技能写的、一行都没有时，有引用键的都算。"""
    if any("拟引用" in raw for raw in lines):
        return lambda part: any("拟引用" in raw for raw in part)
    return lambda part: bool(cited(L, part))


def library(L, a):
    """键（小写）→ {key, tier, note, kind, abstract, title}"""
    records = L.read_records(Path(a.json)) if Path(a.json).is_file() else []
    index = L._load_index_rows(Path(a.index))
    keys = L._resolve_bib_key_map(records, index, Path(a.bib) if Path(a.bib).is_file() else None)
    rows = {L.as_text(r.get("id")): r for r in index}
    out = {}
    for rec in records:
        rid = L.as_text(rec.get("id"))
        row = rows.get(rid, {})
        read = L.as_text(row.get("reviewStatus")).casefold() in ("reviewed", "done", "completed") or \
            (not row.get("reviewStatus") and bool(row.get("notePath")))
        full = L.as_text(row.get("fulltextStatus")).casefold() == "fulltext"
        if L.decision_of(rec) == "excluded":
            tier = "已排除，不引"
        elif read:
            tier = "全文精读" if full else "仅摘要"
        else:
            tier = "只速读" if row.get("skimmed") is True else "没读"
        out[keys[rid].casefold()] = {
            "key": keys[rid], "tier": tier, "note": L.as_text(row.get("notePath")),
            "kind": "综述" if L.as_text(rec.get("kind")).casefold() == "review" else "研究",
            "title": L.as_text(rec.get("title")), "abstract": rec.get("abstract") if L.meaningful(rec.get("abstract")) else "",
        }
    return out


def table_rows(L, path):
    """表格按键分组：键（小写）→ [「列名：值；…」]。「—」和空格不写。"""
    if not path.is_file():
        return {}
    parsed = L._parse_md_table(path.read_text(encoding="utf-8-sig"))
    if not parsed:
        return {}
    headers, rows = parsed[4], parsed[5]
    col = L._key_col_index(headers)
    out = {}
    for _, cells in rows:
        key = L._row_bib_key(cells, col).casefold()
        text = "；".join(f"{h}：{c}" for i, (h, c) in enumerate(zip(headers, cells)) if i != col and c.strip() not in ("", "—", "-"))
        out.setdefault(key, []).append(text)
    return out


def overview(L, a, lines, heads, lib):
    planned = planner(L, lines)
    size = lambda note: Path(note).stat().st_size if note and Path(note).is_file() else 0
    used = set()
    print("| 节 | 引用 | 全文精读 | 只有摘要 / 速读 | 笔记 |\n|---|---:|---:|---:|---:|")
    for level, title, _, start, end in heads:
        if level == 1 and len(heads) > 1:
            continue
        if not planned(lines[start:end]):
            continue
        # 有小节的章只算它自己那几行，免得一篇算两遍
        own = next((s for _, _, _, s, _ in heads if start < s < end and planned(lines[s:end])), end)
        keys = cited(L, lines[start:own])
        used.update(k.casefold() for k in cited(L, lines[start:end]))
        if not planned(lines[start:own]):
            continue
        items = [lib.get(k.casefold(), {}) for k in keys]
        full = [x for x in items if x.get("tier") == "全文精读"]
        print(f"| {title} | {len(keys)} | {len(full)} | {len(keys) - len(full)} | {sum(size(x['note']) for x in full) // 1024} KB |")
    idle = [x for k, x in lib.items() if k not in used and x["tier"] == "全文精读"]
    if idle:
        print(f"\n读过全文、没有一节用到（{len(idle)} 篇）。能补哪一节的论证就写进大纲那一节的「拟引用」，确实用不上就不引：")
        for x in idle:
            print(f"- @{x['key']}（{x['kind']}）{x['title'][:90]} → {x['note']}")
    return 0


def pack(L, a, lines, heads, lib, wanted):
    planned = planner(L, lines)
    skim = table_rows(L, Path(a.skim))
    data = table_rows(L, Path(a.extraction))
    evidence = L._outline_section_table_rows("\n".join(lines), "证据综合表")
    notes, due = [], []
    for want in wanted:
        name = want.strip().lstrip("§").rstrip(".")
        hits = [h for h in heads if h[2] == name] or [h for h in heads if name and name in h[1] and planned(lines[h[3]:h[4]])]
        if not hits:
            raise ValueError(f"大纲里没有「{want}」这一节；不带 --section 看有哪些节")
        _, title, _, start, end = hits[0]
        keys = cited(L, lines[start:end])
        print(f"# {title}（{a.outline} 第 {start + 1}–{end} 行）\n")
        print("\n".join(lines[start + 1:end]).strip())
        print(f"\n## 这一节的文献（{len(keys)} 篇）\n")
        for k in keys:
            x = lib.get(k.casefold())
            if x is None:
                print(f"- @{k}：清单里没有这个键")
                continue
            print(f"- @{x['key']}｜{x['kind']}｜{x['tier']}" + (f"｜{x['note']}" if x["note"] else "") + f"｜{x['title'][:110]}")
            if x["tier"] == "全文精读":
                if x["note"] and x["note"] not in notes:
                    notes.append(x["note"])
            else:
                for text in skim.get(k.casefold(), []):
                    print(f"  - 速读：{text}")
                if x["abstract"]:
                    print(f"  - 摘要：{x['abstract'][:ABSTRACT_CHARS]}")
            for text in data.get(k.casefold(), []):
                print(f"  - 抽取：{text}")
        due += [f"{title}｜{v}" for v in visuals(lines[start + 1:end])]
        low = {k.casefold() for k in keys}
        rows = [r for r in evidence if r and any(k.casefold() in low for k in L._outline_cited_keys_line(r[0]))]
        if rows:
            print("\n## 证据综合表里的行\n")
            print("\n".join("- " + "｜".join(r) for r in rows))
        print()
    if notes:
        print("动笔前读这些笔记：" + " ".join(notes))
    if due:
        print("\n大纲给这里定了图表，和正文一起写进稿子（做不成的在回复里说明原因）：")
        print("\n".join(f"- {v}" for v in due))
    return 0


def visuals(lines):
    """大纲给这一节定的图和表（「- 用图：」「- 表：」），写「无」的不算。"""
    out = []
    for raw in lines:
        hit = re.match(r"^\s*[-*]\s*\**(用图|图|表|用表)\**\s*[：:]\s*(.+)$", raw)
        if hit and not re.match(r"(无|不用|—|-)([。；，、\s（(]|$)", hit.group(2)):
            out.append(f"{hit.group(1)}：{hit.group(2).strip()[:160]}")
    return out


def add_arguments(sub) -> None:
    sp = sub.add_parser("section-pack", help="初稿步：取大纲某一节的材料（要点、笔记路径、抽取行、摘要、证据表行）；不带 --section 看全篇一览与没用到的篇")
    sp.add_argument("--section", nargs="+", default=[], help="节号（如 3 或 3.2），或标题里的几个字")
    sp.add_argument("--outline", default="outline.md")
    sp.add_argument("--json", default="papers/included.json")
    sp.add_argument("--index", default="notes/index.json")
    sp.add_argument("--bib", default="references.bib")
    sp.add_argument("--skim", default="notes/skim.md")
    sp.add_argument("--extraction", default="notes/extraction.md")


def run(L, a) -> int:
    path = Path(a.outline)
    if not path.is_file():
        raise ValueError(f"找不到大纲文件：{path}")
    lines = path.read_text(encoding="utf-8-sig", errors="replace").splitlines()
    heads = headings(L, lines)
    lib = library(L, a)
    return pack(L, a, lines, heads, lib, a.section) if a.section else overview(L, a, lines, heads, lib)
