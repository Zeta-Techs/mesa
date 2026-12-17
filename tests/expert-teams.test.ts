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
import {
  buildFlowTemplateComparison,
  buildSelectableTeamRoleSeats,
  executeSaveRolesToProject,
  filterAndSearchExpertTeams,
  inspectTeamDependencies,
  planTemporaryTeamUse,
  readRecentExpertTeamIds,
  recordRecentExpertTeamId,
} from "../src/expert-team-actions.ts";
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

test("R22 / V22A：按交付物检索专家团、列出技能/MCP 依赖缺项，并拆开临时使用与保存岗位", async () => {
  const builtin = buildBuiltinTeams("initial", 1);
  const roles = buildRoleTeams();
  const pack: TaskPackDto = {
    id: "ev-check",
    name: "证据核查组",
    description: "将文中数字与原始来源逐条对照",
    category: "research",
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
    params: [],
    scripts: [],
    mcp: ["zotero-mcp：核对本地题录"],
    steps: [
      {
        name: "原文核对",
        brief: "输入：papers/included.json\n逐条核查保持率定义与页码出处",
        skills: ["lit-search", "evidence-audit"],
        expectedArtifacts: ["reports/evidence-issues.md"],
        humanTasks: [],
      },
      {
        name: "统计复核",
        brief: "核查效应量与多重比较校正",
        skills: ["stat-check"],
        expectedArtifacts: ["reports/stat-audit.md"],
        humanTasks: [],
      },
    ],
    bundledSkills: [],
  };
  const all = [...builtin, ...roles, buildPackTeam(pack)];

  // 1. 按交付物检索
  const byDeliverable = filterAndSearchExpertTeams({
    teams: all,
    query: "evidence-issues.md",
    sourceFilter: "all",
  });
  assert.equal(byDeliverable.length, 1);
  assert.equal(byDeliverable[0].team.id, "pack:ev-check");
  assert.deepEqual(byDeliverable[0].matchedDeliverables, ["reports/evidence-issues.md"]);

  // 最近使用筛选与去重
  const memStore = new Map<string, string>();
  const storage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memStore.set(k, v);
    },
  };
  recordRecentExpertTeamId("role:project-delivery", storage);
  recordRecentExpertTeamId("pack:ev-check", storage);
  assert.deepEqual(readRecentExpertTeamIds(storage), ["pack:ev-check", "role:project-delivery"]);
  const recentMatches = filterAndSearchExpertTeams({
    teams: all,
    query: "",
    sourceFilter: "recent",
    recentTeamIds: readRecentExpertTeamIds(storage),
  });
  assert.deepEqual(
    recentMatches.map((m) => m.team.id),
    ["pack:ev-check", "role:project-delivery"],
  );

  // 2. 依赖与未配置缺项核查
  const dep = inspectTeamDependencies({
    team: buildPackTeam(pack),
    installedSkills: [{ id: "lit-search", name: "文献检索" }],
    installedMcps: [{ id: "other-mcp", name: "Other", enabled: true }],
  });
  assert.deepEqual(dep.requiredSkills, ["lit-search", "evidence-audit", "stat-check"]);
  assert.deepEqual(dep.missingSkills, ["evidence-audit", "stat-check"]);
  assert.deepEqual(dep.missingMcps, ["zotero-mcp"]);

  // 3. 临时使用两位核查：零项目岗位、流程、计划与项目类型修改
  const seats = buildSelectableTeamRoleSeats(buildPackTeam(pack));
  const tempPlan = planTemporaryTeamUse({
    team: buildPackTeam(pack),
    projects: [{ path: "/p/her", name: "HER 综述", workMode: "research" }],
    targetProjectPath: "/p/her",
    selectedSeatKeys: [seats[0].seatKey, seats[1].seatKey],
    focusNote: "核对表 2 保持率时长",
    inventory: { files: [], activeTasks: [], otherTasks: [] },
    declinedIndependentSession: false,
  });
  assert.equal(tempPlan.ok, true);
  assert.equal(tempPlan.selectedSeats.length, 2);
  assert.equal(tempPlan.mutatesProjectExperts, false);
  assert.equal(tempPlan.mutatesResearchSteps, false);
  assert.equal(tempPlan.mutatesSchedules, false);
  assert.equal(tempPlan.mutatesWorkMode, false);
  assert.equal(tempPlan.autoStartsPaidRun, false);
  assert.match(tempPlan.reviewQuestionDraft, /原文核对/);
  assert.match(tempPlan.reviewQuestionDraft, /统计复核/);

  // 4. 保存岗位到项目：保留同名自定义岗位、触顶报席位上限、不改流程且不启动对话
  const savedDrafts: string[] = [];
  const saveSummary = await executeSaveRolesToProject({
    team: roles.find((t) => t.id === "role:project-delivery")!,
    projects: [{ path: "/p/her", name: "HER 综述", workMode: "research" }],
    targetProjectPath: "/p/her",
    selectedSeatKeys: ["research-analyst", "doc-writer", "data-viz", "doc-advisor"],
    existingExperts: [
      { id: "research-analyst", name: "资料调研" },
      { id: "e2", name: "统计顾问" },
      { id: "e3", name: "方法顾问" },
      { id: "e4", name: "图表顾问" },
      { id: "e5", name: "主编顾问" },
    ],
    saveOne: async (draft) => {
      savedDrafts.push(draft.id);
    },
  });
  assert.deepEqual(savedDrafts, ["doc-writer"], "第 6 席保存成功后，剩余席位按上限阻断");
  assert.equal(saveSummary.skippedCount, 1, "已有同名岗位保留不覆盖");
  assert.deepEqual(saveSummary.failedSeatKeys, ["data-viz", "doc-advisor"]);
  assert.equal(saveSummary.mutatesResearchSteps, false);
  assert.equal(saveSummary.mutatesSchedules, false);
  assert.equal(saveSummary.mutatesWorkMode, false);
  assert.equal(saveSummary.startsConversation, false);
});

test("R22 / V22B：变更研究流程前置独立比较，空项目、无流程岗位团与不兼容项目零副作用阻断", () => {
  const reviewTeam = buildBuiltinTeams("initial", 1).find((t) => t.id === "builtin:review")!;
  const paperTeam = buildBuiltinTeams("initial", 1).find((t) => t.id === "builtin:research-paper")!;
  const devRoleTeam = buildRoleTeams().find((t) => t.id === "role:software-dev")!;

  // 1. 正常并排比较：识别同名保留、将被替换与新增步骤
  const cmp = buildFlowTemplateComparison({
    team: paperTeam,
    projects: [{ path: "/p/her", name: "HER", workMode: "chat" }],
    targetProject: { path: "/p/her", name: "HER", workMode: "chat" },
    currentConfig: {
      workMode: "chat",
      topic: "电催化 HER",
      steps: reviewTeam.steps,
      settings: reviewTeam.projectSettings,
    },
  });
  assert.equal(cmp.supported, true);
  assert.equal(cmp.workModeChanged, true);
  assert.ok(cmp.keptStepNames.includes("文献检索与筛选"));
  assert.ok(cmp.removedStepNames.includes("综述初稿"));
  assert.ok(cmp.addedStepNames.includes("实验设计"));

  // 2. 空项目阻断
  const emptyCmp = buildFlowTemplateComparison({
    team: paperTeam,
    projects: [],
    targetProject: null,
    currentConfig: null,
  });
  assert.equal(emptyCmp.supported, false);
  assert.equal(emptyCmp.unsupportedReason, "no_projects");

  // 3. 岗位团无流程步骤阻断
  const roleCmp = buildFlowTemplateComparison({
    team: devRoleTeam,
    projects: [{ path: "/p/her", name: "HER", workMode: "research" }],
    targetProject: { path: "/p/her", name: "HER", workMode: "research" },
    currentConfig: null,
  });
  assert.equal(roleCmp.supported, false);
  assert.equal(roleCmp.unsupportedReason, "team_has_no_flow_steps");

  // 4. 代码项目不兼容串行研究模板阻断
  const codingCmp = buildFlowTemplateComparison({
    team: paperTeam,
    projects: [{ path: "/p/repo", name: "Repo", workMode: "coding" }],
    targetProject: { path: "/p/repo", name: "Repo", workMode: "coding" },
    currentConfig: { workMode: "coding", steps: [], settings: [] },
  });
  assert.equal(codingCmp.supported, false);
  assert.equal(codingCmp.unsupportedReason, "target_mode_incompatible");
});

