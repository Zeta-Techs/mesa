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
import { PROJECT_ENTRY } from "../src/project-kind.ts";

test("第一个页签名同侧栏入口行：编程团「编程」，办公团与记过目标的科研「目标」", () => {
  assert.equal(projectTaskLabel("coding"), PROJECT_ENTRY.coding.label);
  assert.equal(projectTaskLabel("office"), PROJECT_ENTRY.goals.label);
  assert.equal(projectTaskLabel("research"), PROJECT_ENTRY.goals.label);
  assert.equal(PROJECT_AGENTS_LABEL, "成员");
});

test("project surface tabs normalize damaged values to tasks", () => {
  assert.equal(normalizeProjectSurfaceTab("files"), "files");
  assert.equal(normalizeProjectSurfaceTab("agents"), "agents");
  // 「对话」页签已撤（对话挂进侧栏项目树），旧值回落默认
  assert.equal(normalizeProjectSurfaceTab("chats"), "tasks");
  assert.equal(normalizeProjectSurfaceTab("schedules"), "schedules");
  assert.equal(normalizeProjectSurfaceTab("unknown"), "tasks");
  assert.equal(normalizeProjectSurfaceTab(null), "tasks");
});

test("三种团同序：工作面 / 文件 / 定时任务 / 成员", () => {
  assert.deepEqual(projectSurfaceTabsForMode("office"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("research"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("coding"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("research", true), ["group", "files", "schedules", "agents"]);
  assert.equal(normalizeProjectSurfaceTab("files", "office"), "files");
  assert.equal(
    readProjectSurfaceTab("/repo/a", {
      getItem() {
        return "files";
      },
    }, "office"),
    "files",
  );
});

test("project surface selection is per project and storage failures are safe", () => {
  const values = new Map<string, string>([
    [projectSurfaceStorageKey("/repo/a"), "files"],
  ]);
  const storage = {
    getItem(key: string) {
      return values.get(key) ?? null;
    },
  };
  assert.equal(readProjectSurfaceTab("/repo/a", storage), "files");
  assert.equal(readProjectSurfaceTab("/repo/b", storage), "tasks");
  assert.equal(
    readProjectSurfaceTab("/repo/a", {
      getItem() {
        throw new Error("unavailable");
      },
    }),
    "tasks",
  );
});
