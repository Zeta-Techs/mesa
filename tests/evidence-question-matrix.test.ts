import test from "node:test";
import assert from "node:assert/strict";
import { buildEvidenceQuestionGroup, draftClaimGuard, followupForInsufficient, type QuestionEvidence } from "../src/evidence-question-matrix.ts";
import { checkOutline } from "../src/outline-check.ts";

const rows: QuestionEvidence[] = [
  { evidenceId: "A", questionId: "q", sourceId: "paper-a", datasetId: "d1", relation: "supports", strength: "fulltext", conditions: { material: "甲", load: 10, duration: "100 h" }, sourceLocation: "p.8" },
  { evidenceId: "B", questionId: "q", sourceId: "paper-b", datasetId: "d2", relation: "not-comparable", strength: "fulltext", conditions: { material: "乙", load: 100, duration: "20 h" }, sourceLocation: "表 1" },
  { evidenceId: "C", questionId: "q", sourceId: "paper-c", datasetId: "d3", relation: "insufficient", strength: "abstract", conditions: {}, followupPath: "papers/to-fetch.md#C" },
  { evidenceId: "A2", questionId: "q", sourceId: "paper-a", datasetId: "d1", relation: "supports", strength: "fulltext", conditions: {}, sourceLocation: "补充材料" },
];

test("R44 A/B/C 样例按问题分组并合并同数据集", () => {
  const group = buildEvidenceQuestionGroup("q", rows);
  assert.deepEqual(group.independentEvidenceIds, ["A", "B", "C"]);
  assert.deepEqual(group.duplicateDatasetIds, ["A2"]);
  assert.ok(group.notes.some((note) => note.includes("重复报告")));
  assert.ok(group.notes.some((note) => note.includes("并列描述")));
  assert.equal(group.canDraft, false);
  assert.equal(followupForInsufficient(rows[2]), "papers/to-fetch.md#C");
});

test("R44 低证据或不可比较主张不能自动转写", () => {
  const group = buildEvidenceQuestionGroup("q", rows);
  assert.equal(draftClaimGuard(group, "较低负载使材料更耐久").allowed, false);
  const full = buildEvidenceQuestionGroup("q2", [{ ...rows[0], questionId: "q2" }]);
  assert.equal(draftClaimGuard(full, "材料甲在本条件下报告了保持率").allowed, true);
});

test("R44 大纲核对可选返回按问题矩阵", () => {
  const result = checkOutline({
    outline: "# 草稿",
    evidenceQuestionId: "q",
    evidenceRows: rows,
  });
  assert.deepEqual(result.evidenceGroup?.independentEvidenceIds, ["A", "B", "C"]);
  assert.equal(result.evidenceGroup?.canDraft, false);
});
