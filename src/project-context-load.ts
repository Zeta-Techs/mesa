import { invoke } from "@tauri-apps/api/core";
import type { DirEntryDto } from "./components/FileTree";
import {
  isGoalContextPack,
  normalizeSessionInjectionMode,
  projectShowsProtectedPaths,
  projectUsesSkillPool,
  renderProjectContextPack,
  renderSessionInjection,
  type ContextPackEntry,
  type ContextPackKind,
  type ProjectSkillPack,
  type SessionInjectionMode,
} from "./project-context";
import { acceptedGoalOutputs, isDeclaredTask } from "./project-tasks";
import { IS_WINDOWS } from "./hotkeys";
import { classifyMainChatCliMcp } from "./main-chat-actions";
import { guardCrossProjectContextAttachment } from "./main-chat-capability";
import { evaluateLockedRulesBudget } from "./project-memory-lifecycle";
import { isProjectMainKeyFor } from "./quick-chat";
import { pathKey, pathWithin, samePath } from "./path-utils";
import { normalizeWorkMode } from "./work-mode";
import { extractBoundProjectRootFromReuseKey } from "./main-chat-capability";
import {
  buildLocalInstructionPreview,
  emptyAgentInstructionRecord,
  type AgentInstructionStoreDto,
} from "./agent-instructions";
import type {
  KnowledgeForAiDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStatusDto,
  RunDto,
  SkillDto,
  TaskDto,
  WorkspaceDto,
} from "./types";
import { openPeerCount } from "./peek";

type PackRequest = {
  name: string;
  path: string;
  workDir?: string | null;
  workMode?: string | null;
  goal?: string | null;
  writeReview?: boolean;
  feedback?: string | null;
  /** 本目标点名的技能（Task.skills）；无流程时与项目技能池（config.skills）分两段进上下文包 */
  goalSkills?: readonly string[];
  /** session = 对话/问 AI；缺省与 writeReview 视为目标包。 */
  kind?: ContextPackKind;
  /** 设置面板预览用：按面板里还没保存的档位/模板渲染（只管 session 包，所见即所得） */
  sessionOverride?: { mode: SessionInjectionMode; template: string };
  /** 会话复用键（识别科研项目 `project-main:` 主对话以附带权威进展摘要、已确认知识与单列待重新确认） */
  reuseKey?: string | null;
  /** 当前选择的 Agent CLI 标识（区分已挂临时 MCP 与回落说明包） */
  agentId?: string | null;
  /** 当前会话是否启用原生协议模式 */
  native?: boolean;
  /** 当前会话锁定的项目根路径（R47 · V47B：若目标路径已切往别的项目，立即阻止串带原项目背景） */
  expectedProjectRoot?: string | null;
};

/** 读档案卡、顶层目录、长期知识与验收状态，备好拼包的原料（失败时尽量返回能用的短包原料）。 */
async function gatherPack(input: PackRequest) {
  const isGoal = isGoalContextPack(input.kind, input.writeReview);
  let topic: string | null = null;
  let settings: string[] = [];
  let rulesOwned = false;
  let protectedPaths: string[] = [];
  let skillNames: string[] = [];
  let topLevel: ContextPackEntry[] = [];
  // 对话注入三态只管 session 包（2026-10-16 拍板）；档案卡读不到时按 auto 走现状
  let injectionMode: SessionInjectionMode = "auto";
  let injectionTemplate = "";
  let configLoadError: string | null = null;
  let memoryLoadError: string | null = null;
  try {
    const read = await invoke<ProjectConfigReadDto>("read_project_config", {
      path: input.path,
    });
    if (isGoal && (read.warnings ?? []).length) throw new Error(`项目档案卡需要处理：${read.warnings.join("；")}`);
    topic = read.config.topic ?? null;
    settings = read.config.settings ?? [];
    rulesOwned = read.config.rulesOwned === true;
    injectionMode = normalizeSessionInjectionMode(
      read.config.sessionInjectionMode,
    );
    injectionTemplate =
      read.config.sessionInjectionTemplate?.trim() ?? "";
    const mode = input.workMode ?? read.config.workMode;
    const stepCount = read.config.steps?.length ?? 0;
    protectedPaths =
      isGoal && projectShowsProtectedPaths(mode, stepCount)
        ? (read.config.protectedPaths ?? [])
        : [];
    skillNames =
      isGoal && projectUsesSkillPool(mode, stepCount)
        ? (read.config.skills ?? [])
        : [];
  } catch (error) {
    configLoadError = String(error);
    if (isGoal) throw new Error(`无法确认项目规则，未启动：${configLoadError}`);
    /* 普通会话仍可在用户指定目录开始 */
  }
  try {
    const entries = await invoke<DirEntryDto[]>("list_dir", {
      path: input.path,
      showHidden: false,
    });
    topLevel = entries.map((entry) => ({
      name: entry.name,
      isDir: entry.isDir,
    }));
  } catch {
    /* 列目录失败时地图为空 */
  }
  const effectiveSessionMode = input.sessionOverride
    ? input.sessionOverride.mode
    : injectionMode;
  let accepted: { name: string; outputs: string[]; note?: string }[] = [];
  let openGoals: string[] = [];
  let memory = "";
  let staleMemoryCount = 0;
  if (isGoal || effectiveSessionMode !== "off") {
    try {
      memory = await invoke<string>("read_project_memory", { path: input.path });
      const memAi = await invoke<KnowledgeForAiDto>("project_memory_for_ai", {
        path: input.path,
      }).catch(() => null);
      if (memAi && typeof memAi.stale === "number") {
        staleMemoryCount = memAi.stale;
      }
    } catch (error) {
      memoryLoadError = String(error);
      if (isGoal) throw new Error(`无法读取项目知识，未启动：${memoryLoadError}`);
      // R10：加载失败不等于没有记忆，必须显式标明读取异常，防止把损坏或读取失败静默当作零记忆
      memory = `- ⚠ 项目长期知识读取失败（未按「无记忆」处理，请先在项目设置「项目长期知识」中核查）：${memoryLoadError}`;
    }
  }
  // 研究档案（设置里关掉时后端给空串）；读不到只是不带这段
  const profile = await invoke<string>("research_profile_context").catch(() => "");
  try {
    const status = await invoke<ProjectStatusDto>("read_project_status", {
      path: input.path,
    });
    accepted = (status.accepted ?? []).slice(0, 8).map((item) => ({
      name: item.name,
      outputs: item.outputs ?? [],
      note: item.note,
    }));
  } catch {
    /* 无状态文件时从目标列表回落 */
  }
  if (isGoal) {
    try {
      const tasks = await invoke<TaskDto[]>("task_list", { projectRoot: input.path });
      const declared = tasks.filter((task) => isDeclaredTask(task));
      if (accepted.length === 0) {
        accepted = declared
          .filter((task) => task.status === "completed")
          .slice(0, 8)
          .map((task) => ({
            name: task.name,
            outputs: acceptedGoalOutputs(task.outputPaths, task.adoptedPaths),
          }));
      }
      openGoals = declared
        .filter((task) => task.status !== "completed")
        .slice(0, 8)
        .map((task) => task.name);
    } catch {
      /* 没有目标列表时省略已验收段 */
    }
  }
  // 技能两段式：本目标点名（要用）在前，项目技能池（可用但默认不用）在后。
  // 有研究步骤时 load 侧已丢弃池名单，此处 pool 为空。会话包不列技能。
  let skills: ProjectSkillPack[] = [];
  const named = isGoal
    ? (input.goalSkills ?? []).filter((name) => name.trim())
    : [];
  const pool = skillNames.filter((name) => !named.includes(name));
  if (named.length + pool.length > 0) {
    try {
      const library = await invoke<SkillDto[]>("list_skills");
      const byName = new Map(library.map((skill) => [skill.name, skill]));
      const toEntry = (name: string, isNamed: boolean): ProjectSkillPack => {
        const skill = byName.get(name);
        if (!skill && isNamed) throw new Error(`点名技能「${name}」未安装`);
        if (!skill) return { name, missing: true, named: isNamed };
        return {
          name,
          description: skill.description,
          digest: skill.contentDigest ?? null,
          inputs: skill.inputs ?? [],
          outputs: skill.outputs ?? [],
          named: isNamed,
        };
      };
      skills = [
        ...named.map((name) => toEntry(name, true)),
        ...pool.map((name) => toEntry(name, false)),
      ];
    } catch (error) {
      if (named.length) throw new Error(`无法确认点名技能，未启动：${String(error)}`);
      skills = [
        ...named.map((name) => ({ name, named: true })),
        ...pool.map((name) => ({ name, named: false })),
      ];
    }
  }
  const packInput = {
    name: input.name,
    path: input.path,
    workMode: input.workMode,
    topic,
    settings,
    rulesOwned,
    topLevel,
    goal: input.goal,
    writeReview: input.writeReview,
    kind: (isGoal ? "goal" : "session") as ContextPackKind,
    accepted,
    openGoals,
    protectedPaths,
    feedback: input.feedback,
    memory,
    profile,
    skills,
    isWindows: IS_WINDOWS,
    peers: await invoke<RunDto[]>("run_list", { projectRoot: input.path })
      .then(openPeerCount)
      .catch(() => 0),
  };
  if (input.sessionOverride) {
    injectionMode = input.sessionOverride.mode;
    injectionTemplate = input.sessionOverride.template.trim();
  }
  const lockedRulesBudget = evaluateLockedRulesBudget(settings);
  return {
    isGoal,
    packInput,
    injectionMode,
    injectionTemplate,
    configLoadError,
    memoryLoadError,
    lockedRulesWarning: lockedRulesBudget.warning,
    staleMemoryCount,
  };
}

export interface DetailedProjectContextPack {
  text: string;
  injectionMode: SessionInjectionMode;
  configLoadError: string | null;
  memoryLoadError: string | null;
  lockedRulesWarning: string | null;
  crossProjectBlocked?: boolean;
  crossProjectBlockReason?: string | null;
  staleMemoryCount?: number;
}

export async function loadProjectContextPackDetailed(
  input: PackRequest,
): Promise<DetailedProjectContextPack> {
  if (!isGoalContextPack(input.kind, input.writeReview)) {
    const guard = guardCrossProjectContextAttachment({
      expectedProjectRoot: input.expectedProjectRoot,
      reuseKey: input.reuseKey,
      requestedPath: input.path,
      isWindows: IS_WINDOWS,
    });
    if (!guard.allowed) {
      return {
        text: "",
        injectionMode: "off",
        configLoadError: null,
        memoryLoadError: null,
        lockedRulesWarning: null,
        crossProjectBlocked: true,
        crossProjectBlockReason: guard.reason,
        staleMemoryCount: 0,
      };
    }
  }
  const {
    isGoal,
    packInput,
    injectionMode,
    injectionTemplate,
    configLoadError,
    memoryLoadError,
    lockedRulesWarning,
    staleMemoryCount,
  } = await gatherPack(input);
  // 对话注入三态：off = 不附带项目说明与长期知识（但项目固定技能校验与约束绝不跳过：R19）；
  // custom = 按模板（空模板 fail-open 回自动）。goal 包不经过 off 截断，保持验收合同行。
  const basePack =
    !isGoal && injectionMode === "off"
      ? ""
      : !isGoal && injectionMode === "custom" && injectionTemplate
        ? renderSessionInjection(injectionTemplate, packInput)
        : renderProjectContextPack(packInput);

  let pinnedSkillsBlock = "";
  let pinnedWarning = lockedRulesWarning;
  try {
    const pinned = await invoke<string | null>("project_pinned_skills_context", {
      projectRoot: input.path,
      workDir: input.workDir?.trim() || input.path,
    });
    pinnedSkillsBlock = typeof pinned === "string" ? pinned.trim() : "";
  } catch (error) {
    const msg = String(error);
    if (!/桩未覆盖的命令|unexpected\s+(?:command|ipc)/i.test(msg)) {
      if (isGoal) throw error;
      const warn = `项目固定技能快照校验失败，禁止回退同名全局技能，请到技能页重新核对版本：${msg}`;
      pinnedWarning = pinnedWarning ? `${pinnedWarning}；${warn}` : warn;
      pinnedSkillsBlock = `## 项目固定技能校验受阻\n\n${warn}`;
    }
  }
  const packWithPinned = !pinnedSkillsBlock
    ? basePack
    : basePack
      ? `${basePack}\n\n${pinnedSkillsBlock}`
      : pinnedSkillsBlock;

  if (!isGoal && injectionMode === "off") {
    return {
      text: packWithPinned,
      injectionMode,
      configLoadError,
      memoryLoadError,
      lockedRulesWarning: pinnedWarning,
      crossProjectBlocked: false,
      crossProjectBlockReason: null,
      staleMemoryCount,
    };
  }

  const isResearchMainChat =
    !isGoal &&
    (packInput.workMode ?? "research") === "research" &&
    Boolean(
      input.reuseKey &&
        input.reuseKey.startsWith("project-main:") &&
        isProjectMainKeyFor(input.reuseKey, input.path, IS_WINDOWS),
    );
  if (!isResearchMainChat) {
    return {
      text: packWithPinned,
      injectionMode,
      configLoadError,
      memoryLoadError,
      lockedRulesWarning: pinnedWarning,
      crossProjectBlocked: false,
      crossProjectBlockReason: null,
      staleMemoryCount,
    };
  }

  const cliMode = classifyMainChatCliMcp(input.agentId ?? "", Boolean(input.native));
  const mainProgress = await invoke<string | null>("main_chat_project_context", {
    projectRoot: input.path,
    agentId: input.agentId ?? null,
    native: cliMode === "acp_session_mcp" || Boolean(input.native),
  }).catch(() => null);
  const trimmedProgress = typeof mainProgress === "string" ? mainProgress.trim() : "";
  const text = !trimmedProgress
    ? packWithPinned
    : packWithPinned
      ? `${packWithPinned}\n\n${trimmedProgress}`
      : trimmedProgress;
  return {
    text,
    injectionMode,
    configLoadError,
    memoryLoadError,
    lockedRulesWarning: pinnedWarning,
    crossProjectBlocked: false,
    crossProjectBlockReason: null,
    staleMemoryCount,
  };
}

/** 读档案卡和顶层目录，拼启动用的环境说明。失败时仍返回能用的短包。 */
export async function loadProjectContextPack(input: PackRequest): Promise<string> {
  const detailed = await loadProjectContextPackDetailed(input);
  return detailed.text;
}

/**
 * 交互式新会话首轮启动包：合并项目背景包 + `FirstMessage` 通道个人/Agent/连接指令（R13/R47）。
 * 对已走 `system_append`（如 Claude API 原生模式）的会话绝不重复拼进首条消息。
 */
export async function loadLaunchPackForTurn(input: {
  cwd: string;
  reuseKey?: string | null;
  agentId: string;
  profileId?: string | null;
  accountType?: string | null;
  native: boolean;
  cliVersion?: string | null;
}): Promise<string> {
  const parts: string[] = [];
  try {
    const store = await invoke<AgentInstructionStoreDto>("get_agent_instructions").catch(() => null);
    if (store) {
      const rec = store.agents[input.agentId] ?? emptyAgentInstructionRecord(input.agentId);
      const conn = input.profileId ? store.connections[input.profileId] : undefined;
      // 开了同步也要读盘核对：文件里确实是当前内容才不附带，问不到就照旧附带
      const syncedGlobally = rec.syncGlobal
        ? await invoke<boolean>("instruction_sync_covers", {
            agent: input.agentId,
            profileId: input.profileId ?? null,
          }).catch(() => false)
        : false;
      const preview = buildLocalInstructionPreview({
        personalDraft: store.personalDefault ?? "",
        agentDraft: rec.body ?? "",
        inheritPersonal: rec.inheritPersonal !== false,
        requireSystemLevel: Boolean(rec.requireSystemLevel),
        connectionMode: conn?.mode ?? "inherit",
        connectionDraft: conn?.body ?? "",
        agent: input.agentId,
        profileId: input.profileId ?? null,
        pathKind: input.native ? "new_chat" : "terminal_compat",
        accountType: input.accountType ?? "api",
        cliInstalled: true,
        cliVersion: input.cliVersion ?? null,
        directApiEligible: false,
        hasRepoRules: false,
        syncedGlobally,
      });
      if (preview.delivery.mode === "first_message" && preview.combinedText.trim()) {
        parts.push(`## 个人与 Agent 指令\n\n${preview.combinedText.trim()}`);
      }
    }
  } catch {
    // 读取指令失败不阻断发送
  }
function findDeepestMatchingProject(
  dir: string,
  projects: readonly ProjectDto[],
  isWindows: boolean,
): ProjectDto | null {
  let best: ProjectDto | null = null;
  let bestLen = -1;
  for (const p of projects) {
    if (!p?.path) continue;
    if (pathWithin(dir, p.path, isWindows)) {
      const len = pathKey(p.path, isWindows).length;
      if (len > bestLen) {
        best = p;
        bestLen = len;
      }
    }
  }
  return best;
}

function resolveOwningProjectForCwd(
  cwd: string,
  projects: readonly ProjectDto[],
  workspaces: readonly WorkspaceDto[],
  isWindows: boolean,
): { project: ProjectDto; workDir: string } | null {
  const direct = findDeepestMatchingProject(cwd, projects, isWindows);
  if (direct) {
    return { project: direct, workDir: direct.path };
  }
  let bestWs: WorkspaceDto | null = null;
  let bestWsLen = -1;
  for (const ws of workspaces) {
    if (!ws?.worktreePath || !ws?.repoPath) continue;
    if (pathWithin(cwd, ws.worktreePath, isWindows)) {
      const len = pathKey(ws.worktreePath, isWindows).length;
      if (len > bestWsLen) {
        bestWs = ws;
        bestWsLen = len;
      }
    }
  }
  if (!bestWs) return null;
  const owner =
    projects.find((p) => samePath(p.path, bestWs.repoPath, isWindows)) ??
    findDeepestMatchingProject(bestWs.repoPath, projects, isWindows);
  return owner ? { project: owner, workDir: bestWs.worktreePath } : null;
}

  try {
    const rawList = await invoke<ProjectDto[]>("list_projects");
    const list = Array.isArray(rawList) ? rawList : [];
    const directMatch = resolveOwningProjectForCwd(input.cwd, list, [], IS_WINDOWS);
    let owned = directMatch;
    if (!owned) {
      const rawWs = await invoke<WorkspaceDto[]>("list_workspaces").catch(() => []);
      const workspaces = Array.isArray(rawWs) ? rawWs : [];
      owned = resolveOwningProjectForCwd(input.cwd, list, workspaces, IS_WINDOWS);
    }
    if (owned) {
      const projectPack = await loadProjectContextPack({
        name: owned.project.name,
        path: owned.project.path,
        workDir: owned.workDir,
        workMode: normalizeWorkMode(owned.project.workMode),
        writeReview: false,
        kind: "session",
        reuseKey: input.reuseKey,
        agentId: input.agentId,
        native: input.native,
        expectedProjectRoot: extractBoundProjectRootFromReuseKey(input.reuseKey),
      });
      if (projectPack.trim()) parts.push(projectPack.trim());
    }
  } catch {
    // 非项目或读取失败按空项目包处理
  }
  return parts.join("\n\n");
}
