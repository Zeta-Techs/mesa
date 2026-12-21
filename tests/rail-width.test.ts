import assert from "node:assert/strict";
import test from "node:test";
import {
  clampRailWidth,
  parseRailWidth,
  RAIL_AUTO_COLLAPSE_WIDTH,
  RAIL_DEFAULT_REM,
  resolveEffectiveRailCollapsed,
} from "../src/rail-width.ts";

test("侧栏宽度：14–26rem，按根字号算；窗口小时上限收到窗口宽的 40%", () => {
  assert.equal(clampRailWidth(100, 14), 196);
  assert.equal(clampRailWidth(900, 14), 364);
  assert.equal(clampRailWidth(300, 16), 300);
  assert.equal(clampRailWidth(360, 14, 800), 320, "800 宽的窗口最多 320");
  assert.equal(clampRailWidth(360, 14, 300), 196, "窗口再小也不窄过下限");
});

test("存档读回：坏值、没存过都回默认宽", () => {
  assert.equal(parseRailWidth(null, 14), RAIL_DEFAULT_REM * 14);
  assert.equal(parseRailWidth("abc", 14), RAIL_DEFAULT_REM * 14);
  assert.equal(parseRailWidth("280", 14), 280);
  assert.equal(parseRailWidth("9999", 14), 364);
});

test("窄窗自适应：≤860px 默认临时折起左栏且可临时覆写，恢复宽窗后回到用户偏好", () => {
  assert.equal(
    resolveEffectiveRailCollapsed({ userCollapsed: false, windowWidth: 720 }),
    true,
    "720 宽的窄窗默认自动收成图标态",
  );
  assert.equal(
    resolveEffectiveRailCollapsed({ userCollapsed: false, windowWidth: RAIL_AUTO_COLLAPSE_WIDTH }),
    true,
    "恰好等于窄窗阈值时同样自动折起",
  );
  assert.equal(
    resolveEffectiveRailCollapsed({ userCollapsed: false, windowWidth: 720, narrowOverride: false }),
    false,
    "用户在窄窗显式展开时遵循当次临时覆写",
  );
  assert.equal(
    resolveEffectiveRailCollapsed({ userCollapsed: true, windowWidth: 720, narrowOverride: false }),
    false,
    "原偏好为收起时在窄窗点展开也可临时打开",
  );
  assert.equal(
    resolveEffectiveRailCollapsed({ userCollapsed: false, windowWidth: 1280, narrowOverride: true }),
    false,
    "恢复宽窗后回落到用户的展开偏好，忽略窄窗临时覆写",
  );
  assert.equal(
    resolveEffectiveRailCollapsed({ userCollapsed: true, windowWidth: 1280, narrowOverride: false }),
    true,
    "恢复宽窗后保留用户原本的收起偏好",
  );
});
