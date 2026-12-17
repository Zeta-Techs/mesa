import assert from "node:assert/strict";
import test from "node:test";
import { buildJointDeliveryReport, evaluateUpgradeRecovery, type DeliveryEvidence, type UpgradeRecoveryInput } from "../src/joint-delivery.ts";

const upgrade = (patch: Partial<UpgradeRecoveryInput> = {}): UpgradeRecoveryInput => ({
  projectId: "project-copy",
  oldVersion: "r39",
  newVersion: "r40",
  oldLinkAddressable: true,
  newLinkAddressable: true,
  sourceHash: "sha-old",
  restoredHash: "sha-old",
  unauthorizedWriteCount: 0,
  executionCount: 1,
  rollbackAvailable: true,
  projectRecoverable: true,
  nonResearchPathCovered: true,
  researchChainPathCovered: true,
  ...patch,
});

const evidence = (conclusion: DeliveryEvidence["conclusion"] = "automated_passed"): DeliveryEvidence => ({
  id: "V40A",
  taskId: "R40",
  version: "r40-test",
  environment: "Windows 11 / Node 22 / Rust stable",
  evidence: "合成副本回放与断言",
  conclusion,
});

test("R40 V40A 正常升级、旧链接与回退副本均可恢复", () => {
  const result = evaluateUpgradeRecovery(upgrade());
  assert.equal(result.deliverable, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.oldLinksAddressable, true);
  assert.equal(result.noDataLoss, true);
});

test("R40 V40B 数据哈希变化阻断交付", () => {
  const result = evaluateUpgradeRecovery(upgrade({ restoredHash: "sha-new" }));
  assert.equal(result.deliverable, false);
  assert.ok(result.blockers.some((item) => item.includes("数据丢失")));
});

test("R40 V40B 未授权写入、重复执行和无回退点全部阻断", () => {
  const result = evaluateUpgradeRecovery(upgrade({ unauthorizedWriteCount: 1, executionCount: 2, rollbackAvailable: false }));
  assert.equal(result.deliverable, false);
  assert.equal(result.blockers.length, 3);
});

test("R40 V40B 缺少非科研或本批链路时不可交付", () => {
  const result = evaluateUpgradeRecovery(upgrade({ nonResearchPathCovered: false }));
  assert.equal(result.pathsCovered, false);
  assert.equal(result.deliverable, false);
});

test("R40 V40A 聚合版本、环境、证据和结论", () => {
  const report = buildJointDeliveryReport([evidence(), { ...evidence(), id: "V40B", conclusion: "automated_passed" }], upgrade());
  assert.equal(report.deliverable, true);
  assert.equal(report.verifiedCount, 2);
  assert.equal(report.pendingCount, 0);
  assert.equal(report.conclusion, "可交付");
  assert.equal(report.evidence[0]?.environment, "Windows 11 / Node 22 / Rust stable");
});

test("R40 V40B 待实机或未验证能力如实保留并阻断交付", () => {
  const report = buildJointDeliveryReport([evidence("pending_user"), evidence("pending_real_environment"), evidence("unverified")], upgrade());
  assert.equal(report.deliverable, false);
  assert.equal(report.pendingCount, 3);
  assert.equal(report.blockedCount, 0);
  assert.equal(report.conclusion, "不可交付");
});

test("R40 V40B 空验收表 fail closed", () => {
  const report = buildJointDeliveryReport([], upgrade());
  assert.equal(report.deliverable, false);
  assert.equal(report.conclusion, "不可交付");
});
