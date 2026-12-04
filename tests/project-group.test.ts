import test from "node:test";
import assert from "node:assert/strict";
import {
  applySettingAnswer,
  assignMemberAvatars,
  buildWelcomeRoadmap,
  formatThreadCost,
  groupStepperCircleClass,
  hasPipelineGroup,
  overlayLiveGroupOverview,
  shortStepName,
  todayProjectUsage,
  todayUsageLine,
  unfilledProjectSettings,
  type GroupMemberDto,
  type GroupOverviewDto,
} from "../src/project-group.ts";

test("概况今天用量：只算本项目，订阅与按量分开写，没价格写至少或未知", () => {
  const row = (over: Partial<{ projectPath: string; sessions: number; costUsd: number | null; costPartial: boolean; official: boolean }>) => ({
    projectPath: "/p/review",
    sessions: 1,
    costUsd: 0.5,
    costPartial: false,
    official: false,
    ...over,
  });
  assert.equal(todayProjectUsage([row({ projectPath: "/p/other" })], "/p/review"), null, "别的项目不算");
  const priced = todayProjectUsage([row({ sessions: 4, costUsd: 1 }), row({ sessions: 2, costUsd: 0.2 })], "/p/review");
  assert.deepEqual(priced, { sessions: 6, costUsd: 1.2, partial: false, subscription: false });
  assert.equal(todayUsageLine(priced!), "今天 6 段对话 · 约 $1.20");
  const mixed = todayProjectUsage([row({ costUsd: 0.05 }), row({ official: true, costUsd: null })], "/p/review");
  assert.equal(todayUsageLine(mixed!), "今天 2 段对话 · 约 $0.050 + 订阅额度");
  const sub = todayProjectUsage([row({ official: true, costUsd: null, sessions: 3 })], "/p/review");
  assert.equal(todayUsageLine(sub!), "今天 3 段对话 · 订阅额度");
  const unpriced = todayProjectUsage([row({ costUsd: null })], "/p/review");
  assert.equal(todayUsageLine(unpriced!), "今天 1 段对话 · 金额未知（模型没有价格）");
  const partial = todayProjectUsage([row({ costUsd: 0.4, costPartial: true })], "/p/review");
  assert.equal(todayUsageLine(partial!), "今天 1 段对话 · 至少 $0.40");
  assert.equal(todayProjectUsage([row({ projectPath: "C:\\P\\Review" })], "c:/p/review", true)?.sessions, 1, "Windows 路径不分大小写与斜杠");
});
import {
  defaultProjectSurfaceTab,
  normalizeProjectSurfaceTab,
  projectSurfaceTabsForMode,
  readProjectSurfaceTab,
} from "../src/project-surface.ts";

function mkMember(overrides: Partial<GroupMemberDto> = {}): GroupMemberDto {
  return {
    id: "step:lit-search",
    stepIndex: 0,
    stepN: 1,
    name: "文献检索与筛选",
    shortName: "检索",
    avatar: "检",
    workspaceName: "lit-search",
    workspaceId: "ws-1",
    worktreePath: "/repo/.wt/lit-search",
    stepKind: "search",
    kindGroup: "lit",
    state: "open",
    stateLabel: "进行中",
    saved: false,
    archived: false,
    mergedAt: null,
    staleUpstream: null,
    checksPassed: 0,
    checksBlocked: 0,
    checksNeedsHuman: 0,
    helpOpen: 0,
    humanDone: 0,
    humanTotal: 0,
    connectionLabel: "Claude Code · claude-sonnet-4-6",
    expectedArtifacts: ["papers/included.md"],
    failure: null,
    hasUncommitted: false,
    ahead: 0,
    ...overrides,
  };
}

test("hasPipelineGroup only enables Project Group for pipelined research projects", () => {
  assert.equal(hasPipelineGroup("research", 5), true);
  assert.equal(hasPipelineGroup(undefined, 3), true);
  assert.equal(hasPipelineGroup("research", 0), false);
  assert.equal(hasPipelineGroup("coding", 4), false);
  assert.equal(hasPipelineGroup("office", 2), false);
});

test("project surface tabs remove tasks and rename agents to 成员 for pipelined research projects (P1a)", () => {
  assert.deepEqual(projectSurfaceTabsForMode("research", true), [
    "group",
    "files",
    "schedules",
    "agents",
  ]);
  assert.equal(defaultProjectSurfaceTab("research", true), "group");
  assert.equal(normalizeProjectSurfaceTab(null, "research", true), "group");
  assert.equal(normalizeProjectSurfaceTab("tasks", "research", true), "group");
  assert.equal(normalizeProjectSurfaceTab("group", "research", false), "tasks");
  assert.equal(defaultProjectSurfaceTab("coding", true), "tasks");
  assert.equal(
    readProjectSurfaceTab("/repo/p", { getItem: () => null }, "research", true),
    "group",
  );
  assert.equal(
    readProjectSurfaceTab("/repo/p", { getItem: () => "tasks" }, "research", true),
    "group",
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

test("overlayLiveGroupOverview promotes live confirm immediately into todos and updates thread steps", () => {
  const base: GroupOverviewDto = {
    projectRoot: "/repo/review",
    projectName: "英文综述",
    hasPipeline: true,
    isLegacyProject: false,
    welcomeDismissed: false,
    topic: "综述主题",
    settings: [],
    members: [
      mkMember({ stepN: 1, stepIndex: 0, worktreePath: "/repo/.wt/lit-search", state: "saved", saved: true }),
      mkMember({
        id: "step:lit-notes",
        stepN: 2,
        stepIndex: 1,
        name: "文献精读与笔记",
        shortName: "精读",
        avatar: "精",
        workspaceName: "lit-notes",
        workspaceId: "ws-2",
        worktreePath: "/repo/.wt/lit-notes",
        state: "open",
        stateLabel: "进行中",
      }),
    ],
    activeThreads: [
      {
        id: "rw-1",
        source: "rework",
        sourceLabel: "补料单",
        title: "4.3 节补文献",
        reason: "只有 2 篇",
        initiator: "初稿",
        authBasis: "你确认发出",
        status: "active",
        statusLabel: "在办",
        createdAt: "2026-12-01T14:00:00+08:00",
        updatedAt: "2026-12-01T14:10:00+08:00",
        steps: [
          {
            stepN: 2,
            stepName: "文献精读与笔记",
            shortName: "精读",
            avatar: "精",
            status: "active",
            statusLabel: "进行中",
            checksPassed: 0,
            checksBlocked: 0,
            checksNeedsHuman: 0,
            savedPaths: [],
          },
        ],
        mixedRound: false,
        closed: false,
        canStop: true,
      },
    ],
    archivedThreads: [],
    todos: [
      {
        id: "review:1",
        kind: "review",
        priority: 2,
        stepN: 1,
        title: "检索等你审",
        detail: "核验通过",
        actionLabel: "去评审",
      },
    ],
    pendingResumes: [],
    activeCount: 1,
    todoCount: 1,
  };

  const overlaid = overlayLiveGroupOverview(base, [
    {
      tabId: "tab-notes",
      title: "精读",
      cwd: "/repo/.wt/lit-notes",
      running: true,
      shell: false,
      attention: "confirm",
    },
  ]);

  assert.equal(overlaid.members[1].state, "confirm");
  assert.equal(overlaid.members[1].liveTabId, "tab-notes");
  assert.equal(overlaid.todos[0].kind, "confirm", "权限确认立刻置顶进「要你」（拍板第 73 条）");
  assert.equal(overlaid.todos[0].tabId, "tab-notes");
  assert.equal(overlaid.todoCount, 2);
  assert.equal(overlaid.activeThreads[0].steps[0].status, "confirm");
});

test("formatThreadCost hides empty cost and marks mixed rounds", () => {
  assert.equal(formatThreadCost(null, false), null);
  assert.equal(formatThreadCost(0, true), null);
  assert.equal(formatThreadCost(0.045, false), "$0.045");
  assert.equal(formatThreadCost(1.25, true), "$1.25 · 含合轮");
});

test("groupStepperCircleClass follows #69 hollow done ring and empty status for idle", () => {
  const done = groupStepperCircleClass(mkMember({ saved: true, state: "saved" }));
  assert.equal(done.done, true);
  assert.ok(done.circleClass.includes("bg-transparent"));

  const idle = groupStepperCircleClass(mkMember({ saved: false, state: "idle", stateLabel: "" }));
  assert.equal(idle.done, false);
  assert.equal(idle.statusLine, "", "待开始步骤不写状态字");
  assert.equal(idle.circleClass, "bg-l4");

  const working = groupStepperCircleClass(mkMember({ state: "working", stateLabel: "正在做" }));
  assert.equal(working.circleClass, "bg-cta");
  assert.equal(working.pulsing, true);

  const review = groupStepperCircleClass(mkMember({ state: "review", stateLabel: "等你审" }));
  assert.equal(review.circleClass, "bg-warn-text");
});

test("welcome roadmap and unfilled settings parse and update cleanly", () => {
  const roadmap = buildWelcomeRoadmap([mkMember({ expectedArtifacts: ["papers/included.md", "papers/included.json"] })]);
  assert.equal(roadmap.length, 1);
  assert.equal(roadmap[0].deliverable, "papers/included.md、papers/included.json");

  const settings = [
    "去向：投期刊",
    "综述深度：（标准档 / 严格检索档）",
    "目标篇幅：（如 约 6000 词）",
  ];
  const unfilled = unfilledProjectSettings(settings);
  assert.equal(unfilled.length, 2);
  assert.equal(unfilled[0].field.q, "综述深度");
  assert.deepEqual(unfilled[0].field.options, ["标准档", "严格检索档"]);
  assert.equal(unfilled[1].field.options, null);

  const updated = applySettingAnswer(settings, 1, "综述深度", "标准档");
  assert.equal(updated[1], "综述深度：标准档");
  assert.equal(unfilledProjectSettings(updated).length, 1);
});

test("memberRunStatus maps member states onto the step card's four run states", async () => {
  const { memberRunStatus } = await import("../src/project-group.ts");
  assert.equal(memberRunStatus({ state: "idle", saved: false }), "pending");
  assert.equal(memberRunStatus({ state: "archived", saved: false }), "pending");
  assert.equal(memberRunStatus({ state: "idle", saved: true }), "done");
  assert.equal(memberRunStatus({ state: "saved", saved: true }), "done");
  assert.equal(memberRunStatus({ state: "open", saved: false }), "active");
  assert.equal(memberRunStatus({ state: "failed", saved: false }), "active");
  assert.equal(memberRunStatus({ state: "working", saved: true }), "active");
  assert.equal(memberRunStatus({ state: "confirm", saved: false }), "active");
  assert.equal(memberRunStatus({ state: "review", saved: false }), "review");
  assert.equal(memberRunStatus({ state: "conflict", saved: true }), "review");
});
