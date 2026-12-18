import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBlindComparisonCard,
  classifyCacheImpact,
  computeSpaceLayout,
  isPendingReviewReadonly,
  toggleListVsMultiLayout,
} from "../src/space-layout.ts";

test("四宽度表驱动测试：1120 / 1280 / 1470 / 1920 自动计算 1/2/3 可见栏数", () => {
  const cases = [
    { width: 1120, rightOpen: true, members: 3, expectMax: 1, expectVisible: 1 },
    { width: 1280, rightOpen: false, members: 3, expectMax: 2, expectVisible: 2 },
    { width: 1470, rightOpen: false, members: 3, expectMax: 3, expectVisible: 3 },
    { width: 1470, rightOpen: true, members: 3, expectMax: 2, expectVisible: 2 },
    { width: 1920, rightOpen: true, members: 3, expectMax: 3, expectVisible: 3 },
  ] as const;

  for (const c of cases) {
    const res = computeSpaceLayout({
      viewportWidth: c.width,
      rightPaneOpen: c.rightOpen,
      rightPaneWidth: 360,
      memberCount: c.members,
    });
    assert.equal(res.maxVisiblePanes, c.expectMax, `width=${c.width}, rightOpen=${c.rightOpen}`);
    assert.equal(res.visibleCount, c.expectVisible, `width=${c.width}, rightOpen=${c.rightOpen}`);
    assert.equal(res.hiddenMemberCount, c.members - c.expectVisible);
  }
});

test("R08 / R13：三栏切回列表再恢复多栏，成员名单与活跃状态完整保活不丢失", () => {
  const members = ["tab-main", "tab-lit", "tab-review"];
  const toList = toggleListVsMultiLayout({
    memberPaneIds: members,
    activeId: "tab-main",
    currentExtraPaneIds: ["tab-lit", "tab-review"],
  });
  assert.equal(toList.nextListMode, true);
  assert.deepEqual(toList.nextExtraPaneIds, []);
  assert.deepEqual(toList.preservedMembers, members);

  const backToMulti = toggleListVsMultiLayout({
    memberPaneIds: toList.preservedMembers,
    activeId: "tab-main",
    currentExtraPaneIds: toList.nextExtraPaneIds,
    maxVisiblePanes: 3,
  });
  assert.equal(backToMulti.nextListMode, false);
  assert.deepEqual(backToMulti.nextExtraPaneIds, ["tab-lit", "tab-review"]);
  assert.deepEqual(backToMulti.preservedMembers, members);
});

test("R07 与三级破缓存标注 + 盲审对照卡揭盲屏障", () => {
  assert.equal(isPendingReviewReadonly("pending_review"), true);
  assert.equal(isPendingReviewReadonly("frozen_candidate"), true);
  assert.equal(isPendingReviewReadonly("active_writable"), false);

  assert.equal(classifyCacheImpact({ fromEffort: "low", toEffort: "high" }).level, "full_rebuild");
  assert.equal(classifyCacheImpact({ fromEffort: "high", toEffort: "high", permissionChanged: true }).level, "partial");
  assert.equal(classifyCacheImpact({ fromEffort: "high", toEffort: "high" }).level, "none");

  const locked = buildBlindComparisonCard([
    { tabId: "r1", alias: "审稿A", submitted: true, summary: "建议补误差棒" },
    { tabId: "r2", alias: "审稿B", submitted: false, summary: "秘密草稿" },
  ]);
  assert.equal(locked.unlocked, false);
  assert.ok(!locked.items[0].visibleSummary.includes("补误差棒"));

  const open = buildBlindComparisonCard([
    { tabId: "r1", alias: "审稿A", submitted: true, summary: "建议补误差棒" },
    { tabId: "r2", alias: "审稿B", submitted: true, summary: "方法严谨" },
  ]);
  assert.equal(open.unlocked, true);
  assert.equal(open.items[0].visibleSummary, "建议补误差棒");
});
