import assert from "node:assert/strict";
import test from "node:test";
import {
  chatChoiceForProfile,
  isBlankChatTab,
  isNewChatKey,
  isScratchCwd,
  isThrowawayTab,
  normalizeSpawnReuseKey,
  codexSandboxCoversHome,
  pickQuickChatDefault,
  pickLatestProjectMainRun,
  decideProjectMainAction,
  isProjectMainKeyFor,
  projectMainReuseKey,
  profileCanAutoStart,
  sessionDisplayTitle,
} from "../src/quick-chat.ts";
import type { SessionMetaDto } from "../src/types.ts";

function session(over: Partial<SessionMetaDto>): SessionMetaDto {
  return {
    agent: "claude-code",
    sessionId: "s-x",
    projectPath: "/repo/sub",
    title: "标题",
    createdAt: null,
    updatedAt: null,
    filePath: "/f",
    tokenUsage: null,
    cliVersion: null,
    pinned: false,
    archived: false,
    customTitle: null,
    tags: [],
    alive: true,
    chainCount: 1,
    workspace: null,
    stepName: null,
    summary: null,
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
    ...over,
  };
}

test("标题优先级：自定义 > 会话标题 > 摘要 > 兜底", () => {
  assert.equal(
    sessionDisplayTitle(session({ customTitle: "改过的", title: "原标题" })),
    "改过的",
  );
  assert.equal(sessionDisplayTitle(session({ title: "原标题" })), "原标题");
  assert.equal(
    sessionDisplayTitle(session({ title: null, summary: "AI 摘要" })),
    "AI 摘要",
  );
  assert.equal(
    sessionDisplayTitle(session({ title: null, summary: null })),
    "未命名对话",
  );
});

test("isScratchCwd 认家目录下 ccode/scratch，含子路径；Windows 折叠大小写", () => {
  assert.equal(isScratchCwd(""), false);
  assert.equal(isScratchCwd("/Users/u/ccode/scratch"), true);
  assert.equal(isScratchCwd("/Users/u/ccode/scratch/notes"), true);
  assert.equal(isScratchCwd("/Users/u/Documents/Ccode"), false);
  assert.equal(isScratchCwd("C:\\Users\\u\\ccode\\scratch", true), true);
  assert.equal(isScratchCwd("c:/users/u/ccode/scratch", true), true);
});

test("快速开聊自动路径：排除停用和已知失效配置，未知状态放行", () => {
  assert.equal(profileCanAutoStart({ connectionStatus: "ready" }), true);
  assert.equal(profileCanAutoStart({ connectionStatus: "catalog_stale" }), true);
  assert.equal(profileCanAutoStart({ connectionStatus: "probe_failed" }), false);
  assert.equal(profileCanAutoStart({ modelSyncStatus: "missing" }), false);
  assert.equal(profileCanAutoStart({ connectionStatus: "ready" }, true), false);
});

const AGENT_ORDER = ["claude-code", "codex", "gemini"];
const USABLE = [
  { id: "c1", agent: "claude-code", models: ["glm-5.3", "glm-5.3-flash"] },
  { id: "x1", agent: "codex", models: ["deepseek-v4"] },
  { id: "x2", agent: "codex", models: [] },
];

test("快速开聊默认：记住的连接还能用就照它开，模型在名单里才沿用，思考档跟着模型", () => {
  const base = { lastLaunch: {}, usable: USABLE, installed: ["claude-code", "codex"], agentOrder: AGENT_ORDER };
  assert.deepEqual(
    pickQuickChatDefault({
      ...base,
      remembered: { agentId: "codex", profileId: "x1", model: "deepseek-v4", effort: "high" },
    }),
    { agentId: "codex", profileId: "x1", model: "deepseek-v4", effort: "high" },
  );
  // 名单里没有这个模型了：不带模型和思考档（用连接默认）
  assert.deepEqual(
    pickQuickChatDefault({
      ...base,
      remembered: { agentId: "claude-code", profileId: "c1", model: "gone", effort: "xhigh" },
    }),
    { agentId: "claude-code", profileId: "c1" },
  );
  // 名单为空的连接（官方账号这类）：照记住的模型
  assert.deepEqual(
    pickQuickChatDefault({ ...base, remembered: { agentId: "codex", profileId: "x2", model: "gpt-x" } }),
    { agentId: "codex", profileId: "x2", model: "gpt-x", effort: null },
  );
});

test("快速开聊默认：记住的连接失效 → 同一家另一条 → 上次启动的 → 装了的第一家 → 任意一条", () => {
  const base = { usable: USABLE, agentOrder: AGENT_ORDER };
  assert.deepEqual(
    pickQuickChatDefault({ ...base, remembered: { agentId: "codex", profileId: "gone" }, lastLaunch: {}, installed: [] }),
    { agentId: "codex", profileId: "x1" },
  );
  assert.deepEqual(
    pickQuickChatDefault({
      ...base,
      remembered: { agentId: "gemini", profileId: "g1" },
      lastLaunch: { agentId: "codex", profileId: "x2" },
      installed: ["claude-code"],
    }),
    { agentId: "codex", profileId: "x2" },
  );
  assert.deepEqual(
    pickQuickChatDefault({ ...base, remembered: {}, lastLaunch: {}, installed: ["codex", "claude-code"] }),
    { agentId: "codex", profileId: "x1" },
  );
  assert.deepEqual(
    pickQuickChatDefault({ ...base, remembered: {}, lastLaunch: {}, installed: [] }),
    { agentId: "claude-code", profileId: "c1" },
  );
});

test("快速开聊默认：一条可用连接都没有时仍给出一家 Agent（输入框里提示去连接页）", () => {
  const base = { usable: [], lastLaunch: {}, agentOrder: AGENT_ORDER };
  assert.deepEqual(pickQuickChatDefault({ ...base, remembered: { agentId: "gemini" }, installed: ["codex"] }), {
    agentId: "gemini",
  });
  assert.deepEqual(pickQuickChatDefault({ ...base, remembered: {}, installed: ["codex"] }), { agentId: "codex" });
  assert.deepEqual(pickQuickChatDefault({ ...base, remembered: {}, installed: [] }), { agentId: "claude-code" });
});

test("空白标签：没起过进程、没接上会话、不是等接回的占位", () => {
  assert.equal(isBlankChatTab({}, undefined), true);
  assert.equal(isBlankChatTab({}, { alive: false, running: false, sessionId: null }), true);
  assert.equal(isBlankChatTab({}, { alive: true, running: true, sessionId: null }), false);
  // Agent 退出了但聊过：还留着会话 id，不算空白
  assert.equal(isBlankChatTab({}, { alive: false, running: false, sessionId: "s1" }), false);
  assert.equal(isBlankChatTab({ resumeSessionId: "s1" }, undefined), false);
});

test("codexSandboxCoversHome：只在 Windows + Codex + 主目录 + 非完全访问时提醒", () => {
  const base = { agentId: "codex", home: "C:\\Users\\me", permissionMode: "ask", isWindows: true };
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "~" }), true);
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "" }), true);
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "c:/users/ME/" }), true);
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "C:\\Users\\me", permissionMode: null }), true);
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "C:\\Users\\me\\ccode\\scratch" }), false);
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "~", permissionMode: "full" }), false);
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "~", agentId: "claude-code" }), false);
  assert.equal(codexSandboxCoversHome({ ...base, cwd: "~", isWindows: false }), false);
});

test("连接页「新对话」：点哪条用哪条，模型取名单第一个，不看记住的默认", () => {
  assert.deepEqual(
    chatChoiceForProfile({ id: "p2", agent: "codex", models: ["gpt-5.6", "gpt-5.5"] }),
    { agentId: "codex", profileId: "p2", model: "gpt-5.6", effort: null },
  );
});

test("连接页「新对话」：名单为空或全是空白时不预选模型，也不带 model 键", () => {
  for (const models of [[], ["", "  "], null, undefined]) {
    const pick = chatChoiceForProfile({ id: "p", agent: "kimi", models });
    assert.equal(pick.agentId, "kimi");
    assert.equal(pick.profileId, "p");
    assert.ok(!("model" in pick), JSON.stringify(models));
  }
});

test("连接页「新对话」：跳过名单里的空白项取第一个有内容的", () => {
  assert.equal(
    chatChoiceForProfile({ id: "p", agent: "qwen", models: ["", "qwen3-coder"] }).model,
    "qwen3-coder",
  );
});

test("「新对话」开的空白标签：快速开聊与项目行 ＋（每次一把带 uuid 的键）都算，切走时没说话就收", () => {
  assert.equal(isNewChatKey("quickchat:1b2c"), true);
  assert.equal(isNewChatKey("project-chat:coding:/Users/u/Ccode:project:1b2c"), true);
  assert.equal(isNewChatKey("project-chat:coding:C:\\repo:project:1b2c"), true);
  assert.equal(isNewChatKey("research:/Users/u/测试项目:project:1b2c"), true);
  assert.equal(isNewChatKey("coding:C:\\repo:project:1b2c"), true);
  // 2026-10-24 前的项目对话键（同一项目共用一把）、问 AI、阅读：不算
  assert.equal(isNewChatKey("project-chat:coding:/Users/u/Ccode:project"), false);
  assert.equal(isNewChatKey("research:/Users/u/测试项目:project"), false);
  assert.equal(isNewChatKey("office:/p:notes/a.docx"), false);
  assert.equal(isNewChatKey(undefined), false);
  const blank = { reuseKey: "project-chat:coding:/p:project:1b2c" };
  assert.equal(isThrowawayTab(blank, null, false), true);
  assert.equal(isThrowawayTab(blank, null, true), false, "输入框里有字");
  assert.equal(isThrowawayTab(blank, { running: true }, false), false, "说过话了");
});

test("pty_spawn 复用键归一：编程主仓新对话与主仓直接进入不触发隔离车道拦截，隔离工作树原样保留", () => {
  const roots = ["/Users/u/Documents/Ccode"];
  assert.equal(
    normalizeSpawnReuseKey("project-chat:coding:/Users/u/Documents/Ccode:project:1b2c", "/Users/u/Documents/Ccode", roots),
    "project-chat:coding:/Users/u/Documents/Ccode:project:1b2c",
  );
  assert.equal(
    normalizeSpawnReuseKey("coding:/Users/u/Documents/Ccode:project:1b2c", "/Users/u/Documents/Ccode", roots),
    "project-chat:coding:/Users/u/Documents/Ccode:project:1b2c",
  );
  assert.equal(
    normalizeSpawnReuseKey("lane:/Users/u/Documents/Ccode", "/Users/u/Documents/Ccode", roots),
    "primary:/Users/u/Documents/Ccode",
  );
  assert.equal(
    normalizeSpawnReuseKey("lane:/Users/u/ccode/worktrees/Ccode/feat-agy", "/Users/u/ccode/worktrees/Ccode/feat-agy", roots),
    "lane:/Users/u/ccode/worktrees/Ccode/feat-agy",
  );
  // 隔离工作树的键误回落到主仓目录：保持 lane: 让后端继续拦下
  assert.equal(
    normalizeSpawnReuseKey("lane:/Users/u/ccode/worktrees/Ccode/feat-agy", "/Users/u/Documents/Ccode", roots),
    "lane:/Users/u/ccode/worktrees/Ccode/feat-agy",
  );
});

test("主对话复用键与最近一段运行记录选择：不依赖 run_list 返回顺序，过滤无 sessionId 与 internal 记录", () => {
  assert.equal(projectMainReuseKey("C:\\Work\\HER Review\\", true), "project-main:c:/work/her review");
  assert.equal(isProjectMainKeyFor("project-main:C:\\Work\\HER Review", "c:/work/her review/", true), true);
  assert.equal(isProjectMainKeyFor("project-chat:research:/work/her:project:1", "/work/her"), false);

  // 故意按升序/乱序传入，同时夹杂更新但未产生 sessionId 的失败启动与 internal 记录
  const runs = [
    {
      reuseKey: "project-main:/proj/her",
      agent: "claude-code",
      sessionId: "s-oldest",
      createdAt: "2026-12-10T08:00:00Z",
      closedAt: "2026-12-10T09:00:00Z",
    },
    {
      reuseKey: "project-main:/proj/her",
      agent: "codex",
      sessionId: "s-newest-valid",
      createdAt: "2026-12-14T10:00:00Z",
      closedAt: null,
    },
    {
      reuseKey: "project-main:/proj/her",
      agent: "claude-code",
      sessionId: "s-same-second-closed",
      createdAt: "2026-12-14T10:00:00Z",
      closedAt: "2026-12-14T10:05:00Z",
    },
    {
      reuseKey: "project-main:/proj/her",
      agent: "claude-code",
      sessionId: null,
      createdAt: "2026-12-15T12:00:00Z",
      closedAt: "2026-12-15T12:00:01Z",
    },
    {
      reuseKey: "project-main:/proj/her",
      agent: "claude-code",
      sessionId: "s-internal",
      internal: true,
      createdAt: "2026-12-15T13:00:00Z",
      closedAt: null,
    },
  ];
  const picked = pickLatestProjectMainRun(runs, "/proj/her");
  assert.equal(picked?.sessionId, "s-newest-valid");
});

test("主对话打开/恢复纯判定 decideProjectMainAction：聚焦已开标签、等待扫描、恢复存活会话、区分没找到与读取失败", () => {
  const projectPath = "/proj/her";
  const reuseKey = projectMainReuseKey(projectPath);
  const runs = [{ reuseKey, agent: "claude-code", sessionId: "s-main", createdAt: "2026-12-15T08:00:00Z" }];
  const aliveSession = session({ agent: "claude-code", sessionId: "s-main", alive: true });
  const deadSession = session({ agent: "claude-code", sessionId: "s-main", alive: false });

  // 1. 已开同项目主对话标签：直接聚焦，不看后面报错或新建
  assert.deepEqual(
    decideProjectMainAction({
      projectPath,
      openTabs: [{ tabId: "tab-main", reuseKey }],
      runs,
      sessions: [],
      sessionsScanned: false,
      readError: "不该走到报错",
    }),
    { kind: "focus_tab", tabId: "tab-main" },
  );

  // 2. 已有待终端页消费的同项目主对话派发：避免懒加载期间重复新建
  assert.deepEqual(
    decideProjectMainAction({
      projectPath,
      openTabs: [],
      pendingReuseKey: reuseKey,
      runs,
      sessions: [],
      sessionsScanned: false,
    }),
    { kind: "pending_launch" },
  );

  // 3. 读取失败：返回 error，严禁回退为 create_blank
  assert.deepEqual(
    decideProjectMainAction({
      projectPath,
      openTabs: [],
      runs: [],
      sessions: [aliveSession],
      sessionsScanned: false,
      readError: "数据库繁忙",
    }),
    { kind: "error", reason: "数据库繁忙" },
  );

  // 4. 冷启动内存 sessions 尚未扫到：先返回 await_sessions
  assert.deepEqual(
    decideProjectMainAction({
      projectPath,
      openTabs: [],
      runs,
      sessions: [],
      sessionsScanned: false,
    }),
    { kind: "await_sessions", runAgent: "claude-code", runSessionId: "s-main" },
  );

  // 5. 扫描完成后命中 alive 会话 → 恢复该会话
  const resumed = decideProjectMainAction({
    projectPath,
    openTabs: [],
    runs,
    sessions: [aliveSession],
    sessionsScanned: true,
  });
  assert.equal(resumed.kind, "resume_session");
  if (resumed.kind === "resume_session") assert.equal(resumed.session.sessionId, "s-main");

  // 6. 扫描完成后仍无该会话，或会话源文件已删（alive=false）→ 新建空白主对话
  assert.deepEqual(
    decideProjectMainAction({
      projectPath,
      openTabs: [],
      runs,
      sessions: [],
      sessionsScanned: true,
    }),
    { kind: "create_blank" },
  );
  assert.deepEqual(
    decideProjectMainAction({
      projectPath,
      openTabs: [],
      runs,
      sessions: [deadSession],
      sessionsScanned: false,
    }),
    { kind: "create_blank" },
  );
});

test("主对话换模型接续后找回新主会话，新模型启动失败留下的未落盘 failed 空壳记录不覆盖原主会话（T14b）", () => {
  const projectPath = "/proj/her-relay";
  const reuseKey = projectMainReuseKey(projectPath);
  const oldSession = session({ agent: "claude-code", sessionId: "s-old-main", alive: true });
  const newSession = session({ agent: "codex", sessionId: "s-new-main", alive: true });

  // 1. 接续成功：新旧两条主对话 Run 均在，且两个会话文件都活着 → 严格命中新主会话，旧会话不被误认成主会话
  const succeededRuns = [
    { reuseKey, agent: "claude-code", sessionId: "s-old-main", status: "succeeded", createdAt: "2026-12-16T08:00:00Z" },
    { reuseKey, agent: "codex", sessionId: "s-new-main", status: "running", createdAt: "2026-12-16T09:00:00Z" },
  ];
  const afterSuccess = decideProjectMainAction({
    projectPath,
    openTabs: [],
    runs: succeededRuns,
    sessions: [oldSession, newSession],
    sessionsScanned: true,
  });
  assert.equal(afterSuccess.kind, "resume_session");
  if (afterSuccess.kind === "resume_session") {
    assert.equal(afterSuccess.session.agent, "codex");
    assert.equal(afterSuccess.session.sessionId, "s-new-main");
  }

  // 若新主会话已被用户手动删除（alive=false），新建空白主对话而非倒退回已被接替的旧会话
  assert.deepEqual(
    decideProjectMainAction({
      projectPath,
      openTabs: [],
      runs: succeededRuns,
      sessions: [oldSession, session({ agent: "codex", sessionId: "s-new-main", alive: false })],
      sessionsScanned: true,
    }),
    { kind: "create_blank" },
  );

  // 2. 接续启动失败：后端预分配了 session_hint 但 PTY 启动即失败（status="failed"，磁盘无此会话）→ 跳过失败空壳，主指向仍是原会话
  const failedRelayRuns = [
    { reuseKey, agent: "claude-code", sessionId: "s-old-main", status: "succeeded", createdAt: "2026-12-16T08:00:00Z" },
    { reuseKey, agent: "codex", sessionId: "s-unwritten-hint", status: "failed", createdAt: "2026-12-16T09:05:00Z" },
  ];
  const afterFailed = decideProjectMainAction({
    projectPath,
    openTabs: [],
    runs: failedRelayRuns,
    sessions: [oldSession],
    sessionsScanned: true,
  });
  assert.equal(afterFailed.kind, "resume_session");
  if (afterFailed.kind === "resume_session") {
    assert.equal(afterFailed.session.agent, "claude-code");
    assert.equal(afterFailed.session.sessionId, "s-old-main");
  }
});
