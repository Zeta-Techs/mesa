import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";

// 检索候选池（lit-search/scripts/candidate_pool.py，2026-12-25 百篇压测）：几百条候选逐页存盘、分批判定、隔几个月只补新的。
// 接口用假的：按 URL 里的 filter / page 给固定数据，绝不联网。
const python = process.platform === "win32" ? "python" : "python3";
const scripts = resolve("src-tauri/resources/skills/lit-search/scripts");

/** 起一段 Python：假接口有 total 篇，failOn 指定第几页回 503；argvs 依次执行 */
function py(root: string, argvs: string[][], opts: { total?: number; failOn?: number; offset?: number; noSearch?: boolean; during?: string[] } = {}) {
  const code = [
    "import sys, json, io, os, urllib.error, urllib.parse",
    "sys.path.insert(0, sys.argv[1]); os.chdir(sys.argv[2])",
    "import lit_records as L, candidate_pool as C",
    "o = json.loads(sys.argv[3]); total, off = o.get('total', 450), o.get('offset', 0); fail = {o.get('failOn')}; urls = []",
    "C.time.sleep = lambda s: None",
    "def work(i): return {'id': 'https://openalex.org/W%d' % i, 'doi': 'https://doi.org/10.1000/p%d' % i, 'title': 'Paper %d on cathodes' % i, 'publication_year': 2020, 'type': 'review' if i % 50 == 0 else 'article', 'abstract_inverted_index': {'Stable': [0], 'cathode': [1]}, 'authorships': [], 'primary_location': {'source': {'display_name': 'J'}}}",
    "class R(io.BytesIO):",
    "    def __enter__(self): return self",
    "    def __exit__(self, *a): pass",
    "def fake(req, timeout=0):",
    "    q = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(req.full_url).query)); urls.append(q); page = int(q.get('page', 1))",
    // 这条命令等接口时，另一条命令跑完了
    "    if o.get('during') and '.search:' in q.get('filter', ''): sys.argv = ['lit_records.py', *o.pop('during')]; L.main()",
    "    if 'crossref' in req.full_url: return R(json.dumps({'message': {'items': [{'DOI': '10.1000/P%d' % i} for i in (100, 7, 50)]}}).encode())",
    // 真接口：没有检索词还按相关度排，直接 400
    "    if 'relevance_score' in q.get('sort', '') and '.search:' not in q['filter']: raise urllib.error.HTTPError(req.full_url, 400, 'x', {}, io.BytesIO(b'Must include a search query'))",
    "    if o.get('noSearch') and '.search:' in q['filter']: raise urllib.error.HTTPError(req.full_url, 429, 'x', {'Retry-After': '60'}, io.BytesIO(b'Anonymous search is temporarily rate-limited'))",
    "    if q['filter'].startswith('cites:'): return R(json.dumps({'meta': {'count': 3}, 'results': [{'id': 'https://openalex.org/W%d' % (9200 + k), 'referenced_works': ['https://openalex.org/W%d' % r for r in refs]} for k, refs in enumerate([[50], [50, 100, 1], [100, 2]])]}).encode())",
    "    if q['filter'].startswith('doi:'): return R(json.dumps({'results': sorted((work(int(d.split('/p')[1])) for d in q['filter'].split(',')[0][4:].split('|')), key=lambda w: w['id'])}).encode())",
    "    if page in fail: raise urllib.error.HTTPError(req.full_url, 503, 'x', {'Retry-After': '60'}, io.BytesIO(b'search paused'))",
    "    if 'referenced_works' in q['select']: res = [{'id': 'W%s' % w, 'referenced_works': ['https://openalex.org/W9001', 'https://openalex.org/W%s' % (9100 + k)]} for k, w in enumerate(q['filter'].split('|'))]",
    "    elif q['filter'].startswith('openalex:'): res = [work(int(w.strip('W'))) for w in q['filter'].split(':')[1].split(',')[0].split('|')]",
    "    else: res = [work(i) for i in range(off + 1 + (page - 1) * 200, off + 1 + min(total, page * 200))]",
    "    return R(json.dumps({'meta': {'count': total}, 'results': res}).encode())",
    "C.urllib.request.urlopen = fake",
    "for argv in json.loads(sys.argv[4]):",
    "    sys.argv = ['lit_records.py', *argv]; print('rc', L.main())",
    "print('URLS', json.dumps(urls))",
  ].join("\n");
  const r = spawnSync(python, ["-c", code, scripts, root, JSON.stringify(opts), JSON.stringify(argvs)], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", OPENALEX_API_KEY: "" },
  });
  assert.ok(/URLS/.test(r.stdout), r.stderr + r.stdout);
  return { out: r.stdout, urls: JSON.parse(r.stdout.split("URLS ")[1]) as Record<string, string>[] };
}
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "mesa-pool-"));
  mkdirSync(join(root, "papers"));
  return root;
};
const pool = (root: string) => JSON.parse(readFileSync(join(root, "papers/candidates.json"), "utf8"));
const included = (root: string) => JSON.parse(readFileSync(join(root, "papers/included.json"), "utf8"));
const query = ["search", "--query", "cathode AND stability", "--from", "2016-01-01"];

test("取候选：中途 503 已取的都在，跑同一条命令从断点接着取；--max 加大也接着取", () => {
  const root = temp();
  const empty = temp();
  try {
    const a = py(root, [query], { failOn: 2 });
    assert.match(a.out, /rc 2/);
    assert.match(a.out, /接着取/);
    assert.equal(pool(root).items.length, 200);
    assert.doesNotMatch(a.out, /候选池还是空的/);
    // 一条都没取到：自动从 Crossref 取起点，不等 AI 自己想起来
    assert.match(py(empty, [query], { failOn: 1 }).out, /先从 Crossref 按题名取了起点/);
    assert.equal(pool(empty).searches[1].query, "起点：cathode stability review");
    assert.equal(pool(empty).items.length, 3);
    const b = py(root, [[...query, "--max", "400"]]);
    assert.deepEqual(b.urls.map((u) => u.page), ["2"], "第一页不重取");
    assert.equal(pool(root).items.length, 400);
    assert.match(b.out, /还有 50 条没取/);
    const c = py(root, [query]);
    assert.deepEqual(c.urls.map((u) => u.page), ["3"]);
    const p = pool(root);
    assert.equal(p.items.length, 450);
    assert.equal(p.searches.length, 1, "同一条检索式只记一行日志");
    assert.equal(p.items[0].abstract, "Stable cathode");
  } finally {
    for (const d of [root, empty]) rmSync(d, { recursive: true, force: true });
  }
});

test("分批判定：纳入与待确认进 included.json，排除的去掉摘要、留理由；人定过的不改；写错了整批不落盘", () => {
  const root = temp();
  try {
    writeFileSync(join(root, "papers/included.json"), JSON.stringify([
      { id: "doi:10.1000/p3", title: "Paper 3 on cathodes", doi: "10.1000/p3", decision: "excluded", reason: "排除：人工移出", manualDecision: true },
    ]));
    const file = join(root, "j.json");
    writeFileSync(file, JSON.stringify({ include: [{ n: 1, reason: "直接相关" }, { n: 2, kind: "review", reason: "综述" }], pending: [{ n: 4, reason: "电流密度没写" }], exclude: { 主题无关: "3,5-60" } }));
    const a = py(root, [query, ["screen", "--next", "60", "--chars", "5"], ["screen", "--judge", "j.json"], ["screen"], ["screen", "--next", "2"]], { total: 100 });
    const p = pool(root);
    // 人排除过的那篇在取候选时就挡掉，后面的序号顺延
    assert.equal(p.items.length, 99);
    assert.ok(!p.items.some((r: { doi: string }) => r.doi === "10.1000/p3"));
    const inc = included(root);
    assert.equal(inc[0].decision, "excluded");
    assert.equal(inc.filter((r: { decision: string }) => r.decision === "included").length, 2);
    assert.equal(inc.find((r: { doi: string }) => r.doi === "10.1000/p2").kind, "review");
    assert.equal(inc.find((r: { doi: string }) => r.doi === "10.1000/p1").kind, "research", "没写 kind 按接口给的类型");
    const out = p.items.filter((r: { decision?: string }) => r.decision === "excluded");
    assert.equal(out.length, 57);
    assert.ok(out.every((r: { abstract?: string; reason: string }) => r.abstract === undefined && r.reason === "主题无关"));
    assert.match(a.out, /纳入 2、待确认 1、排除 57、没判 39/);
    assert.match(a.out, /#61 /, "下一批从没判过的开始");
    const before = readFileSync(join(root, "papers/candidates.json"), "utf8");
    writeFileSync(file, JSON.stringify({ include: [{ n: 61, reason: "x" }], exclude: { 主题无关: "61-62" } }));
    const bad = spawnSync(python, [join(scripts, "lit_records.py"), "screen", "--judge", "j.json"], { cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /#61 写了两种判定/);
    assert.equal(readFileSync(join(root, "papers/candidates.json"), "utf8"), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("隔几个月更新：只取上次检索以后的，判过的不再出现；检索日志的数从池子里现数", () => {
  const root = temp();
  try {
    writeFileSync(join(root, "j.json"), JSON.stringify({ include: [{ n: 1, reason: "相关" }], exclude: { 年份不符: "2-100" } }));
    py(root, [query, ["screen", "--next", "200"], ["screen", "--judge", "j.json"]], { total: 100 });
    const p = pool(root);
    p.searches[0].date = "2026-06-01";
    writeFileSync(join(root, "papers/candidates.json"), JSON.stringify(p));
    const b = py(root, [["search", "--update"], ["screen", "--next", "60"], ["search"]], { total: 30, offset: 80 });
    assert.match(b.urls[0].filter, /from_publication_date:2026-03-03/, "往前多看 90 天，补登记延迟");
    assert.doesNotMatch(b.urls[0].filter, /2016-01-01/);
    assert.match(b.out, /取了 30，新增 10/);
    assert.match(b.out, /这批 10 条/);
    assert.match(b.out, /\| 2026-06-01 \| OpenAlex（S1） \|.*\| 100 \| 100 → 100 \| 1 \+ 0 \|/);
    assert.match(b.out, /排除：年份不符 99/);
    assert.match(b.out, /还有 10 条没判/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("查漏：取几篇综述共同引用、池里没有的；种子可写序号或 DOI 认不出就报错", () => {
  const root = temp();
  const other = temp();
  try {
    const a = py(root, [query, ["search", "--refs-of", "50", "100", "--min-shared", "2"]], { total: 100 });
    const p = pool(root);
    assert.equal(p.items.length, 101, "只有 W9001 被两篇都引");
    assert.equal(p.items[100].openalex, "W9001");
    assert.match(a.out, /共同引用/);
    const byYear = (r: { urls: Record<string, string>[] }) => r.urls.find((u) => u.filter.startsWith("openalex:W9001"))!.filter;
    assert.doesNotMatch(byYear(a), /from_publication_date/, "没给 --from 不限年份");
    const b = py(other, [query, ["search", "--refs-of", "50", "100", "--from", "2016-01-01"]], { total: 100 });
    assert.match(byYear(b), /from_publication_date:2016-01-01/);
    const bad = spawnSync(python, [join(scripts, "lit_records.py"), "search", "--refs-of", "某篇"], { cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.match(bad.stderr, /认不出种子/);
    assert.ok(!existsSync(join(root, "papers/included.json")), "只取候选不碰清单");
  } finally {
    for (const d of [root, other]) rmSync(d, { recursive: true, force: true });
  }
});

test("主检索被暂停：从 Crossref 找起点，再按引文关系铺开；被引按引了几篇种子取，主检索恢复后并进同一个池子", () => {
  const root = temp();
  try {
    const start = ["search", "--start", "cathode review", "--from", "2016-01-01"];
    const spread = ["search", "--refs-of", "1", "3", "--cited-by", "1", "3", "--from", "2016-01-01"];
    const a = py(root, [query, start, spread], { noSearch: true });
    assert.match(a.out, /rc 2[\s\S]*rc 0[\s\S]*rc 0/);
    const p = pool(root);
    assert.deepEqual(p.items.map((r: { openalex: string }) => r.openalex), ["W100", "W7", "W50", "W9001", "W9201"], "起点按 Crossref 的顺序；只引一篇种子的不取");
    assert.ok(a.urls.some((u) => /^cites:W100\|W50,language:en,from_publication_date:2016-01-01,type:article\|review$/.test(u.filter)));
    // 只给一篇种子：引了它的都算
    assert.match(py(root, [["search", "--cited-by", "3"]], { noSearch: true }).out, /≥1 篇[\s\S]*新增 2/);
    py(root, [query], { total: 120 });
    assert.equal(pool(root).items.length, 7 + 117, "主检索补上的与起点去重");
    const log = py(root, [["search"]]).out;
    assert.match(log, /Crossref 题名（S2）/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("几条命令同时跑：等主检索的那条不会盖掉别人刚写的起点和判定；多个进程一起判，一条不丢", async () => {
  const root = temp();
  try {
    py(root, [query], { noSearch: true, during: ["search", "--start", "cathode review"] });
    assert.equal(pool(root).items.length, 3, "起点还在");
    assert.match(py(root, [["search"]]).out, /没取成（接口暂停）/);
    writeFileSync(join(root, "judge.json"), JSON.stringify({ include: [{ n: 1, reason: "对题" }], exclude: { 主题无关: "2" } }));
    py(root, [["screen", "--next", "200"]]);
    py(root, [query], { total: 60, during: ["screen", "--judge", "judge.json"] });
    const p = pool(root);
    assert.deepEqual(p.items.slice(0, 3).map((r: { decision?: string }) => r.decision), ["included", "excluded", undefined]);
    assert.equal(p.items.length, 61, "新取到的也在（与起点重合两篇）");

    py(root, [["screen", "--next", "200"]]);
    const runs = Array.from({ length: 6 }, (_, k) => {
      writeFileSync(join(root, `j${k}.json`), JSON.stringify({ include: [{ n: 10 + k, reason: "对题" }], exclude: { 主题无关: `${20 + k}` } }));
      return new Promise<number | null>((done) =>
        spawn(python, [join(scripts, "lit_records.py"), "screen", "--judge", `j${k}.json`], { cwd: root, stdio: "ignore" }).on("close", done));
    });
    assert.deepEqual(await Promise.all(runs), [0, 0, 0, 0, 0, 0]);
    const all = pool(root).items as { n: number; decision?: string }[];
    assert.equal(all.filter((r) => r.n >= 10 && r.n < 26 && r.decision).length, 12);
    assert.equal(included(root).filter((r: { decision: string }) => r.decision === "included").length, 7);
    assert.ok(!existsSync(join(root, "papers/.candidates.json.lock")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("收尾：没取完的检索式、没判的、没做的查漏、推给人太多的待确认、对不上的日志，check 都点名；写进覆盖缺口就放行", () => {
  const root = temp();
  const check = () => py(root, [["check", "--root", "."]]).out;
  const note = (gaps: string, rows = "") => writeFileSync(join(root, "papers/screening.md"), `# 筛选\n\n## 检索日志\n\n| 日期 | 库 | 命中 | 取回 |\n|---|---|---|---|\n${rows}\n## 覆盖缺口\n\n${gaps}\n\n## 其他\n`);
  try {
    py(root, [query, ["search", "--query", "bubble", "--from", "2016-01-01"]], { failOn: 2 });
    note("");
    writeFileSync(join(root, "papers/included.json"), "[]");
    const a = check();
    assert.match(a, /主检索没取完：S1（命中 450 只取了 200）、S2/);
    assert.match(a, /还有 200 条没判/);
    py(root, [["screen", "--next", "200"]]);
    assert.match(a, /日志和候选池对不上：S1 实际取回 200、新增 200/);
    writeFileSync(join(root, "judge.json"), JSON.stringify({ include: [50, 100].map((n) => ({ n, reason: "综述" })), pending: Array.from({ length: 47 }, (_, k) => ({ n: k + 1, reason: "没摘要" })), exclude: { 主题无关: "48-49,51-99,101-200" } }));
    assert.match(py(root, [["screen", "--judge", "judge.json"]]).out, /待确认已有 47 篇，人点不过来/);
    assert.match(py(root, [["screen", "--list", "pending"]]).out, /#47 Paper 47/);
    const b = check();
    assert.match(b, /收尾查漏没做：[^\n]*#50、#100/);
    assert.match(b, /待确认 47 篇，人点不过来/);
    note("S1、S2 只取到第一页。没做查漏。待确认 47 篇。", "| 12-25 | OpenAlex（S1） | 450 | 200 → 200 |\n| 12-25 | OpenAlex（S2） | 450 | 200 → 0 |\n");
    const c = check();
    assert.doesNotMatch(c, /没取完|没判|查漏没做|对不上/);
    assert.match(c, /人点不过来/, "写一句缺口不能把活推给人");
    writeFileSync(join(root, "judge.json"), JSON.stringify({ include: Array.from({ length: 5 }, (_, k) => ({ n: k + 1, reason: "待全文核：电流密度" })) }));
    py(root, [["screen", "--judge", "judge.json"]]);
    assert.doesNotMatch(check(), /人点不过来/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("计划篇数：超两成才让收，收下来的留得住；候选够了命中不必取完；判定写成对象也认", () => {
  const root = temp();
  const check = () => py(root, [["check", "--root", "."]]).out;
  const judge = (patch: object) => {
    writeFileSync(join(root, "judge.json"), JSON.stringify(patch));
    return py(root, [["screen", "--judge", "judge.json"]]).out;
  };
  try {
    writeFileSync(join(root, "papers/included.json"), "[]");
    const paused = py(root, [query], { failOn: 2 }).out;
    assert.match(paused, /还没记计划纳入几篇/);
    assert.match(paused, /跑同一条命令接着取/);
    assert.match(check(), /没记计划纳入几篇/);
    assert.match(py(root, [["search", "--query", "bubble", "--plan", "20"]], { failOn: 1 }).out, /S2｜bubble：没取成（接口暂停），不是没有命中/);
    // 200 条候选已是计划 20 篇的 4 倍以上：S1 不必取完，一条没取成的 S2 仍要补
    assert.match(check(), /主检索没取完：S2（一条没取成）。/);
    const rejected = (patch: object) => {
      writeFileSync(join(root, "judge.json"), JSON.stringify(patch));
      return spawnSync(python, [join(scripts, "lit_records.py"), "screen", "--judge", "judge.json"], { cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } }).stderr;
    };
    // 没看过的不能判；直接改文件写上的判定不算数，下一批重新给出来
    assert.match(rejected({ exclude: { 主题无关: "1-200" } }), /200 条还没看过/);
    const forged = pool(root);
    for (const r of forged.items) Object.assign(r, { decision: "excluded", reason: "相关但不优先：未进入优先清单" });
    writeFileSync(join(root, "papers/candidates.json"), JSON.stringify(forged));
    assert.match(check(), /还有 200 条没判/);
    assert.match(py(root, [["screen", "--next", "200"]]).out, /这批 200 条/);
    assert.equal(pool(root).items.some((r: { decision?: string }) => r.decision), false);
    assert.match(rejected({ exclude: { 相关但不优先: "1-3" } }), /3 条没纳入过就写「相关但不优先」/);
    assert.match(rejected({ include: { 1: { reason: "对题" }, "#2": "对题", x: "?" } }), /include 里这一条看不懂/);
    assert.match(rejected({ include: { 1: { reason: "对题" }, 2: "对题" }, pending: { 1: "犹豫", 2: "犹豫" } }), /#1、#2 写了两种判定/);
    const include = Object.fromEntries(Array.from({ length: 27 }, (_, k) => [k + 1, "对题"]));
    assert.match(judge({ include, exclude: { 主题无关: "28-200" } }), /纳入 27 篇，人定的规模是 20 篇/);
    assert.match(check(), /纳入 27 篇，人定的规模是 20 篇[^\n]*相关但不优先/);
    assert.match(py(root, [["screen", "--list", "included"]]).out, /#27 [^\n]*Paper 27/);
    assert.doesNotMatch(judge({ exclude: { 相关但不优先: "25-27" } }), /人定的规模/);
    assert.doesNotMatch(check(), /人定的规模/);
    assert.match(py(root, [["screen", "--list", "excluded"]]).out, /#26 [^\n]*Paper 26[^\n]*\n\s+相关但不优先/);
    // 按分支挑：挑中的留下，没挑中的让位、记着原来的理由，再挑回来时用得上
    judge({ include });
    assert.match(rejected({ keep: { 气泡: "1-3,40" } }), /#40 没判过纳入/);
    const picked = judge({ keep: { 气泡: "1-10", 重构: "10-20" } });
    assert.match(picked, /纳入 20（其中综述 0）/);
    assert.match(picked, /各分支：气泡 10、重构 10/);
    assert.match(py(root, [["screen", "--list", "excluded"]]).out, /#27 [^\n]*\n\s+相关但不优先（原先纳入：对题）/);
    assert.match(judge({ keep: { 气泡: "1-9,27" } }), /纳入 10（/);
    assert.match(py(root, [["screen", "--list", "included"]]).out, /#27 [^\n]*\n\s+对题\r?\n/);
    // 检索日志贴过一次，write 按池子更新；别的来源那行不动
    writeFileSync(join(root, "papers/screening.md"), "# 筛选\n\n| 检索日期 | 库 | 命中 |\n|---|---|---|\n| 12-01 | OpenAlex（S1） | 9 |\n| 12-01 | Consensus | 30 |\n\n## 覆盖缺口\n");
    assert.match(py(root, [["write", "--root", "."]]).out, /检索日志已按候选池更新/);
    const log = readFileSync(join(root, "papers/screening.md"), "utf8");
    assert.match(log, /OpenAlex（S1）[^\n]*\| 450 \| 200 → 200 \| 10 \+ 0 \|\n[^\n]*（S2）[^\n]*没取成[^\n]*\n\| 12-01 \| Consensus \| 30 \|\n\n## 覆盖缺口/);
    // 计划数 AI 改不大，要有人的原话
    judge({ include });
    assert.match(check(), /人定的规模是 20 篇/);
    const run = (...args: string[]) => spawnSync(python, [join(scripts, "lit_records.py"), ...args], { cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    assert.match(run("screen", "--plan", "30").stderr, /不能为了过检查改大/);
    assert.equal(pool(root).plan, 20);
    assert.match(run("screen", "--plan", "30", "--agreed", "多收点，三十篇").stdout, /计划纳入 30 篇。（人同意改的：多收点，三十篇）/);
    assert.doesNotMatch(check(), /人定的规模/);
    // 已经读过的不算多收，按分支挑时也不会被挤掉
    mkdirSync(join(root, "notes"), { recursive: true });
    const ids = (JSON.parse(readFileSync(join(root, "papers/included.json"), "utf8")) as { id: string }[]).slice(0, 5).map((r) => r.id);
    writeFileSync(join(root, "notes/index.json"), JSON.stringify(ids.map((id, k) => ({ id, reviewStatus: k ? "reviewed" : "pending" }))));
    assert.match(judge({ keep: { 气泡: "20-25" } }), /纳入 10（/);
    // 任务书写了规模就按任务书，不用 AI 报
    const other = temp();
    try {
      writeFileSync(join(other, "TASK.md"), "- 纳入规模：80–100 篇，其中 10–12 篇综述\n");
      const said = py(other, [query, ["screen"]]).out;
      assert.doesNotMatch(said, /还没记计划/);
      assert.match(said, /计划纳入 100 篇/);
      for (const [line, expected] of [
        ["- 规模：约 60 篇", 60], ["* **目标篇数**：80", 80], ["- 纳入规模：40 篇到 50 篇", 50],
        ["- 规模：综述 10 篇，研究 90 篇", 0], ["- 规模：这次大致不超过 20 篇。", 0], ["1. 数据规模 3 万行，30 篇", 0],
      ] as const) {
        writeFileSync(join(other, "TASK.md"), line);
        const code = "import sys; sys.path.insert(0, sys.argv[1]); import candidate_pool as C; from pathlib import Path; print(C.task_plan(Path(sys.argv[2])))";
        assert.equal(Number(spawnSync(python, ["-c", code, scripts, join(other, "papers/candidates.json")], { encoding: "utf8", timeout: 30_000 }).stdout), expected, line);
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("长清单分几次给，不让 CLI 从中间截掉；分支分得太粗要拆", () => {
  const root = temp();
  try {
    const wordy = "证据".repeat(60);
    writeFileSync(join(root, "judge.json"), JSON.stringify({ include: Array.from({ length: 200 }, (_, k) => ({ n: k + 1, reason: wordy })) }));
    py(root, [query, ["screen", "--next", "200"], ["screen", "--judge", "judge.json"]], { total: 200 });
    const listed: number[] = [];
    let after = "0";
    for (let k = 0; k < 9 && after; k++) {
      const out = py(root, [["screen", "--list", "included", "--after", after]]).out;
      assert.ok(out.length < 30_000, String(out.length));
      listed.push(...[...out.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1])));
      after = out.match(/--after (\d+)/)?.[1] ?? "";
    }
    assert.deepEqual(listed, Array.from({ length: 200 }, (_, k) => k + 1), "一篇不漏、不重");
    const keep = (branches: object) => {
      writeFileSync(join(root, "judge.json"), JSON.stringify({ keep: branches }));
      return spawnSync(python, [join(scripts, "lit_records.py"), "screen", "--judge", "judge.json"], { cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    };
    assert.match(keep({ 稳定性: "1-40", 气泡: "41-50" }).stderr, /「稳定性」一个分支就占了 40 篇，分得太粗/);
    assert.match(keep({ 溶出: "1-25", 气泡: "26-50" }).stdout, /各分支：溶出 25、气泡 25/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("按节取材料：给这一节的笔记、抽取行、摘要与证据表行；一览点名读过全文却没用到的篇", () => {
  const root = temp();
  const run = (...args: string[]) =>
    spawnSync(python, [join(scripts, "lit_records.py"), "section-pack", ...args], { cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  try {
    mkdirSync(join(root, "notes"));
    const rec = (n: number, extra: object = {}) => ({ id: `doi:10.1000/p${n}`, doi: `10.1000/p${n}`, title: `Paper ${n}`, decision: "included", kind: "research", bibKey: `Li20${n}`, abstract: `Abstract ${n}`, ...extra });
    writeFileSync(join(root, "papers/included.json"), JSON.stringify([rec(21), rec(22), rec(23), rec(24, { decision: "excluded" })]));
    const full = (n: number) => ({ id: `doi:10.1000/p${n}`, bibKey: `Li20${n}`, reviewStatus: "reviewed", fulltextStatus: "fulltext", notePath: `notes/${n}.md` });
    writeFileSync(join(root, "notes/index.json"), JSON.stringify([full(21), { id: "doi:10.1000/p22", bibKey: "Li2022", reviewStatus: "pending", skimmed: true, fulltextStatus: "abstract-only" }, full(23)]));
    for (const n of [21, 23]) writeFileSync(join(root, `notes/${n}.md`), `# Paper ${n}\n`);
    writeFileSync(join(root, "notes/skim.md"), "| 键 | 主要结论 |\n|---|---|\n| @Li2022 | 停机后衰减 |\n");
    writeFileSync(join(root, "notes/extraction.md"), "| 样品 | 时长 | 来源 [@键] |\n|---|---|---|\n| Ni | 40 h | [@Li2021] |\n| Co | — | [@Li2021] |\n");
    writeFileSync(join(root, "outline.md"), [
      "# 大纲", "## 1. 引言", "- 判断：总起。[@Li2021]", "- 拟引用（可写）：[@Li2021]",
      "## 2. 停机", "- 要回答：为什么？", "### 2.1 归因", "- 拟引用（可写）：[@Li2021]", "- 拟引用（线索）：[@Li2022] [@Li2024]",
      "### 2.2 保护", "- 拟引用（可写）：[@Li2021]", "- 用图：无。", "- 表：表 1（保护对照）= 列：材料、条件；行：[@Li2021]", "## 证据综合表", "| 来源 | 结果 |", "|---|---|", "| [@Li2021] C1 | 40 h 不衰减 |", "| [@Li2023] C2 | 别的节 |",
    ].join("\n"));
    const all = run();
    assert.equal(all.status, 0, all.stderr);
    assert.match(all.stdout, /\| 2\.1 归因 \| 3 \| 1 \| 2 \|/);
    assert.doesNotMatch(all.stdout, /\| 2\. 停机 \|/, "只有小节挂引用的章不重复算");
    assert.match(all.stdout, /没有一节用到（1 篇）[\s\S]*@Li2023/);
    const one = run("--section", "2.1");
    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /@Li2021｜研究｜全文精读｜notes\/21\.md/);
    assert.match(one.stdout, /抽取：样品：Ni；时长：40 h/);
    assert.match(one.stdout, /@Li2022｜研究｜只速读[\s\S]*速读：主要结论：停机后衰减[\s\S]*摘要：Abstract 22/);
    assert.match(one.stdout, /@Li2024｜研究｜已排除，不引/);
    assert.match(one.stdout, /40 h 不衰减/);
    assert.doesNotMatch(one.stdout, /别的节|Li2023/);
    assert.match(one.stdout, /动笔前读这些笔记：notes\/21\.md\s*$/);
    assert.doesNotMatch(one.stdout, /大纲给这里定了图表/);
    const due = run("--section", "2.2").stdout.split("大纲给这里定了图表")[1];
    assert.match(due, /2\.2 保护｜表：表 1（保护对照）/);
    assert.doesNotMatch(due, /用图/, "写「无」的不列");
    assert.match(run("--section", "9").stderr, /大纲里没有「9」这一节/);
    // 换了别家大纲技能、没有「拟引用」行：按引用照样列
    writeFileSync(join(root, "outline.md"), "# Outline\n## 1 Intro\nSee [@Li2021].\n## 2 Protection\nSee [@Li2023; @Li2022].\n");
    assert.match(run().stdout, /\| 2 Protection \| 2 \| 1 \| 1 \|/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
