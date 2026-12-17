import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateReviewDelivery, replayFullReviewPath, type IndependentReviewReport, type ReviewDeliveryInput } from "../src/review-delivery-gate.ts";

const reports: IndependentReviewReport[] = [
  { reportId: "argument-r1", seat: "argument", revision: "r1", readonlyVerified: true, findings: [{ findingId: "f-a", seat: "argument", sectionId: "sec-1", note: "收窄因果措辞", claimIds: ["claim-1"], citationKeys: ["A2024"], sourceLocations: ["draft.md:8"] }] },
  { reportId: "evidence-r1", seat: "evidence", revision: "r1", readonlyVerified: true, findings: [{ findingId: "f-e", seat: "evidence", sectionId: "sec-2", note: "补原文页码", claimIds: ["claim-2"], citationKeys: ["B2024"], sourceLocations: ["draft.md:22"] }] },
];

const base: ReviewDeliveryInput = {
  reports,
  decisions: [{ findingId: "f-a", action: "modify", note: "改为条件性表述" }, { findingId: "f-e", action: "accept" }],
  requiredRevision: "r1",
  unchangedSectionIds: ["sec-3"],
  delivery: {},
};

test("R46 V46A 两席意见可逐条采纳并回原文，未修改章节保留结果", () => {
  const result = evaluateReviewDelivery(base);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.adopted.map((row) => [row.findingId, row.sectionId, row.claimIds, row.citationKeys]), [
    ["f-a", "sec-1", ["claim-1"], ["A2024"]],
    ["f-e", "sec-2", ["claim-2"], ["B2024"]],
  ]);
  assert.equal(result.adopted[0]?.note, "改为条件性表述");
  assert.deepEqual(result.preservedSectionIds, ["sec-3"]);
});

test("R46 V46A 新材料经作者确认后只提示关联主张和引用位置", () => {
  const result = evaluateReviewDelivery({
    ...base,
    newMaterial: { citationKeys: ["C2025"], authorConfirmed: true, affectedClaims: [{ claimId: "claim-1", sectionId: "sec-1", citationKeys: ["C2025"] }] },
  });
  assert.deepEqual(result.affectedClaimsForReview, [{ claimId: "claim-1", sectionId: "sec-1", citationKeys: ["C2025"] }]);
  assert.match(result.blockers.join("；"), /关联主张/);
});

test("R46 V46B 缺评审只标部分，其他投稿风险继续阻断", () => {
  const result = evaluateReviewDelivery({ ...base, reports: [reports[0]!], delivery: {} });
  assert.equal(result.status, "partial");
  assert.deepEqual(result.missingSeats, ["evidence"]);
  const blocked = evaluateReviewDelivery({ ...base, reports: [reports[0]!], delivery: { coreEvidenceMissing: true, strengthenedTone: true, failedDeclarations: true, deliveryFilesFailed: true } });
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.blockers.join("；"), /核心证据/);
  assert.match(blocked.blockers.join("；"), /语气/);
  assert.match(blocked.blockers.join("；"), /声明/);
  assert.match(blocked.blockers.join("；"), /交付文件/);
});

test("R46 V46B 旧版或只读校验失败不能冒充当前独立评审", () => {
  const result = evaluateReviewDelivery({ ...base, reports: [{ ...reports[0]!, readonlyVerified: false }, { ...reports[1]!, revision: "old" }] });
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.missingSeats, ["evidence"]);
  assert.equal(result.readonlyVerified, false);
});

test("R54 I21 双席意见、作者只带回第二条与补 C 后旧结果复核链闭环", () => {
  const fixture = JSON.parse(readFileSync("docs/mesa-next/Mesa-Interaction-Fixtures.json", "utf8")) as { cases: { id: string; status: string; expected: { extraExpertCalls: number; formalWrites: number } }[] };
  const i21 = fixture.cases.find((item) => item.id === "I21");
  assert.equal(i21?.status, "自动化已过");
  assert.deepEqual(i21?.expected, { extraExpertCalls: 2, formalWrites: 0, outcome: "两条原始意见可读，草稿只新增第二条，旧结论标需复核，未经同意不再重跑" });
  const result = replayFullReviewPath({
    questionId: "q-stability",
    firstRoundCalls: 2,
    formalWrites: 0,
    selectedFindingId: "finding-b",
    addedMaterialCitationKey: "C2025",
    oldResultRevision: "review-r1",
    currentRevision: "review-r2",
    authorConfirmedNewMaterial: true,
  });
  assert.deepEqual(result, {
    questionId: "q-stability",
    firstRoundCalls: 2,
    formalWrites: 0,
    rerunCalls: 0,
    selectedFindingId: "finding-b",
    oldResultNeedsReview: true,
    affectedCitationKeys: ["C2025"],
    traceable: true,
  });
});
