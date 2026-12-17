import test from "node:test";
import assert from "node:assert/strict";
import { buildExperienceBenchmarkReport, evaluateExperiencePath, type ExperiencePathInput } from "../src/experience-benchmark.ts";

const base = (id: ExperiencePathInput["id"], patch: Partial<ExperiencePathInput> = {}): ExperiencePathInput => ({
  id,
  projectId: "project-1",
  sessionId: `session-${id}`,
  draftKey: `project-1:${id}`,
  entryAvailable: true,
  projectScope: "C:/Mesa/fixture-project",
  currentProjectId: "project-1",
  filesVisible: true,
  draftEditable: true,
  ...patch,
});

test("R39 V39A 六条完整体验路径保留项目、会话和草稿归属", () => {
  const report = buildExperienceBenchmarkReport([
    base("first-start"),
    base("resume"),
    base("find-back"),
    base("independent-review"),
    base("mentor-review"),
    base("error-recovery"),
  ], []);
  assert.equal(report.allPathsReachable, true);
  assert.ok(report.paths.every((path) => path.projectPreserved && path.sessionPreserved && path.draftPreserved));
});

test("R39 V39B 慢连接、大目录和体检未完成仍保留文件与草稿", () => {
  for (const path of [
    evaluateExperiencePath(base("resume", { slowConnection: true, filesVisible: false })),
    evaluateExperiencePath(base("find-back", { largeDirectory: true, filesVisible: false })),
    evaluateExperiencePath(base("error-recovery", { healthCheckComplete: false, filesVisible: false })),
  ]) {
    assert.equal(path.filesRemainVisible, true);
    assert.equal(path.draftPreserved, true);
    assert.notEqual(path.outcome, "blocked");
  }
});

test("R39 V39B 旧项目慢响应不会覆盖当前选择", () => {
  const result = evaluateExperiencePath(base("find-back", { oldResponseProjectId: "project-old", filesVisible: true }));
  assert.equal(result.staleResponseDropped, true);
  assert.match(result.detail, /旧项目响应已丢弃/);
});

test("R39 性能记录只保留设备基准入口，不写墙钟断言", () => {
  const report = buildExperienceBenchmarkReport([base("first-start"), base("resume"), base("find-back"), base("independent-review"), base("mentor-review"), base("error-recovery")], [
    { scenario: "empty", operations: 8, visibleFiles: 0, visibleSessions: 1, notes: "空项目入口" },
    { scenario: "long", operations: 24, visibleFiles: 10000, visibleSessions: 500, notes: "长项目样本" },
    { scenario: "narrow", operations: 12, visibleFiles: 20, visibleSessions: 4, notes: "窄屏键盘路径" },
  ]);
  assert.equal(report.samples.length, 3);
  assert.equal(report.timingMeasurement, "manual_or_device_benchmark_required");
});
