import test from "node:test";
import assert from "node:assert/strict";
import { draftCalibration, evaluateDraftCandidate, planDrafting, prepareWritingSections, preserveDraftEvidence, type DraftEvidence, type WritingDraftCandidate, type WritingDraftContext } from "../src/writing-draft.ts";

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
  const batch = candidate({ candidateId: "candidate-1", sectionId: "sec-1" });
  const blockedSection = candidate({ candidateId: "section-2", sectionId: "sec-2", mode: "section", baselineVersion: "old" });
  const sections = [batch, blockedSection].map((candidate) => ({ candidate, context }));
  for (const mode of ["section", "batch"] as const) {
    const plan = planDrafting(sections, mode);
    assert.deepEqual(plan.ready.map((row) => [row.candidateId, row.mode]), [["candidate-1", mode]]);
    assert.deepEqual(plan.stoppedSectionIds, ["sec-2"]);
  }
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
  assert.equal(evaluateDraftCandidate(candidate({ text: "<!-- words -->\n[待写]\n[@A2024; @B2024]" }), context).allowed, false);
});

test("R45 四档反馈分别记录写法与论断", () => {
  assert.deepEqual(draftCalibration("claim"), { styleApproved: false, claimsApproved: false });
  assert.deepEqual(draftCalibration("evidence"), { styleApproved: false, claimsApproved: false });
  assert.deepEqual(draftCalibration("expression"), { styleApproved: false, claimsApproved: true });
  assert.deepEqual(draftCalibration("style"), { styleApproved: true, claimsApproved: true });
});

test("R45 大纲只允许可写引文，单章、双语显式编号和重复标题均按稳定身份处理", () => {
  const plan = JSON.stringify([{ id: "S1", title: "测试条件" }]);
  const outline = "# 测试条件\n- C1：只陈述各自条件\n- 拟引用（可写）：[@A2024; @B2024]；仅线索：[@C2024]";
  const single = prepareWritingSections(outline, plan, "# 测试条件\n按条件报告 [@A2024; @B2024]");
  assert.deepEqual(single.sections[0].citationKeys, ["A2024", "B2024"]);
  assert.equal(single.candidates[0].sectionId, "S1");
  assert.deepEqual(single.candidates[0].citationKeys, ["A2024", "B2024"]);
  assert.equal(prepareWritingSections(outline, plan, "# Paper\n## [S1] Test Conditions\nA and B differ").candidates[0].sectionId, "S1");
  const keysOf = (line: string) => prepareWritingSections(`# 测试条件\n${line}`, plan, "").sections[0].citationKeys;
  assert.deepEqual(keysOf("- 可写正文（拟引用）：[@A2024]"), [], "写反的后端不认，这里也不先放行");
  assert.deepEqual(keysOf("- 拟引用——可写正文：[@A2024]；仅线索：[@C2024]"), ["A2024"]);
  const duplicate = prepareWritingSections(outline, plan, "# 测试条件\n甲\n# 测试条件\n乙");
  assert.deepEqual(duplicate.candidates.map(({ sectionId, text }) => [sectionId, text]), [["S1", ""], ["S1", ""]]);
  assert.equal(prepareWritingSections(outline, plan, "# New Section\nUnexpected text").candidates[0].sectionId, "");
});
