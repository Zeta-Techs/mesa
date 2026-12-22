import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 对话管理页列表稳定性（2026-11-26 用户：鼠标在列表上滑会自己往上跑，「更多」菜单点不出来在闪）
const src = readFileSync(new URL("../src/pages/SessionsPage.tsx", import.meta.url), "utf8");

test("选中行滚进视野只在换了哪一段时触发，不随 8 秒轮询换对象触发", () => {
  const at = src.indexOf("scrollIntoView({ block: \"nearest\" })");
  assert.ok(at > 0);
  const deps = src.slice(at, at + 200).match(/\}, \[([^\]]*)\]\);/)?.[1];
  assert.equal(deps, "selectedRowKey");
});

test("快筛与「更多」同组换行，勾上的次常用快筛写在「更多」按钮上，不往行里加格子", () => {
  const at = src.indexOf('data-testid="session-quick-filters"');
  assert.ok(at > 0);
  const group = src.slice(at, src.indexOf("范围浮层：展开时", at));
  assert.match(group, /shrink-0/);
  assert.match(group, /QUICK_FILTERS\.filter\(\(f\) => PRIMARY_QUICK\.has\(f\.id\)\)/);
  assert.match(group, /activeMore\.length === 0\s*\? "更多"/);
});

test("列表行首行定高，悬停换出 28px 操作钮时行高不变", () => {
  assert.match(src, /<div className="flex h-6 min-w-0 items-center gap-1\.5">/);
});
