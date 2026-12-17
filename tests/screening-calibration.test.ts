import test from "node:test";
import assert from "node:assert/strict";
import { calibrateScreening, type CalibrationRecord } from "../src/screening-calibration.ts";

const base: CalibrationRecord[] = [
  { id: "a", title: "Same Study", doi: "10.1000/x", relevance: "high", decision: "included", fullText: "fulltext", reason: "直接相关" },
  { id: "b", title: "Same study", doi: "10.1000/x", relevance: "borderline", decision: "pending", fullText: "paywalled", reason: "需补全文" },
  { id: "c", title: "Boundary", relevance: "unknown", decision: "excluded", fullText: "abstract", reason: "人工排除", manualDecision: true },
];

test("R42 校准分开重复、全文缺口与纳排数字", () => {
  const preview = calibrateScreening(base, { targetCount: 5, changedRule: "条件" });
  assert.deepEqual(preview.duplicateGroups, [["a", "b"]]);
  assert.deepEqual(preview.affectedIds, ["b"]);
  assert.ok(!preview.affectedIds.includes("c"), "人工排除不进入规则变更预览");
  assert.equal(preview.includedCount, 1);
  assert.equal(preview.pendingCount, 1);
  assert.equal(preview.excludedCount, 1);
  assert.deepEqual(preview.missingFullTextIds, ["b"]);
  assert.ok(preview.notes.some((note) => note.includes("付费墙")));
  assert.ok(preview.notes.some((note) => note.includes("不自动凑数")));
});

