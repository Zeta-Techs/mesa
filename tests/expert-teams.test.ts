import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBuiltinTeams,
  buildPackTeam,
  buildRoleTeams,
  MEMBER_BOUNDARY_NEVER_LINE,
  NO_PIPELINE_CARDS,
  TEAM_REVIEWER_LINE,
  teamTagline,
} from "../src/expert-teams.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import type { TaskPackDto } from "../src/types.ts";

test("buildBuiltinTeams：覆盖全部内置流程模板，头像不撞字且携带成员边界与审稿人只读说明", () => {
  const teams = buildBuiltinTeams("initial", 1);
  assert.equal(teams.length, PIPELINE_TEMPLATES.length);
  assert.ok(teams.length >= 6);

  for (const team of teams) {
    assert.equal(team.source, "builtin");
    assert.ok(team.members.length > 0, `${team.name} 应至少有一位成员`);
    const avatars = team.members.map((m) => m.avatar);
    assert.equal(
      new Set(avatars).size,
      avatars.length,
      `${team.name} 成员头像不应撞字: ${avatars.join(",")}`,
    );
    for (const m of team.members) {
      assert.equal(m.neverLine, MEMBER_BOUNDARY_NEVER_LINE);
      assert.ok(m.roleSummary.length > 0, `${team.name} / ${m.name} 应有一句职责概括`);
      assert.ok(!m.roleSummary.startsWith("输入："), `${team.name} / ${m.name} 职责概括不应暴露原始任务书输入前缀`);
      assert.ok(m.briefOneLine.length > 0);
      assert.ok(!m.briefOneLine.includes("{skill:"), "简报摘要应展开 {skill:...} 占位");
    }
    assert.equal(team.reviewerLine, TEAM_REVIEWER_LINE);
    assert.ok(team.deliverableSummary.length > 0);
  }
});

test("buildBuiltinTeams：投稿与返修模板支持初投 / 返修轮次切换", () => {
  const initial = buildBuiltinTeams("initial", 1).find(
    (t) => t.id === "builtin:submission-rebuttal",
  );
  const revision = buildBuiltinTeams("revision", 2).find(
    (t) => t.id === "builtin:submission-rebuttal",
  );
  assert.ok(initial && revision);
  assert.notEqual(
    initial.members.map((m) => m.name).join("|"),
    revision.members.map((m) => m.name).join("|"),
  );
  assert.ok(
    revision.members.some((m) => m.name.includes("R2") || m.name.includes("返修") || m.name.includes("审稿")),
  );
});

test("buildPackTeam：任务包转换为专家团视图，统计要你定事项数并复用边界与审稿人口径", () => {
  const pack: TaskPackDto = {
    id: "custom-1",
    name: "我的实验小队",
    description: "按本课题 SOP 跑完实验与作图",
    category: "research",
    createdAt: "2026-12-02T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    steps: [
      {
        name: "数据清洗",
        brief: "清理异常样本并写清洗记录",
        skills: ["data-clean"],
        expectedArtifacts: ["output/clean.csv"],
        humanTasks: [{ id: "h1", title: "确认异常值阈值", kind: "decision", optional: false }],
      },
      {
        name: "出图定稿",
        brief: "绘制论文主图",
        skills: ["figure-forge"],
        expectedArtifacts: ["figures/fig1.pdf"],
        humanTasks: [],
      },
    ],
    bundledSkills: [],
  };
  const team = buildPackTeam(pack);
  assert.equal(team.id, "pack:custom-1");
  assert.equal(team.source, "pack");
  assert.equal(team.members.length, 2);
  assert.equal(team.humanTaskTotal, 1);
  assert.equal(team.members[0].neverLine, MEMBER_BOUNDARY_NEVER_LINE);
  assert.equal(team.reviewerLine, TEAM_REVIEWER_LINE);
  assert.match(team.deliverableSummary, /figures\/fig1\.pdf/);
});

test("NO_PIPELINE_CARDS", () => {
  assert.deepEqual(
    NO_PIPELINE_CARDS.map((c) => c.title),
    ["代码项目", "日常工作", "普通项目"],
  );
});

test("buildRoleTeams：项目专家团含研发与策划交付两套并行岗位团，角色权限与头像合法", () => {
  const teams = buildRoleTeams();
  assert.equal(teams.length, 2);
  const dev = teams.find((t) => t.id === "role:software-dev");
  const delivery = teams.find((t) => t.id === "role:project-delivery");
  assert.ok(dev && delivery);
  assert.equal(dev.source, "role");
  assert.equal(dev.workMode, "coding");
  assert.equal(delivery.workMode, "office");

  for (const t of teams) {
    assert.ok((t.roleExperts?.length ?? 0) >= 3);
    assert.equal(t.members.length, t.roleExperts?.length);
    const avatars = t.members.map((m) => m.avatar);
    assert.equal(new Set(avatars).size, avatars.length, `${t.name} 岗位头像不撞字`);
    assert.ok(t.members.some((m) => m.expertRole === "specialist"), `${t.name} 应含动手专家`);
    assert.ok(t.members.some((m) => m.expertRole === "advisor"), `${t.name} 应含只读顾问`);
    assert.ok(teamTagline(t).length > 0);
    for (const exp of t.roleExperts ?? []) {
      if (exp.role === "advisor") assert.equal(exp.permission, "discuss");
      else assert.equal(exp.permission, "work");
    }
  }
});

test("没有步骤的协作桌模板按栏位计数", () => {
  const slot = { alias: "评审", agentId: "codex", profileId: "", model: "", effort: "", canCommand: false, readonly: true, roleInstruction: "", blind: true };
  const pack = {
    id: "desk-test", name: "双模型对抗会审", description: "", params: [], steps: [],
    desk: { mode: "confirm", allowAllCommand: false, slots: [{ ...slot, alias: "主控", canCommand: true, readonly: false, blind: false }, slot, slot] },
  } as TaskPackDto;
  assert.equal(buildPackTeam(pack).deskPaneCount, 3);
  assert.equal(buildPackTeam({ ...pack, desk: null }).deskPaneCount, 0);
});
