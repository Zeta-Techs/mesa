import test from "node:test";
import assert from "node:assert/strict";
import {
  runActivityCaret,
  runActivitySummary,
  shellContextPlacement,
  shellMode,
} from "../src/shell-context.ts";
import type { RunOverviewInput } from "../src/run-overview.ts";

const run = (over: Partial<RunOverviewInput>): RunOverviewInput => ({
  tabId: "t",
  title: "",
  agentId: "claude-code",
  model: "",
  cwd: "/u/proj",
  running: true,
  shell: false,
  attention: null,
  ...over,
});

test("侧栏三形态：展开时顶栏左侧不放任何重复信息", () => {
  assert.equal(shellMode(false, false), "expanded");
  assert.equal(shellMode(true, false), "collapsed");
  assert.equal(shellMode(true, true), "hidden");
  for (const page of ["workbench", "workspaces", "settings"]) {
    assert.deepEqual(shellContextPlacement("expanded", page), {
      activity: "none",
    });
  }
});

test("图标态与全隐藏：均经左上侧栏图标悬停预览完整侧栏，顶栏只保留运行活动芯片", () => {
  for (const mode of ["collapsed", "hidden"] as const) {
    for (const page of ["workspaces", "terminal", "workbench"]) {
      assert.deepEqual(shellContextPlacement(mode, page), {
        activity: "titlebar",
      });
    }
  }
});

test("运行摘要：shell 不算、待确认排最前、短句先报待确认", () => {
  const s = runActivitySummary(
    [
      run({ tabId: "a", title: "写综述", attention: "working" }),
      run({ tabId: "b", title: "", cwd: "/u/blender", attention: "confirm" }),
      run({ tabId: "c", shell: true }),
      run({ tabId: "d", running: false }),
    ],
    5,
  );
  assert.deepEqual(
    s.agents.map((a) => [a.tabId, a.label, a.state]),
    [
      ["b", "blender", "confirm"],
      ["a", "写综述", "working"],
    ],
  );
  assert.equal(s.confirm, 1);
  assert.equal(s.running, 2);
  assert.equal(s.external, 0, "有终端标签时外部会话不另报");
  assert.equal(s.tone, "confirm");
  assert.equal(s.label, "1 待确认 · 2 运行中");
});

test("运行摘要：全员待确认只报待确认；只有外部会话时回落外部数", () => {
  assert.equal(
    runActivitySummary([run({ attention: "confirm" })], 0).label,
    "1 待确认",
  );
  const ext = runActivitySummary([], 3);
  assert.deepEqual([ext.running, ext.external, ext.tone, ext.label], [3, 3, "running", "3 运行中"]);
  const idle = runActivitySummary([], 0);
  assert.deepEqual([idle.tone, idle.label], ["idle", ""]);
});

test("活动光标：等确认 > 有在干活的（Mesa 外在写的也算）> 都闲着；没人在跑不画", () => {
  assert.equal(runActivityCaret(runActivitySummary([run({ attention: "confirm" }), run({ attention: "working" })], 0)), "confirm");
  assert.equal(runActivityCaret(runActivitySummary([run({ attention: "done" }), run({ attention: "working" })], 0)), "working");
  assert.equal(runActivityCaret(runActivitySummary([run({ attention: "done" }), run({ attention: null })], 0)), "idle");
  assert.equal(runActivityCaret(runActivitySummary([], 2)), "working");
  assert.equal(runActivityCaret(runActivitySummary([], 0)), null);
});
