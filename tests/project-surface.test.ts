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

test("旧项目群重壳与日常流程页退场后，科研显示高级流程且任务偏好标签保持一致", () => {
  assert.equal(projectTaskLabel("coding"), "编程");
  assert.equal(projectTaskLabel("office"), "目标");
  assert.equal(projectTaskLabel("research"), "高级流程");
  assert.equal(PROJECT_AGENTS_LABEL, "任务偏好");
});

test("project surface tabs normalize damaged, legacy group, and retired research files values to tasks", () => {
  assert.equal(normalizeProjectSurfaceTab("files", "coding"), "files");
  assert.equal(normalizeProjectSurfaceTab("files", "research"), "tasks");
  assert.equal(normalizeProjectSurfaceTab("agents"), "agents");
  assert.equal(normalizeProjectSurfaceTab("group", "research", true), "tasks");
  assert.equal(normalizeProjectSurfaceTab("chats"), "tasks");
  assert.equal(normalizeProjectSurfaceTab("schedules"), "schedules");
  assert.equal(normalizeProjectSurfaceTab("unknown"), "tasks");
  assert.equal(normalizeProjectSurfaceTab(null), "tasks");
});

test("科研项目收回独立文件页签（归入主对话右栏文件），编程与办公项目保留四签", () => {
  assert.deepEqual(projectSurfaceTabsForMode("office"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("coding"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("research"), ["tasks", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("research", true), ["tasks", "schedules", "agents"]);
  assert.equal(
    readProjectSurfaceTab("/repo/a", { getItem() { return "files"; } }, "office"),
    "files",
  );
  assert.equal(
    readProjectSurfaceTab("/repo/r", { getItem() { return "files"; } }, "research"),
    "tasks",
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
