import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// 检索候选池（lit-search/scripts/candidate_pool.py，2026-12-25 百篇压测）：几百条候选逐页存盘、分批判定、隔几个月只补新的。
// 接口用假的：按 URL 里的 filter / page 给固定数据，绝不联网。
const python = process.platform === "win32" ? "python" : "python3";
const scripts = resolve("src-tauri/resources/skills/lit-search/scripts");

/** 起一段 Python：假接口有 total 篇，failOn 指定第几页回 503；argvs 依次执行 */
function py(root: string, argvs: string[][], opts: { total?: number; failOn?: number; offset?: number } = {}) {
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
  try {
    const a = py(root, [query], { failOn: 2 });
    assert.match(a.out, /rc 2/);
    assert.match(a.out, /接着取/);
    assert.equal(pool(root).items.length, 200);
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
    rmSync(root, { recursive: true, force: true });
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
    py(root, [query, ["screen", "--judge", "j.json"]], { total: 100 });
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
  try {
    const a = py(root, [query, ["search", "--refs-of", "50", "100", "--min-shared", "2"]], { total: 100 });
    const p = pool(root);
    assert.equal(p.items.length, 101, "只有 W9001 被两篇都引");
    assert.equal(p.items[100].openalex, "W9001");
    assert.match(a.out, /共同引用/);
    const bad = spawnSync(python, [join(scripts, "lit_records.py"), "search", "--refs-of", "某篇"], { cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.match(bad.stderr, /认不出种子/);
    assert.ok(!existsSync(join(root, "papers/included.json")), "只取候选不碰清单");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
