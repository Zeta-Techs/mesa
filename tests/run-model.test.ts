import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  canonicalizeReuseKey,
  compareRunIdentity,
  inferTaskKind,
  isTaskReuseKey,
} from "../src/run-model.ts";

test("canonicalizeReuseKey / inferTaskKind 与后端 runs.rs 共读 tests/fixtures/run-task-kind.json", () => {
  const doc = JSON.parse(readFileSync("tests/fixtures/run-task-kind.json", "utf8")) as {
    canonical: { key: string; expect: string }[];
    cases: { key: string; isolation: string; kind: string }[];
  };
  for (const c of doc.canonical) assert.equal(canonicalizeReuseKey(c.key), c.expect, c.key);
  for (const c of doc.cases) {
    assert.equal(inferTaskKind(c.key, c.isolation), c.kind, `${c.key} @ ${c.isolation}`);
  }
});

test("自由任务标签与任务入口复用键判定", () => {
  assert.equal(inferTaskKind("free:task-1", "/Users/me/project"), "free_research");
  assert.equal(isTaskReuseKey("task:task-1"), true);
  assert.equal(isTaskReuseKey("wt:feat"), true);
  assert.equal(isTaskReuseKey("login:codex"), false);
  assert.equal(isTaskReuseKey("watch:1:/p"), false);
});

test("compareRunIdentity：只有 Agent / 目录 / 权限算身份", () => {
  const bound = { agentId: "codex", cwd: "~", permission: "write_tree" as const };
  const home = "/Users/a";
  assert.equal(compareRunIdentity(null, bound, home), "same");
  assert.equal(compareRunIdentity(bound, { ...bound }, home), "same");
  // ~ 与展开后的主目录、尾斜杠都是同一处
  assert.equal(compareRunIdentity(bound, { ...bound, cwd: "/Users/a/" }, home), "same");
  assert.equal(
    compareRunIdentity(
      { ...bound, cwd: "~/Documents/p" },
      { ...bound, cwd: "/Users/a/Documents/p" },
      home,
    ),
    "same",
  );
  // 截图场景：上次在 ~ 跑，停下后换到项目目录
  assert.equal(
    compareRunIdentity(bound, { ...bound, cwd: "/Users/a/Documents/zeta首页界面设计" }, home),
    "cwd",
  );
  assert.equal(compareRunIdentity(bound, { ...bound, agentId: "claude-code" }, home), "agent");
  // 几样一起变按目录算（会话换、目标归属也放下）
  assert.equal(
    compareRunIdentity(bound, { agentId: "claude-code", cwd: "/tmp/x", permission: "discuss" }, home),
    "cwd",
  );
  assert.equal(compareRunIdentity(bound, { ...bound, permission: "discuss" }, home), "permission");
  // Windows 大小写与分隔符
  assert.equal(
    compareRunIdentity(
      { ...bound, cwd: "C:\\Users\\A\\proj" },
      { ...bound, cwd: "c:/users/a/proj" },
      "C:\\Users\\A",
      true,
    ),
    "same",
  );
});
