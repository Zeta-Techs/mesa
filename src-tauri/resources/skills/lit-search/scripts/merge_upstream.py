"""上游稿改过之后，按句并进本步的稿（初稿 → 定稿、定稿 → 投稿格式稿）。由 lit_records.py merge-upstream 调用。

定稿步改过的话，初稿里没有。整段搬初稿会把人在审查时否掉的旧说法带回来，
只靠提示词拦不住（2026-12-25 同一起点跑了三遍，每遍都丢约 20 句）。这里做三方合并：

- 起点版初稿、现在的初稿、定稿三份按句比。只有一边改过的直接并，定稿改过的句子留着。
- 两边都改了同一处的，稿子里留定稿的写法，连同上游新增、删掉的句子列进清单，由 AI 逐处写进去。
- 改完用 --check 再查一遍：初稿的旧句子又出现在定稿里，就逐句列出来。
"""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

REPORT = ".ccode/local/merge-upstream.md"
STATE = ".ccode/local/merge-upstream.json"

FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
# 这些行整行算一句：标题、表行、图、注释、div
WHOLE_LINE = ("|", "#", "![", "<!--", ":::", "```", "~~~")
SENT_END_RE = re.compile(r"(?<=[.!?])[\"”’)\]]*\s+(?=[A-Z\[“\"(@*])|(?<=[。！？；])[”’）]*")
ABBR_RE = re.compile(
    r"(?:^|[\s(\[])(?:Figs?|Eqs?|Refs?|Tabs?|Secs?|Nos?|Vol|vs|ca|cf|al|approx|resp|e\.g|i\.e|Dr|Prof|[A-Z])\.$"
)
NL = "\x1e"  # 句子里的换行换成它，好让一句占一行


def units(text: str) -> list[str]:
    """拆成句子；首尾相接就是原文，一个字符不丢。"""
    out: list[str] = []
    fenced = False
    for line in text.splitlines(keepends=True):
        if FENCE_RE.match(line):
            fenced = not fenced
            out.append(line)
            continue
        if fenced or not line.strip() or line.lstrip().startswith(WHOLE_LINE):
            out.append(line)
            continue
        start = 0
        for m in SENT_END_RE.finditer(line):
            if m.end() <= start or m.end() >= len(line) or ABBR_RE.search(line[start : m.start()]):
                continue
            out.append(line[start : m.end()])
            start = m.end()
        out.append(line[start:])
    return out


def key(unit: str) -> str:
    return re.sub(r"\s+", " ", unit).strip()


def is_sentence(unit: str) -> bool:
    """够长、有实义，才拿来判断「旧说法回来了」。"""
    text = key(unit)
    if text.startswith(("#", ":::", "```", "~~~", "---")) or not re.search(r"[A-Za-z\u4e00-\u9fff]", text):
        return False
    return len(text) >= (12 if re.search(r"[\u4e00-\u9fff]", text) else 25)


def git_show(root: Path, sha: str, rel: str) -> str:
    done = subprocess.run(["git", "show", f"{sha}:./{rel}"], cwd=root, capture_output=True, check=False)
    if done.returncode != 0:
        raise ValueError(f"读不到 {sha[:12]} 版的 {rel}，没法按句并入：{done.stderr.decode('utf-8', 'replace').strip()}")
    return done.stdout.decode("utf-8-sig").replace("\r\n", "\n")


def merge3(root: Path, ours: str, base: str, theirs: str) -> list[tuple[str, list[str], list[str], list[str]]]:
    """返回片段：("ok", 句子, [], []) 或 ("both", 定稿的, 起点的, 上游现在的)。"""
    # 不用 tempfile 建目录：Windows 上它把目录权限收紧到本人，Codex 沙箱里自己都打不开
    work = root / Path(STATE).parent
    work.mkdir(parents=True, exist_ok=True)
    paths = [work / f"merge-upstream-{name}.tmp" for name in ("ours", "base", "theirs")]
    try:
        for path, text in zip(paths, (ours, base, theirs)):
            path.write_bytes("".join(u.replace("\n", NL) + "\n" for u in units(text)).encode("utf-8"))
        done = subprocess.run(
            ["git", "merge-file", "-p", "--diff3", "--marker-size=31", *map(str, paths)], capture_output=True, check=False
        )
    finally:
        for path in paths:
            path.unlink(missing_ok=True)
    if done.returncode < 0 or done.returncode > 127:
        raise ValueError(f"git merge-file 失败：{done.stderr.decode('utf-8', 'replace').strip()}")
    parts: list[tuple[str, list[str], list[str], list[str]]] = []
    side: int | None = None
    sides: list[list[str]] = [[], [], []]
    plain: list[str] = []
    for line in done.stdout.decode("utf-8").split("\n")[:-1]:
        mark = line[:31]
        if mark == "<" * 31:
            if plain:
                parts.append(("ok", plain, [], []))
                plain = []
            side, sides = 0, [[], [], []]
        elif side is not None and mark == "|" * 31:
            side = 1
        elif side is not None and mark == "=" * 31:
            side = 2
        elif side is not None and mark == ">" * 31:
            parts.append(("both", *sides))
            side = None
        else:
            (plain if side is None else sides[side]).append(line.replace(NL, "\n"))
    if plain:
        parts.append(("ok", plain, [], []))
    return parts


def only_in(left: list[str], right: list[str]) -> list[str]:
    have = {key(u) for u in right}
    return [key(u) for u in left if key(u) and key(u) not in have]


def run_merge(root: Path, args) -> int:
    into = root / args.into
    raw = into.read_bytes().decode("utf-8-sig")
    before = raw.replace("\r\n", "\n")
    state_path = root / STATE
    stamp = {"from": args.from_sha, "to": args.to, "upstream": args.upstream, "into": args.into}
    if state_path.is_file():
        old = json.loads(state_path.read_text(encoding="utf-8"))
        # 稿子又回到并入之前（这一轮被退回、文件还原了）就重新并
        if {k: old.get(k) for k in stamp} == stamp and old.get("before") != before:
            print(f"这份改动已经并过，稿子不再动。照 {REPORT} 处理剩下的，改完加 --check。")
            return 0
    base = git_show(root, args.from_sha, args.upstream)
    theirs = git_show(root, args.to, args.upstream)
    merged: list[str] = []
    todo: list[dict] = []
    heading = ""
    for kind, ours, was, now in merge3(root, before, base, theirs):
        if kind == "both":
            added, removed = only_in(now, was), only_in(was, now)
            if added or removed:
                line = "".join(merged).count("\n") + 1
                todo.append(
                    {"line": line, "heading": heading, "ours": [key(u) for u in ours if key(u)], "added": added, "removed": removed}
                )
        merged.extend(ours)
        for u in ours:
            if u.startswith("#"):
                heading = re.sub(r"\s*\{[^}]*\}\s*$", "", u.lstrip("#").strip())
    text = "".join(merged)
    direct = len(only_in(units(text), units(before)))
    lines = [
        "# 上游改动并入清单",
        "",
        f"{args.upstream}（{args.from_sha[:12]} → {args.to[:12]}）并进 {args.into}：直接并入 {direct} 句，两边都改过 {len(todo)} 处。",
    ]
    if todo:
        lines += [
            "",
            "下面每一处，稿子里现在是本步的写法。以它为底，把「上游新增」里的新事实写进去；只靠「上游删掉」立着的内容撤掉。上游的句子不照搬，没列出来的不动。",
        ]
    for n, item in enumerate(todo, start=1):
        where = f"第 {item['line']} 行起" + (f"（{item['heading']}）" if item["heading"] else "")
        lines += ["", f"## {n}. {where}", ""]
        for title, body in (("现在的写法", item["ours"]), ("上游新增", item["added"]), ("上游删掉", item["removed"])):
            lines.append(f"{title}：" + ("" if body else "无"))
            lines += [f"- {u}" for u in body]
            lines.append("")
    state = {**stamp, "before": before, "merged": text, "bothOurs": [u for t in todo for u in t["ours"]], "base": base}
    state_path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    (root / REPORT).write_bytes(("\n".join(lines).rstrip() + "\n").encode("utf-8"))
    into.write_bytes((text.replace("\n", "\r\n") if "\r\n" in raw else text).encode("utf-8"))
    print(f"直接并入 {direct} 句；两边都改过的 {len(todo)} 处列在 {REPORT}，逐处写进 {args.into}，改完加 --check 再跑一遍。")
    return 0


def run_check(root: Path, args) -> int:
    state_path = root / STATE
    if not state_path.is_file():
        raise ValueError("还没并过，先不带 --check 跑一遍")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    now = units((root / state["into"]).read_text(encoding="utf-8-sig"))
    have = {key(u) for u in now}
    before = {key(u) for u in units(state["before"])}
    base = {key(u) for u in units(state["base"]) if is_sentence(u)}
    back = [key(u) for u in now if key(u) in base and key(u) not in before]
    ours = set(state["bothOurs"])
    changed = [key(u) for u in units(state["merged"]) if is_sentence(u) and key(u) not in have and key(u) not in ours]
    if changed:
        print(f"清单以外又改掉 {len(changed)} 句，逐句确认是新证据逼着改的，不是就改回去：")
        for u in changed:
            print(f"  - {u}")
    if back:
        print(f"✗ {len(back)} 句是 {state['upstream']} 的旧说法，本步早就改掉或删掉了，换回本步原来的写法：")
        for u in back:
            print(f"  - {u}")
        return 1
    print("没有旧说法回来。")
    return 0


def add_arguments(parser) -> None:
    parser.add_argument("--from", dest="from_sha", default="", help="上游改动的起点提交")
    parser.add_argument("--to", default="", help="上游改动的终点提交")
    parser.add_argument("--upstream", default="", help="上游稿，如 manuscript/draft.md")
    parser.add_argument("--into", default="", help="本步的稿，如 manuscript/review-final.md")
    parser.add_argument("--check", action="store_true", help="改完后查：上游旧说法有没有回来，清单以外又动了哪些句子")


def run(args) -> int:
    root = Path.cwd()
    if args.check:
        return run_check(root, args)
    missing = [n for n, v in (("--from", args.from_sha), ("--to", args.to), ("--upstream", args.upstream), ("--into", args.into)) if not v]
    if missing:
        raise ValueError(f"缺参数：{'、'.join(missing)}")
    return run_merge(root, args)
