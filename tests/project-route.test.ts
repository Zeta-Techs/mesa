/**
 * R5 T19a 统一项目跳转归宿与旧深链缺失目标保护单测
 * （对应 docs/design-research-main-chat.md §03、§11 A42/A43、§12 与 Mesa-Next.md §02）：
 * 1. 科研项目与对话目录的日常跳转（主入口、概览、定时、清单、签字、步骤、商量后开工、文件）全部收敛到主对话 + 对应右栏模块；
 * 2. 编程项目与日常目标项目的目标评审、定时任务管理、显式项目管理与任务级偏好保留各自独立工作面无功能损失；
 * 3. 历史项目未登记或目录已被移动/删除/离线时，返回 `missing_project` 并给出明确说明，绝不静默新建同名空项目；
 * 4. 旧深链/研讨记录指向已删除的研究步骤时，安全回退到项目主对话与右栏概览，并提示缺失的具体步骤。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { planProjectDestination } from "../src/project-route-plan.ts";
import type { ProjectDto } from "../src/types.ts";

function makeProject(path: string, name: string, workMode: string): ProjectDto {
  return {
    id: `proj-${workMode}`,
    path,
    name,
    workMode,
    createdAt: "2026-12-16T08:00:00Z",
    lastOpenedAt: "2026-12-16T10:00:00Z",
    defaultAgent: "claude-code",
    defaultProfiles: {},
  };
}

test("T19a：科研项目各日常跳转入口统一落入主对话 + 右栏对应模块", () => {
  const researchProj = makeProject("C:\\Projects\\HER", "HER 综述", "research");
  const steps = [
    { name: "文献检索与筛选", workspaceName: "lit-search" },
    { name: "文献精读与笔记", workspaceName: "lit-notes" },
  ];

  const toMain = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: true,
    focus: "main",
    isWindows: true,
  });
  assert.equal(toMain.kind, "open_main_chat");
  assert.equal(toMain.rightPaneModule, null);

  const toSchedules = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: true,
    focus: "schedules",
    isWindows: true,
  });
  assert.equal(toSchedules.kind, "open_main_chat");
  assert.equal(toSchedules.rightPaneModule, "overview", "科研定时入口应收敛到右栏概览定时区");

  const toStep = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: true,
    focus: "step",
    stepName: "文献精读与笔记",
    carryText: "按盲审结论补充电子结构对照",
    steps,
    isWindows: true,
  });
  assert.equal(toStep.kind, "open_main_chat");
  assert.equal(toStep.rightPaneModule, "research");
  assert.equal(toStep.researchTab, "tasks");
  assert.deepEqual(toStep.resolvedStep, { index: 1, name: "文献精读与笔记" });
  assert.equal(toStep.carryText, "按盲审结论补充电子结构对照");
  assert.equal(toStep.triggerKickoff, false);

  const toKickoff = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: true,
    focus: "kickoff",
    stepName: "lit-search",
    steps,
    isWindows: true,
  });
  assert.equal(toKickoff.kind, "open_main_chat");
  assert.equal(toKickoff.triggerKickoff, true);
  assert.deepEqual(toKickoff.resolvedStep, { index: 0, name: "文献检索与筛选" });

  const toPdf = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: true,
    focus: "files",
    filePath: "C:\\Projects\\HER\\papers\\paper-01.pdf",
    fileLine: 12,
    isWindows: true,
  });
  assert.equal(toPdf.kind, "open_main_chat");
  assert.equal(toPdf.rightPaneModule, "files");
  assert.deepEqual(toPdf.previewFile, {
    path: "C:\\Projects\\HER\\papers\\paper-01.pdf",
    name: "paper-01.pdf",
    root: "C:\\Projects\\HER",
    line: 12,
  });
});

test("T19a：编程与日常目标项目保留独立工作面与显式高级设置入口", () => {
  const codingProj = makeProject("/repos/mesa", "Mesa 仓库", "coding");
  const officeProj = makeProject("/work/q4", "Q4 汇报", "office");

  const codingSchedules = planProjectDestination({
    projectRoot: codingProj.path,
    project: codingProj,
    dirExists: true,
    focus: "schedules",
  });
  assert.equal(codingSchedules.kind, "open_manage_page");
  assert.equal(codingSchedules.surfaceTab, "schedules");

  const officeGoal = planProjectDestination({
    projectRoot: officeProj.path,
    project: officeProj,
    dirExists: true,
    focus: "goal",
    taskId: "task-42",
  });
  assert.equal(officeGoal.kind, "open_manage_page");
  assert.equal(officeGoal.surfaceTab, "tasks");
  assert.equal(officeGoal.taskId, "task-42");

  const researchProj = makeProject("/research/her", "HER 综述", "research");
  const explicitManage = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: true,
    focus: "manage",
  });
  assert.equal(explicitManage.kind, "open_manage_page");
  assert.equal(explicitManage.surfaceTab, "tasks");
});

test("T19a & A42：未登记项目、目录已移走或步骤已删除时明确说明，绝不静默新建同名空项目", () => {
  const unregistered = planProjectDestination({
    projectRoot: "/moved/old-her",
    project: null,
    dirExists: false,
    focus: "main",
  });
  assert.equal(unregistered.kind, "missing_project");
  assert.equal(unregistered.reason, "unregistered");
  assert.match(unregistered.message, /未自动新建同名项目/);

  const researchProj = makeProject("/moved/old-her", "旧 HER 课题", "research");
  const movedDir = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: false,
    focus: "overview",
  });
  assert.equal(movedDir.kind, "missing_project");
  assert.equal(movedDir.reason, "dir_missing");
  assert.match(movedDir.message, /重新定位/);
  assert.match(movedDir.message, /未自动新建同名项目/);

  const deletedStep = planProjectDestination({
    projectRoot: researchProj.path,
    project: researchProj,
    dirExists: true,
    focus: "step",
    stepName: "已删除的旧步骤",
    steps: [{ name: "文献检索与筛选" }],
  });
  assert.equal(deletedStep.kind, "open_main_chat");
  assert.equal(deletedStep.rightPaneModule, "overview");
  assert.equal(deletedStep.resolvedStep, null);
  assert.match(deletedStep.missingTargetNotice ?? "", /已找不到步骤「已删除的旧步骤」/);
});
