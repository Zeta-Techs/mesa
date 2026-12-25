"""检索候选池：取候选（search）与分批判定（screen）。由 lit_records.py 调用。

大综述要从几百条候选里筛，还会隔几个月再补。原先 Agent 每次自己写取数脚本：接口中途 503 就全部重来，
判过的只留在 screening.md 的长表里，下次检索又从头判一遍（2026-12-25 百篇压测）。这里把候选和判定落在
papers/candidates.json：

- search 每取一页就存盘，断了跑同一条命令接着取；--update 只取上次检索以后的；--refs-of / --cited-by 做引文扩展。
  OpenAlex 高峰时只暂停检索、不停按编号查：--start 找几篇综述起步，再用引文扩展铺开。
- screen 每次给一批没判过的，判完一批写一批；纳入和待确认自动进 papers/included.json，排除的留题名和理由、不留摘要。
- 去重同时对候选池和 included.json：判过的、人排除过的都不再出现。
- AI 会同时开几条命令（边等主检索边判）。所以联网时不占文件，写盘前加锁、重读再改；拿着旧内容整份写回会盖掉别的命令刚写的
  （2026-12-25 百篇走查：等主检索的那条把 180 条起点文献盖没了）。
"""
from __future__ import annotations

import contextlib
import datetime
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

POOL = "papers/candidates.json"
API = "https://api.openalex.org/works?"
SELECT = "id,doi,title,publication_year,publication_date,type,language,cited_by_count,primary_location,authorships,abstract_inverted_index,is_retracted"
PER_PAGE = 200
# 登记进库有延迟：更新检索往前多看这么多天，重复的由去重挡掉
OVERLAP_DAYS = 90
# 种子的被引最多翻这么多页（每页 200 篇）
MAX_CITING_PAGES = 25
# 人在清单里逐篇点，超过这个数就点不过来
MAX_PENDING = 45
# 纳入比计划多出这么多倍就要收：后面每篇都要精读
OVER_PLAN = 1.2
SPARE = "相关但不优先"
# 一次最多打印这么多字符：各家 CLI 会把更长的输出从中间截掉，AI 以为看全了（走查里 217 篇的清单被截，它就自己另编序号）
MAX_PRINT = 26000
# 候选看到计划数的这么多倍，命中没取完也够了
ENOUGH = 4


class Paused(Exception):
    """接口暂时不让取；已取到的都存好了。"""


def today() -> str:
    return datetime.date.today().isoformat()


def title_key(text) -> str:
    return re.sub(r"\W+", "", str(text or "").casefold())


# ---------- 池子读写 ----------

def task_plan(path: Path) -> int:
    """任务书的条目里人定的规模（「纳入规模：80–100 篇」「规模：约 60 篇」「目标篇数：80」）；区间取上限，认不准返回 0。"""
    task = path.resolve().parent.parent / "TASK.md"
    if not task.is_file():
        return 0
    for line in task.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        m = re.match(r"\s*[-*]\s.*?(规模|篇数)([^\d]{0,12})(\d+)(?:\s*篇?\s*[-–—~～至到]\s*(\d+))?\s*(篇?)", line)
        # 「综述 10 篇，研究 90 篇」「这次不超过 20 篇」都不是总数
        if m and (m.group(5) or m.group(1) == "篇数") and not re.search(r"综述|研究|这次|每", m.group(2)):
            return int(m.group(4) or m.group(3))
    return 0


def settled(L, path: Path, records: list) -> set:
    """不归 AI 收口的：人在清单里点过的，和已经读过的（补料后总数自然超过原计划，不能回头砍有笔记的）。"""
    index, read = path.resolve().parent.parent / "notes" / "index.json", set()
    if index.is_file():
        try:
            for row in json.loads(index.read_text(encoding="utf-8-sig")):
                if row.get("reviewStatus") in ("reviewed", "skimmed"):
                    read |= {row.get("id"), row.get("bibKey")} - {None, ""}
        except (ValueError, AttributeError, TypeError):
            pass  # 索引坏了由精读步的 validate 报
    return {k for r in records if r.get("manualDecision") or {r.get("id"), r.get("bibKey")} & read
            for k in (L.record_doi(r).lower(), title_key(r.get("title"))) if k}


def trimmable(pool, fixed: set) -> list:
    return [r for r in pool["items"] if r.get("decision") == "included" and not {r["doi"], title_key(r["title"])} & fixed]


def load(path: Path) -> dict:
    data = {"searches": [], "items": []}
    if path.is_file():
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict) or not isinstance(data.get("items"), list):
            raise ValueError(f"{path} 不是候选池文件")
        data.setdefault("searches", [])
    # 规模是人定的：任务书写了就以它为准，除非人后来同意改过
    fixed = 0 if data.get("planBy") else task_plan(path)
    if fixed:
        data["plan"] = fixed
    return data


def save(L, path: Path, pool: dict) -> None:
    """一条一行：几百条也好看差异。"""
    dump = lambda v: json.dumps(v, ensure_ascii=False)
    rows = ",\n".join(dump(r) for r in pool["items"])
    searches = ",\n".join(dump(s) for s in pool["searches"])
    plan = "".join(f'"{k}": {dump(pool[k])},\n' for k in ("plan", "planBy") if pool.get(k))
    L.atomic_write(path, "{" + plan + '"searches": [\n' + searches + '\n],\n"items": [\n' + rows + "\n]}\n")


def release(lock: Path) -> None:
    for _ in range(100):
        try:
            return lock.unlink(missing_ok=True)
        except PermissionError:  # 被杀毒 / 索引占着，等一下
            time.sleep(0.05)


@contextlib.contextmanager
def locked(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    lock = path.with_name(f".{path.name}.lock")
    until, broken = time.monotonic() + 20, False
    while True:
        try:
            os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            break
        except (FileExistsError, PermissionError):
            if time.monotonic() > until:
                if broken:
                    raise
                # 占锁只为读写一次文件，用不了几十毫秒：这么久没放，是占着它的命令中途被杀了
                lock.unlink(missing_ok=True)
                until, broken = time.monotonic() + 20, True
            time.sleep(0.05)
    try:
        yield
    finally:
        release(lock)


class Store:
    """盘上的候选池：每次改都在锁里重读。"""

    def __init__(self, L, a):
        self.L, self.path, self.json = L, Path(a.pool), Path(a.json)

    def read(self) -> dict:
        with locked(self.path):
            return load(self.path)

    @contextlib.contextmanager
    def edit(self):
        with locked(self.path):
            pool = load(self.path)
            yield pool
            save(self.L, self.path, pool)

    def records(self) -> list:
        return self.L.read_records(self.json) if self.json.is_file() else []

    def begin(self, kind, query, filt, **extra) -> dict:
        """登记一次检索；当天跑过的、或没取完的同一条接着用。"""
        with self.edit() as pool:
            same = next((s for s in pool["searches"] if s["filter"] == filt and s["date"] == today()), None) or \
                next((s for s in pool["searches"] if s["filter"] == filt and not s.get("done") and s["kind"] == kind), None)
            if same is None:
                same = {"id": next_id(pool), "date": today(), "db": "OpenAlex", "kind": kind, "query": query, "filter": filt,
                        "hits": 0, "fetched": 0, "new": 0, **extra}
                pool["searches"].append(same)
            return dict(same)

    def take(self, entry: dict, works: list, **fields) -> None:
        """把取到的一批并进盘上最新的池子，entry 更新成盘上的样子。同一条检索有两条命令在跑时，后到的同一页不重复记。"""
        with self.edit() as pool:
            now = next(s for s in pool["searches"] if s["id"] == entry["id"])
            if now["fetched"] == entry["fetched"]:
                now["new"] += add(self.L, pool, known_keys(self.L, pool, self.records()), works, now["id"])
                now.update(fields)
            entry.clear()
            entry.update(now)


def known_keys(L, pool: dict, records: list) -> dict:
    """DOI、题名 → 池里的条目（已在 included.json、池里没有的记 None）"""
    keys = {}
    for rec in records:
        doi = L.record_doi(rec)
        for k in (doi and "doi:" + doi.lower(), title_key(rec.get("title"))):
            if k:
                keys[k] = None
    for row in pool["items"]:
        for k in (row.get("doi") and "doi:" + row["doi"].lower(), title_key(row.get("title"))):
            if k:
                keys[k] = row
    return keys


def to_row(L, work: dict) -> dict | None:
    title = L.B.clean(work.get("title") or "")
    if not title:
        return None
    slots = {pos: word for word, at in (work.get("abstract_inverted_index") or {}).items() for pos in at}
    source = (work.get("primary_location") or {}).get("source") or {}
    names = [(a.get("author") or {}).get("display_name") or a.get("raw_author_name") or "" for a in work.get("authorships") or []]
    row = {
        "title": title,
        "doi": L.bare_doi(work.get("doi") or "").lower(),
        "openalex": (work.get("id") or "").rsplit("/", 1)[-1],
        "year": work.get("publication_year"),
        "venue": source.get("display_name") or "",
        "author": (names[0] + (" 等" if len(names) > 1 else "")) if names else "",
        "type": work.get("type") or "",
        "cited": work.get("cited_by_count") or 0,
        "abstract": L.tidy_abstract(" ".join(slots[i] for i in sorted(slots))) if slots else "",
    }
    if work.get("is_retracted"):
        row["retracted"] = True
    if L.is_preprint_location(work.get("primary_location") or {}):
        row["preprint"] = True
    return row


def add(L, pool: dict, keys: dict, works: list, sid: str) -> int:
    fresh = 0
    for work in works:
        row = to_row(L, work)
        if row is None:
            continue
        ks = [k for k in (row["doi"] and "doi:" + row["doi"], title_key(row["title"])) if k]
        hit = next((k for k in ks if k in keys), None)
        if hit is not None:
            old = keys[hit]
            if old is not None and sid not in old["from"]:
                old["from"].append(sid)
            continue
        row = {"n": len(pool["items"]) + 1, "from": [sid], **row}
        pool["items"].append(row)
        for k in ks:
            keys[k] = row
        fresh += 1
    return fresh


# ---------- 取 ----------

def fetch(params: dict, max_wait: float = 100.0) -> dict:
    """OpenAlex 一页。匿名检索常在高峰被暂停（503 / 429 带 Retry-After）：照它说的等，还不行就停，不硬撞。"""
    key = os.environ.get("OPENALEX_API_KEY", "").strip()
    url = API + urllib.parse.urlencode({**params, **({"api_key": key} if key else {})})
    waited = 0.0
    for i in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "MesaLitRecords/1.0", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=40) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            body = err.read()[:400].decode("utf-8", "replace")
            if err.code not in (429, 500, 502, 503, 504):
                raise ValueError(f"OpenAlex 不认这条检索式（HTTP {err.code}）：{body[:200]}") from None
            after = err.headers.get("Retry-After") or ""
            pause = float(after) if after.isdigit() else 3.0 * (i + 1)
            reason = f"HTTP {err.code}"
            if pause > 1800:  # 高峰限流只让等几十秒；要等几小时的是当天免费额度用完了
                raise Paused("今天的免费额度用完了：明天再跑，或请用户到 openalex.org 申请免费密钥、设成环境变量 OPENALEX_API_KEY") from None
        except (OSError, ValueError) as err:
            if isinstance(err, ValueError) and "OpenAlex" in str(err):
                raise
            pause, reason = 3.0 * (i + 1), type(err).__name__
        if i == 3 or waited + pause > max_wait:
            raise Paused(f"OpenAlex 暂时取不到（{reason}，高峰时会暂停匿名检索）：先判已取到的，过几分钟跑同一条命令接着取，不会重来。"
                         "一直取不到就请用户申请免费密钥、设成环境变量 OPENALEX_API_KEY")
        waited += pause
        time.sleep(pause)
    raise Paused("OpenAlex 暂时取不到")


def next_id(pool: dict) -> str:
    return f"S{len(pool['searches']) + 1}"


def query_filter(a) -> str:
    field = "default.search" if a.fulltext else "title_and_abstract.search"
    # 逗号在 filter 里是分隔符
    parts = [f"{field}:{a.query.replace(',', ' ')}"]
    if a.from_date:
        parts.append(f"from_publication_date:{a.from_date}")
    if a.to_date:
        parts.append(f"to_publication_date:{a.to_date}")
    if a.lang:
        parts.append(f"language:{a.lang}")
    parts.append("type:" + a.types.replace(",", "|"))
    return ",".join(parts)


def pull_query(store, entry, limit) -> None:
    """按相关度一页页取进池子，每页存一次盘。"""
    if entry.get("max", 0) < limit:
        store.take(entry, [], max=limit)
    while entry["fetched"] < limit and not entry.get("done"):
        at = entry["fetched"]
        data = fetch({"filter": entry["filter"], "per-page": PER_PAGE, "page": at // PER_PAGE + 1, "select": SELECT, "sort": "relevance_score:desc"})
        works = data.get("results") or []
        hits, got = (data.get("meta") or {}).get("count", 0), at + len(works)
        store.take(entry, works, hits=hits, fetched=got, done=len(works) < PER_PAGE or got >= hits)


def seeds(L, args, pool) -> list:
    """种子：候选池序号、DOI 或 OpenAlex 号 → OpenAlex 号"""
    out, dois = [], []
    by_n = {str(r["n"]): r for r in pool["items"]}
    for raw in re.split(r"[,，\s]+", " ".join(args)):
        if not raw:
            continue
        row = by_n.get(raw.lstrip("#"))
        if re.fullmatch(r"W\d+", raw):
            out.append(raw)
        elif row and row.get("openalex"):
            out.append(row["openalex"])
        elif L.bare_doi(raw):
            dois.append(L.bare_doi(raw).lower())
        else:
            raise ValueError(f"认不出种子「{raw}」：写候选池序号、DOI 或 OpenAlex 号")
    for i in range(0, len(dois), 50):
        data = fetch({"filter": "doi:" + "|".join(dois[i:i + 50]), "per-page": 50, "select": "id"})
        out += [w["id"].rsplit("/", 1)[-1] for w in data.get("results") or []]
    if not out:
        raise ValueError("种子在 OpenAlex 里一篇都没查到")
    return out


def pull_shared(store, entry, count, min_shared, extra, limit) -> None:
    """按「和几篇种子有引用关系」从多到少取题录；池里已有的不取。"""
    have = {r.get("openalex") for r in store.read()["items"]}
    want = [w for w, c in sorted(count.items(), key=lambda x: -x[1]) if c >= min_shared and w not in have]
    store.take(entry, [], hits=entry["fetched"] + len(want))
    for i in range(0, min(len(want), limit), 50):
        ids = want[i:min(i + 50, limit)]
        data = fetch({"filter": "openalex:" + "|".join(ids) + extra, "per-page": 50, "select": SELECT})
        works = sorted(data.get("results") or [], key=lambda w: ids.index(w["id"].rsplit("/", 1)[-1]))
        store.take(entry, works, fetched=entry["fetched"] + len(ids))
    store.take(entry, [], done=len(want) <= limit)


def count_refs(ids) -> dict:
    """种子的参考文献 → 被几篇种子引用"""
    count = {}
    for i in range(0, len(ids), 50):
        data = fetch({"filter": "openalex:" + "|".join(ids[i:i + 50]), "per-page": 50, "select": "id,referenced_works"})
        for work in data.get("results") or []:
            for ref in {r.rsplit("/", 1)[-1] for r in work.get("referenced_works") or []}:
                count[ref] = count.get(ref, 0) + 1
    return count


def count_citing(ids, extra) -> dict:
    """引用了种子的文献 → 引了几篇种子。没有检索词，接口不让按相关度排，所以自己数。"""
    count = {}
    for page in range(1, MAX_CITING_PAGES + 1):
        data = fetch({"filter": "cites:" + "|".join(ids[:50]) + extra, "per-page": PER_PAGE, "page": page,
                      "select": "id,referenced_works", "sort": "publication_date:desc"})
        works = data.get("results") or []
        for work in works:
            refs = {r.rsplit("/", 1)[-1] for r in work.get("referenced_works") or []}
            count[work["id"].rsplit("/", 1)[-1]] = max(1, len(refs & set(ids)))
        if len(works) < PER_PAGE:
            break
    return count


def start_words(query: str) -> str:
    """布尔检索式 → Crossref 用的主题词：每个概念块取前两个说法（太长就只取第一个），末尾带 review 好找综述。"""
    blocks = [re.split(r"\bOR\b", b) for b in re.split(r"\bAND\b", re.split(r"\bNOT\b", query)[0])]
    for take in (2, 1):
        words = []
        for w in re.sub(r'[()"*?~]', " ", " ".join(" ".join(b[:take]) for b in blocks)).split():
            if w.casefold() not in {x.casefold() for x in words}:
                words.append(w)
        if len(words) <= 12:
            break
    return " ".join(words[:16] + ["review"])


def pull_start(L, store, entry, words, from_date, extra) -> None:
    """主检索被暂停时的起点：Crossref 按题名找出 DOI，题录仍从 OpenAlex 取（按编号查不在暂停范围内）。"""
    params = {"query.bibliographic": words, "rows": 100, "select": "DOI",
              "filter": "type:journal-article" + (f",from-pub-date:{from_date}" if from_date else "")}
    try:
        data = L.http_json("https://api.crossref.org/works?" + urllib.parse.urlencode(params), timeout=60, attempts=2)
    except (OSError, ValueError) as err:
        raise Paused(f"Crossref 也取不到（{type(err).__name__}）：过几分钟再试") from None
    dois = [L.bare_doi(x.get("DOI") or "").lower() for x in (data.get("message") or {}).get("items") or []]
    dois = [d for d in dois if d and not re.search(r"[,|]", d)]
    place = {d: i for i, d in enumerate(dois)}
    store.take(entry, [], hits=len(dois), fetched=0)
    for i in range(0, len(dois), 50):
        data = fetch({"filter": "doi:" + "|".join(dois[i:i + 50]) + extra, "per-page": 50, "select": SELECT})
        works = sorted(data.get("results") or [], key=lambda w: place.get(L.bare_doi(w.get("doi") or "").lower(), 999))
        store.take(entry, works, fetched=entry["fetched"] + len(works))
    store.take(entry, [], done=True)


def set_plan(store, plan, agreed) -> None:
    now = store.read().get("plan") or 0
    if not plan or plan == now:
        return
    if plan > now > 0 and not agreed.strip():
        raise ValueError(f"计划 {now} 篇是人定的，不能为了过检查改大：按分支挑到 {now} 篇上下（screen --judge 的 keep）。人明确说了要多收，才加 --agreed \"人的原话\"")
    with store.edit() as pool:
        pool["plan"] = plan
        if agreed.strip():
            pool["planBy"] = agreed.strip()


def enough(pool) -> bool:
    """命中很多时不必取完：候选够计划的 4 倍，或纳入已够计划数。"""
    plan = pool.get("plan") or 0
    return bool(plan) and (len(pool["items"]) >= ENOUGH * plan or tally(pool).get("included", 0) >= plan)


def over_plan(pool, count: int) -> str:
    plan = pool.get("plan") or 0
    if not plan or count <= plan * OVER_PLAN:
        return ""
    return (f"纳入 {count} 篇，人定的规模是 {plan} 篇：挑到这个数上下是这一步的活，不是替人做主，也不留给人挑。screen --list included 通看一遍，按核心问题的分支挑出最该读的，"
            '写成 {"keep": {"分支名": "1,5,9-12", "综述": "2,3"}} 用 screen --judge 写回，没挑中的自动记成「' + SPARE + "」、随时能找回。"
            "按题名和理由逐篇比，不写脚本按关键词打分；没有摘要不是让位的理由；综述按任务书的篇数")


def search(L, a) -> int:
    if not (a.query or a.update or a.start or a.refs_of or a.cited_by):
        return log(L, a)
    store, runs = Store(L, a), []
    set_plan(store, a.plan, a.agreed)

    def start(*args, **extra):
        runs.append(store.begin(*args, **extra))
        return runs[-1]

    try:
        if a.query:
            entry = start("query", a.query, query_filter(a))
            pull_query(store, entry, a.max)
        if a.update:
            mains = {}
            for s in store.read()["searches"]:
                if s["kind"] == "query":
                    mains[s["query"]] = s
            if not mains:
                raise ValueError("候选池里没有以前的检索式，先用 --query 检索一次")
            for old in list(mains.values()):
                since = (datetime.date.fromisoformat(a.since or old["date"]) - datetime.timedelta(days=0 if a.since else OVERLAP_DAYS)).isoformat()
                base = ",".join(p for p in old["filter"].split(",") if not re.match(r"(from|to)_publication_date:", p))
                entry = start("query", old["query"], f"{base},from_publication_date:{since}", since=since)
                pull_query(store, entry, a.max)
        if a.start:
            entry = start("start", f"起点：{a.start}", f"start:{a.start}:{a.from_date}", db="Crossref 题名")
            if not entry.get("done"):
                pull_start(L, store, entry, a.start, a.from_date, (f",language:{a.lang}" if a.lang else "") + ",type:" + a.types.replace(",", "|"))
        for kind, given in (("refs", a.refs_of), ("cited", a.cited_by)):
            if not given:
                continue
            ids = seeds(L, given, store.read())
            lang = (f",language:{a.lang}" if a.lang else "") + (f",from_publication_date:{a.from_date}" if a.from_date else "")
            label = " ".join(ids)
            shared = min(a.min_shared, len(ids))
            if kind == "cited":
                lang += ",type:" + a.types.replace(",", "|")
            entry = start(kind, f"{'共同引用' if kind == 'refs' else '引用了种子'}（≥{shared} 篇）：{label}", f"{kind}:{label}:{shared}{lang}")
            if not entry.get("done"):
                count = count_refs(ids) if kind == "refs" else count_citing(ids, lang)
                pull_shared(store, entry, count, shared, lang, a.max)
    except Paused as err:
        print(f"! {err}")
        if a.query and not store.read()["items"]:
            words = start_words(a.query)
            try:
                entry = start("start", f"起点：{words}", f"start:{words}:{a.from_date}", db="Crossref 题名")
                if not entry.get("done"):
                    pull_start(L, store, entry, words, a.from_date, (f",language:{a.lang}" if a.lang else "") + ",type:" + a.types.replace(",", "|"))
                print("! 主检索被暂停，先从 Crossref 按题名取了起点。接着：screen 分批判 → 选几篇综述跑 --refs-of / --cited-by 铺开（不受暂停影响）→ 隔几分钟重跑主检索补上")
            except Paused as again:
                print(f"! {again}")
        pool = store.read()
        report(pool, runs)
        if not pool["items"]:
            print("! 候选池还是空的：别出空清单。隔几分钟再跑同一条命令；一直不行就写 .ccode/help-wanted.md 停下来问人")
        return 2
    report(store.read(), runs)
    return 0


def undecided(pool: dict) -> list:
    """没判的，和没经 screen --next 看过就有了判定的（直接改文件写进去的不算数）。"""
    return [r for r in pool["items"] if not r.get("decision") or not r.get("seen")]


def one_page(blocks) -> int:
    """逐条打印到长度上限为止，返回打了几条。"""
    used = count = 0
    for text in blocks:
        if count and used + len(text) > MAX_PRINT:
            break
        print(text)
        used, count = used + len(text) + 1, count + 1
    return count


def report(pool, runs) -> None:
    for s in runs:
        if not s["fetched"] and not s.get("done"):
            print(f"{s['id']}｜{s['query'][:80]}：没取成（接口暂停），不是没有命中。隔几分钟跑同一条命令")
            continue
        left = "" if s.get("done") else f"，还有 {s['hits'] - s['fetched']} 条没取（" + (
            "候选已够，不必取完" if enough(pool) else "跑同一条命令接着取" if s["fetched"] < s.get("max", 0) else "加大 --max 接着取") + "）"
        print(f"{s['id']}｜{s['query'][:80]}：命中 {s['hits']}，取了 {s['fetched']}，新增 {s['new']}{left}")
    print(f"候选池 {len(pool['items'])} 条，还没判的 {len(undecided(pool))} 条。用 screen --next 60 一批批判。")
    if not pool.get("plan"):
        print("! 还没记计划纳入几篇：screen --plan <篇数>，看够没有、收多了没有都按它算")


# ---------- 判 ----------

def numbers(value) -> list:
    """[1, "4-9", "12,15"] → 序号"""
    out = []
    for part in value if isinstance(value, list) else [value]:
        for piece in re.split(r"[,，、\s]+", str(part)):
            m = re.fullmatch(r"#?(\d+)(?:-(\d+))?", piece)
            if m:
                out += range(int(m.group(1)), int(m.group(2) or m.group(1)) + 1)
            elif piece:
                raise ValueError(f"看不懂的序号：{piece}")
    return out


FORMAT = '判定写成 {"include": [{"n": 3, "kind": "review", "reason": "…"}], "pending": [{"n": 5, "reason": "…"}], "exclude": {"主题无关": "1-2,7"}}'


def apply(L, pool, store, patch) -> list:
    """判定写进池子和 included.json；返回人已经定过、没动的序号。"""
    by_n = {r["n"]: r for r in pool["items"]}
    todo = []
    for name, decision in (("include", "included"), ("pending", "pending")):
        rows = patch.get(name) or []
        if isinstance(rows, dict):  # 也常写成 {"3": {"reason": …}} 或 {"3": "理由"}
            rows = [{**(v if isinstance(v, dict) else {"reason": v}), "n": n} for n, v in rows.items()]
        for x in rows:
            if not isinstance(x, dict) or not re.fullmatch(r"#?\d+", str(x.get("n", ""))):
                raise ValueError(f"{name} 里这一条看不懂：{str(x)[:80]}。" + FORMAT)
            x = {**x, "n": str(x["n"]).lstrip("#")}
            if not str(x.get("reason") or "").strip():
                raise ValueError(f"#{x.get('n')} 没写理由")
            todo.append((int(x["n"]), decision, str(x["reason"]).strip(), x.get("kind")))
    for reason, ns in (patch.get("exclude") or {}).items():
        todo += [(n, "excluded", reason.strip(), None) for n in numbers(ns)]
    seen, twice, blind, never = {}, [], [], []
    for n, decision, reason, _ in todo:
        if n not in by_n:
            raise ValueError(f"候选池里没有 #{n}")
        if seen.setdefault(n, decision) != decision:
            twice.append(f"#{n}")
        if not by_n[n].get("seen"):
            blind.append(f"#{n}")
        elif SPARE in reason and by_n[n].get("decision") not in ("included", "pending") and not by_n[n].get("was"):
            never.append(f"#{n}")
    if twice:
        raise ValueError(f"{'、'.join(twice)} 写了两种判定，各留一种")
    if blind:
        raise ValueError(f"{len(blind)} 条还没看过（{'、'.join(blind[:8])}…）：先 screen --next 60 看题名和摘要，再判")
    if never:
        raise ValueError(f"{len(never)} 条没纳入过就写「{SPARE}」（{'、'.join(never[:8])}…）：对题的先 include，全部判完再用 keep 和已有的一起比，后找到的不吃亏")
    records = store.records()
    index = {}
    for rec in records:
        for k in (L.record_doi(rec).lower(), title_key(rec.get("title"))):
            if k:
                index[k] = rec
    kept = []
    for n, decision, reason, kind in todo:
        row = by_n[n]
        rec = index.get(row["doi"]) or index.get(title_key(row["title"]))
        if rec is not None and rec.get("manualDecision"):
            kept.append(n)  # 人在清单里定过的不动
            continue
        if reason == SPARE and row.get("decision") in ("included", "pending"):
            row["was"] = row["reason"]  # 找回来时用得上
        elif decision != "excluded":
            row.pop("was", None)
        row.update(decision=decision, reason=reason, date=today())
        if decision == "excluded":
            row.pop("abstract", None)
            if rec is not None:
                rec.update(decision="excluded", reason=reason)
            continue
        kind = kind or (rec or {}).get("kind") or ("review" if row.get("type") == "review" else "research")
        if kind not in L.KINDS:
            raise ValueError(f"#{n} 的 kind 只能是 {' / '.join(L.KINDS)}")
        if rec is None:
            rec = {"id": f"doi:{row['doi']}" if row["doi"] else f"openalex:{row['openalex']}", "title": row["title"]}
            if row["doi"]:
                rec["doi"] = row["doi"]
            else:
                rec["url"] = f"https://openalex.org/{row['openalex']}"
            if row.get("abstract"):
                rec["abstract"] = row["abstract"]
            records.append(rec)
            for k in (row["doi"], title_key(row["title"])):
                if k:
                    index[k] = rec
        rec.update(decision=decision, reason=reason, kind=kind)
        row.pop("abstract", None)
    L.write_json(store.json, records)
    return kept


def pick(L, pool, store, branches) -> list:
    """按分支挑：挑中的留下，其余已纳入的让位。"""
    if undecided(pool):
        raise ValueError(f"还有 {len(undecided(pool))} 条没判：先判完再挑，后面的才有机会比")
    if not isinstance(branches, dict) or not branches:
        raise ValueError('keep 写成 {"分支名": "1,5,9-12", "综述": "2,3"}')
    by_n = {r["n"]: r for r in pool["items"]}
    chosen = {}
    for name, ns in branches.items():
        for n in numbers(ns):
            chosen.setdefault(n, str(name).strip())  # 一篇跨两个分支的算在先写的那个
    odd = [f"#{n}" for n in chosen if n not in by_n or not (by_n[n].get("decision") == "included" or by_n[n].get("was"))]
    if odd:
        raise ValueError(f"{'、'.join(odd)} 没判过纳入。序号以 screen --list included 打出来的 # 为准，别自己另排；要补进来的先用 include 写明理由")
    sizes = {name: sum(b == name for b in chosen.values()) for name in chosen.values()}
    top = max(sizes, key=sizes.get)
    if len(chosen) >= 40 and sizes[top] > len(chosen) * 0.5:
        raise ValueError(f"「{top}」一个分支就占了 {sizes[top]} 篇，分得太粗，看不出哪块薄：照核心问题和纳入标准里列的几方面拆细")
    kept = apply(L, pool, store, {
        "include": [{"n": n, "reason": by_n[n].get("was") or by_n[n]["reason"]} for n in chosen],
        "exclude": {SPARE: [r["n"] for r in trimmable(pool, settled(L, store.path, store.records())) if r["n"] not in chosen]},
    })
    for r in pool["items"]:
        r.pop("branch", None)
        if r["n"] in chosen:
            r["branch"] = chosen[r["n"]]
    return kept


def judge(L, a, store) -> int:
    import sys
    raw = sys.stdin.read() if a.judge == "-" else Path(a.judge).read_text(encoding="utf-8-sig")
    patch = json.loads(raw)
    if not isinstance(patch, dict) or not (set(patch) <= {"include", "pending", "exclude"} or set(patch) == {"keep"}):
        raise ValueError(FORMAT + '；收到计划数时单独写 {"keep": {"分支名": "1,5,9-12"}}')
    with store.edit() as pool:
        kept = pick(L, pool, store, patch["keep"]) if "keep" in patch else apply(L, pool, store, patch)
    if kept:
        print("人已经定过、没有改动：" + "、".join(f"#{n}" for n in kept))
    status(L, a, pool)
    return 0


def tally(pool) -> dict:
    out = {}
    for r in pool["items"]:
        key = r.get("decision") if r.get("seen") else ""
        out[key or ""] = out.get(key or "", 0) + 1
    return out


def status(L, a, pool) -> None:
    t = tally(pool)
    if t.get("pending", 0) > MAX_PENDING:
        print(f"! 待确认已有 {t['pending']} 篇，人点不过来。只留要人拿主意的边界；缺摘要、缺数值条件的不算：对题的改成纳入（理由写「待全文核」），"
              "不对题的改成排除。看清单用 screen --list pending，改判照样用 --judge")
    records = L.read_records(Path(a.json)) if Path(a.json).is_file() else []
    over = over_plan(pool, len(trimmable(pool, settled(L, Path(a.pool), records))))
    if over and not undecided(pool):
        print("! " + over)
    print(f"候选池 {len(pool['items'])} 条：纳入 {t.get('included', 0)}、待确认 {t.get('pending', 0)}、排除 {t.get('excluded', 0)}、没判 {t.get('', 0)}。" + (f"计划纳入 {pool['plan']} 篇。" if pool.get("plan") else "")
          + (f"（人同意改的：{pool['planBy']}）" if pool.get("planBy") else ""))
    if records:
        now = [L.decision_of(r) for r in records]
        reviews = sum(d == "included" and r.get("kind") == "review" for d, r in zip(now, records))
        print(f"papers/included.json：纳入 {now.count('included')}（其中综述 {reviews}）、待确认 {now.count('pending')}（含人给的，以它为准）。")
    branches = {}
    for r in pool["items"]:
        if r.get("branch") and r.get("decision") == "included":
            branches[r["branch"]] = branches.get(r["branch"], 0) + 1
    if branches:
        print("各分支：" + "、".join(f"{k} {v}" for k, v in branches.items()) + "。哪个分支太薄，就针对它补检或写进覆盖缺口")


def screen(L, a) -> int:
    store = Store(L, a)
    set_plan(store, a.plan, a.agreed)
    if a.judge:
        return judge(L, a, store)
    pool = store.read()
    if a.list:
        rows = [r for r in pool["items"] if r.get("decision") == a.list and r["n"] > a.after]
        cut = lambda s, k: s if len(s) <= k else s[:k] + "…"
        done = one_page(f"#{r['n']} {'【综述】' if r.get('type') == 'review' else ''}{cut(r['title'], 130)} | {r.get('year') or '—'} | 被引 {r.get('cited', 0)}\n  {cut(r['reason'], 90)}"
                        + (f"（原先纳入：{cut(r['was'], 90)}）" if r.get("was") else "") for r in rows)
        if done < len(rows):
            print(f"\n！没给完，还有 {len(rows) - done} 篇：screen --list {a.list} --after {rows[done - 1]['n']}，看全了再挑")
            return 0
        status(L, a, pool)
        return 0
    if not a.next:
        status(L, a, pool)
        return 0
    rows = undecided(pool)[:a.next]
    # OpenAlex 缺四成摘要（Elsevier 等不给），只看题名判不准：这一批缺的先按 DOI 补一次
    if L.fill_abstracts(rows)[0]:
        found = {r["n"]: r["abstract"] for r in rows if r.get("abstract")}
        with store.edit() as now:
            for r in undecided(now):
                if r["n"] in found:
                    r["abstract"] = found[r["n"]]
    def block(r):
        marks = [m for m, on in (("综述", r.get("type") == "review"), ("预印本", r.get("preprint")), ("已撤稿", r.get("retracted")),
                                 (f"多次命中 {'、'.join(r['from'])}", len(r["from"]) > 1)) if on]
        head = f"#{r['n']} {r['title']} | {r.get('author') or '—'} {r.get('year') or '—'} | {r.get('venue') or '—'} | 被引 {r.get('cited', 0)}"
        text = r.get("abstract") or ""
        return head + ("" if not marks else " | " + "，".join(marks)) + "\n  " + ((text[:a.chars] + ("…" if len(text) > a.chars else "")) if text else "（没有摘要）")

    rows = rows[:one_page(map(block, rows))]
    shown = {r["n"] for r in rows}
    with store.edit() as now:
        for r in now["items"]:
            if r["n"] in shown and not r.get("seen"):
                r["seen"] = True
                for key in ("decision", "reason"):  # 没看过就写上的判定作废，重新判
                    r.pop(key, None)
    print(f"\n这批 {len(rows)} 条，后面还有 {len(undecided(pool)) - len(rows)} 条没判。判完用 screen --judge 写回，再取下一批。")
    return 0


def unfinished(L, path: Path, records: list, screening: Path) -> list:
    """检索步还差什么（check 调用）。补不了的在 screening.md「覆盖缺口」写明就放行。"""
    if not path.is_file():
        return []
    pool, out = load(path), []
    text = screening.read_text(encoding="utf-8-sig", errors="replace") if screening.is_file() else ""
    hit = re.search(r"^(#+)[^\n]*覆盖缺口[^\n]*\n(.*?)(?=^#{1,2} |\Z)", text, flags=re.M | re.S)
    gaps = hit.group(2) if hit else ""
    strict = re.search(r"(采用|深度|选[了用]?)[^\n]{0,12}(?<![非不])严格", text)  # 严格检索档：全部取回，不设上限
    noted = lambda word: re.search(rf"(?<![A-Za-z0-9]){word}(?!\d)", gaps)
    way_out = "；补不了就在 screening.md「覆盖缺口」写明"
    # 同一条检索式后来取成了的（换了日期、更新检索）不算
    good = {s["query"] for s in pool["searches"] if s.get("done") or s["fetched"] >= s.get("max", 1)}
    left = [s for s in pool["searches"] if s["kind"] == "query" and s["query"] not in good and not noted(s["id"])
            and not (s["fetched"] and enough(pool) and not strict)]
    if left:
        out.append("主检索没取完：" + "、".join(f"{s['id']}（{'一条没取成' if not s['fetched'] else '命中 %d 只取了 %d' % (s['hits'], s['fetched'])}）" for s in left)
                   + "。隔几分钟跑同一条命令接着取；一直取不到，就拿这个分支已纳入的几篇跑 search --cited-by <序号> --min-shared 1（不受暂停影响）补一轮，"
                   "再在 screening.md「覆盖缺口」写明（带上编号）")
    if undecided(pool):
        out.append(f"候选池还有 {len(undecided(pool))} 条没判：screen --next 60 接着判，用 --judge 写回（直接改文件写上的不算）")
    odd = [f"#{r['n']}" for r in pool["items"] if r.get("decision") == "excluded" and r.get("seen") and SPARE in str(r.get("reason")) and not r.get("was")]
    if odd:
        out.append(f"{len(odd)} 篇的「{SPARE}」不是用 keep 写回的（{'、'.join(odd[:8])}…）：对题的重新 include，再用 keep 一起比")
    reviews = sorted((r for r in pool["items"] if r.get("decision") == "included" and r.get("type") == "review"), key=lambda r: -(r.get("year") or 0))
    if len(reviews) >= 2 and not any(s["kind"] == "refs" for s in pool["searches"]) and not noted("查漏"):
        out.append("收尾查漏没做：search --refs-of <序号>（按编号查，主检索被暂停时也能跑）。已纳入的综述有 "
                   + "、".join(f"#{r['n']}" for r in reviews[:8]) + way_out)
    waiting = sum(L.decision_of(r) == "pending" and not r.get("manualDecision") for r in records)
    if waiting > MAX_PENDING and not strict:
        out.append(f"待确认 {waiting} 篇，人点不过来：screen --list pending 看一遍，缺摘要、缺条件的按题名改判，只留标准没说清的边界，收到 40 篇左右")
    chosen = len(trimmable(pool, settled(L, path, records)))
    if not strict and not pool.get("plan"):
        out.append("没记计划纳入几篇：screen --plan <篇数>（按人定的规模）")
    elif not strict and over_plan(pool, chosen):
        out.append(over_plan(pool, chosen))
    rows = {m.group(1): line for line in text.splitlines() if line.lstrip().startswith("|") for m in [re.search(r"(?<![A-Za-z0-9])(S\d+)(?!\d)", line)] if m}
    stale = [s for s in pool["searches"] if s["fetched"] and not re.search(rf"(?<!\d){s['new']}(?!\d)", rows.get(s["id"], ""))]
    if stale:
        out.append("screening.md 的检索日志和候选池对不上：" + "、".join(f"{s['id']} 实际取回 {s['fetched']}、新增 {s['new']}" for s in stale)
                   + "。把 search 不带参数打印的表贴进去；贴过一次，以后 write 会自动更新")
    return out


def log_rows(pool) -> list:
    rows = ["| 检索日期 | 库 | 完整检索式与过滤条件 | 命中数 | 取回 → 去重后新增 | 筛后保留（纳入 + 待确认） |", "|---|---|---|---:|---:|---:|"]
    cell = lambda s: str(s).replace("|", "\\|")
    for s in pool["searches"]:
        mine = [r for r in pool["items"] if r["from"][0] == s["id"]]
        kept = [sum(r.get("decision") == d for r in mine) for d in ("included", "pending")]
        what = s["query"] if s["kind"] != "query" else f"`{s['filter']}`，按相关度"
        hits = s["hits"] if s["fetched"] or s.get("done") else "没取成（接口暂停）"
        rows.append(f"| {s['date']} | {s['db']}（{s['id']}） | {cell(what)} | {hits} | {s['fetched']} → {s['new']} | {kept[0]} + {kept[1]} |")
    return rows


def refresh_log(path: Path, screening: Path, write) -> bool:
    """write 时顺手把 screening.md 里的检索日志换成池子现数的；别的来源（表里没有 S 编号的行）原样留着。"""
    if not path.is_file() or not screening.is_file():
        return False
    pool, lines = load(path), screening.read_text(encoding="utf-8-sig").splitlines()
    top = next((i for i, x in enumerate(lines) if re.match(r"\|\s*检索日期\s*\|", x)), None)
    if top is None or not pool["searches"]:
        return False
    end = top
    while end < len(lines) and lines[end].lstrip().startswith("|"):
        end += 1
    others = [x for x in lines[top + 2:end] if not re.search(r"（S\d+）", x)]
    new = lines[:top] + log_rows(pool) + others + lines[end:]
    if new != lines:
        write(screening, "\n".join(new) + "\n")
    return new != lines


def log(L, a) -> int:
    """检索日志与排除统计，数字都从池子里现数，贴进 screening.md。"""
    pool = Store(L, a).read()
    if not pool["searches"]:
        raise ValueError("候选池是空的：先用 search --query 检索")
    print("\n".join(log_rows(pool)))
    reasons = {}
    for r in pool["items"]:
        if r.get("decision") == "excluded":
            reasons[r["reason"]] = reasons.get(r["reason"], 0) + 1
    if reasons:
        print("\n排除：" + "；".join(f"{k} {v}" for k, v in sorted(reasons.items(), key=lambda x: -x[1])) + "。逐条判定见 papers/candidates.json。")
    if undecided(pool):
        print(f"\n还有 {len(undecided(pool))} 条没判。")
    return 0


def add_arguments(sub) -> None:
    sp = sub.add_parser("search", help="检索步：从 OpenAlex 取候选进 papers/candidates.json（逐页存盘、断了接着取、自动去重）；不带参数打印检索日志")
    sp.add_argument("--query", default="", help='主检索式，如 \'("hydrogen evolution" OR HER) AND alkaline AND (stability OR degradation)\'')
    sp.add_argument("--from", dest="from_date", default="", help="起始出版日期，如 2016-01-01；引文扩展不给就不限年份（奠基工作多在早年）")
    sp.add_argument("--to", dest="to_date", default="")
    sp.add_argument("--lang", default="en", help="语言，空串不限")
    sp.add_argument("--types", default="article,review")
    sp.add_argument("--fulltext", action="store_true", help="连全文一起匹配（默认只查题名和摘要，命中少很多、更准）")
    sp.add_argument("--max", type=int, default=600, help="按相关度最多取多少条（默认 600）")
    sp.add_argument("--update", action="store_true", help="用以前的检索式只取上次检索以后的")
    sp.add_argument("--since", default="", help="配合 --update：从哪天起，默认上次检索日往前 90 天")
    sp.add_argument("--start", default="", help="主检索被暂停时用：几个主题词（空格隔开，不写布尔式），从 Crossref 找约一百篇做起点")
    sp.add_argument("--refs-of", nargs="+", default=[], help="种子共同引用的文献（候选池序号、DOI 或 OpenAlex 号）")
    sp.add_argument("--min-shared", type=int, default=2, help="至少和几篇种子有引用关系（默认 2；只给一篇种子时按 1）")
    sp.add_argument("--cited-by", nargs="+", default=[], help="引用了这些种子的文献")
    pool_args(sp)
    sp = sub.add_parser("screen", help="检索步：分批看候选、写回判定（--next 60 → --judge）；不带参数看进度")
    sp.add_argument("--next", type=int, default=0, help="给下一批没判过的几条")
    sp.add_argument("--chars", type=int, default=600, help="摘要最多给多少字符")
    sp.add_argument("--list", default="", choices=["included", "pending", "excluded"], help="列出纳入 / 待确认 / 排除的和理由，好通看一遍再改判")
    sp.add_argument("--after", type=int, default=0, help="配合 --list：从这个序号之后接着看")
    sp.add_argument("--judge", default="", help="判定 JSON 文件（或 - 从 stdin）")
    pool_args(sp)


def pool_args(sp) -> None:
    sp.add_argument("--pool", default=POOL)
    sp.add_argument("--json", default="papers/included.json")
    sp.add_argument("--plan", type=int, default=0, help="计划纳入几篇（人定的规模）；任务书写了「纳入规模」就不用给")
    sp.add_argument("--agreed", default="", help="人同意改大计划数时的原话，会记下来")
