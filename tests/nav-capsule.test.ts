import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  cycleBrandState,
  enterChromeHidden,
  exitChromeHidden,
  resolveStartupNavMode,
  toggleChromeHiddenState,
} from "../src/nav-capsule.ts";

test("sidebar button cycles expanded → collapsed → hidden → expanded", () => {
  const expanded = {
    navCollapsed: false,
    chromeHidden: false,
    chromeHiddenReturnCollapsed: null,
  };
  const collapsed = cycleBrandState(expanded);
  assert.deepEqual(collapsed, { ...expanded, navCollapsed: true });
  const hidden = cycleBrandState(collapsed);
  assert.deepEqual(hidden, {
    navCollapsed: true,
    chromeHidden: true,
    chromeHiddenReturnCollapsed: true,
  });
  assert.deepEqual(cycleBrandState(hidden), expanded);
});

test("direct hidden toggle snapshots expanded state too", () => {
  const state = {
    navCollapsed: false,
    chromeHidden: false,
    chromeHiddenReturnCollapsed: null,
  };
  const hidden = toggleChromeHiddenState(state);
  assert.equal(hidden.chromeHidden, true);
  assert.equal(hidden.chromeHiddenReturnCollapsed, false);
  assert.deepEqual(toggleChromeHiddenState(hidden), state);
});

test("startup mode respects legacy preference when absent", () => {
  assert.equal(resolveStartupNavMode(undefined, false), "expanded");
  assert.equal(resolveStartupNavMode(undefined, true), "collapsed");
  assert.equal(resolveStartupNavMode("hidden", false), "hidden");
  assert.equal(resolveStartupNavMode("unknown", true), "collapsed");
});

test("entering hidden twice does not overwrite restore snapshot", () => {
  const first = enterChromeHidden({
    navCollapsed: true,
    chromeHidden: false,
    chromeHiddenReturnCollapsed: null,
  });
  assert.deepEqual(
    enterChromeHidden({ ...first, navCollapsed: false }),
    { ...first, navCollapsed: false },
  );
  assert.equal(exitChromeHidden(first).navCollapsed, true);
});

test("侧栏左下角工具菜单合并技能与 MCP 为单一「工具库」（skills）", () => {
  const navSrc = readFileSync(new URL("../src/navigation.ts", import.meta.url), "utf8");
  assert.match(navSrc, /export const RAIL_TOOL_ITEMS/);
  assert.match(navSrc, /\{\s*id:\s*"skills",\s*label:\s*"工具库",\s*Icon:\s*NAV_ICONS\.tools,\s*matchPages:\s*\["skills",\s*"mcp"\]/);
});
