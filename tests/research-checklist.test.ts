/**
 * 科研项目主对话「清单」纯逻辑单元测试（T03，对应 docs/design-research-main-chat.md §03、§06.C、§11，验收 A04、A05）：
 * - F1 综述夹具：3 组事项、12 篇待确认、8 篇缺全文（与 missingToFetchWithFiles 同口径）、1 份待审报告；
 * - 读取或解析失败显式产出 status="error"，绝不伪装成 0 或「暂无」；
 * - 检索步锚定（即使右栏当前选中精读步或前置准备步，读源与计数仍锁定带文献人工事项的检索步，并遵守 R12 四态读源规则）；
 * - 科研主对话顶部单行提示判定（常态为 null，仅限流票据/运行或异常长作业/边算边写隔离需确认时提示）。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { HostJobAttemptDto, WriterIsolationAssessment } from "../src/host-jobs.ts";
import {
  computeMissingFulltextCount,
  deriveResearchChecklist,
  deriveResearchTopAlert,
  findLiteratureSearchStep,
  isBenignMissingLedgerError,
  resolveSearchStepReadRoots,
} from "../src/research-checklist.ts";
import { parseToFetchItems, toFetchItemKey } from "../src/step-flow.ts";
import type { ProjectStepDto } from "../src/types.ts";
import type { RecoveryTicketItem } from "../src/workspace-flow.ts";
import {
  createF1ReviewFixture,
  createF3WorkspacesFixture,
  type F3WorkspaceStateKey,
} from "./research-main-chat-fixtures.ts";

function matchPaperFilesOnDisk(projectRoot: string, toFetchText: string): (string | null)[] {
  const unchecked = parseToFetchItems(toFetchText).filter((it) => !it.done);
  return unchecked.map((it) => {
    const m = (it.url ?? "").match(/f1-inc-\d{3}/i) ?? it.title.match(/Candidate\s+(\d+)/i);
    if (!m) return null;
    const stem = m[0].toLowerCase().startsWith("f1-inc-")
      ? m[0].toLowerCase()
      : `f1-inc-${m[1]!.padStart(3, "0")}`;
    const candidate = `${stem}.pdf`;
    return existsSync(join(projectRoot, "papers", candidate)) ? `papers/${candidate}` : null;
  });
}

test("deriveResearchChecklist：F1 综述数据精确产出 3 组（12 篇待确认 / 8 篇缺全文 / 1 份待审报告）并支持扣除仅摘要", () => {
  const f1 = createF1ReviewFixture();
  try {
    const includedJsonText = readFileSync(
      join(f1.searchWorktreePath, "papers", "included.json"),
      "utf8",
    );
    const matched = matchPaperFilesOnDisk(f1.projectRoot, f1.toFetchText);
    assert.equal(computeMissingFulltextCount(f1.toFetchText, matched), 8);

    const snap = deriveResearchChecklist({
      projectRoot: f1.projectRoot,
      steps: f1.steps,
      workspaces: f1.workspaces,
      healthByWsId: {
        [f1.searchWorkspace.id]: { readyToMerge: true, conflict: false },
        [f1.notesWorkspace.id]: { readyToMerge: false, conflict: false },
      },
      includedJsonText,
      toFetchText: f1.toFetchText,
      matchedPaperFiles: matched,
      isWindows: f1.isWindows,
    });

    assert.equal(snap.status, "ready");
    assert.equal(snap.groupCount, 3);
    assert.equal(snap.includedCount, 96);
    assert.equal(snap.fulltextCount, 88);
    assert.equal(snap.abstractOnlyCount, 0);
    assert.equal(snap.pendingConfirmCount, 12);
    assert.equal(snap.missingFulltextCount, 8);
    assert.equal(snap.toFetchEntries.length, 11, "应停在 --- 分隔线前，不含跟进引用线索");
    assert.equal(
      snap.toFetchEntries.filter((e) => !e.done && !e.skipped).length,
      8,
      "待获取内联条目未完成数必须与 missingFulltextCount 完全一致",
    );
    assert.equal(snap.toFetchWriteRoot, f1.searchWorktreePath);
    assert.equal(snap.reviewCandidateCount, 1);
    assert.equal(snap.reviewCandidates[0]?.workspaceId, f1.searchWorkspace.id);
    assert.equal(snap.reviewCandidates[0]?.stepName, "文献检索与筛选");
    assert.equal(snap.error, null);

    // 标记 2 篇仅摘要后，缺全文由 8 降为 6；全部 8 篇标仅摘要且清空待确认后，仅剩 1 份待审报告 = 1 组
    const allSkipped = new Set(parseToFetchItems(f1.toFetchText).map(toFetchItemKey));
    const clearedRecords = f1.records.map((r) =>
      r.decision === "pending" ? { ...r, decision: "excluded" as const } : r,
    );
    const afterClear = deriveResearchChecklist({
      projectRoot: f1.projectRoot,
      steps: f1.steps,
      workspaces: f1.workspaces,
      healthByWsId: {
        [f1.searchWorkspace.id]: { readyToMerge: true, conflict: false },
      },
      includedJsonText: JSON.stringify(clearedRecords),
      toFetchText: f1.toFetchText,
      matchedPaperFiles: matched,
      skippedKeys: allSkipped,
      isWindows: f1.isWindows,
    });
    assert.equal(afterClear.pendingConfirmCount, 0);
    assert.equal(afterClear.missingFulltextCount, 0);
    assert.equal(afterClear.abstractOnlyCount, 8);
    assert.equal(afterClear.reviewCandidateCount, 1);
    assert.equal(afterClear.groupCount, 1);
  } finally {
    f1.cleanup();
  }
});

test("检索步定位与读源：不随前置步骤顺序或右栏选中步漂移，且遵守 F3 四种工作区状态的 R12 读源隔离", () => {
  const f1 = createF1ReviewFixture();
  const f3 = createF3WorkspacesFixture();
  try {
    // 即使第 0 步是没有文献人工事项的「课题立项与问题界定」，且用户在右栏选中第 2 步「文献精读与笔记」，检索步仍锚定在「文献检索与筛选」
    const prepStep: ProjectStepDto = {
      name: "课题立项与问题界定",
      workspaceName: "topic-framing",
      prompt: "明确综述边界",
      humanTasks: [{ title: "确认综述研究问题", timing: "after" }],
    };
    const stepsWithPrep = [prepStep, ...f1.steps];
    const match = findLiteratureSearchStep(stepsWithPrep);
    assert.equal(match?.step.name, "文献检索与筛选");
    assert.equal(match?.stepIndex, 1);
    assert.equal(match?.hasPendingTask, true);
    assert.equal(match?.hasPaywallTask, true);

    const includedJsonText = readFileSync(
      join(f1.searchWorktreePath, "papers", "included.json"),
      "utf8",
    );
    const snap = deriveResearchChecklist({
      projectRoot: f1.projectRoot,
      steps: stepsWithPrep,
      workspaces: f1.workspaces,
      healthByWsId: { [f1.searchWorkspace.id]: { readyToMerge: true, conflict: false } },
      includedJsonText,
      toFetchText: f1.toFetchText,
      matchedPaperFiles: matchPaperFilesOnDisk(f1.projectRoot, f1.toFetchText),
      isWindows: f1.isWindows,
    });
    assert.equal(snap.searchStepName, "文献检索与筛选");
    assert.equal(snap.searchStepIndex, 1);
    assert.equal(snap.searchWorkspaceId, f1.searchWorkspace.id);
    assert.equal(snap.missingFulltextCount, 8);

    // F3 四种工作区状态下的检索步读源顺序与项目 B 同名步骤隔离
    const stateKeys: F3WorkspaceStateKey[] = [
      "activeUnmerged",
      "savedKeepCopy",
      "savedArchived",
      "archivedUnadopted",
    ];
    for (const key of stateKeys) {
      const c = f3.projectA.cases[key];
      const resolved = resolveSearchStepReadRoots({
        projectRoot: f3.projectA.root,
        step: f3.projectA.configRead.config.steps[0]!,
        workspaces: [c.workspace, f3.projectB.activeWorkspace],
        isWindows: process.platform === "win32",
      });
      assert.deepEqual(resolved.readRoots, c.expectedReadRoots, `${c.label} 检索步读源不符合 R12`);
    }
  } finally {
    f1.cleanup();
    f3.cleanup();
  }
});

test("读取失败与语法损坏：显式标记为 status=error，绝不静默变成 0 组或 0 篇", () => {
  assert.equal(isBenignMissingLedgerError(new Error("读取失败: 系统找不到指定的文件。 (os error 2)")), true);
  assert.equal(isBenignMissingLedgerError(new Error("ENOENT: no such file or directory")), true);
  assert.equal(isBenignMissingLedgerError(new Error("清单文件缺失: papers/to-fetch.md")), false);
  assert.equal(isBenignMissingLedgerError(new Error("拒绝访问: papers/included.json")), false);
  assert.equal(isBenignMissingLedgerError(new Error("台账文件超过 8 MB 大小上限，已截断")), false);

  const readFailed = deriveResearchChecklist({
    projectRoot: "/tmp/proj",
    steps: [],
    workspaces: [],
    healthByWsId: {},
    includedJsonText: null,
    toFetchText: null,
    readError: "清单文件缺失: papers/to-fetch.md",
  });
  assert.equal(readFailed.status, "error");
  assert.match(readFailed.error ?? "", /papers\/to-fetch\.md/);

  const corruptJson = deriveResearchChecklist({
    projectRoot: "/tmp/proj",
    steps: [
      {
        name: "文献检索",
        workspaceName: "lit-search",
        prompt: "",
        humanTasks: [{ title: "确认待定文献", timing: "after" }],
      },
    ],
    workspaces: [],
    healthByWsId: {},
    includedJsonText: "{broken-json",
    toFetchText: null,
  });
  assert.equal(corruptJson.status, "error");
  assert.match(corruptJson.error ?? "", /papers\/included\.json/);
});

test("deriveResearchTopAlert：常态返回 null；仅限流票据、运行或异常长作业、隔离需确认时返回单行提示", () => {
  const normalIsolation: WriterIsolationAssessment = {
    tier: "unsandboxed_shell",
    hardIsolated: false,
    activeComputeCount: 0,
    concurrentDispatchAllowed: true,
    effectiveMode: "sandboxed_scoped",
    verifyAllowed: true,
    verifyBlockReason: null,
    warning: "当前无活跃受保护计算，按常规权限运行。",
    activeAttemptDirs: [],
  };
  assert.equal(
    deriveResearchTopAlert({ tickets: [], hostJobs: [], isolation: normalIsolation }),
    null,
    "无活跃计算时常规无沙箱会话属于常态，绝不出顶部提示",
  );

  const sampleJob: HostJobAttemptDto = {
    attemptId: "att-1",
    runId: "run-1",
    seq: 1,
    nonce: "n1",
    specDigest: "d1",
    projectRoot: "/tmp/p",
    label: "DFT-VN",
    state: "succeeded",
    targetKind: "local",
    targetNodeId: null,
    attemptDir: "/tmp/p/runs/1",
    resourceKeys: ["/tmp/p/runs/1"],
    supervisorPid: null,
    workloadPid: null,
    exitCode: 0,
    reason: "正常结束",
    lastProbeSummary: null,
    freezesDestructive: false,
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:10:00Z",
  };
  assert.equal(
    deriveResearchTopAlert({ tickets: [], hostJobs: [sampleJob], isolation: normalIsolation }),
    null,
    "已正常结束且无冻结的长作业不占顶部提示",
  );

  const ticket: RecoveryTicketItem = {
    ticketId: "tk-1",
    runId: "run-1",
    generation: 1,
    projectRoot: "/tmp/p",
    agentId: "claude-code",
    resumeAtMs: 1_000,
    status: "downgraded_manual",
    reason: "429 rate limit",
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const ticketAlert = deriveResearchTopAlert({ tickets: [ticket], hostJobs: [] });
  assert.equal(ticketAlert?.kind, "recovery_ticket");
  assert.match(ticketAlert?.text ?? "", /限流恢复票据 1 条待处理（1 条需人工确认）/);

  const runningAlert = deriveResearchTopAlert({
    tickets: [],
    hostJobs: [{ ...sampleJob, state: "running" }],
  });
  assert.equal(runningAlert?.kind, "host_job");
  assert.match(runningAlert?.text ?? "", /长作业运行 1/);

  const blockedIsolation: WriterIsolationAssessment = {
    ...normalIsolation,
    activeComputeCount: 1,
    concurrentDispatchAllowed: false,
    effectiveMode: "text_only_or_wait",
    warning: "有 1 个受保护计算在跑：默认禁止并发自动派工",
  };
  const isoAlert = deriveResearchTopAlert({
    tickets: [],
    hostJobs: [],
    isolation: blockedIsolation,
  });
  assert.equal(isoAlert?.kind, "isolation");
  assert.match(isoAlert?.text ?? "", /有计算在跑：当前对话的 AI 可能改到计算正在用的文件/);
});
