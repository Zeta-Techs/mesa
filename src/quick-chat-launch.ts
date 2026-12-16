/**
 * 「快速开聊」与「接着聊一段旧对话」的派发入口（侧栏、⌘K、顶部导航岛、侧栏项目树、工作台、对话页共用）。
 * 纯逻辑在 quick-chat.ts。
 *
 * 快速开聊＝新对话（2026-10-18 用户拍板，取代原弹层）：点了直接到一个空白聊天，Agent · 连接 · 模型 · 思考、权限、
 * 文件夹都在输入框里选，默认用上次快速开聊发第一句时的选择、文件夹默认「随手聊」（`~/ccode/scratch`）。
 * 还是发第一句才启动（2026-10-17 用户选定）。再点一次：有还没说过话的随手聊标签就切过去，聊过的不复用。
 * 刻意不做的事：不建项目、不建工作区、不写 `.ccode`、不注册、不选模板、不落 TASK.md；随手聊目录不 git init。
 */
import { invoke } from "@tauri-apps/api/core";
import { loadOfficialAliases, sessionRuntimeKey, useAppStore } from "./store";
import { AGENTS, type ConversationPageDto, type ProjectDto, type RunDto, type SessionMetaDto } from "./types";
import {
  OneShotPrefetch,
  PAGE_CACHE_LIMIT,
  REST_CACHE_LIMIT,
  RESUME_LOOKUP_TTL_MS,
  VersionedCache,
} from "./conversation-prefetch";
import { projectChatLaunch, sessionProjectResumeProfileId } from "./project-agents";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey, samePath } from "./path-utils";
import { resolveProjectEntryRoute } from "./workspace-flow";
import { normalizeWorkMode, projectChatReuseKey } from "./work-mode";
import { confirmDialog } from "./components/ConfirmDialog";
import { resumeAsReadOnly, resumeSessionReuseKey } from "./chat-permission";
import {
  lastWriteIsMesas,
  resolveActiveSessionHolder,
  resumeProfileChoice,
} from "./terminal-resume";
import {
  QUICK_CHAT_KEY_PREFIX,
  pickQuickChatDefault,
  chatChoiceForProfile,
  decideProjectMainAction,
  projectMainReuseKey,
  profileCanAutoStart,
  sessionDisplayTitle,
  type QuickChatChoice,
} from "./quick-chat";
import { dismissToast, toast } from "./toast";

const CHOICE_KEY = "ccode.quickChat";
/** 原弹层「每次都先问我」的两个键：弹层没了，打开快速开聊时顺手清掉 */
const RETIRED_KEYS = ["ccode.quickChatAlwaysAsk", "ccode.quickChatSkip"];

function loadChoice(): QuickChatChoice {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? "{}");
    return typeof v === "object" && v !== null ? (v as QuickChatChoice) : {};
  } catch {
    return {};
  }
}

let scratchDirReq: Promise<string | null> | null = null;
/** 随手聊目录的绝对路径（ensure_scratch_dir，顺手建好）：不放项目的研讨记录也写在这里；拿不到给 null、下回再试 */
export function scratchDir(): Promise<string | null> {
  scratchDirReq ??= invoke<string>("ensure_scratch_dir").catch(() => {
    scratchDirReq = null;
    return null;
  });
  return scratchDirReq;
}

/** 快速开聊标签发出第一句、Agent 起来之后记下这次的选择（TerminalView launch 调）：下次快速开聊照它开。
 *  不记文件夹（每次都从「随手聊」开始）和权限（完全访问每次都要人确认） */
export function saveQuickChatChoice(choice: QuickChatChoice): void {
  try {
    localStorage.setItem(CHOICE_KEY, JSON.stringify(choice));
  } catch {
    /* 隐私模式写不进就算了 */
  }
}

function loadLastLaunch(): { agentId?: string; profileId?: string } {
  try {
    const v: unknown = JSON.parse(localStorage.getItem("ccode.lastLaunch") ?? "{}");
    return typeof v === "object" && v !== null ? (v as { agentId?: string; profileId?: string }) : {};
  } catch {
    return {};
  }
}

/** 开一个空白随手聊标签（界面按设置「工作界面」走，文件夹「随手聊」，聊天模式发第一句才启动、终端模式在启动面板点运行或发送）。
 *  随手聊目录建不出来时退回主目录，不拦着人开聊。
 *  reseedBlank：已有还没说过话的随手聊标签时，是否把它的配置改成 pick（快速开聊不改、连接页点名要连接才改） */
async function openBlankChat(
  pick: QuickChatChoice & { agentId: string },
  reseedBlank: boolean,
  prompt?: string,
): Promise<void> {
  // 带一句话开聊（上手向导「发这一句试试」）：人点的按钮上写着这句话，点了就发；有可用连接才自动启动，
  // 否则照常只落空态。另开新标签，不复用还没说过话的那个（复用会把这句话丢掉）
  const send = Boolean(prompt?.trim() && pick.profileId);
  const { setPendingTerminal, setPage } = useAppStore.getState();
  const cwd = await invoke<string>("ensure_scratch_dir").catch(() => "~");
  setPendingTerminal({
    cwd,
    extraEnv: {},
    title: "随手聊",
    agentId: pick.agentId,
    profileId: pick.profileId,
    model: pick.model,
    effort: pick.effort ?? null,
    autoStart: send,
    ...(send ? { initialPrompt: prompt } : {}),
    clean: true,
    // 每个随手聊标签一把自己的复用键（后端按它认 Run）；再点快速开聊按前缀找还没说过话的那个
    reuseKey: `${QUICK_CHAT_KEY_PREFIX}${crypto.randomUUID()}`,
    ...(send ? {} : { reuseBlank: QUICK_CHAT_KEY_PREFIX }),
    reseedBlank,
  });
  setPage("terminal");
}

/** 快速开聊默认用谁（pickQuickChatDefault）；项目里开新对话、项目没设默认时也退回它 */
function quickChatDefaultPick(): QuickChatChoice & { agentId: string } {
  const { profiles, settings, agents, onboardingOfficial } = useAppStore.getState();
  const hidden = new Set(settings?.hiddenProfiles ?? []);
  const agentOrder = AGENTS.map((a) => a.id);
  const installedSet = new Set((agents ?? []).filter((a) => a.binaryPath).map((a) => a.id));
  const installed = agentOrder.filter((id) => installedSet.has(id));
  return pickQuickChatDefault({
    remembered: loadChoice(),
    lastLaunch: loadLastLaunch(),
    usable: (profiles ?? [])
      .filter((p) =>
        profileCanAutoStart(p, hidden.has(p.id), {
          officialProbe: onboardingOfficial,
        }),
      )
      .map((p) => ({ id: p.id, agent: p.agent, models: p.models })),
    installed,
    agentOrder,
  });
}

/** 开一个空白随手聊（或切到还没说过话的那个）。选谁见 pickQuickChatDefault；
 *  传入 profile 时指定用该连接开聊（上手引导多连接试聊） */
export async function openQuickChat(
  prompt?: string,
  profile?: { id: string; agent: string; models?: readonly string[] | null },
): Promise<void> {
  for (const key of RETIRED_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* 忽略 */
    }
  }
  if (profile) {
    await openBlankChat(chatChoiceForProfile(profile), true, prompt);
    return;
  }
  await openBlankChat(quickChatDefaultPick(), false, prompt);
}

const inFlightProjectMain = new Map<string, Promise<boolean>>();

function formatLaunchError(reason: unknown): string {
  if (reason instanceof Error) return reason.message.trim() || "未知错误";
  return String(reason ?? "").trim() || "未知错误";
}

function openConversationAndWait(s: SessionMetaDto): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    openConversation(s, { onOpened: done, onSkipped: done });
  });
}

function reportProjectMainError(project: ProjectDto | string, toastKey: string, reason: string): void {
  toast(`打开项目主对话失败：${reason}`, "error", {
    key: toastKey,
    sticky: true,
    actions: [
      {
        label: "重试",
        primary: true,
        onClick: () => {
          void openProjectMain(project);
        },
      },
    ],
  });
}

async function runOpenProjectMain(project: ProjectDto | string, toastKey: string): Promise<boolean> {
  let target: ProjectDto;
  if (typeof project === "string") {
    let list: ProjectDto[];
    try {
      const raw = await invoke<ProjectDto[] | null>("list_projects");
      list = Array.isArray(raw) ? raw : [];
    } catch (reason) {
      reportProjectMainError(project, toastKey, formatLaunchError(reason));
      return false;
    }
    const found = list.find((p) => samePath(p.path, project, IS_WINDOWS));
    if (!found) {
      reportProjectMainError(project, toastKey, "找不到这个项目");
      return false;
    }
    target = found;
  } else {
    target = project;
  }

  const route = resolveProjectEntryRoute(target);
  const initialState = useAppStore.getState();
  const preCheck = decideProjectMainAction({
    projectPath: target.path,
    isWindows: IS_WINDOWS,
    openTabs: initialState.terminalRunInputs,
    pendingReuseKey: initialState.pendingTerminal?.reuseKey,
    runs: null,
    sessions: initialState.sessions,
    sessionsScanned: false,
  });
  if (preCheck.kind === "focus_tab") {
    initialState.setPage(route.page);
    initialState.focusTab(preCheck.tabId);
    dismissToast(toastKey);
    return true;
  }
  if (preCheck.kind === "pending_launch") {
    initialState.setPage(route.page);
    dismissToast(toastKey);
    return true;
  }

  let runs: RunDto[] = [];
  let readError: string | null = null;
  try {
    const rawRuns = await invoke<RunDto[] | null>("run_list", { projectRoot: target.path });
    runs = Array.isArray(rawRuns) ? rawRuns : [];
  } catch (reason) {
    readError = formatLaunchError(reason);
  }

  const afterRunsState = useAppStore.getState();
  let decision = decideProjectMainAction({
    projectPath: target.path,
    isWindows: IS_WINDOWS,
    openTabs: afterRunsState.terminalRunInputs,
    pendingReuseKey: afterRunsState.pendingTerminal?.reuseKey,
    runs,
    sessions: afterRunsState.sessions,
    sessionsScanned: false,
    readError,
  });

  if (decision.kind === "await_sessions") {
    let scanError: string | null = null;
    try {
      await useAppStore.getState().loadSessions(false);
    } catch (reason) {
      scanError = formatLaunchError(reason);
    }
    const afterScanState = useAppStore.getState();
    decision = decideProjectMainAction({
      projectPath: target.path,
      isWindows: IS_WINDOWS,
      openTabs: afterScanState.terminalRunInputs,
      pendingReuseKey: afterScanState.pendingTerminal?.reuseKey,
      runs,
      sessions: afterScanState.sessions,
      sessionsScanned: true,
      readError: scanError,
    });
  }

  switch (decision.kind) {
    case "focus_tab": {
      const cur = useAppStore.getState();
      cur.setPage(route.page);
      cur.focusTab(decision.tabId);
      dismissToast(toastKey);
      return true;
    }
    case "pending_launch":
      useAppStore.getState().setPage(route.page);
      dismissToast(toastKey);
      return true;
    case "resume_session":
      dismissToast(toastKey);
      await openConversationAndWait(decision.session);
      return true;
    case "create_blank":
      dismissToast(toastKey);
      openProjectChat(target, true);
      return true;
    case "error":
    case "await_sessions":
      reportProjectMainError(
        project,
        toastKey,
        decision.kind === "error" ? decision.reason : "会话列表尚未就绪",
      );
      return false;
  }
}

/**
 * 打开或恢复项目主对话（侧栏点项目名、顶栏项目芯片、⌘K、专家团、项目页「进入运行页主对话」共用）：
 * - 按 `pathKey(path, IS_WINDOWS)` 合并同项目在途请求，直到恢复/创建派发完成后才释放；不同项目互不阻塞；
 * - 命中主对话运行记录但内存 `sessions` 尚未扫到时，先复用在途 `loadSessions(false)` 等扫描完再判断；
 * - 读取失败时不误建空白主对话，弹出带「重试」按钮的错误提示并返回 `false`。
 */
export function openProjectMain(project: ProjectDto | string): Promise<boolean> {
  const rawPath = typeof project === "string" ? project : project.path;
  const key = pathKey(rawPath, IS_WINDOWS);
  const toastKey = `open-project-main:${key || "unknown"}`;
  if (key) {
    const existing = inFlightProjectMain.get(key);
    if (existing) return existing;
  }
  const task = runOpenProjectMain(project, toastKey).finally(() => {
    if (key && inFlightProjectMain.get(key) === task) {
      inFlightProjectMain.delete(key);
    }
  });
  if (key) inFlightProjectMain.set(key, task);
  return task;
}

/** 在某个项目里开一段新对话（侧栏项目行 ＋、项目页「＋ 新对话」）。2026-10-24 用户：点了 ＋ 不该自己开跑——
 *  原先带着项目说明当第一句直接启动，Agent 不等人开口就开始翻项目；同一项目再点 ＋ 还会切回旧标签、把说明再发一遍。
 *  现在和快速开聊一样：空白输入框，文件夹就是这个项目，用谁按项目「对话」槽 > 项目默认（projectChatLaunch），
 *  都没设退回快速开聊的默认；发第一句才启动，项目说明（项目设置里的对话注入）由 TerminalView 发第一句时附在前面。
 *  每次都是新对话：只复用这个项目里还没说过话的那个 */
export function openProjectChat(project: ProjectDto, main = false): void {
  const mode = normalizeWorkMode(project.workMode);
  const kind = mode === "coding" || mode === "office" ? mode : "research";
  const { profiles, setPendingTerminal, setPage } = useAppStore.getState();
  const bound = projectChatLaunch(profiles, project);
  const pick = bound ?? quickChatDefaultPick();
  const presetTier = bound?.permissionTier ?? null;
  const permSeed =
    presetTier === "discuss"
      ? { permission: "discuss" as const, permissionMode: null }
      : presetTier
        ? { permission: "write_tree" as const, permissionMode: presetTier }
        : {};
  const prefix = `${projectChatReuseKey(kind, project.path)}:`;
  const route = resolveProjectEntryRoute(project);
  setPendingTerminal({
    cwd: project.path,
    extraEnv: {},
    title: project.name,
    agentId: pick.agentId,
    profileId: pick.profileId,
    model: pick.model,
    effort: bound?.effort ?? null,
    ...(main
      ? { surface: "chat", permissionMode: route.permissionMode, reuseKey: projectMainReuseKey(project.path, IS_WINDOWS) }
      : { ...permSeed, reuseKey: `${prefix}${crypto.randomUUID()}`, reuseBlank: prefix }),
    autoStart: false,
  });
  setPage(route.page);
}

/** 连接页「新对话」：用点的这条连接开空白对话，输入框里写着的就是它，发一句话看有没有回复，用来快速检查连接可不可用。
 *  不看「记住的」默认，也不预先挡不可用的连接（缺端点 / 缺密钥 / 已停用都照样打开，问题由输入框和启动提示如实说出来）；
 *  已有空白随手聊标签时复用它但把选择改成这条（不然会落在选着别的连接的标签上，检查就白做了） */
export async function openChatWithProfile(profile: {
  id: string;
  agent: string;
  models?: readonly string[] | null;
}): Promise<void> {
  await openBlankChat(chatChoiceForProfile(profile), true);
}

type SessionResumeConfig = {
  model: string | null;
  effort: string | null;
  nativeMode?: boolean | null;
  preferOfficial?: boolean;
  rawModel?: string | null;
};

type ResumeLookup = {
  run: RunDto | null;
  config: SessionResumeConfig | null;
  /** 调用方没给项目连接预填时按会话目录现找（工作台「最近对话」、对话页「继续」不知道项目） */
  projects: ProjectDto[];
};
// 点开对话前要等的两样东西与摆出来的记录页，鼠标移上去就先取（conversation-prefetch.ts）。
// 接回身份开启短时复用（TTL 内复用，发消息/启动接回时经 invalidateResumeLookup 立即失效），
// 避免来回点同几段历史对话时每次都重新读磁盘 session_resume_config 与 SQLite。
const resumeLookups = new OneShotPrefetch<ResumeLookup>(RESUME_LOOKUP_TTL_MS, Date.now, true);
const conversationPages = new VersionedCache<ConversationPageDto>(PAGE_CACHE_LIMIT);
const conversationRests = new VersionedCache<ConversationPageDto>(REST_CACHE_LIMIT);

function resumeLookupKey(s: SessionMetaDto): string {
  return `${s.agent}\n${s.sessionId}`;
}

export function invalidateResumeLookup(agent: string, sessionId: string): void {
  resumeLookups.drop(`${agent}\n${sessionId}`);
}

async function fetchResumeLookup(s: SessionMetaDto, includeProjects = true): Promise<ResumeLookup> {
  const [run, config, projects] = await Promise.all([
    invoke<RunDto | null>("run_find", {
      reuseKey: null,
      agent: s.agent,
      sessionId: s.sessionId,
    }).catch(() => null),
    invoke<SessionResumeConfig>("session_resume_config", {
      agent: s.agent,
      sessionId: s.sessionId,
      filePath: s.filePath,
    }).catch(() => null),
    includeProjects ? invoke<ProjectDto[]>("list_projects").catch(() => []) : Promise.resolve<ProjectDto[]>([]),
    loadOfficialAliases().catch(() => ({})),
  ]);
  return { run, config, projects };
}

/** 只看不接的标签摆出来的最近一页记录：会话更新时间没变就复用上次读的（version 传 updatedAt） */
export function conversationPageFor(
  agent: string,
  filePath: string,
  version: string,
): Promise<ConversationPageDto> {
  return conversationPages.get(`${agent}\n${filePath}`, version, () =>
    invoke<ConversationPageDto>("get_session_conversation_page", {
      agent,
      filePath,
      before: null,
      around: null,
    }),
  );
}

/**
 * 首屏之前的全部记录（get_session_conversation_rest）：[0, cursor) 这一段写完就不会再变，按 cursor 认版本，
 * 来回切同几段对话不再每次重读、重传整段（2026-10-26）。聊天层与对话页回放共用
 */
export function conversationRestFor(
  agent: string,
  filePath: string,
  before: number,
): Promise<ConversationPageDto> {
  return conversationRests.get(`${agent}\n${filePath}`, String(before), () =>
    invoke<ConversationPageDto>("get_session_conversation_rest", { agent, filePath, before }),
  );
}

/** 已经取回来的记录页 / 更早记录（没有就 undefined）：标签第一帧就把记录摆出来，不先画一帧空白 */
export function cachedConversationPage(agent: string, filePath: string, version: string): ConversationPageDto | undefined {
  return conversationPages.peek(`${agent}\n${filePath}`, version);
}
export function cachedConversationRest(agent: string, filePath: string, before: number): ConversationPageDto | undefined {
  return conversationRests.peek(`${agent}\n${filePath}`, String(before));
}

/** 只看不接的标签点开前最多为记录多等这么久（ms）：再慢就先切过去，记录到了再摆（点下去那一行已先亮，等待期间不算没反应） */
const RECORD_WAIT_MS = 350;

/**
 * 点开前把要摆的最近一页取好，和接回身份一起等：标签一出来第一帧就带着记录，原先的画面一直留到那一刻，
 * 不先空一帧（2026-10-26 用户：切对话黑一下）。更早的整段不等（2026-10-26 实测：整段要等上百毫秒），
 * 标签摆出最近一页后在后台接上，接上时画面不动。取不到或太慢不挡，照旧先切
 */
function prepareRecord(s: SessionMetaDto): Promise<unknown> {
  const page = conversationPageFor(s.agent, s.filePath, s.updatedAt ?? "").catch(() => null);
  return Promise.race([page, new Promise((r) => setTimeout(r, RECORD_WAIT_MS))]);
}

/**
 * 等这一帧画出来：侧栏点下去的高亮先上屏，再派发切换。切换那一帧要挂整段聊天（2026-10-26 实测 100–200ms），
 * 和高亮挤在同一帧里，点下去就整个没反应直到聊天画完（2026-12-11 去掉它改「同帧直切」后用户反馈延迟感明显变重，恢复）
 */
function afterPaint(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

/** 鼠标移到列表里的一段对话上：先把点开要等的东西取回来。Mesa 里已经开着它的不用取（点了只是切过去） */
export function prefetchConversation(s: SessionMetaDto): void {
  if (!s.alive) return;
  const { liveSessions, terminalRunInputs } = useAppStore.getState();
  if (
    resolveActiveSessionHolder(
      liveSessions,
      terminalRunInputs,
      sessionRuntimeKey(s.agent, s.sessionId),
      s.agent,
      s.sessionId,
    ).holder
  ) {
    return;
  }
  resumeLookups.prefetch(resumeLookupKey(s), () => fetchResumeLookup(s, false));
  // 更早的整段也一起取：点开后最近一页一摆出来就能当场接上，不再等它（2026-10-26）
  void conversationPageFor(s.agent, s.filePath, s.updatedAt ?? "")
    .then((page) => (page.cursor != null ? conversationRestFor(s.agent, s.filePath, page.cursor) : null))
    .catch(() => {});
}

/** 列表里点一段对话（侧栏项目树、工作台「最近对话」、对话页「继续」，2026-10-23 侧栏挂对话第一期）：
 *  进运行页这段对话，记录先摆出来、能直接写，发第一句才接回（只看不起进程）。
 *  源文件已经不在的接不回，去对话页看保留下来的快照。 */
export function openConversation(
  s: SessionMetaDto,
  opts?: { preferredProfileId?: string | null; split?: boolean; onOpened?: () => void; onSkipped?: () => void },
): void {
  if (!s.alive) {
    const { setOpenSessionReq, setPage } = useAppStore.getState();
    setOpenSessionReq({ agent: s.agent, sessionId: s.sessionId });
    setPage("sessions");
    opts?.onOpened?.();
    return;
  }
  resumeSessionInTerminal(s, {
    preferredProfileId: opts?.preferredProfileId,
    lazy: true,
    split: opts?.split,
    onOpened: opts?.onOpened,
    onSkipped: opts?.onSkipped,
  });
}

/** 恢复一条历史会话进终端（列表点对话经 openConversation 走 lazy；其余入口直接接回）：不开新会话。
    cwd 用会话原目录——worktree 会话的 projectPath 已归并回真实仓库（展示层另有工作区标注）。
    Mesa 里已经有标签持着这条会话（在跑的、只看没接的、还没登记完的都算）时只切过去，不重复 resume。
    reuseKey 按会话 id：同一对话重复点切回同一标签；终端页消费处另有 runId/会话身份兜底
    （进程活着时不重复 resume，防 active writer 冲突）。
    这条会话正在 Mesa 以外的终端里跑（iTerm / Ghostty 里直接敲的 claude，会话文件一分钟内还在写）时先确认：
    两个进程接着同一段对话会把记录写乱（2026-10-17 用户问在外部终端用 Agent CLI 要完善什么）。
    最后那笔是 Mesa 自己刚停掉的进程写的不算（lastWriteIsMesas，2026-10-24 误报实证）。
    连接 / 模型 / 思考档默认用这段对话上次的（resumeProfileChoice + session_resume_config，2026-10-24 用户）。
    Run 身份（runId/taskId/profileId）先查齐再一次性派发——先派发再补写会被终端页
    即时消费掉，补写条件不再成立，同一会话分裂成新 Run。
    onOpened：已切到 / 已派发之后回调；用户在确认框里取消时调 onSkipped。
    lazy：只打开、不起进程，发第一句才接回（见 openConversation）；split：放到右侧分屏，正看着的那段留在左边 */
export function resumeSessionInTerminal(
  s: SessionMetaDto,
  opts?: {
    preferredProfileId?: string | null;
    onOpened?: () => void;
    onSkipped?: () => void;
    lazy?: boolean;
    split?: boolean;
  },
): void {
  const { setPendingTerminal, setPage, liveSessions, setLiveSession, focusTab, terminalRunInputs } =
    useAppStore.getState();
  const { holder, stale } = resolveActiveSessionHolder(
    liveSessions,
    terminalRunInputs,
    sessionRuntimeKey(s.agent, s.sessionId),
    s.agent,
    s.sessionId,
  );
  if (stale) setLiveSession(s.agent, s.sessionId, null);
  if (holder && !opts?.split) {
    const switchToHolder = () => {
      setPage("terminal");
      focusTab(holder);
      opts?.onOpened?.();
    };
    // 列表点开（lazy）切到已开着 / 温热池里的那段：同样先让点下去的高亮上屏
    if (opts?.lazy) void afterPaint().then(switchToHolder);
    else switchToHolder();
    return;
  }
  const dispatchLookup = ({ run, config, projects }: ResumeLookup) => {
    const { profiles, settings, agents } = useAppStore.getState();
    const choice = resumeProfileChoice({
      agentId: s.agent,
      own: s.profileId ?? run?.profileId,
      // 侧栏给了就用侧栏的；别的入口按这段对话所属的项目补，同一段对话从哪儿点开都一样
      preferred:
        opts?.preferredProfileId ??
        sessionProjectResumeProfileId(profiles, projects, s, IS_WINDOWS),
      profiles,
      hidden: settings?.hiddenProfiles,
    });
    const main = run?.reuseKey?.startsWith("project-main:") === true;
    const reuseKey = main ? run?.reuseKey ?? undefined : resumeSessionReuseKey(s, run?.reuseKey);
    const isDiscuss = resumeAsReadOnly(run);
    const isReader = Boolean(s.reader || reuseKey?.startsWith("reader:"));
    const readerAsk =
      !isDiscuss && isReader && agents.find((a) => a.id === s.agent)?.permissionModes.includes("ask");
    setPendingTerminal({
      cwd: s.cwd ?? s.projectPath,
      extraEnv: {},
      title: sessionDisplayTitle(s),
      resume: {
        agentId: s.agent,
        sessionId: s.sessionId,
        provider: s.provider,
      },
      reuseKey,
      // 先出方案按 permission: "discuss" 接回（后端据此注入只读/计划参数），不置 readonly 锁：
      // readonly 仅留给只读分叉与聊想法，普通先出方案对话应继续展示四档权限菜单与方案卡
      ...(isDiscuss ? { permission: "discuss" as const } : {}),
      ...(main ? { surface: "chat" as const, permissionMode: "ask" as const } : {}),
      ...(readerAsk ? { permissionMode: "ask" as const } : {}),
      runId: run?.id,
      taskId: run?.taskId || undefined,
      ...choice,
      sessionModel: config?.model ?? null,
      sessionRawModel: config?.rawModel ?? null,
      preferOfficial: config?.preferOfficial || undefined,
      effort: config?.effort?.trim() || null,
      resumeLazy: opts?.lazy || undefined,
      split: opts?.split || undefined,
    });
    setPage("terminal");
    opts?.onOpened?.();
  };

  // 快路径：预取已就绪且无需弹外部运行确认框时不再等任何 IPC，只等点下去的高亮上屏一帧就派发
  const lookupKey = resumeLookupKey(s);
  const needProjects = opts?.preferredProfileId === undefined;
  const cachedLookup = resumeLookups.peek(lookupKey);
  const pageWarm = !opts?.lazy || Boolean(cachedConversationPage(s.agent, s.filePath, s.updatedAt ?? ""));
  if (
    cachedLookup &&
    pageWarm &&
    (!needProjects || cachedLookup.projects.length > 0) &&
    !(s.live && !holder && !lastWriteIsMesas(s.updatedAt, cachedLookup.run))
  ) {
    if (opts?.lazy) void afterPaint().then(() => dispatchLookup(cachedLookup));
    else dispatchLookup(cachedLookup);
    return;
  }

  void (async () => {
    const [lookup] = await Promise.all([
      resumeLookups.take(lookupKey, () => fetchResumeLookup(s, needProjects)),
      opts?.lazy && !pageWarm ? prepareRecord(s) : null,
      opts?.lazy ? afterPaint() : null,
    ]);
    const finalLookup =
      needProjects && lookup.projects.length === 0
        ? { ...lookup, projects: await invoke<ProjectDto[]>("list_projects").catch(() => []) }
        : lookup;
    if (s.live && !holder && !lastWriteIsMesas(s.updatedAt, finalLookup.run)) {
      const ok = await confirmDialog(
        "这段对话可能正在别的终端里运行\n\n两边同时聊，回复会交错写进同一段记录。先在那个终端里退出再继续；刚退出的话可以直接继续。",
        { confirmText: "仍在 Mesa 里继续", focusCancel: true },
      );
      if (!ok) {
        opts?.onSkipped?.();
        return;
      }
    }
    dispatchLookup(finalLookup);
  })().catch((reason) => {
    // 查运行记录或确认框出错时按「跳过」收尾，调用方（如 openProjectMain 的在途锁）不会一直挂着；留日志便于排查
    console.error("恢复会话失败", reason);
    opts?.onSkipped?.();
  });
}
