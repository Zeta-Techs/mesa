import test from "node:test";
import assert from "node:assert/strict";
import {
  assignMemberAvatars,
  hasPipelineGroup,
  shortStepName,
} from "../src/project-group.ts";
import {
  defaultProjectSurfaceTab,
  normalizeProjectSurfaceTab,
  projectSurfaceTabsForMode,
  readProjectSurfaceTab,
} from "../src/project-surface.ts";

test("hasPipelineGroup only enables pipeline metadata for pipelined research projects", () => {
  assert.equal(hasPipelineGroup("research", 5), true);
  assert.equal(hasPipelineGroup(undefined, 3), true);
  assert.equal(hasPipelineGroup("research", 0), false);
  assert.equal(hasPipelineGroup("coding", 4), false);
  assert.equal(hasPipelineGroup("office", 2), false);
});

test("project surface tabs normalize legacy group and retired research files tab to tasks", () => {
  assert.deepEqual(projectSurfaceTabsForMode("research", true), [
    "tasks",
    "schedules",
    "agents",
  ]);
  assert.equal(defaultProjectSurfaceTab("research", true), "tasks");
  assert.equal(normalizeProjectSurfaceTab(null, "research", true), "tasks");
  assert.equal(normalizeProjectSurfaceTab("files", "research", true), "tasks");
  assert.equal(normalizeProjectSurfaceTab("group", "research", true), "tasks");
  assert.equal(normalizeProjectSurfaceTab("group", "research", false), "tasks");
  assert.equal(defaultProjectSurfaceTab("coding", true), "tasks");
  assert.equal(
    readProjectSurfaceTab("/repo/p", { getItem: () => null }, "research", true),
    "tasks",
  );
  assert.equal(
    readProjectSurfaceTab("/repo/p", { getItem: () => "group" }, "research", true),
    "tasks",
  );
});

test("shortStepName and assignMemberAvatars stay concise and collision-free", () => {
  assert.equal(shortStepName("文献检索与筛选"), "检索");
  assert.equal(shortStepName("文献精读与笔记"), "精读");
  assert.equal(shortStepName("综述大纲"), "大纲");
  assert.equal(shortStepName("综述初稿"), "初稿");
  assert.equal(shortStepName("润色与定稿"), "定稿");
  assert.equal(shortStepName("审稿意见回复（第2轮）"), "返修2");
  assert.equal(shortStepName("自定义非常长的步骤标题"), "自定义非");

  const avatars = assignMemberAvatars([
    { shortName: "分析A", name: "分析A" },
    { shortName: "分析B", name: "分析B" },
    { shortName: "分析C", name: "分析C" },
  ]);
  assert.equal(new Set(avatars).size, 3);
});
