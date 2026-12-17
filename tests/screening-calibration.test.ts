import test from "node:test";
import assert from "node:assert/strict";
import { calibrateScreening, pickHeterogeneousCalibrationSample, toCalibrationRecord } from "../src/screening-calibration.ts";
import { parseIncludedRecords, patchIncludedJson, removeReason, screeningCounts } from "../src/screening-review.ts";

test("R42 从纳入清单归一 DOI、读取人工决定、分开统计并预览出入规则", () => {
  const raw = JSON.stringify([
    { id: "a", title: "Same Study", doi: "https://dx.doi.org/10.1000/X", url: "https://example.org/a", relevance: "high", decision: "included", abstract: "found A", reason: "直接相关" },
    { id: "b", title: "Original Study", doi: "DOI:10.1000/x", relevance: "borderline", decision: "pending", fulltextStatus: "paywalled", screeningRule: "时长", reason: "需补全文" },
    { id: "c", title: "Boundary", relevance: "borderline", decision: "excluded", manualDecision: true, reason: "范围不符" },
    { id: "d", title: "Another Boundary", relevance: "borderline", decision: "included", screeningRule: "对照" },
    { id: "e", title: "Later Excluded", relevance: "borderline", decision: "included", screeningRule: "时长" },
  ]);
  const records = parseIncludedRecords(patchIncludedJson(raw, "e", "excluded", removeReason("范围不符")));
  const previews = records.map((row, index) => toCalibrationRecord(row, index === 0, false));
  const preview = calibrateScreening(previews, "时长");
  assert.equal(preview.duplicateGroups[0].basis, "DOI 10.1000/x");
  assert.deepEqual(preview.duplicateGroups[0].rows.map((row) => row.id), ["a", "b"]);
  assert.deepEqual(preview.affected.map((row) => row.id), ["b"]);
  assert.deepEqual(preview.decisions, { included: screeningCounts(records, 0).included, pending: 1, excluded: 2, unknown: 0 });
  assert.deepEqual(preview.fullText, { fulltext: 1, abstract: 0, paywalled: 1, missing: 3, unknown: 0 });
  assert.equal(records[4].manualDecision, true);
  assert.equal(records[1].decision, "pending");
});

test("R42 试筛覆盖重叠类别，确实缺样本才显示空缺", () => {
  const records = parseIncludedRecords(JSON.stringify([
    { id: "a", title: "High With No Abstract", relevance: "high" },
    { id: "b", title: "High With Abstract", relevance: "high", abstract: "abstract" },
    { id: "c", title: "Borderline", relevance: "borderline", abstract: "abstract" },
    { id: "d", title: "Counterexample", relevance: "low", abstract: "abstract" },
  ])).map((row) => toCalibrationRecord(row, false, false));
  const sample = pickHeterogeneousCalibrationSample(records);
  assert.deepEqual(sample.map(({ record }) => record?.id), ["b", "c", "d", "a"]);
  assert.equal(pickHeterogeneousCalibrationSample(records.slice(0, 3))[2].record, null);
});

test("R42 题名归一不会合并具有冲突 DOI 的同名条目", () => {
  const records = parseIncludedRecords(JSON.stringify([
    { id: "a", title: "Étude case" }, { id: "b", title: "Etude-case" },
    { id: "c", title: "Work", doi: "10.1000/c" }, { id: "d", title: "Work", doi: "10.1000/d" },
  ])).map((row) => toCalibrationRecord(row, false, false));
  assert.deepEqual(calibrateScreening(records, "").duplicateGroups.map(({ rows }) => rows.map((row) => row.id)), [["a", "b"]]);
});
