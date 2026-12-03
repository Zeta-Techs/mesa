import assert from "node:assert/strict";
import test from "node:test";
import {
  isChatWorkMode,
  lockTeamFromConfig,
  projectKind,
  projectKindWithoutGoals,
  teamChoiceOf,
} from "../src/project-kind.ts";

test("项目归类：对话文件夹 / 编程团 / 办公团 / 研究流程团按档案卡现算", () => {
  assert.equal(projectKind({ workMode: "chat", stepCount: 3, goalCount: 2 }), "chat");
  assert.equal(projectKind({ workMode: "coding", stepCount: 0, goalCount: 0 }), "coding");
  assert.equal(projectKind({ workMode: "office", stepCount: 0, goalCount: 0 }), "goals");
  assert.equal(projectKind({ workMode: "research", stepCount: 5, goalCount: 0 }), "pipeline");
  // 老科研项目没套流程：记过目标按办公团显示，没记过就是对话文件夹
  assert.equal(projectKind({ workMode: "research", stepCount: 0, goalCount: 1 }), "goals");
  assert.equal(projectKind({ workMode: "research", stepCount: 0, goalCount: 0 }), "chat");
  // 缺省、未知值同科研
  assert.equal(projectKind({ workMode: null, stepCount: 0, goalCount: 0 }), "chat");
  assert.equal(projectKind({ workMode: "weird", stepCount: 2, goalCount: 0 }), "pipeline");
});

test("不用数目标就能定的直接给结果，没步骤的科研项目返回 null 等数目标", () => {
  assert.equal(projectKindWithoutGoals({ workMode: "coding", stepCount: 0 }), "coding");
  assert.equal(projectKindWithoutGoals({ workMode: "chat", stepCount: 0 }), "chat");
  assert.equal(projectKindWithoutGoals({ workMode: "research", stepCount: 4 }), "pipeline");
  assert.equal(projectKindWithoutGoals({ workMode: "research", stepCount: 0 }), null);
});

test("专家团选项按 work_mode 原值认，chat 不被归成科研", () => {
  assert.equal(isChatWorkMode(" chat "), true);
  assert.equal(isChatWorkMode("research"), false);
  assert.equal(teamChoiceOf("chat"), "chat");
  assert.equal(teamChoiceOf(undefined), "research");
  assert.equal(teamChoiceOf("office"), "office");
});

test("添加文件夹：档案卡已定的团照旧锁定，没定或写着 chat 的按对话文件夹", () => {
  assert.deepEqual(lockTeamFromConfig({ fileMode: "coding" }), { mode: "coding", locked: true });
  assert.deepEqual(lockTeamFromConfig({ fileMode: "research", stepCount: 3 }), { mode: "research", locked: true });
  assert.deepEqual(lockTeamFromConfig({ fileMode: "research", pipelineOptOut: true }), { mode: "research", locked: true });
  assert.deepEqual(lockTeamFromConfig({ fileMode: "research" }), { mode: "chat", locked: false });
  assert.deepEqual(lockTeamFromConfig({ fileMode: "chat" }), { mode: "chat", locked: false });
  assert.deepEqual(lockTeamFromConfig({ existingMode: "office", fileMode: "chat" }), { mode: "office", locked: true });
});
