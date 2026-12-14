import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeProjectSurfaceTab,
  projectSurfaceStorageKey,
  PROJECT_AGENTS_LABEL,
  projectTaskLabel,
  projectSurfaceTabsForMode,
  readProjectSurfaceTab,
} from "../src/project-surface.ts";

test("旧项目群重壳退休后，首页签名按项目类型显示且成员标签保持一致", () => {
  assert.equal(projectTaskLabel("coding"), "编程");
  assert.equal(projectTaskLabel("office"), "目标");
  assert.equal(projectTaskLabel("research"), "流程");
  assert.equal(PROJECT_AGENTS_LABEL, "成员");
});

test("project surface tabs normalize damaged and legacy group values to tasks", () => {
  assert.equal(normalizeProjectSurfaceTab("files"), "files");
  assert.equal(normalizeProjectSurfaceTab("agents"), "agents");
  assert.equal(normalizeProjectSurfaceTab("group", "research", true), "tasks");
  assert.equal(normalizeProjectSurfaceTab("chats"), "tasks");
  assert.equal(normalizeProjectSurfaceTab("schedules"), "schedules");
  assert.equal(normalizeProjectSurfaceTab("unknown"), "tasks");
  assert.equal(normalizeProjectSurfaceTab(null), "tasks");
});

test("全部项目同序：工作面 / 文件 / 定时任务 / 成员", () => {
  assert.deepEqual(projectSurfaceTabsForMode("office"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("research"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("coding"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("research", true), ["tasks", "files", "schedules", "agents"]);
  assert.equal(
    readProjectSurfaceTab("/repo/a", { getItem() { return "files"; } }, "office"),
    "files",
  );
});

test("project surface selection is per project and storage failures are safe", () => {
  const values = new Map<string, string>([[projectSurfaceStorageKey("/repo/a"), "files"]]);
  const storage = { getItem(key: string) { return values.get(key) ?? null; } };
  assert.equal(readProjectSurfaceTab("/repo/a", storage), "files");
  assert.equal(readProjectSurfaceTab("/repo/b", storage), "tasks");
  assert.equal(
    readProjectSurfaceTab("/repo/a", { getItem() { throw new Error("unavailable"); } }),
    "tasks",
  );
});
