import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canGoBack,
  canGoForward,
  createNavHistory,
  formatTabCloseWarning,
  navHistoryShortcutDirection,
  pushNavHistory,
  stepNavHistory,
  tabCloseBlockers,
} from "../src/nav-history.ts";

describe("global nav history stack", () => {
  it("deduplicates consecutive visits, supports back/forward, and truncates forward on branch", () => {
    let h = createNavHistory({ page: "terminal", tabId: "t1" });
    assert.equal(canGoBack(h), false);
    assert.equal(canGoForward(h), false);

    // 重复同一位置不压栈
    h = pushNavHistory(h, { page: "terminal", tabId: "t1" });
    assert.equal(h.entries.length, 1);

    h = pushNavHistory(h, { page: "workspaces", projectPath: "/repo/a" });
    h = pushNavHistory(h, { page: "stats" });
    assert.equal(h.entries.length, 3);
    assert.equal(canGoBack(h), true);
    assert.equal(canGoForward(h), false);

    const back1 = stepNavHistory(h, -1)!;
    assert.deepEqual(back1.target, { page: "workspaces", projectPath: "/repo/a" });
    assert.equal(canGoForward(back1.state), true);

    const back2 = stepNavHistory(back1.state, -1)!;
    assert.deepEqual(back2.target, { page: "terminal", tabId: "t1" });
    assert.equal(stepNavHistory(back2.state, -1), null);

    // 从历史中间新跳，裁掉旧的前进项
    const branched = pushNavHistory(back1.state, { page: "settings" });
    assert.equal(branched.entries.length, 3);
    assert.equal(branched.entries[2]?.page, "settings");
    assert.equal(canGoForward(branched), false);
  });

  it("caps history length cleanly", () => {
    let h = createNavHistory({ page: "terminal", tabId: "t0" });
    for (let i = 1; i <= 10; i++) {
      h = pushNavHistory(h, { page: "terminal", tabId: `t${i}` }, 5);
    }
    assert.equal(h.entries.length, 5);
    assert.equal(h.entries[0]?.tabId, "t6");
    assert.equal(h.entries[4]?.tabId, "t10");
  });

  it("recognizes platform shortcuts for back/forward", () => {
    const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    assert.equal(navHistoryShortcutDirection({ ...base, metaKey: true, key: "[" }, true), -1);
    assert.equal(navHistoryShortcutDirection({ ...base, metaKey: true, key: "]" }, true), 1);
    assert.equal(navHistoryShortcutDirection({ ...base, altKey: true, key: "ArrowLeft" }, true), null);
    assert.equal(navHistoryShortcutDirection({ ...base, altKey: true, key: "ArrowLeft" }, false), -1);
    assert.equal(navHistoryShortcutDirection({ ...base, altKey: true, key: "ArrowRight" }, false), 1);
    assert.equal(navHistoryShortcutDirection({ ...base, metaKey: true, key: "[" }, false), null);
  });
});

describe("tabCloseBlockers & formatTabCloseWarning", () => {
  it("returns empty when tab is completely idle", () => {
    assert.deepEqual(tabCloseBlockers({ attention: "done", pendingReply: false }), []);
  });

  it("catches native turns, approvals, ACP queue, subagents, bg tasks, and busy side-chat", () => {
    const reasons = tabCloseBlockers({
      attention: "working",
      queuedCount: 2,
      runningSubagents: 1,
      runningBgTasks: 3,
      asideBusy: true,
    });
    assert.deepEqual(reasons, [
      "AI 正在回复",
      "2 条排队消息尚未发出",
      "1 个子 Agent 正在运行",
      "3 个后台命令正在运行",
      "侧边对话正在思考",
    ]);
    const msg = formatTabCloseWarning(reasons);
    assert.match(msg, /AI 正在回复/);
    assert.match(msg, /侧边对话正在思考/);
  });

  it("falls back to PTY alive only when no higher-level reason exists", () => {
    assert.deepEqual(tabCloseBlockers({ ptyAlive: true }), ["Agent 进程仍在运行"]);
    assert.deepEqual(tabCloseBlockers({ channelTurnStatus: "awaiting_approval", ptyAlive: true }), [
      "有待你确认的操作",
    ]);
  });
});
