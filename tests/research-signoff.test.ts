import assert from "node:assert/strict";
import test from "node:test";
import {
  acquireResearchPaneMount,
  bindCandidateToLock,
  buildBatchReworkOrder,
  createSignoffTargetLock,
  deriveStepAdoptionDisplay,
  formatAsideCarryToSignoff,
  isSignoffInboxItem,
  isStepSavedToRoot,
  releaseResearchPaneMount,
  resolveLedgerReadRoots,
  resolveLedgerWriteRoot,
  signoffInboxCount,
  stepAdoptionDisplayLabel,
} from "../src/research-signoff.ts";
import { stepDataRoots } from "../src/step-flow.ts";
import { inboxCategoryOf } from "../src/inbox.ts";

test("R12：保存步骤后回头修改待获取文献清单，必须锚定项目根台账，绝不落进旧隔离副本", () => {
  const projectRoot = "/proj/review";
  const oldWt = "/proj/.worktrees/lit-search";

  // 1. 保存前（未合并且活跃）写到隔离工作副本，读源为 [工作副本, 项目根]
  assert.equal(
    resolveLedgerWriteRoot({ projectRoot, dataWsPath: oldWt, saved: false, workspaceStatus: "active", mergedAt: null }),
    oldWt,
  );
  assert.deepEqual(
    resolveLedgerReadRoots({ projectRoot, dataWsPath: oldWt, saved: false, workspaceStatus: "active", mergedAt: null }),
    [oldWt, projectRoot],
  );

  // 2. 保存后（无论 saved=true、runStatus=done、mergedAt 非空或工作区已归档）：读写均锚定项目根！
  for (const opts of [
    { projectRoot, dataWsPath: oldWt, saved: true, workspaceStatus: "active", mergedAt: null },
    { projectRoot, dataWsPath: oldWt, saved: false, runStatus: "done", workspaceStatus: "active", mergedAt: null },
    { projectRoot, dataWsPath: oldWt, saved: false, workspaceStatus: "active", mergedAt: "2026-12-14T10:00:00Z" },
    { projectRoot, dataWsPath: oldWt, saved: false, workspaceStatus: "archived", mergedAt: null },
  ]) {
    assert.equal(resolveLedgerWriteRoot(opts), projectRoot);
    assert.deepEqual(resolveLedgerReadRoots(opts), [projectRoot]);
  }

  // 3. stepDataRoots 同步守住 mergedAt 已合并工作区不回落旧副本
  assert.deepEqual(
    stepDataRoots({ status: "active", worktreePath: oldWt, mergedAt: "2026-12-14T10:00:00Z" }, "review", projectRoot),
    [projectRoot],
  );
});

test("签字台锁定对象 {dataWs, versionId, candidateId} 不可变，不随聚焦切换漂移", () => {
  const lock = createSignoffTargetLock({
    projectRoot: "/proj/a",
    stepName: "综述初稿",
    dataWsId: "ws-draft",
    dataWsPath: "/proj/.wt/draft",
    versionId: "feat/draft",
    saved: false,
  });
  const bound = bindCandidateToLock(lock, "cand-1234567890");
  assert.equal(bound.dataWsPath, "/proj/.wt/draft");
  assert.equal(bound.candidateId, "cand-1234567890");
  assert.throws(() => {
    (bound as { dataWsPath: string | null }).dataWsPath = "/proj/.wt/other-pane";
  });
});

test("同屏单挂载互锁：同一项目不允许同时挂出两处科研签字写者，释放后可接管", () => {
  const first = acquireResearchPaneMount("/proj/x", "run-right-pane");
  assert.equal(first.granted, true);
  const second = acquireResearchPaneMount("/proj/x", "project-group");
  assert.equal(second.granted, false);
  assert.equal(second.owner, "run-right-pane");
  releaseResearchPaneMount("/proj/x", "run-right-pane");
  const after = acquireResearchPaneMount("/proj/x", "project-group");
  assert.equal(after.granted, true);
  releaseResearchPaneMount("/proj/x", "project-group");
});

test("批量返工单汇总勾选核验项、侧边带回意见与手工补充，收件箱正确统计待你签", () => {
  const lock = createSignoffTargetLock({
    projectRoot: "/proj/a",
    stepName: "结果分析",
    dataWsId: "ws-1",
    dataWsPath: "/proj/.wt/ana",
    candidateId: "abcdef123456",
  });
  const asideNote = formatAsideCarryToSignoff({
    question: "表 2 的 p 值为什么变了？",
    answer: "原始脚本用了双尾检验，正文漏写了样本量 n=48。",
    stepName: "结果分析",
  });
  assert.match(asideNote, /侧边复核/);
  const order = buildBatchReworkOrder({
    lock,
    selectedChecks: [
      { id: "REF-1", kind: "citation_resolve", status: "blocked", title: "缺少 @Ghost2025", target: { file: "manuscript/draft.md", line: 12 } },
    ],
    asideNotes: [asideNote],
    manualNote: "顺便核对图 3 单位",
  });
  assert.match(order, /锁定候选 abcdef12/);
  assert.match(order, /\[拦下\] 缺少 @Ghost2025（manuscript\/draft\.md:12）/);
  assert.match(order, /表 2 的 p 值为什么变了/);
  assert.match(order, /补充意见：顺便核对图 3 单位/);

  assert.equal(inboxCategoryOf("signoff:ws-1"), "signoff");
  assert.equal(isSignoffInboxItem({ key: "signoff:ws-1" }), true);
  assert.equal(signoffInboxCount([{ key: "signoff:1" }, { key: "ready:2" }, { key: "lit:3" }]), 2);
});

test("T05 / A09：步骤采纳展示四态与 R12 写根护栏严格分离（归档未采纳写根回项目根，但展示为归档未采纳）", () => {
  // 1. 归档未采纳（status=archived, mergedAt=null）：写根护栏为 true（回退项目根），展示态为 archived_unadopted
  assert.equal(isStepSavedToRoot({ workspaceStatus: "archived", mergedAt: null }), true);
  assert.equal(
    deriveStepAdoptionDisplay({ workspaceStatus: "archived", mergedAt: null }),
    "archived_unadopted",
  );
  assert.equal(
    stepAdoptionDisplayLabel(deriveStepAdoptionDisplay({ workspaceStatus: "archived", mergedAt: null })),
    "归档未采纳",
  );

  // 2. 已采纳保留副本 & 已采纳并归档 & seedComplete：展示均为「已采纳」
  assert.equal(
    stepAdoptionDisplayLabel(
      deriveStepAdoptionDisplay({ workspaceStatus: "active", mergedAt: "2026-12-14T10:00:00Z" }),
    ),
    "已采纳",
  );
  assert.equal(
    stepAdoptionDisplayLabel(
      deriveStepAdoptionDisplay({ workspaceStatus: "archived", mergedAt: "2026-12-14T10:00:00Z" }),
    ),
    "已采纳",
  );
  assert.equal(
    stepAdoptionDisplayLabel(deriveStepAdoptionDisplay({ seedComplete: true, workspaceStatus: null })),
    "已采纳",
  );

  // 3. 活跃未合入 & 未开始
  assert.equal(
    stepAdoptionDisplayLabel(deriveStepAdoptionDisplay({ workspaceStatus: "active", mergedAt: null })),
    "独立副本进行中",
  );
  assert.equal(
    stepAdoptionDisplayLabel(deriveStepAdoptionDisplay({ workspaceStatus: null, mergedAt: null })),
    "未开始",
  );
});
