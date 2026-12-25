// 初稿改过之后按句并进定稿（lit_records.py merge-upstream）：定稿改过的话不能被初稿旧文换回去（2026-12-25 走查实证）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const script = resolve("src-tauri/resources/skills/lit-search/scripts/lit_records.py");
const python = process.env.MESA_PYTHON || (process.platform === "win32" ? "python" : "python3");

const DRAFT_V1 = [
  "# Review {#sec-r}",
  "",
  "Bubble coverage is a recoverable loss at high current. Coatings detach during long operation. The abstract of Fig. S2 reports three cathodes.",
  "",
  "Untouched paragraph stays the same everywhere in this file.",
  "",
  "| Metal | Overpotential / mV |",
  "| --- | --- |",
  "| Nickel foam electrode | 271 |",
  "",
].join("\n");
// 上游这次：首段改掉第三句、补一句；表里加一行；末尾加一段
const DRAFT_V2 = DRAFT_V1.replace(
  "The abstract of Fig. S2 reports three cathodes.",
  "The full text reports a 55 mV rise for one cathode. A second study cycled two nickel meshes.",
)
  .replace("| Nickel foam electrode | 271 |\n", "| Nickel foam electrode | 271 |\n| Zinc modified electrode | 111 |\n")
  .concat("A new closing paragraph covers the added evidence.\n");
// 定稿步：人否掉了「recoverable」的说法，第三句也改写过；中间那段没动
const FINAL = DRAFT_V1.replace("Bubble coverage is a recoverable loss at high current.", "Whether bubble losses recover has not been measured.").replace(
  "The abstract of Fig. S2 reports three cathodes.",
  "One published abstract compares three cathodes without giving the current.",
);

function project(eol = "\n") {
  const root = mkdtempSync(join(tmpdir(), "mesa-merge-up-"));
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  mkdirSync(join(root, "manuscript"));
  const put = (name: string, text: string) => writeFileSync(join(root, "manuscript", name), text.replaceAll("\n", eol));
  git("init", "-q");
  put("draft.md", DRAFT_V1);
  git("add", "-A");
  git("commit", "-qm", "v1");
  const from = git("rev-parse", "HEAD");
  put("draft.md", DRAFT_V2);
  put("review-final.md", FINAL);
  git("add", "-A");
  git("commit", "-qm", "v2");
  const run = (...args: string[]) =>
    spawnSync(python, ["-X", "utf8", script, "merge-upstream", ...args], { cwd: root, encoding: "utf8" });
  const merge = () => run("--from", from, "--to", git("rev-parse", "HEAD"), "--upstream", "manuscript/draft.md", "--into", "manuscript/review-final.md");
  const read = () => readFileSync(join(root, "manuscript/review-final.md"), "utf8");
  return { root, run, merge, read, put, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("按句并入：上游新增的进来，定稿改过的留着，两边都改的列清单", () => {
  const p = project();
  try {
    const r = p.merge();
    assert.equal(r.status, 0, r.stderr);
    const text = p.read();
    assert.match(text, /Whether bubble losses recover has not been measured\./);
    assert.doesNotMatch(text, /recoverable loss/);
    assert.match(text, /\| Zinc modified electrode \| 111 \|/, "只有上游改过的直接并");
    assert.match(text, /A new closing paragraph covers the added evidence\./);
    assert.match(text, /One published abstract compares three cathodes/, "两边都改的先留定稿写法");
    assert.doesNotMatch(text, /<<<<<<<|>>>>>>>|\x1e/, "稿子里不留合并记号");
    const list = readFileSync(join(p.root, ".ccode/local/merge-upstream.md"), "utf8");
    assert.match(list, /两边都改过 1 处/);
    assert.match(list, /上游新增：\n- The full text reports a 55 mV rise for one cathode\.\n- A second study cycled two nickel meshes\./);
    assert.match(list, /上游删掉：\n- The abstract of Fig\. S2 reports three cathodes\./, "Fig. 后面不断句");
    assert.deepEqual(readdirSync(join(p.root, ".ccode/local")).sort(), ["merge-upstream.json", "merge-upstream.md"], "中间文件收干净");
    // 再跑一遍不动稿子
    assert.equal(p.merge().status, 0);
    assert.equal(p.read(), text);
    // 这一轮被退回、稿子还原了：重新并，不当成并过
    p.put("review-final.md", FINAL);
    assert.equal(p.merge().status, 0);
    assert.equal(p.read(), text);
  } finally {
    p.done();
  }
});

test("--check：初稿旧说法回来就逐句报，正常并完不报", () => {
  const p = project();
  try {
    assert.equal(p.merge().status, 0);
    const ok = p.run("--check");
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    // 照清单把两边都改的那处写进去：不算问题
    const good = p.read().replace("One published abstract compares three cathodes without giving the current.", "The full text of one study reports a 55 mV rise.");
    p.put("review-final.md", good);
    assert.equal(p.run("--check").status, 0);
    // 整段换回初稿：否掉的那句回来了
    p.put("review-final.md", good.replace("Whether bubble losses recover has not been measured.", "Bubble coverage is a recoverable loss at high current."));
    const bad = p.run("--check");
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /1 句是 manuscript\/draft\.md 的旧说法/);
    assert.match(bad.stdout, /- Bubble coverage is a recoverable loss at high current\./);
    assert.match(bad.stdout, /清单以外又改掉 1 句/);
  } finally {
    p.done();
  }
});

test("CRLF 稿子换行不变；没并过就查、起点没有这份稿时说清楚", () => {
  const p = project("\r\n");
  try {
    assert.equal(p.run("--check").status, 1);
    assert.equal(p.merge().status, 0);
    assert.doesNotMatch(p.read().replaceAll("\r\n", ""), /\n/, "不混进单独的 LF");
    const missing = p.run("--from", "HEAD", "--to", "HEAD", "--upstream", "manuscript/none.md", "--into", "manuscript/review-final.md");
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /读不到 HEAD 版的 manuscript\/none\.md/);
    assert.ok(existsSync(join(p.root, ".ccode/local/merge-upstream.json")));
  } finally {
    p.done();
  }
});
