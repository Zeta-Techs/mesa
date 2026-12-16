import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAppInboxItems, type AppInboxSnapshotDto } from "../src/inbox-aggregate.ts";
import type { Profile, WorkspaceDto } from "../src/types.ts";

test("buildAppInboxItems 聚合冲突、待确认、可合并、待核验、配置报错与缺失 Git 并按规则去重", () => {
  const wsConflict = {
    id: "ws-1",
    name: "步骤一",
    status: "active",
    worktreePath: "/proj/.wt/s1",
    repoPath: "/proj",
  } as WorkspaceDto;
  const wsReady = {
    id: "ws-2",
    name: "步骤二",
    status: "active",
    worktreePath: "/proj/.wt/s2",
    repoPath: "/proj",
  } as WorkspaceDto;
  const wsArtifacts = {
    id: "ws-3",
    name: "步骤三",
    status: "active",
    worktreePath: "/proj/.wt/s3",
    repoPath: "/proj",
  } as WorkspaceDto;

  const snapshot: AppInboxSnapshotDto = {
    projects: [{ path: "/proj", name: "测试课题" }],
    workspaces: [wsConflict, wsReady, wsArtifacts],
    health: {
      "ws-1": { conflict: true, staleBase: true, readyToMerge: false },
      "ws-2": { conflict: false, staleBase: false, readyToMerge: true },
      "ws-3": { conflict: false, staleBase: false, readyToMerge: false },
    },
    artifactReady: [
      { workspaceId: "ws-2", workspaceName: "步骤二", repoName: "测试课题" }, // 已 readyToMerge，应跳过防重复
      { workspaceId: "ws-3", workspaceName: "步骤三", repoName: "测试课题" },
    ],
    schedules: [],
    helpRequests: [],
  };

  const items = buildAppInboxItems({
    snapshot,
    terminalRunInputs: [
      {
        tabId: "t1",
        runId: "r1",
        title: "Agy",
        cwd: "/proj",
        running: true,
        attention: "confirm",
      },
    ],
    sessions: [],
    liveTail: {},
    helpDismissed: {},
    skillAdaptJobs: {},
    profileIssues: {
      p1: { name: "Claude", reason: "密钥无效" },
      deleted: { name: "已删", reason: "忽略" },
    },
    profiles: [{ id: "p1", name: "Claude", agent: "claude-code", models: [] } as Profile],
    depCheck: {
      git: { status: "missing", version: null, path: null },
      node: { status: "ok", version: "22.0.0", path: "/usr/bin/node" },
      python: { status: "ok", version: "3.12", path: "/usr/bin/python3" },
      quarto: { status: "ok", version: "1.6", path: "/usr/bin/quarto" },
    } as never,
    isWindows: false,
  });

  const keys = items.map((i) => i.key);
  assert.ok(keys.includes("conflict:ws-1"));
  assert.ok(items.find((i) => i.key === "conflict:ws-1")?.actionLabel === "重新同步");
  assert.ok(keys.includes("confirm:r1"));
  assert.ok(keys.includes("ready:ws-2"));
  assert.ok(!keys.includes("artifacts:ws-2"), "readyToMerge 已覆盖的工作区不重复报待核验");
  assert.ok(keys.includes("artifacts:ws-3"));
  assert.ok(keys.includes("profile:p1"));
  assert.ok(!keys.includes("profile:deleted"), "已删 profile 不进收件箱");
  assert.ok(keys.some((k) => k.startsWith("dep:")));
});

test("R28 / V28A & M17：一次定时运行在主对话与通知只计 1 个待办，500 行末尾报错折叠与重试均保留末行并可跳回修连接", async () => {
  const {
    buildRetryDraftWithTailErrorBudget,
    detectConnectionFailureRecoveryAction,
    foldLogKeepHeadAndTail,
  } = await import("../src/log-tail-excerpt.ts");
  const { buildUnifiedScheduleTodoAndDiagReport } = await import("../src/inbox-aggregate.ts");

  // 1. 同一轮定时运行同时命中 litWatch、schedule review 与 active worktree + 主对话回执 -> 只计 1 个待办
  const schedIso = "/proj/.wt/sched-run-9";
  const sched = {
    id: "sc-1",
    name: "每周文献巡检",
    projectRoot: "/proj",
    skill: "lit-watch",
    profileId: "p1",
    model: "claude-sonnet-4-5",
    frequency: "weekly",
    weekday: 1,
    hour: 9,
    minute: 0,
    enabled: true,
    lastRunAt: "2026-12-15T09:00:00",
    lastStatus: "ok",
    nextRunAt: "2026-12-22T09:00:00",
    grant: { network: "academic", budgetUsd: 0.5 },
    history: [
      {
        at: "2026-12-15T09:00:00",
        status: "ok",
        summary: "命中 3 篇新文献",
        newEntries: 3,
        noop: false,
        adopted: false,
        isolationPath: schedIso,
        runId: "run-sched-9",
      },
    ],
  } as never;

  const snapshot: AppInboxSnapshotDto = {
    projects: [{ path: "/proj", name: "测试课题" }],
    workspaces: [
      {
        id: "ws-sched-9",
        name: "每周文献巡检",
        status: "active",
        worktreePath: schedIso,
        repoPath: "/proj",
      } as WorkspaceDto,
    ],
    health: {
      "ws-sched-9": { conflict: false, staleBase: false, readyToMerge: true },
    },
    artifactReady: [],
    schedules: [sched],
    helpRequests: [],
  };

  const fixedNowMs = Date.parse("2026-12-15T10:00:00");
  const inboxItems = buildAppInboxItems({
    snapshot,
    terminalRunInputs: [],
    sessions: [],
    liveTail: {},
    helpDismissed: {},
    skillAdaptJobs: {},
    profileIssues: {},
    profiles: [],
    depCheck: null,
    isWindows: false,
    nowMs: fixedNowMs,
  });
  assert.equal(inboxItems.length, 1, "同一轮定时运行在收件箱不双计雷达/定时产物/工作区待评审");

  const unified = buildUnifiedScheduleTodoAndDiagReport({
    inboxItems,
    mainChatReceiptRunIds: ["run-sched-9"],
    schedules: [sched],
    now: new Date(fixedNowMs),
    timeZone: "Asia/Shanghai (UTC+08:00)",
  });
  assert.equal(unified.uniqueTodoKeys.length, 1, "主对话回执与通知收件箱对同一 runId 只计 1 个待办");
  assert.match(unified.scheduleOverviews[0]!.environmentLabel, /隔离工作树/);
  assert.match(unified.scheduleOverviews[0]!.nextRunWithTzLabel, /UTC\+08:00/);
  assert.match(unified.scheduleOverviews[0]!.catchupRuleLabel, /仅补跑最近 1 次/);
  assert.match(unified.scheduleOverviews[0]!.feeRuleLabel, /\$0\.50/);

  // 2. M17：500 行日志且第 500 行才是致命连接错误，折叠态与重试草稿均完整保留第 500 行
  const lines500 = Array.from({ length: 499 }, (_, i) => `[INFO] step ${i + 1}: processing batch payload...`);
  lines500.push("[FATAL] line-500: HTTP 401 Unauthorized - Invalid API key on gateway");
  const log500 = lines500.join("\n");

  const folded = foldLogKeepHeadAndTail(log500);
  assert.equal(folded.collapsed, true);
  assert.equal(folded.totalLines, 500);
  assert.equal(folded.omittedLineCount, 300);
  assert.match(folded.displayText, /step 1: processing/);
  assert.match(folded.displayText, /line-500: HTTP 401 Unauthorized/);

  const retryDraft = buildRetryDraftWithTailErrorBudget({
    commandOrTarget: "python scripts/lit_sync.py",
    rawOutput: log500,
    maxTotalChars: 4000,
    tailBudgetChars: 2200,
  });
  assert.match(retryDraft.promptText, /line-500: HTTP 401 Unauthorized/);
  assert.match(retryDraft.scopeNote, /开头.*末尾/);

  const connFix = detectConnectionFailureRecoveryAction(log500);
  assert.ok(connFix);
  assert.equal(connFix.fixDestination, "profiles");
  assert.match(connFix.tailErrorLine, /401 Unauthorized/);
});

test("R28 / V28B：睡眠、断网、重复通知、重复审批与后台失败均零自动重付费，诊断样本彻底脱敏无敏感字段", async () => {
  const { evaluateScheduleNoAutoRebillGuard } = await import("../src/schedule-tasks.ts");
  const { sanitizeDiagnosticSamplePayload } = await import("../src/log-tail-excerpt.ts");

  const billed = new Set(["run-sched-9"]);
  for (const trigger of [
    "sleep_wake",
    "network_restored",
    "duplicate_notification",
    "duplicate_approval",
    "background_failed",
  ] as const) {
    const res = evaluateScheduleNoAutoRebillGuard({
      trigger,
      candidateSlotOrRunId: trigger === "sleep_wake" ? "slot-unreviewed" : "run-sched-9",
      alreadyBilledIds: billed,
      hasUnreviewedPriorRun: true,
    });
    assert.equal(res.allowPaidLaunch, false);
    assert.equal(res.extraPaidRuns, 0);
  }

  const dirtyDiag = {
    event: "schedule_failed",
    apiKey: "sk-live-1234567890abcdef",
    headers: {
      Authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      Cookie: "session_id=xyz987; auth=secret",
    },
    endpoint: "https://gw.example.com/v1/chat?api_key=sk-query-secret999&mode=stream",
    stderr: "Failed with key sk-proj-abcdef1234567890 and Bearer mySecretToken12345",
  };
  const clean = sanitizeDiagnosticSamplePayload(dirtyDiag);
  const serialized = JSON.stringify(clean);
  assert.ok(!serialized.includes("sk-live-1234567890abcdef"));
  assert.ok(!serialized.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  assert.ok(!serialized.includes("session_id=xyz987"));
  assert.ok(!serialized.includes("sk-query-secret999"));
  assert.ok(!serialized.includes("sk-proj-abcdef1234567890"));
  assert.ok(!serialized.includes("mySecretToken12345"));
  assert.equal(clean.event, "schedule_failed");
});
