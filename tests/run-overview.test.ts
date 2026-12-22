import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRunOverview,
  cwdBasename,
  itemRank,
  projectRailStatus,
  runIdForPath,
  runTabState,
  stepAttention,
  stepHeldActiveByAgent,
  stepStopTab,
  workspaceAgentBusy,
  workspaceHasLiveAgent,
  workspaceReviewInboxEligible,
  type RunOverviewInput,
} from "../src/run-overview.ts";

function input(partial: Partial<RunOverviewInput>): RunOverviewInput {
  return {
    tabId: "t1",
    title: "终端",
    agentId: "claude-code",
    model: "",
    cwd: "/repo/proj",
    running: false,
    shell: false,
    attention: null,
    ...partial,
  };
}

test("cwdBasename 取路径尾段，容忍尾部分隔符与 Windows 分隔符", () => {
  assert.equal(cwdBasename("/repo/proj"), "proj");
  assert.equal(cwdBasename("/repo/proj/"), "proj");
  assert.equal(cwdBasename("C:\\repo\\proj"), "proj");
  assert.equal(cwdBasename("/repo/ccode/workspaces/lit-notes"), "lit-notes");
  assert.equal(cwdBasename("~"), "~");
  assert.equal(cwdBasename(""), "");
});

test("itemRank 优先级：待确认 > 工作中 > 其余运行中 > shell/已退出；已回复不占档", () => {
  assert.equal(itemRank(input({ attention: "confirm", running: true })), 0);
  assert.equal(itemRank(input({ attention: "working", running: true })), 1);
  // done = 回合结束，不阻塞决策，随 running 归普通档
  assert.equal(itemRank(input({ attention: "done", running: true })), 2);
  assert.equal(itemRank(input({ attention: "done" })), 3);
  assert.equal(itemRank(input({ running: true })), 2);
  assert.equal(itemRank(input({ shell: true })), 3);
  assert.equal(itemRank(input({})), 3);
});

test("workspaceHasLiveAgent：进程还在跑不算待评审，回落 shell 不算", () => {
  const ws = "/ccode/workspaces/lit-notes";
  assert.equal(
    workspaceHasLiveAgent(ws, [
      input({ cwd: ws, running: true, shell: false, attention: "done" }),
    ]),
    true,
  );
  assert.equal(
    workspaceHasLiveAgent(ws, [
      input({ cwd: ws, running: true, shell: true }),
    ]),
    false,
  );
  assert.equal(workspaceHasLiveAgent(ws, [input({ cwd: "/other", running: true })]), false);
  assert.equal(workspaceHasLiveAgent(undefined, [input({ cwd: ws, running: true })]), false);
});

test("workspaceAgentBusy：出字或等确认才算忙，回合结束不算", () => {
  const ws = "/ccode/workspaces/draft";
  assert.equal(
    workspaceAgentBusy(ws, [input({ cwd: ws, attention: "working", running: true })]),
    true,
  );
  assert.equal(
    workspaceAgentBusy(ws, [input({ cwd: ws, attention: "confirm", running: true })]),
    true,
  );
  assert.equal(
    workspaceAgentBusy(ws, [
      input({ cwd: ws, attention: "done", running: true, shell: false }),
    ]),
    false,
  );
  assert.equal(workspaceAgentBusy(ws, [input({ cwd: "/other", attention: "working" })]), false);
});

test("项目列表绿点只认还在跑的 Agent，未归档工作区不亮", () => {
  const roots = [
    "/Users/me/Documents/综述流程测试",
    "/Users/me/ccode/workspaces/综述流程测试/polish",
  ];
  assert.equal(
    projectRailStatus({ needsAttention: 0, roots, runs: [] }),
    null,
  );
  assert.equal(
    projectRailStatus({
      needsAttention: 0,
      roots,
      runs: [
        input({
          cwd: "/Users/me/ccode/workspaces/综述流程测试/polish",
          running: false,
          attention: "done",
        }),
      ],
    }),
    null,
  );
  assert.equal(
    projectRailStatus({
      needsAttention: 0,
      roots,
      runs: [
        input({
          cwd: "/Users/me/ccode/workspaces/综述流程测试/polish",
          running: true,
          shell: true,
        }),
      ],
    }),
    null,
  );
  assert.equal(
    projectRailStatus({
      needsAttention: 0,
      roots,
      runs: [
        input({
          cwd: "/Users/me/ccode/workspaces/综述流程测试/polish/manuscript",
          running: true,
          shell: false,
        }),
      ],
    }),
    "running",
  );
  assert.equal(
    projectRailStatus({
      needsAttention: 2,
      roots,
      runs: [
        input({
          cwd: "/Users/me/ccode/workspaces/综述流程测试/polish",
          running: true,
        }),
      ],
    }),
    "warn",
  );
  assert.equal(
    projectRailStatus({
      needsAttention: 0,
      roots,
      runs: [input({ cwd: "/Users/me/Documents/综述流程测试2", running: true })],
    }),
    null,
  );
});

test("收件箱待评审：可合并才进，出字中和冲突都不进", () => {
  assert.equal(
    workspaceReviewInboxEligible({
      readyToMerge: true,
      conflict: false,
      agentBusy: false,
    }),
    true,
  );
  assert.equal(
    workspaceReviewInboxEligible({
      readyToMerge: true,
      conflict: false,
      agentBusy: true,
    }),
    false,
  );
  assert.equal(
    workspaceReviewInboxEligible({
      readyToMerge: true,
      conflict: true,
      agentBusy: false,
    }),
    false,
  );
  assert.equal(
    workspaceReviewInboxEligible({
      readyToMerge: false,
      agentBusy: false,
    }),
    false,
  );
});

test("buildRunOverview 按「要你管」排序，同级保持标签原顺序", () => {
  const { items } = buildRunOverview([
    input({ tabId: "idle" }),
    input({ tabId: "shell", shell: true }),
    input({ tabId: "work", running: true, attention: "working" }),
    input({ tabId: "done", running: true, attention: "done" }),
    input({ tabId: "confirm", running: true, attention: "confirm" }),
    input({ tabId: "run", running: true }),
  ]);
  assert.deepEqual(
    items.map((i) => i.tabId),
    ["confirm", "work", "done", "run", "idle", "shell"],
  );
});

test("buildRunOverview 摘要不计已回复", () => {
  const { summary } = buildRunOverview([
    input({ tabId: "c1", running: true, attention: "confirm" }),
    input({ tabId: "c2", running: true, attention: "confirm" }),
    input({ tabId: "d1", running: true, attention: "done" }),
    input({ tabId: "w1", running: true, attention: "working" }),
  ]);
  assert.deepEqual(summary, { confirm: 2, working: 1 });
});

test("stepAttention：在跑工作区的注意力派生（任务卡继续/去终端互斥的判据）", () => {
  const ws = { worktreePath: "/repo/.mesa/ws-lit-search" };
  const mk = (attention: "done" | "working" | "confirm" | null, cwd = ws.worktreePath, extra: Partial<RunOverviewInput> = {}) =>
    input({ attention, cwd, ...extra });
  // 空输入 / cwd 不在工作区内 → null
  assert.equal(stepAttention(ws, []), null);
  assert.equal(stepAttention(ws, [mk("working", "/别的目录")]), null);
  // 子目录也算（工作区内运行的终端）
  assert.equal(stepAttention(ws, [mk("working", `${ws.worktreePath}/sub`)]), "working");
  // confirm 最优先；working 次之；done 不被中途正文冒充
  assert.equal(stepAttention(ws, [mk("done"), mk("confirm")]), "confirm");
  assert.equal(stepAttention(ws, [mk("done"), mk("working")]), "working");
  assert.equal(stepAttention(ws, [mk("done")]), "done");
  // 进程在跑（非 shell）时的 done 不算「已跑完」
  assert.equal(stepAttention(ws, [mk("done", ws.worktreePath, { running: true, shell: false })]), null);
  assert.equal(stepAttention(ws, [mk("done", ws.worktreePath, { running: true, shell: true })]), "done");
});

test("Windows 路径方言：反斜杠 / 大小写 / verbatim 前缀都算同一工作区（isWindows 显式传入）", () => {
  const wt = String.raw`C:\Users\Me\ccode\workspaces\lit`;
  const cwd = "c:/users/me/ccode/workspaces/lit/sub";
  const busy = input({ cwd, attention: "working", running: true, runId: "r1" });
  assert.equal(stepAttention({ worktreePath: wt }, [busy], true), "working");
  assert.equal(workspaceAgentBusy(wt, [busy], true), true);
  assert.equal(workspaceHasLiveAgent(wt, [busy], true), true);
  assert.equal(
    projectRailStatus({ needsAttention: 0, roots: [wt], runs: [busy], isWindows: true }),
    "running",
  );
  const exact = input({ cwd: String.raw`\\?\C:\Users\Me\ccode\workspaces\lit`, runId: "r1" });
  assert.equal(runIdForPath([exact], wt.toLowerCase(), true), "r1");
  // 缺省（非 Windows 语义）保持大小写敏感
  assert.equal(stepAttention({ worktreePath: wt }, [busy]), null);
  assert.equal(runIdForPath([exact], wt.toLowerCase()), null);
  assert.equal(runIdForPath([exact], wt), "r1", "分隔符/verbatim 统一不依赖平台");
  // 段边界：lit2 不算 lit 内
  assert.equal(
    workspaceAgentBusy(wt, [input({ cwd: `${wt}2`, attention: "working" })], true),
    false,
  );
});

test("tabRunInput：标签刚开还没上报状态时用开标签时的 Agent / 目录 / 要接的会话，侧栏不闪「新对话」", async () => {
  const { tabRunInput } = await import("../src/run-overview.ts");
  const { openTabRows } = await import("../src/sidebar-chats.ts");
  const tab = {
    id: "t1",
    initialAgentId: "claude-code",
    initialCwd: "/p",
    initialTitle: "精读",
    resumeSessionId: "s1",
  };
  const input = tabRunInput(tab, undefined);
  assert.equal(input.agentId, "claude-code");
  assert.equal(input.sessionId, "s1");
  assert.equal(input.cwd, "/p");
  const rows = openTabRows({
    runs: [input],
    listed: new Set(["claude-code\ns1"]),
    focusedTabId: "t1",
    folderOf: () => null,
  });
  assert.deepEqual(rows, []);
  // 上报之后以上报的为准（接上了别的会话、或还没认出会话）
  const reported = tabRunInput(tab, {
    title: "x",
    agentId: "claude-code",
    model: "",
    cwd: "/p",
    running: true,
    shell: false,
    attention: null,
    runId: null,
    sessionId: null,
  });
  assert.equal(reported.sessionId, null);
});

test("stepHeldActiveByAgent：已保存的步骤终端停在提示符上不算进行中", () => {
  const ws = "/ccode/workspaces/lit-search";
  const idle = input({ cwd: ws, running: true, shell: false, attention: "done" });
  const working = input({ cwd: ws, running: true, shell: false, attention: "working" });
  assert.equal(stepHeldActiveByAgent(ws, true, [idle]), false);
  assert.equal(stepHeldActiveByAgent(ws, true, [working]), true);
  // 没保存过：进程活着就算进行中（中途提交时圆不提前变待评审）
  assert.equal(stepHeldActiveByAgent(ws, false, [idle]), true);
});

test("stepStopTab：只挑这一步工作区里还开着的 AI，忙的优先；shell 与别处的不算", () => {
  const ws = { worktreePath: "/repo/.worktrees/outline" };
  assert.equal(stepStopTab(undefined, [input({ running: true })]), null);
  assert.equal(
    stepStopTab(ws, [
      input({ tabId: "shell", cwd: "/repo/.worktrees/outline", running: true, shell: true }),
      input({ tabId: "other", cwd: "/repo/.worktrees/draft", running: true }),
      input({ tabId: "exited", cwd: "/repo/.worktrees/outline", running: false }),
    ]),
    null,
  );
  assert.equal(
    stepStopTab(ws, [
      input({ tabId: "idle", cwd: "/repo/.worktrees/outline", running: true, attention: "done" }),
      input({ tabId: "busy", cwd: "/repo/.worktrees/outline/sub", running: true, attention: "working" }),
    ]),
    "busy",
  );
  assert.equal(
    stepStopTab(ws, [input({ tabId: "idle", cwd: "/repo/.worktrees/outline", running: true })]),
    "idle",
  );
});

test("runIdForPath：忽略只读温热历史预览标签（preview），不与同目录活跃运行冲突", () => {
  const dir = "/repo/main";
  const active = input({ tabId: "t-live", cwd: dir, running: true, runId: "run-live" });
  const warmPreview = input({ tabId: "t-prev", cwd: dir, running: false, runId: "run-old", preview: true });
  assert.equal(runIdForPath([active, warmPreview], dir), "run-live");
  assert.equal(runIdForPath([warmPreview], dir), null);
});

test("失败和被停下的一轮不说成「本轮已答完」", () => {
  const live = { running: true, attention: "done" as const };
  assert.equal(runTabState(input(live)).label, "本轮已答完");
  assert.equal(runTabState(input({ ...live, turnCancelled: true })).label, "本轮已中断");
  const failed = runTabState(input({ ...live, blocker: { kind: "turn_failed", text: "AI 这一轮没有做完：额度用完了", phone: "notify" } }));
  assert.equal(failed.kind, "awaiting");
  assert.equal(failed.label, "本轮未完成");
});
