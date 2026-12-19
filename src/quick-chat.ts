/** 「快速开聊」纯逻辑（tests/quick-chat.test.ts）：默认选择、空白标签复用与收起。
 *  2026-10-18 用户拍板：快速开聊＝新对话（不弹窗、选择全在输入框里）。
 *  随手聊历史列表（新对话右键菜单、聊天空态）2026-10-23 撤掉：对话挂进侧栏项目树（sidebar-chats.ts）；
 *  运行页标签条与它的「+」2026-10-24 撤掉，新开只走侧栏「新对话」与项目行 ＋。 */
import type { SessionMetaDto } from "./types";
import type { RunOverviewInput } from "./run-overview.ts";
import { pathKey, samePath } from "./path-utils.ts";
import {
  chatEligibleModelsForProfile,
  isProfileAutoDefaultEligible,
  type ChatCandidateFilterOptions,
} from "./chat-model-eligibility.ts";

/** 快速开聊的自动路径只使用明确可启动且具备可对话模型的配置；只有出图/向量模型、缺密钥/账号或探测失败一律不选为默认（V12B）。 */
export function profileCanAutoStart(
  profile: {
    id?: string;
    agent?: string;
    models?: readonly string[] | null;
    accountType?: "api" | "official" | string;
    hasKey?: boolean;
    noAuth?: boolean;
    slotMissing?: boolean;
    connectionStatus?: string;
    modelSyncStatus?: string;
  },
  hidden = false,
  opts?: Omit<ChatCandidateFilterOptions, "hiddenProfileIds">,
): boolean {
  if (hidden) return false;
  return isProfileAutoDefaultEligible(
    {
      id: profile.id ?? "_",
      agent: profile.agent ?? "_",
      models: profile.models,
      accountType: profile.accountType,
      hasKey: profile.hasKey,
      noAuth: profile.noAuth,
      slotMissing: profile.slotMissing,
      connectionStatus: profile.connectionStatus,
      modelSyncStatus: profile.modelSyncStatus,
    },
    opts,
  );
}

/** 快速开聊标签的复用键前缀：每个标签带自己的 `quickchat:<uuid>`（后端按复用键认 Run，不能共用一个），
 *  再点快速开聊时按前缀找还没说过话的那个 */
export const QUICK_CHAT_KEY_PREFIX = "quickchat:";

export type QuickChatChoice = {
  agentId?: string;
  profileId?: string;
  model?: string;
  effort?: string | null;
};

/**
 * 连接页「新对话」：点哪条连接就用哪条开空白对话，不走「记住的 / 上次启动的」那套默认。
 * 模型取这条连接名单里的第一个（名单首个即启动默认），名单为空则不预选、交给输入框里的默认。
 * 目的是让人快速验证这条连接能不能用：开出来写着的就是点的那条，发一句话看有没有回复。
 */
export function chatChoiceForProfile(profile: {
  id: string;
  agent: string;
  models?: readonly string[] | null;
}): QuickChatChoice & { agentId: string; profileId: string } {
  const elig = chatEligibleModelsForProfile({ models: profile.models });
  const model = elig.models[0] ?? undefined;
  return {
    agentId: profile.agent,
    profileId: profile.id,
    ...(model ? { model } : {}),
    effort: null,
  };
}

/**
 * 快速开聊直接开的那个空白对话用谁（不弹窗，选择都在输入框里，开出来能看见、能改）：
 * 上次快速开聊发出第一句时用的 → 同一家的另一条可用连接 → 运行页上次启动的 → 本机装了的第一家里第一条可用连接 →
 * 任意一条可用连接。一条可用连接都没有时仍给出一家 Agent（输入框里提示先去「连接」页添加）。
 * 模型只在连接就是记住的那条、且它的模型名单里有（或名单为空）时沿用；思考档跟着模型走。
 * 取代 2026-09-06「直达只接受记住的那条，失效退回弹层」：弹层没了，换成别的连接时输入框里写着是哪条。
 */
export function pickQuickChatDefault(input: {
  remembered: QuickChatChoice;
  lastLaunch: { agentId?: string; profileId?: string };
  /** 可用的连接（已按 profileCanAutoStart 过滤） */
  usable: readonly { id: string; agent: string; models: readonly string[] }[];
  /** 本机装了的 Agent，按界面顺序 */
  installed: readonly string[];
  /** 全部 Agent，按界面顺序（都没装时取第一家） */
  agentOrder: readonly string[];
}): QuickChatChoice & { agentId: string } {
  const { remembered, lastLaunch, installed, agentOrder } = input;
  const usable = input.usable.filter((p) => !chatEligibleModelsForProfile(p).hasOnlyNonChatModels);
  const exact = usable.find(
    (p) => p.id === remembered.profileId && p.agent === remembered.agentId,
  );
  if (exact) {
    const elig = chatEligibleModelsForProfile(exact);
    const remModel = remembered.model?.trim() ?? "";
    const remIsChat =
      Boolean(remModel) && !chatEligibleModelsForProfile({ models: [remModel] }).hasOnlyNonChatModels;
    const keepModel =
      remIsChat && (elig.usesDefaultModel || elig.models.includes(remModel));
    return {
      agentId: exact.agent,
      profileId: exact.id,
      ...(keepModel ? { model: remembered.model, effort: remembered.effort ?? null } : {}),
    };
  }
  const sameAgent = usable.find((p) => p.agent === remembered.agentId);
  if (sameAgent) return { agentId: sameAgent.agent, profileId: sameAgent.id };
  const last = usable.find(
    (p) => p.id === lastLaunch.profileId && p.agent === lastLaunch.agentId,
  );
  if (last) return { agentId: last.agent, profileId: last.id };
  for (const agent of installed) {
    const first = usable.find((p) => p.agent === agent);
    if (first) return { agentId: agent, profileId: first.id };
  }
  if (usable[0]) return { agentId: usable[0].agent, profileId: usable[0].id };
  return {
    agentId: remembered.agentId || installed[0] || agentOrder[0] || "claude-code",
  };
}

/** 还没说过话的标签：没起过进程、没接上会话、不是重启后等接回的占位。再点快速开聊只复用这种 */
export function isBlankChatTab(
  tab: { resumeSessionId?: string | null },
  status?: { alive?: boolean; running?: boolean; sessionId?: string | null } | null,
): boolean {
  if (tab.resumeSessionId) return false;
  if (!status) return true;
  return !status.alive && !status.running && !status.sessionId;
}

/** 从列表点开一段对话时，刚才看着的那个标签能不能顺手收掉（2026-10-23 侧栏挂对话第一期）：
 *  只看了没说的对话（preview：带着要接的会话、还没起进程），或还没说过话的空白新对话；
 *  输入框里有字、有图的不收（收了就丢了） */
export function isThrowawayTab(
  tab: { resumeSessionId?: string | null; reuseKey?: string; preview?: boolean },
  status: { alive?: boolean; running?: boolean; sessionId?: string | null } | null | undefined,
  hasDraft: boolean,
  hasQueued = false,
): boolean {
  if (hasDraft || hasQueued || status?.alive || status?.running) return false;
  if (tab.preview && tab.resumeSessionId) return true;
  return isNewChatKey(tab.reuseKey) && isBlankChatTab(tab, status);
}

/** 「新对话」入口开的空白标签：快速开聊（`quickchat:<uuid>`）与项目行「＋ 新对话」（`project-chat:<类型>:<项目>:project:<uuid>`，
 *  兼容旧前缀 `<类型>:<项目>:project:<uuid>`；2026-10-24 起每次 ＋ 都是一段新对话）。别的入口开的空白标签（问 AI、阅读、步骤…）不算 */
export function isNewChatKey(key: string | null | undefined): boolean {
  if (!key) return false;
  return (
    key.startsWith(QUICK_CHAT_KEY_PREFIX) ||
    /^(?:project-chat:)?(?:office|coding|research):.+:project:[^:]+$/.test(key)
  );
}

/** pty_spawn 前归一复用键：
 *  - 旧版项目级「＋ 新对话」键 `<类型>:<项目>:project:<uuid>` 补上 `project-chat:` 前缀，
 *    免得 `coding:` 前缀被后端当成隔离工作树（coding_lane）拦下主仓写盘；
 *  - 主仓直接进入或看改动时的 `lane:<主仓>` 改为 `primary:<主仓>`，隔离工作树仍保留 `lane:`。 */
export function normalizeSpawnReuseKey(
  reuseKey: string | null | undefined,
  cwd: string,
  projectRoots: readonly string[],
  isWindows = false,
): string | null {
  if (!reuseKey) return null;
  if (
    isNewChatKey(reuseKey) &&
    !reuseKey.startsWith("project-chat:") &&
    !reuseKey.startsWith(QUICK_CHAT_KEY_PREFIX)
  ) {
    return `project-chat:${reuseKey}`;
  }
  const lanePath = reuseKey.startsWith("lane:")
    ? reuseKey.slice(5)
    : reuseKey.startsWith("wt:")
      ? reuseKey.slice(3)
      : null;
  if (
    lanePath &&
    pathKey(lanePath, isWindows) === pathKey(cwd, isWindows) &&
    projectRoots.some((root) => pathKey(root, isWindows) === pathKey(cwd, isWindows))
  ) {
    return `primary:${lanePath}`;
  }
  return reuseKey;
}

/** Windows 上 Codex 在主目录启动、又跑在沙箱里（非「完全访问」）时要先提醒：Codex 的 Windows 沙箱跑命令前
 *  会给工作目录下每一项改访问权限，主目录 = 整个用户文件夹（文档、桌面、AppData…），很慢，还会给沙箱账户
 *  留下写权限；开发版里改到 Mesa 源码会让 tauri dev 重编译并重启 Mesa（2026-10-20 实测）。
 *  完全访问不进沙箱，不改权限，不提醒 */
export function codexSandboxCoversHome(input: {
  agentId: string;
  cwd: string;
  home: string;
  permissionMode: string | null | undefined;
  isWindows: boolean;
}): boolean {
  if (!input.isWindows || input.agentId !== "codex" || input.permissionMode === "full") return false;
  const cwd = input.cwd.trim();
  if (!cwd || cwd === "~") return true;
  return !!input.home && pathKey(cwd, true) === pathKey(input.home, true);
}

/** 默认随手聊目录：家目录下 `ccode/scratch`（与 ensure_scratch_dir 同口径）。
 *  未添加到项目的编码仓库（例如 Mesa 源码目录）不算随手聊。 */
export function isScratchCwd(path: string, isWindows = false): boolean {
  if (!path) return false;
  const k = pathKey(path, isWindows);
  return k.endsWith("/ccode/scratch") || k.includes("/ccode/scratch/");
}

/** 列表行标题：自定义标题 > 会话标题 > 摘要 > 兜底。
 *  会话标题来自后端解析器（首条实质 user 消息；纯问候语已在 usable_title 层跳过） */
export function sessionDisplayTitle(s: SessionMetaDto): string {
  return s.customTitle ?? s.title ?? s.summary ?? "未命名对话";
}

export const PROJECT_MAIN_KEY_PREFIX = "project-main:";

/** 项目主对话的唯一复用键：`project-main:<规范化项目路径>` */
export function projectMainReuseKey(projectPath: string, isWindows = false): string {
  return `${PROJECT_MAIN_KEY_PREFIX}${pathKey(projectPath, isWindows)}`;
}

/** 判断一条复用键是否归属指定项目的主对话（兼容不同斜杠或 Windows 盘符大小写） */
export function isProjectMainKeyFor(
  reuseKey: string | null | undefined,
  projectPath: string,
  isWindows = false,
): boolean {
  if (!reuseKey || !reuseKey.startsWith(PROJECT_MAIN_KEY_PREFIX)) return false;
  const suffix = reuseKey.slice(PROJECT_MAIN_KEY_PREFIX.length);
  return Boolean(suffix) && pathKey(suffix, isWindows) === pathKey(projectPath, isWindows);
}

export function findIdleProjectMainTab(
  tabs: readonly RunOverviewInput[],
  projectPath: string,
  isWindows: boolean,
): RunOverviewInput | undefined {
  return tabs.find((tab) =>
    isProjectMainKeyFor(tab.reuseKey, projectPath, isWindows) &&
    samePath(tab.cwd, projectPath, isWindows) &&
    isBlankChatTab({}, tab) && !tab.runId && !tab.queuedCount,
  );
}

export interface ProjectMainRunCandidate {
  reuseKey?: string | null;
  agent: string;
  sessionId?: string | null;
  internal?: boolean;
  status?: string | null;
  createdAt?: string | null;
  closedAt?: string | null;
}

function compareTimestampDesc(a: string | null | undefined, b: string | null | undefined): number {
  const rawA = a?.trim() ?? "";
  const rawB = b?.trim() ?? "";
  if (rawA === rawB) return 0;
  const msA = rawA ? Date.parse(rawA) : Number.NaN;
  const msB = rawB ? Date.parse(rawB) : Number.NaN;
  if (!Number.isNaN(msA) && !Number.isNaN(msB) && msA !== msB) return msB - msA;
  return rawA < rawB ? 1 : -1;
}

function listProjectMainRunsDesc<R extends ProjectMainRunCandidate>(
  runs: readonly R[],
  projectPath: string,
  isWindows = false,
): R[] {
  const candidates = runs.filter(
    (r) => !r.internal && Boolean(r.sessionId?.trim()) && isProjectMainKeyFor(r.reuseKey, projectPath, isWindows),
  );
  if (candidates.length === 0) return [];
  return [...candidates].sort((a, b) => {
    const byCreated = compareTimestampDesc(a.createdAt, b.createdAt);
    if (byCreated !== 0) return byCreated;
    const aOpen = a.closedAt == null || a.closedAt.trim() === "";
    const bOpen = b.closedAt == null || b.closedAt.trim() === "";
    if (aOpen !== bOpen) return aOpen ? -1 : 1;
    return compareTimestampDesc(a.closedAt, b.closedAt);
  });
}

/**
 * 同一项目存在多条 `project-main:` 运行记录时，挑出最近的一段可关联会话的主对话记录。
 * 说明：后端 `runs.rs` 的 `run_list` 按 `ORDER BY created_at DESC LIMIT 500` 查询返回；
 * 前端不依赖返回顺序，先剔除 internal 与尚未产生 sessionId 的记录，再显式按 `createdAt` 降序排列
 * （`createdAt` 相同时未关闭记录优先，再按 `closedAt` 降序），确保始终命中最近一段主对话。
 */
export function pickLatestProjectMainRun<R extends ProjectMainRunCandidate>(
  runs: readonly R[],
  projectPath: string,
  isWindows = false,
): R | null {
  return listProjectMainRunsDesc(runs, projectPath, isWindows)[0] ?? null;
}

export type ProjectMainDecision<S> =
  | { kind: "focus_tab"; tabId: string }
  | { kind: "pending_launch" }
  | { kind: "await_sessions"; runAgent: string; runSessionId: string }
  | { kind: "resume_session"; session: S }
  | { kind: "create_blank" }
  | { kind: "error"; reason: string };

/**
 * 项目主对话打开/恢复纯判定：
 * 1. 运行页已有同项目主对话标签 → 聚焦该标签；已有待终端页消费的同项目主对话请求 → 不重复新建；
 * 2. 读取项目、运行记录或会话列表出错 → 返回 error（由上层提示可重试错误，绝不误建空白主对话）；
 * 3. 无主对话运行记录 → 新建空白主对话；
 * 4. 按 `createdAt` 从新到旧核对主对话运行记录：
 *    - 命中最新一段有效会话且 `alive === true`（源文件仍在）→ 恢复该会话（接续成功后命中新主会话，不误认旧会话）；
 *    - 命中最新一段但 `alive === false`（源文件已删）→ 新建空白主对话（不倒退回已被接替的旧会话）；
 *    - 未命中且尚未等待过会话扫描 → 返回 `await_sessions`，待复用在途扫描完成后再判一次；
 *    - 扫描完成后若该条是新模型启动即失败、从未落盘会话文件的空壳记录（`status === "failed"`），跳过它继续恢复原主会话；
 *    - 其余扫描完成后仍无会话 → 新建空白主对话。
 */
export function decideProjectMainAction<
  T extends { tabId: string; reuseKey?: string | null },
  R extends ProjectMainRunCandidate,
  S extends Pick<SessionMetaDto, "agent" | "sessionId" | "alive">,
>(input: {
  projectPath: string;
  isWindows?: boolean;
  openTabs: readonly T[];
  pendingReuseKey?: string | null;
  runs?: readonly R[] | null;
  sessions: readonly S[];
  sessionsScanned: boolean;
  readError?: string | null;
}): ProjectMainDecision<S> {
  const isWindows = input.isWindows ?? false;
  const open = input.openTabs.find((tab) => isProjectMainKeyFor(tab.reuseKey, input.projectPath, isWindows));
  if (open) return { kind: "focus_tab", tabId: open.tabId };
  if (isProjectMainKeyFor(input.pendingReuseKey, input.projectPath, isWindows)) {
    return { kind: "pending_launch" };
  }
  const err = input.readError?.trim();
  if (err) return { kind: "error", reason: err };

  const latestRun = pickLatestProjectMainRun(input.runs ?? [], input.projectPath, isWindows);
  if (!latestRun) return { kind: "create_blank" };
  const candidates = listProjectMainRunsDesc(input.runs ?? [], input.projectPath, isWindows);

  for (const cand of candidates) {
    const runSessionId = cand.sessionId?.trim();
    if (!runSessionId) continue;
    const matched = input.sessions.find(
      (s) => s.agent === cand.agent && s.sessionId === runSessionId,
    );
    if (matched) {
      return matched.alive ? { kind: "resume_session", session: matched } : { kind: "create_blank" };
    }
    if (!input.sessionsScanned) {
      return { kind: "await_sessions", runAgent: cand.agent, runSessionId };
    }
    if (cand.status?.trim() === "failed") {
      continue;
    }
    return { kind: "create_blank" };
  }
  return { kind: "create_blank" };
}
