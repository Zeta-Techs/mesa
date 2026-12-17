import test from "node:test";
import assert from "node:assert/strict";
import { checkOutline } from "../src/outline-check.ts";
import { evaluateDraftCandidate, planDrafting, preserveDraftEvidence, type DraftEvidence, type WritingDraftCandidate, type WritingDraftContext } from "../src/writing-draft.ts";

const evidence: DraftEvidence[] = [
  { evidenceId: "A", sourceId: "paper-a", citationKey: "A2024", sourceVersion: "v1", conditions: { material: "甲", load: 10, duration: "100 h" }, location: "p.8" },
  { evidenceId: "B", sourceId: "paper-b", citationKey: "B2024", sourceVersion: "v1", conditions: { material: "乙", load: 100, duration: "20 h" }, location: "表 1" },
];

const context: WritingDraftContext = {
  allowedSectionIds: ["sec-1", "sec-2"],
  allowedClaimIds: ["claim-narrow"],
  citationVersions: { A2024: "v1", B2024: "v1" },
  currentMaterialVersion: "v1",
  minWords: 4,
};

const candidate = (overrides: Partial<WritingDraftCandidate> = {}): WritingDraftCandidate => ({
  candidateId: "draft-1",
  sectionId: "sec-1",
  mode: "section",
  text: "材料甲与材料乙在各自条件下报告了保持率结果",
  claimIds: ["claim-narrow"],
  citationKeys: ["A2024", "B2024"],
  evidence,
  baselineVersion: "v1",
  ...overrides,
});

test("R45 V45A 收窄主张后的试写保留 A、B 条件和来源", () => {
  const carried = preserveDraftEvidence(evidence, ["A", "B"]);
  assert.deepEqual(carried.map((row) => [row.evidenceId, row.conditions, row.sourceVersion, row.location]), [
    ["A", { material: "甲", load: 10, duration: "100 h" }, "v1", "p.8"],
    ["B", { material: "乙", load: 100, duration: "20 h" }, "v1", "表 1"],
  ]);
  const decision = evaluateDraftCandidate(candidate(), context);
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.preservedEvidence.map((row) => row.evidenceId), ["A", "B"]);
});

test("R45 V45A 逐节与批量计划互不阻断", () => {
  const batch = candidate({ candidateId: "batch-1", mode: "batch", sectionId: "sec-1" });
  const blockedSection = candidate({ candidateId: "section-2", sectionId: "sec-2", mode: "section", baselineVersion: "old" });
  const plan = planDrafting([batch, blockedSection], context, "section");
  assert.deepEqual(plan.ready.map((row) => row.candidateId), []);
  assert.deepEqual(plan.stoppedSectionIds, ["sec-2"]);
  const batchPlan = planDrafting([batch, blockedSection], context, "batch");
  assert.deepEqual(batchPlan.ready.map((row) => row.candidateId), ["batch-1"]);
});

test("R45 V45B 材料变化只停止相关候选，旧稿不被覆盖", () => {
  const decision = evaluateDraftCandidate(candidate({ baselineVersion: "v2" }), context);
  assert.equal(decision.status, "stale");
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.affectedEvidenceIds, []);
  assert.match(decision.reasons.join("；"), /旧稿保持不变/);
});

test("R45 V45B 超范围、无效引用和字数不足均阻断", () => {
  const decision = evaluateDraftCandidate(candidate({
    text: "短",
    sectionId: "sec-out",
    claimIds: ["claim-wide"],
    citationKeys: ["missing2024"],
    evidence: [],
  }), context);
  assert.equal(decision.allowed, false);
  assert.match(decision.reasons.join("；"), /章节范围/);
  assert.match(decision.reasons.join("；"), /主张超出/);
  assert.match(decision.reasons.join("；"), /引用不在/);
  assert.match(decision.reasons.join("；"), /字数不足/);
});

test("R45 大纲核对可选返回写作候选门禁", () => {
  const result = checkOutline({ outline: "# 草稿", draftCandidate: candidate({ baselineVersion: "old" }), draftContext: context });
  assert.equal(result.draftDecision?.status, "stale");
  assert.equal(result.draftDecision?.allowed, false);
});

test("R45 大纲核对可选返回逐节或批量写作计划", () => {
  const result = checkOutline({ outline: "# 草稿", draftCandidates: [candidate()], draftMode: "section", draftContext: context });
  assert.deepEqual(result.draftPlan?.ready.map((row) => row.candidateId), ["draft-1"]);
});
