/**
 * 侧栏项目树挂对话的纯逻辑（2026-10-23 用户拍板第一期，tests/sidebar-chats.test.ts）。
 * 口径：对话是唯一的对象，每段对话只归一个文件夹（某个项目或随手聊），侧栏项目树就是这棵树；
 * 点一段对话进运行页能直接写，只看不起进程。这里只算「哪个文件夹列哪几段、各带什么状态点、默认展开谁」。
 */
import type { SessionMetaDto } from "./types";
import { pathKey, pathWithin } from "./path-utils.ts";
import { isScratchCwd } from "./quick-chat.ts";
import { sessionExcludedFromProjectList } from "./session-filter.ts";
import { caretOfAttention, strongestCaret, withUnread, type RunCaretState } from "./run-caret.ts";
import { unreadKeyOf } from "./chat-unread.ts";
import { tidySessionTitle } from "./session-title.ts";
import { roundCauseLabel, type RoundCause } from "./step-loop.ts";

/** 每个文件夹下最多列几段，更早的走「全部 N 条」进对话页 */
export const SIDEBAR_CHAT_LIMIT = 5;

/** 专家团项目（已常驻「项目群」+ 全部专家行）下面默认列几段最近对话，点「显示更多」展开 */
export const SIDEBAR_GROUP_CHAT_LIMIT = 3;

/** 随手聊在展开偏好里的键（项目用 pathKey） */
export const SCRATCH_FOLDER_KEY = "scratch";

/** 自动起名的「MMDD|类型|」前缀（类型闭集见 AGENTS.md 会话标题）：侧栏窄，只留主题，完整标题放悬停 */
const AUTO_TITLE_PREFIX = /^\d{4}\|(?:功能|设计|修复|优化|发布|探索|文档|研究)\|\s*/;

/** 去掉项目名后剩下的至少这么多字才去（再短就看不出是哪件事了） */
const FOLDER_PREFIX_MIN_REST = 4;

/** 侧栏短标题。给了所在文件夹名（挂在某个课题下时）再去掉开头重复的课题名：流程步骤的对话起名时带着项目背景，
 *  常写成「测试项目综述大纲…」，挂在「测试项目」下面这几个字是重复的，还把后半截挤出侧栏（2026-10-26）。
 *  只改显示，完整标题照旧放悬停 */
export function sidebarChatTitle(full: string, folderName?: string): string {
  const trimmed = full.trim();
  const short = trimmed.replace(AUTO_TITLE_PREFIX, "").trim() || trimmed;
  const folder = folderName?.trim() ?? "";
  if ([...folder].length < 2 || !short.toLowerCase().startsWith(folder.toLowerCase())) return short;
  const rest = short.slice(folder.length).replace(/^[\s·:：|｜\-—_，,、]+/, "");
  return [...rest].length >= FOLDER_PREFIX_MIN_REST ? rest : short;
}

function listable(s: SessionMetaDto): boolean {
  // 源文件不在的接不回也看不了回放，留给对话页（那里有保留下来的快照）
  return s != null && !s.archived && !s.internal && s.alive && !sessionExcludedFromProjectList(s);
}

/** 课题 / 随手聊下面列不列：没起名、也没说过一句话的空对话不占侧栏（2026-10-26 用户：随手聊被「未命名对话」占满），
 *  对话页照列。正开着的照列（openKeys = `agent\nsessionId`）：只说了句「你好」的新对话起不出标题，
 *  不列就一直是只有 × 的标签行、没有 ⋯（2026-11-01 用户）。置顶是人手钉的，不走这条 */
function listedInFolder(s: SessionMetaDto, openKeys: ReadonlySet<string>): boolean {
  return listable(s) && (!tidySessionTitle(s).unnamed || openKeys.has(`${s.agent}\n${s.sessionId}`));
}

/** 精读对话在项目菜单打开后照列：只看还在、没归档（统一排除表本来就把它们挡在外面，listable 不适用） */
function readerListable(s: SessionMetaDto): boolean {
  return !!s.reader && !s.archived && !s.internal && s.alive;
}

function byRecent(a: SessionMetaDto, b: SessionMetaDto): number {
  const x = a.updatedAt ?? "";
  const y = b.updatedAt ?? "";
  return x < y ? 1 : x > y ? -1 : 0;
}

/** 某个项目的对话：会话目录就是它，或落在它的工作区 / 工作树里（projectPath 多已归并回主仓，这里兜底），按最近活动倒序。
 *  精读对话（沉浸阅读区派的，一篇一段）默认不列：多了把课题下面挤乱，回去接着读走文献的「继续精读」；
 *  项目菜单「显示精读对话」打开后照列（showReader，2026-11-06 用户） */
export function projectChats(
  sessions: readonly SessionMetaDto[],
  root: string,
  worktrees: readonly string[] = [],
  isWindows = false,
  openKeys: ReadonlySet<string> = new Set(),
  showReader = false,
  showSteps = true,
): SessionMetaDto[] {
  const key = pathKey(root, isWindows);
  return sessions
    .filter(
      (s) =>
        (s.reader ? showReader && readerListable(s) : listedInFolder(s, openKeys)) &&
        (showSteps || !s.stepName) &&
        (pathKey(s.projectPath, isWindows) === key ||
          worktrees.some((w) => pathWithin(s.projectPath, w, isWindows))),
    )
    .sort(byRecent);
}

/** 负责人工位「这一步的对话」：本项目里挂在这一步的对话（步骤名或工作区名对得上，同侧栏负责人行的认法），按最近活动排。
 *  带流程的项目侧栏不再按步骤列对话（design-expert-roster §22.2），这一步以前的对话从工位这里点开（2026-12-03 用户）。
 *  worktrees 传这一步的工作区路径：工作区里的会话目录已归并回仓库，传上防漏 */
export function stepChats(
  sessions: readonly SessionMetaDto[],
  root: string,
  worktrees: readonly string[],
  step: { name: string; workspaceName: string },
  isWindows = false,
): SessionMetaDto[] {
  const ws = step.workspaceName.trim();
  return projectChats(sessions, root, worktrees, isWindows).filter(
    (s) => s.stepName === step.name || (ws !== "" && s.workspace === ws),
  );
}

/** 哪些课题在侧栏列出精读对话（项目菜单「显示精读对话」，2026-11-06）：本机 localStorage，存课题的 pathKey */
export const READER_CHATS_SHOWN_KEY = "ccode.projectShowReaderChats";

export function parseReaderChatsShown(raw: string | null): string[] {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : [];
  } catch {
    return [];
  }
}

export function toggleReaderChatsShown(shown: readonly string[], folderKey: string): string[] {
  return shown.includes(folderKey) ? shown.filter((k) => k !== folderKey) : [...shown, folderKey];
}

/** 某个课题有没有精读对话（项目菜单有这一项才出开关；刚开起尚未落盘的精读标签也算） */
export function hasReaderChats(
  sessions: readonly SessionMetaDto[],
  root: string,
  isWindows = false,
  runs: readonly OpenTabInput[] = [],
): boolean {
  const key = pathKey(root, isWindows);
  return (
    sessions.some((s) => readerListable(s) && pathKey(s.projectPath, isWindows) === key) ||
    runs.some(
      (r) => !r.shell && (r.reuseKey ?? "").startsWith("reader:") && pathWithin(r.cwd, root, isWindows),
    )
  );
}

/** 哪些课题在侧栏隐藏模板对话（流程步骤的对话，stepName 非空；2026-11-20 用户拍板改回默认显示，
 *  项目菜单提供「隐藏模板对话 / 显示模板对话」按课题收起或恢复）。本机 localStorage，存课题的 pathKey；
 *  解析 / 开关复用精读那一对。故意用新键名，避免此前手动开过显示的课题升级后被反向隐藏 */
export const STEP_CHATS_HIDDEN_KEY = "ccode.projectHideStepChats";

/** 某个课题有没有模板对话（项目菜单有这一项才出开关）：挂在课题下面的会话 + 刚开起尚未落盘的步骤标签都算 */
export function hasStepChats(
  sessions: readonly SessionMetaDto[],
  root: string,
  worktrees: readonly string[] = [],
  isWindows = false,
  runs: readonly OpenTabInput[] = [],
): boolean {
  const key = pathKey(root, isWindows);
  const roots = [root, ...worktrees];
  return (
    sessions.some(
      (s) =>
        !!s.stepName &&
        listable(s) &&
        (pathKey(s.projectPath, isWindows) === key || worktrees.some((w) => pathWithin(s.projectPath, w, isWindows))),
    ) ||
    runs.some(
      (r) =>
        !r.shell &&
        !!openTabStep(r.railStep, r.reuseKey) &&
        roots.some((rt) => rt && pathWithin(r.cwd, rt, isWindows)),
    )
  );
}

/**
 * 置顶的对话（2026-10-24 用户：侧栏「都做」）：常回去的几段钉在树最上面「置顶」一节，跨课题，不再在原课题下重复列。
 * 记本机（同课题置顶，localStorage CHAT_PINS_KEY），键 = agent\nsessionId，顺序 = 置顶的先后。
 * 对话页的「保留」是另一回事（存一份快照防 CLI 清掉），两者不挂钩。
 */
export const CHAT_PINS_KEY = "ccode.sidebarChatPins";

export function parseChatPins(raw: string | null): string[] {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.includes("\n")) : [];
  } catch {
    return [];
  }
}

/** 置顶 / 取消置顶：新置顶的排在最后（同课题置顶） */
export function toggleChatPin(pins: readonly string[], key: string): string[] {
  return pins.includes(key) ? pins.filter((k) => k !== key) : [...pins, key];
}

/** 多选里几段一起置顶 / 取消置顶（2026-10-27）：有没钉的就把没钉的按点选顺序接在后面；全都钉着才一起取消 */
export function pinPicked(pins: readonly string[], picked: readonly string[]): string[] {
  const missing = picked.filter((k) => !pins.includes(k));
  if (missing.length > 0) return [...pins, ...missing];
  const drop = new Set(picked);
  return pins.filter((k) => !drop.has(k));
}

/** 侧栏多选（2026-10-27）：⌘（Windows 上 Ctrl）点一行 = 加进 / 拿出；⇧ 点 = 从起点到这一行整段换上（同访达）。
 *  order 是侧栏里眼下列着的对话从上到下；起点不在里面就只选这一行 */
export function nextPicked(
  prev: ReadonlySet<string>,
  order: readonly string[],
  key: string,
  anchor: string | null,
  mode: "toggle" | "range",
): Set<string> {
  if (mode === "toggle") {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  }
  const a = anchor == null ? -1 : order.indexOf(anchor);
  const b = order.indexOf(key);
  if (a < 0 || b < 0) return new Set([key]);
  return new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1));
}

/** 多选提醒（coach-tips.ts noteSingleAct）贴哪一行：刚处理的那段在侧栏里的下一段（没有就上一段），就是接下来最可能要处理的那段 */
export function nudgeAnchor(order: readonly string[], key: string): string | null {
  const i = order.indexOf(key);
  if (i < 0) return null;
  return order[i + 1] ?? order[i - 1] ?? null;
}

/**
 * 项目内置顶（2026-11-05 用户：科研流程发起的检索 / 精读 / 大纲对话要一直留在项目下面随时接着聊，不被新对话挤进「显示更多」）。
 * 流程步骤的对话（stepName 非空）自动置顶，人手取消的记 dropped；别的项目对话人手置顶记 pinned。
 * 键 = agent\nsessionId（全局唯一，不分项目存）；与树最上面跨课题的「置顶」（CHAT_PINS_KEY）是两回事，钉到那里的不在项目下重复列。
 */
export const PROJECT_CHAT_PINS_KEY = "ccode.projectChatPins";

export interface ProjectChatPins {
  pinned: string[];
  dropped: string[];
}

export function parseProjectChatPins(raw: string | null): ProjectChatPins {
  const keys = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.includes("\n")) : [];
  try {
    const v = JSON.parse(raw ?? "{}") as { pinned?: unknown; dropped?: unknown } | null;
    return { pinned: keys(v?.pinned), dropped: keys(v?.dropped) };
  } catch {
    return { pinned: [], dropped: [] };
  }
}

/** 这段眼下在不在项目内置顶里 */
export function isProjectPinned(s: SessionMetaDto, pins: ProjectChatPins): boolean {
  const key = `${s.agent}\n${s.sessionId}`;
  return s.stepName ? !pins.dropped.includes(key) : pins.pinned.includes(key);
}

/** 在项目里置顶 / 取消：流程对话改 dropped，其余改 pinned（新置顶的排在最后） */
export function toggleProjectChatPin(pins: ProjectChatPins, s: SessionMetaDto): ProjectChatPins {
  const key = `${s.agent}\n${s.sessionId}`;
  const on = isProjectPinned(s, pins);
  const pinned = pins.pinned.filter((k) => k !== key);
  const dropped = pins.dropped.filter((k) => k !== key);
  if (s.stepName) return { pinned, dropped: on ? [...dropped, key] : dropped };
  return { pinned: on ? pinned : [...pinned, key], dropped };
}

/** 一个项目的对话（projectChats 的输出，最近在前）拆成项目内置顶与其余：
 *  置顶里流程对话在前、按开工先后（就是流程顺序），人手置顶的跟在后面、按置顶先后；其余保持原顺序 */
export function splitProjectPinned(
  chats: readonly SessionMetaDto[],
  pins: ProjectChatPins,
  autoPinSteps = true,
): { pinned: SessionMetaDto[]; rest: SessionMetaDto[] } {
  const steps: SessionMetaDto[] = [];
  const manual: SessionMetaDto[] = [];
  const rest: SessionMetaDto[] = [];
  const manualSet = new Set(pins.pinned);
  for (const s of chats) {
    if (!autoPinSteps) {
      if (manualSet.has(`${s.agent}\n${s.sessionId}`)) manual.push(s);
      else rest.push(s);
      continue;
    }
    if (!isProjectPinned(s, pins)) rest.push(s);
    else (s.stepName ? steps : manual).push(s);
  }
  steps.sort((a, b) => {
    const x = a.createdAt ?? a.updatedAt ?? "";
    const y = b.createdAt ?? b.updatedAt ?? "";
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const order = new Map(pins.pinned.map((k, i) => [k, i]));
  manual.sort((a, b) => order.get(`${a.agent}\n${a.sessionId}`)! - order.get(`${b.agent}\n${b.sessionId}`)!);
  return { pinned: [...steps, ...manual], rest };
}

/** 「置顶」一节列哪几段：按置顶顺序，归档 / 内部 / 源文件不在的不列（同各课题口径） */
export function pinnedChats(sessions: readonly SessionMetaDto[], pins: readonly string[]): SessionMetaDto[] {
  const byKey = new Map(sessions.filter(listable).map((s) => [`${s.agent}\n${s.sessionId}`, s]));
  return pins.map((k) => byKey.get(k)).filter((s): s is SessionMetaDto => s != null);
}

/** 随手聊的对话：`~/ccode/scratch` 里的；随手聊目录被登记成项目后归那个项目，不重复列 */
export function scratchChats(
  sessions: readonly SessionMetaDto[],
  projectPaths: readonly string[],
  isWindows = false,
  openKeys: ReadonlySet<string> = new Set(),
): SessionMetaDto[] {
  const projects = new Set(projectPaths.filter(Boolean).map((p) => pathKey(p, isWindows)));
  return sessions
    .filter(
      (s) =>
        listedInFolder(s, openKeys) &&
        isScratchCwd(s.projectPath, isWindows) &&
        !projects.has(pathKey(s.projectPath, isWindows)),
    )
    .sort(byRecent);
}

/**
 * 分叉出来的对话挂在原对话下面（2026-10-31 用户照 Claude 客户端侧栏）。认两种来路：CLI 自己的真分叉（forkedFrom，
 * Claude 续链里分出去的那条）和 Mesa 的「从这里分叉 / 分叉成新对话」（同一家的接力，handoffFrom*）；跨家接力不算分叉。
 * 返回原对话的 `agent\nsessionId`，不是分叉的返回 null
 */
export function forkParentKey(s: SessionMetaDto): string | null {
  if (s.forkedFrom) return `${s.agent}\n${s.forkedFrom}`;
  if (s.handoffFromSession && s.handoffFromAgent === s.agent) return `${s.agent}\n${s.handoffFromSession}`;
  return null;
}

export interface ForkRow {
  s: SessionMetaDto;
  /** 0 = 顶格；1 起是分叉，分叉的分叉再深一层 */
  depth: number;
  /** 底下挂着几段（含分叉的分叉）；0 = 没有分叉，不给开合箭头 */
  forks: number;
}

/**
 * 一个文件夹里的对话按分叉挂好（输入按最近活动倒序）：分叉紧跟在原对话下面，原对话不在这份列表里的照常顶格；
 * 一家子排在其中最近动过的那一段的位置（分叉刚聊过，原对话跟着往上走），同一层仍按最近活动
 */
export function nestForks(chats: readonly SessionMetaDto[]): ForkRow[] {
  const keyOf = (s: SessionMetaDto) => `${s.agent}\n${s.sessionId}`;
  const byKey = new Map(chats.map((s) => [keyOf(s), s]));
  const parentOf = (s: SessionMetaDto): string | null => {
    const p = forkParentKey(s);
    return p && p !== keyOf(s) && byKey.has(p) ? p : null;
  };
  // 绕回自己的（数据坏了才会有）当顶格，不然整串都挂不出来
  const inCycle = (s: SessionMetaDto) => {
    const seen = new Set([keyOf(s)]);
    for (let p = parentOf(s); p; p = parentOf(byKey.get(p)!)) {
      if (seen.has(p)) return true;
      seen.add(p);
    }
    return false;
  };
  const kids = new Map<string, SessionMetaDto[]>();
  const roots: SessionMetaDto[] = [];
  for (const s of chats) {
    const p = inCycle(s) ? null : parentOf(s);
    if (p) kids.set(p, [...(kids.get(p) ?? []), s]);
    else roots.push(s);
  }
  const index = new Map(chats.map((s, i) => [keyOf(s), i]));
  const rank = new Map<string, number>();
  const size = new Map<string, number>();
  const measure = (s: SessionMetaDto): number => {
    const k = keyOf(s);
    let r = index.get(k)!;
    let n = 0;
    for (const c of kids.get(k) ?? []) {
      r = Math.min(r, measure(c));
      n += 1 + size.get(keyOf(c))!;
    }
    rank.set(k, r);
    size.set(k, n);
    return r;
  };
  roots.forEach(measure);
  const byRank = (a: SessionMetaDto, b: SessionMetaDto) => rank.get(keyOf(a))! - rank.get(keyOf(b))!;
  const out: ForkRow[] = [];
  const walk = (s: SessionMetaDto, depth: number) => {
    out.push({ s, depth, forks: size.get(keyOf(s))! });
    for (const c of [...(kids.get(keyOf(s)) ?? [])].sort(byRank)) walk(c, depth + 1);
  };
  for (const r of [...roots].sort(byRank)) walk(r, 0);
  return out;
}

/** 收起分叉的那几段底下的不列；keep（正看着的那段）被收在里面时照样列出来，不然侧栏里找不到「现在在哪」 */
export function foldForks(rows: readonly ForkRow[], folded: ReadonlySet<string>, keep: string | null = null): ForkRow[] {
  const out: ForkRow[] = [];
  let hideBelow: number | null = null;
  for (const r of rows) {
    if (hideBelow != null && r.depth <= hideBelow) hideBelow = null;
    const key = `${r.s.agent}\n${r.s.sessionId}`;
    if (hideBelow != null) {
      if (key === keep) out.push(r);
      continue;
    }
    out.push(r);
    if (r.forks > 0 && folded.has(key)) hideBelow = r.depth;
  }
  return out;
}

/** 收起了分叉的对话记在本机（键同置顶） */
export const FORK_FOLDS_KEY = "ccode.sidebarForkFolds";

/** 随手聊「归档 N 天没动的」默认天数 */
export const SCRATCH_STALE_DAYS = 7;

/** 项目文件夹「收尾 N 天没动的对话」默认天数 */
export const PROJECT_STALE_DAYS = 14;

/** 自动收尾旧对话天数偏好（0 = 关闭，默认关闭不擅自隐藏对话） */
export const AUTO_SETTLE_DAYS_KEY = "ccode.sidebar.autoSettleDays";
export const AUTO_SETTLE_DAY_OPTIONS = [0, 7, 14, 30] as const;
export type AutoSettleDays = (typeof AUTO_SETTLE_DAY_OPTIONS)[number];

export function parseAutoSettleDays(raw: string | null | undefined): AutoSettleDays {
  const n = Number(raw);
  return (AUTO_SETTLE_DAY_OPTIONS as readonly number[]).includes(n) ? (n as AutoSettleDays) : 0;
}

export function nextAutoSettleDays(cur: AutoSettleDays): AutoSettleDays {
  const idx = AUTO_SETTLE_DAY_OPTIONS.indexOf(cur);
  return AUTO_SETTLE_DAY_OPTIONS[(idx + 1) % AUTO_SETTLE_DAY_OPTIONS.length]!;
}

/** 随手聊里多少天没动的对话（节头 ⋯ 一键归档用，2026-10-26）：连侧栏不列的空对话一起算；
 *  外面还在跑的、Mesa 里开着的、未读或受保护的、不知道什么时候动过的都不算。调用方先剔掉置顶的 */
export function staleScratchChats(
  sessions: readonly SessionMetaDto[],
  projectPaths: readonly string[],
  openKeys: ReadonlySet<string>,
  nowMs: number,
  days = SCRATCH_STALE_DAYS,
  isWindows = false,
): SessionMetaDto[] {
  const projects = new Set(projectPaths.filter(Boolean).map((p) => pathKey(p, isWindows)));
  const cutoff = nowMs - days * 86_400_000;
  return sessions.filter((s) => {
    if (!listable(s) || s.live || openKeys.has(`${s.agent}\n${s.sessionId}`)) return false;
    if (!isScratchCwd(s.projectPath, isWindows) || projects.has(pathKey(s.projectPath, isWindows))) return false;
    const at = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
    return Number.isFinite(at) && at < cutoff;
  });
}

/** 某个项目（含工作树）里超过 N 天未动的旧对话（受活跃保护：置顶、已打开标签、运行中、未读、外部写入一律跳过） */
export function staleProjectChats(
  sessions: readonly SessionMetaDto[],
  projectRoot: string,
  worktreeRoots: readonly string[],
  protectedKeys: ReadonlySet<string>,
  nowMs: number,
  days = PROJECT_STALE_DAYS,
  isWindows = false,
): SessionMetaDto[] {
  const roots = [projectRoot, ...worktreeRoots].filter(Boolean);
  if (roots.length === 0) return [];
  const cutoff = nowMs - days * 86_400_000;
  return sessions.filter((s) => {
    if (!listable(s) || s.live || protectedKeys.has(`${s.agent}\n${s.sessionId}`)) return false;
    if (!roots.some((r) => pathWithin(s.projectPath, r, isWindows))) return false;
    const at = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
    return Number.isFinite(at) && at < cutoff;
  });
}

/** 侧栏自动收尾候选：开启自动收尾天数（>0）时，挑出全侧栏久未活跃且未受保护的旧对话 */
export function staleAutoSettleChats(
  sessions: readonly SessionMetaDto[],
  protectedKeys: ReadonlySet<string>,
  nowMs: number,
  days: number,
): SessionMetaDto[] {
  if (!Number.isFinite(days) || days <= 0) return [];
  const cutoff = nowMs - days * 86_400_000;
  return sessions.filter((s) => {
    if (!listable(s) || s.live || protectedKeys.has(`${s.agent}\n${s.sessionId}`)) return false;
    const at = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
    return Number.isFinite(at) && at < cutoff;
  });
}

/** 运行页标签的状态镜像里本节要用的几样（RunOverviewInput 的子集） */
export interface ChatRunInput {
  tabId: string;
  agentId: string;
  sessionId?: string | null;
  cwd: string;
  running: boolean;
  shell: boolean;
  attention: "done" | "working" | "confirm" | null;
  /** 分叉标签的原会话 id（run-overview forkOf） */
  forkOf?: string | null;
}

/** 行尾的运行状态光标（run-caret.ts）；null = 没开着 */
export type ChatDot = RunCaretState | null;

/** 对话行的状态：Mesa 里开着它的标签按注意力（等确认 / 干活 / 闲着）；Mesa 外的终端正在写它、这一轮还没收尾算在干活（后端 live：闲着补写元数据不算） */
export function chatDot(s: SessionMetaDto, runs: readonly ChatRunInput[]): ChatDot {
  const run = runs.find((r) => r.sessionId === s.sessionId && r.agentId === s.agent);
  if (run) {
    if (!run.running || run.shell) return null;
    return caretOfAttention(run.attention);
  }
  return s.live ? "working" : null;
}

/** 文件夹行（收起时也看得见）的状态：这个文件夹里最要紧的那个（等确认 > 干活 > 闲着） */
export function folderDot(
  roots: readonly string[],
  runs: readonly ChatRunInput[],
  isWindows = false,
): ChatDot {
  return strongestCaret(
    runs
      .filter((r) => r.running && !r.shell && roots.some((root) => root && pathWithin(r.cwd, root, isWindows)))
      .map((r) => caretOfAttention(r.attention)),
  );
}

/**
 * 课题下被开关收起来没列的对话（手动隐藏的模板对话 / 默认隐藏的精读对话）最要紧的状态：
 * 课题展开时可见的对话行自己报状态，但被隐藏的那些没有行，由课题节头行尾代报，避免 AI 在跑或等确认时侧栏毫无提示。
 */
export function hiddenFolderDot(input: {
  root: string;
  worktrees?: readonly string[];
  runs: readonly OpenTabInput[];
  sessions?: readonly SessionMetaDto[];
  pinnedKeys?: ReadonlySet<string>;
  showReader?: boolean;
  showSteps?: boolean;
  unread?: ReadonlySet<string>;
  focusedTabId?: string | null;
  highlightChatKey?: string | null;
  isWindows?: boolean;
}): ChatDot {
  const showReader = input.showReader ?? false;
  const showSteps = input.showSteps ?? true;
  if (showReader && showSteps) return null;
  const isWindows = input.isWindows ?? false;
  const worktrees = input.worktrees ?? [];
  const roots = [input.root, ...worktrees];
  const key = pathKey(input.root, isWindows);
  const bySession = new Map<string, SessionMetaDto>();
  const carets: ChatDot[] = [];
  for (const s of input.sessions ?? []) {
    const sk = `${s.agent}\n${s.sessionId}`;
    bySession.set(sk, s);
    if (input.pinnedKeys?.has(sk)) continue;
    const inRoot =
      pathKey(s.projectPath, isWindows) === key ||
      worktrees.some((w) => pathWithin(s.projectPath, w, isWindows));
    if (!inRoot) continue;
    const hiddenReader = !showReader && readerListable(s);
    const hiddenStep = !showSteps && !s.reader && !!s.stepName && listable(s);
    if (!hiddenReader && !hiddenStep) continue;
    carets.push(withUnread(chatDot(s, input.runs), sk !== input.highlightChatKey && Boolean(input.unread?.has(sk))));
  }
  for (const r of input.runs) {
    if (r.shell) continue;
    const sk = r.sessionId ? `${r.agentId}\n${r.sessionId}` : null;
    if (sk && input.pinnedKeys?.has(sk)) continue;
    if (!roots.some((rt) => rt && pathWithin(r.cwd, rt, isWindows))) continue;
    const meta = sk ? bySession.get(sk) : undefined;
    const hiddenReader =
      !showReader && ((r.reuseKey ?? "").startsWith("reader:") || Boolean(meta?.reader));
    const hiddenStep =
      !showSteps && (!!openTabStep(r.railStep, r.reuseKey) || Boolean(meta?.stepName));
    if (!hiddenReader && !hiddenStep) continue;
    carets.push(
      withUnread(
        r.running ? caretOfAttention(r.attention) : null,
        r.tabId !== input.focusedTabId && Boolean(input.unread?.has(unreadKeyOf(r))),
      ),
    );
  }
  return strongestCaret(carets);
}

/** 随手聊文件夹的状态（随手聊没有固定根路径，按目录口径认） */
export function scratchDot(runs: readonly ChatRunInput[], isWindows = false): ChatDot {
  return strongestCaret(
    runs
      .filter((r) => r.running && !r.shell && isScratchCwd(r.cwd, isWindows))
      .map((r) => caretOfAttention(r.attention)),
  );
}

/** 正在看的标签落在哪个文件夹：随手聊 → SCRATCH_FOLDER_KEY；否则取包含它的最深一行（工作树归主仓） */
export function currentFolderKey(
  cwd: string | null | undefined,
  folders: readonly { root: string; worktrees: readonly string[] }[],
  projectPaths: readonly string[],
  isWindows = false,
): string | null {
  if (!cwd) return null;
  const registered = projectPaths.some((p) => pathKey(p, isWindows) === pathKey(cwd, isWindows));
  if (isScratchCwd(cwd, isWindows) && !registered) return SCRATCH_FOLDER_KEY;
  let best: { key: string; depth: number } | null = null;
  for (const f of folders) {
    for (const root of [f.root, ...f.worktrees]) {
      if (!root || !pathWithin(cwd, root, isWindows)) continue;
      const depth = pathKey(root, isWindows).length;
      if (!best || depth > best.depth) best = { key: pathKey(f.root, isWindows), depth };
    }
  }
  return best?.key ?? null;
}

/** 文件夹展开没有：人手开关过的按记下的；没碰过的只展开正在聊的那个（不然一棵树全摊开） */
export function folderOpen(
  key: string,
  prefs: Readonly<Record<string, boolean>>,
  currentKey: string | null,
): boolean {
  return prefs[key] ?? key === currentKey;
}

/** 每点一次「显示更多」多列几段 */
export const SIDEBAR_CHAT_STEP = 10;

/**
 * 单个展开文件夹列几段对话（2026-12-04 用户拍板：取消按侧栏空位从上往下自动补满，
 * 避免收起一个文件夹时上面的随手聊或其他文件夹突然自动拉长、整个侧栏乱跳）：
 * 默认最多列 base（5）段，只随用户主动点「显示更多」（extra）增加，互不影响。
 */
export function folderChatLimit(
  count: number,
  extra = 0,
  base = SIDEBAR_CHAT_LIMIT,
): number {
  return Math.min(Math.max(0, count), base + Math.max(0, extra));
}

/** 点「显示更多」后这个文件夹要记的 extra：在眼下列着的段数上再多 SIDEBAR_CHAT_STEP 段 */
export function expandedExtra(shownNow: number, base = SIDEBAR_CHAT_LIMIT): number {
  return Math.max(0, shownNow - base) + SIDEBAR_CHAT_STEP;
}

/** 运行页开着的一个标签（RunOverviewInput 的子集）：侧栏要把列表里还没有的那些也摆出来 */
export interface OpenTabInput extends ChatRunInput {
  title: string;
  /** 开聊复用键：`reader:` 开头的是精读区的标签 */
  reuseKey?: string;
  /** 从步骤开的标签（商量 / 干活 / 分路 / 收尾 / 开轮）：会话还没认出来时侧栏也挂在这一步下面 */
  railStep?: RailStep | null;
}

/** 标签是从哪一步开的（开标签时就知道，不等会话落盘）：步骤名、第几步（1 起，读不到为 null）；
 *  role 只标复用键认不出的收尾一路（它和干活同一个复用键） */
export interface RailStep {
  name: string;
  index: number | null;
  role?: "merge";
}

/** 侧栏挂在步骤组里的标签按什么角色写：商量 / 第 k 路 / 收尾 / 干活（干活这一段是首轮还是后来开的轮，分组时才定）；
 *  other = 别的复用键（换一家复核等），同认出来后的那一行一样照写标题 */
export interface OpenTabStep extends RailStep {
  kind: "discuss" | "lane" | "merge" | "work" | "other";
  laneNo: number | null;
}

export type OpenTabKind = "new" | "terminal" | "chat";

export interface OpenTabRow {
  tabId: string;
  kind: OpenTabKind;
  label: string;
  dot: ChatDot;
  /** 归哪个文件夹（currentFolderKey 同口径）；null = 不在任何项目、也不是随手聊 */
  folderKey: string | null;
  /** 分叉标签还没认出新会话时挂在哪段对话下面（`agent\nsessionId`）；不是分叉为 null */
  forkParentKey: string | null;
  /** 从步骤开的（终端除外）：挂进那一步的组里，不放文件夹最上面；不是为 null */
  step: OpenTabStep | null;
}

/** 从复用键和开标签时带的步骤认角色（同后端 runs.rs step_role_of）：`discuss:` 商量、`#lane-<k>` 第 k 路，
 *  带收尾标记的是收尾，其余 `ws:` 是干活，别的复用键认不出 */
export function openTabStep(railStep: RailStep | null | undefined, reuseKey: string | undefined): OpenTabStep | null {
  if (!railStep?.name) return null;
  const key = reuseKey ?? "";
  const lane = /#lane-(\d+)$/.exec(key);
  const laneNo = lane ? Number(lane[1]) : null;
  const kind: OpenTabStep["kind"] = key.startsWith("discuss:")
    ? "discuss"
    : laneNo
      ? "lane"
      : railStep.role === "merge"
        ? "merge"
        : key.startsWith("ws:") && !key.includes("#")
          ? "work"
          : "other";
  return { ...railStep, kind, laneNo: laneNo || null };
}

/**
 * 运行页标签条撤掉以后（2026-10-24 第二期），开着、但侧栏对话列表里还没有的东西也挂在侧栏：
 * 还没说话的新对话、纯终端、刚起来还没认出会话的 Agent（也写「新对话」，认出来、进了列表就换成那一行）、列表里不列的会话（归档 / 内部）。
 * 已经有对话行的不重复（那一行就是它）；没起进程的只列正看着的那个（别的空白标签切走就收了，列出来只是噪音）。
 */
export function openTabRows(input: {
  runs: readonly OpenTabInput[];
  /** 侧栏已经列着的对话：`agent\nsessionId` */
  listed: ReadonlySet<string>;
  focusedTabId: string | null;
  folderOf: (cwd: string) => string | null;
  /** 这个文件夹列不列精读对话（showReader 同口径）；不给 = 都列。精读区开着时它的标签也不挂出来 */
  showReader?: (folderKey: string | null) => boolean;
  /** 这个文件夹列不列模板对话（带步骤的标签）；不给 = 都列 */
  showSteps?: (folderKey: string | null) => boolean;
}): OpenTabRow[] {
  const out: OpenTabRow[] = [];
  for (const r of input.runs) {
    if (r.sessionId && input.listed.has(`${r.agentId}\n${r.sessionId}`)) continue;
    const reader = (r.reuseKey ?? "").startsWith("reader:");
    if (reader && input.showReader && !input.showReader(input.folderOf(r.cwd))) continue;
    if (!r.running && !r.shell && r.tabId !== input.focusedTabId) continue;
    const step = r.shell ? null : openTabStep(r.railStep, r.reuseKey);
    if (step && input.showSteps && !input.showSteps(input.folderOf(r.cwd))) continue;
    const kind: OpenTabKind = r.shell ? "terminal" : r.running || r.sessionId ? "chat" : "new";
    const title = r.title.trim();
    const label =
      kind === "new"
        ? "新对话"
        : kind === "terminal"
          ? title && title !== "终端"
            ? title
            : "终端"
          : r.sessionId || r.forkOf
            ? title || "对话"
            : "新对话";
    out.push({
      tabId: r.tabId,
      kind,
      label,
      dot: kind === "chat" && r.running ? caretOfAttention(r.attention) : null,
      folderKey: input.folderOf(r.cwd),
      forkParentKey: r.forkOf ? `${r.agentId}\n${r.forkOf}` : null,
      step,
    });
  }
  return out;
}

export interface PaletteOpenChat {
  tabId: string;
  kind: OpenTabKind;
  /** 同侧栏：去掉「MMDD|类型|」只留主题 */
  label: string;
  /** 完整标题（搜索、悬停用） */
  fullTitle: string;
  /** 开着的 Agent 的光标；纯终端 / 没起进程的为 null */
  caret: ChatDot;
  cwd: string;
  /** 运行页正看着的那段 */
  current: boolean;
}

/**
 * 命令面板「打开的对话」（2026-10-24 用户：侧栏完全隐藏 / 收成图标时回不到没在跑的对话）：运行页里开着的全部，
 * 不管侧栏有没有列着（侧栏这时看不见）。等你确认的排最前，其次在干活的，其余按开的顺序；正看着的那段沉底（已经在它上面了）。
 * 没起进程的空白新对话只列正看着的那个（同 openTabRows：别的切走就收了）
 */
export function paletteOpenChats(
  runs: readonly OpenTabInput[],
  focusedTabId: string | null,
  /** 跑完了没看的（chat-unread.ts 的键）：光标换成蓝色，排在等确认之后 */
  unread: ReadonlySet<string> = new Set(),
): PaletteOpenChat[] {
  const rows = openTabRows({ runs, listed: new Set(), focusedTabId, folderOf: () => null });
  const out = rows.map((r) => {
    const run = runs.find((x) => x.tabId === r.tabId)!;
    return {
      tabId: r.tabId,
      kind: r.kind,
      label: r.kind === "chat" ? sidebarChatTitle(r.label) : r.label,
      fullTitle: r.label,
      caret: withUnread(
        r.kind === "chat" && run.running ? caretOfAttention(run.attention) : null,
        r.tabId !== focusedTabId && unread.has(unreadKeyOf(run)),
      ),
      cwd: run.cwd,
      current: r.tabId === focusedTabId,
    };
  });
  const rank = (c: PaletteOpenChat) =>
    c.current ? 4 : c.caret === "confirm" ? 0 : c.caret === "unread" ? 1 : c.caret === "working" ? 2 : 3;
  // sort 稳定：同档保持开的顺序
  return out.sort((a, b) => rank(a) - rank(b));
}

/** 灵动岛对话下拉「最近对话」最多列几段 */
export const RECENT_CHAT_LIMIT = 8;

/**
 * 灵动岛对话下拉的「最近对话」（2026-10-30 用户：下拉里不该是「对话管理」入口，而是最近对话）：
 * 侧栏收着时回到没开着的对话。口径同侧栏能列的（listable：未归档、非内部、源文件在），
 * 已经在「打开的对话」里的不重复，按最后活动新到旧
 */
export function recentChats(
  sessions: readonly SessionMetaDto[],
  runs: readonly ChatRunInput[],
  limit = RECENT_CHAT_LIMIT,
): SessionMetaDto[] {
  const open = new Set(runs.filter((r) => r.sessionId).map((r) => `${r.agentId}\n${r.sessionId}`));
  return sessions
    .filter((s) => listable(s) && !open.has(`${s.agent}\n${s.sessionId}`))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, limit);
}

/**
 * 侧栏里用键盘走（2026-10-24 用户：侧栏「都做」）：↑↓ 一行、Home / End 到头尾，到头不绕回；
 * 光标不在任何一行上时 ↓ 从第一行起、↑ 从最后一行起。别的键返回 null（不归这里管）
 */
export function railNavIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown") return current < 0 ? 0 : Math.min(count - 1, current + 1);
  if (key === "ArrowUp") return current < 0 ? count - 1 : Math.max(0, current - 1);
  return null;
}

// ===== 流程对话按步骤分组（2026-11-10 用户拍板：长标题 + 行尾步骤名一窄就截断、分路几段认不出是第几路）=====

/** 一行流程对话：label = 侧栏写的角色名（商量任务书 / 执行任务书 / 第 k 路 / 收尾 / 补料轮、跟进轮…）；null = 认不出角色或人改过名，照旧写标题 */
export interface StepChatRow {
  row: ForkRow;
  label: string | null;
  done: boolean;
}

export interface StepChatGroup {
  /** 分组键：步骤名 */
  step: string;
  /** 第几步（1 起）；档案卡里已经没有这一步时为 null，排最后 */
  index: number | null;
  /** 分路外、开分路之前的行：商量在前，其余按开的先后 */
  rows: StepChatRow[];
  /** 分路子组：各路按路号，收尾放最后；没开过分路为 null */
  lanes: { rows: StepChatRow[]; total: number; done: number } | null;
  /** 分路之后才开的行（补料轮、跟进轮…），画在分路子组下面，保持先后顺序 */
  after: StepChatRow[];
  /** 开着、会话还没认出来的标签（2026-11-12 用户：点「与 AI 商量一下」侧栏不能立马挂到这一步下面）：
   *  商量的放组首（head），分路与收尾进分路子组（lanes），其余放组尾（tail，认出来后也落在最后） */
  tabs: { head: StepTabRow[]; lanes: StepTabRow[]; tail: StepTabRow[] };
  /** 从这一步发起的研讨（id，按传入先后）：画在组尾（2026-11-20 用户：在步骤里发起的研讨要挂在这一步下面） */
  consults: string[];
}

/** 步骤组里一个还没认出会话的标签；label 同 StepChatRow（认出来后那一行写的名字，位置也不挪）；null = 照写标签标题 */
export interface StepTabRow {
  tab: OpenTabRow;
  label: string | null;
}

// 「执行任务书」与「商量任务书」成对（2026-11-10 用户：「名字叫干活太草率了吧」）
const ROLE_NAME: Record<string, string> = { discuss: "商量任务书", work: "执行任务书", merge: "收尾" };

function mmdd(at: string | null | undefined): string {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(at ?? "");
  return m ? `${m[1]}-${m[2]}` : "";
}

const ROUND_CAUSES = new Set<string>(["rework", "followup", "fresh", "comments", "catchup", "inbox"]);

/** 一段流程对话在侧栏写什么：人改过名的照写（null），分路写「第 k 路」，开轮开的写起因（同「这一步的几轮」：补料轮 / 跟进轮…），
 *  其余按角色；认不出的 null（2026-11-10 用户：解冲突后的跟进轮写成第二个「收尾」，「名字还叫收尾吗」） */
export function stepRoleLabel(s: SessionMetaDto): string | null {
  if (s.titleByUser) return null;
  if (s.stepRole === "lane") return s.laneNo ? `第 ${s.laneNo} 路` : null;
  if (s.stepRole === "round") return s.roundKind && ROUND_CAUSES.has(s.roundKind) ? roundCauseLabel(s.roundKind as RoundCause) : null;
  return (s.stepRole && ROLE_NAME[s.stepRole]) || null;
}

/** 项目内置顶里的流程对话按步骤分组（输入：splitProjectPinned 的 pinned 套上 ForkRow）；没有步骤名的（人手钉的）原样留在 manual。
 *  同一步里同一种角色不止一段（退回后重写、商量了两回）的，各自后面接开的日期「 · MM-DD」。
 *  tabs：这个文件夹里开着、带步骤、会话还没认出来的标签（openTabRows 里 step 非空的），这一步还没有对话也照样建组。
 *  consults：这个课题里带步骤名的研讨，挂进那一步（这一步还没有对话也建组）；没步骤名的不收，调用方照旧单列 */
export function groupStepChats(
  rows: readonly ForkRow[],
  tabs: readonly OpenTabRow[] = [],
  consults: readonly { id: string; step?: string | null }[] = [],
): { groups: StepChatGroup[]; manual: ForkRow[] } {
  const byStep = new Map<string, ForkRow[]>();
  const manual: ForkRow[] = [];
  for (const r of rows) {
    const step = r.s.stepName;
    if (!step) {
      manual.push(r);
      continue;
    }
    byStep.set(step, [...(byStep.get(step) ?? []), r]);
  }
  const tabsOf = new Map<string, OpenTabRow[]>();
  for (const t of tabs) {
    if (!t.step) continue;
    tabsOf.set(t.step.name, [...(tabsOf.get(t.step.name) ?? []), t]);
    if (!byStep.has(t.step.name)) byStep.set(t.step.name, []);
  }
  const consultsOf = new Map<string, string[]>();
  for (const c of consults) {
    const step = c.step?.trim();
    if (!step) continue;
    consultsOf.set(step, [...(consultsOf.get(step) ?? []), c.id]);
    if (!byStep.has(step)) byStep.set(step, []);
  }
  const created = (r: ForkRow) => r.s.createdAt ?? r.s.updatedAt ?? "";
  const groups: StepChatGroup[] = [];
  for (const [step, list] of byStep) {
    const lanesRaw = list.filter((r) => r.s.stepRole === "lane" && r.s.laneNo);
    const merges = lanesRaw.length > 0 ? list.filter((r) => r.s.stepRole === "merge") : [];
    const rest = list.filter((r) => !lanesRaw.includes(r) && !merges.includes(r));
    const order = (r: ForkRow) => (r.s.stepRole === "discuss" ? 0 : 1);
    rest.sort((a, b) => order(a) - order(b) || (created(a) < created(b) ? -1 : created(a) > created(b) ? 1 : 0));
    lanesRaw.sort((a, b) => (a.s.laneNo ?? 0) - (b.s.laneNo ?? 0) || (created(a) < created(b) ? -1 : 1));
    // 同角色多条按跨日拼「 · MM-DD」，同一天撞名时自动带序号「 #1 · MM-DD」「 #2 · MM-DD」（按先后排序）
    const roleCount = new Map<string, number>();
    const roleDayCount = new Map<string, number>();
    for (const r of rest) {
      const l = stepRoleLabel(r.s);
      if (!l) continue;
      roleCount.set(l, (roleCount.get(l) ?? 0) + 1);
      const day = mmdd(created(r));
      const dk = `${l}\n${day}`;
      roleDayCount.set(dk, (roleDayCount.get(dk) ?? 0) + 1);
    }
    const roleDaySeq = new Map<string, number>();
    const labelOf = new Map<ForkRow, string | null>();
    for (const r of rest) {
      const l = stepRoleLabel(r.s);
      if (!l || (roleCount.get(l) ?? 0) <= 1) {
        labelOf.set(r, l);
        continue;
      }
      const day = mmdd(created(r));
      const dk = `${l}\n${day}`;
      const seq = (roleDaySeq.get(dk) ?? 0) + 1;
      roleDaySeq.set(dk, seq);
      const sameDayDup = (roleDayCount.get(dk) ?? 0) > 1;
      if (day) {
        labelOf.set(r, sameDayDup ? `${l} #${seq} · ${day}` : `${l} · ${day}`);
      } else {
        labelOf.set(r, `${l} #${seq}`);
      }
    }
    const toRow = (r: ForkRow): StepChatRow => ({
      row: r,
      label: labelOf.has(r) ? labelOf.get(r)! : stepRoleLabel(r.s),
      done: r.s.stepRole === "lane" && Boolean(r.s.laneDone),
    });
    const stepTabs = tabsOf.get(step) ?? [];
    const laneTabs = stepTabs.filter((t) => t.step!.kind === "lane").sort((a, b) => a.step!.laneNo! - b.step!.laneNo!);
    const laneNos = new Set([...lanesRaw.map((r) => r.s.laneNo), ...laneTabs.map((t) => t.step!.laneNo)]);
    const doneNos = new Set(lanesRaw.filter((r) => r.s.laneDone).map((r) => r.s.laneNo));
    const hasLanes = laneNos.size > 0;
    // 干活那一段：这一步还没有干活 / 分路 / 开轮的对话时是首轮「执行任务书」，之后开的认不出起因（补料 / 跟进…），先写「新一轮」
    let worked = list.some((r) => r.s.stepRole && r.s.stepRole !== "discuss");
    const tabRows: StepChatGroup["tabs"] = { head: [], lanes: [], tail: [] };
    for (const t of stepTabs) {
      const k = t.step!;
      if (k.kind === "discuss") tabRows.head.push({ tab: t, label: ROLE_NAME.discuss });
      else if (k.kind === "merge" && hasLanes) tabRows.lanes.push({ tab: t, label: ROLE_NAME.merge });
      else if (k.kind === "work" || k.kind === "merge") {
        tabRows.tail.push({ tab: t, label: worked ? "新一轮" : ROLE_NAME.work });
        worked = true;
      } else if (k.kind === "other") tabRows.tail.push({ tab: t, label: null });
    }
    tabRows.lanes.unshift(...laneTabs.map((t) => ({ tab: t, label: `第 ${t.step!.laneNo} 路` })));
    const index =
      list.map((r) => r.s.stepIndex).find((i): i is number => typeof i === "number") ??
      stepTabs.map((t) => t.step!.index).find((i): i is number => typeof i === "number") ??
      null;
    // 分路之后开的（补料轮、跟进轮…）画在分路子组下面，不然排在「分 N 路」上面，先后颠倒
    const firstLane = lanesRaw.length > 0 ? lanesRaw.map(created).sort()[0] : null;
    const isAfter = (r: ForkRow) => firstLane !== null && r.s.stepRole !== "discuss" && created(r) > firstLane;
    groups.push({
      step,
      index,
      rows: rest.filter((r) => !isAfter(r)).map(toRow),
      after: rest.filter(isAfter).map(toRow),
      lanes: hasLanes ? { rows: [...lanesRaw, ...merges].map(toRow), total: laneNos.size, done: doneNos.size } : null,
      tabs: tabRows,
      consults: consultsOf.get(step) ?? [],
    });
  }
  groups.sort((a, b) => (a.index ?? 1e9) - (b.index ?? 1e9) || a.step.localeCompare(b.step));
  return { groups, manual };
}

/** 圈号：1–20 用 ①…⑳，再往后写数字 */
export function circledIndex(n: number | null): string {
  if (n == null) return "";
  return n >= 1 && n <= 20 ? String.fromCodePoint(0x2460 + n - 1) : `${n}.`;
}

/** 步骤组的默认开合：看着的那段或在跑的那段所在的组开着；都没有时开最近动过的那一组 */
export function defaultOpenStep(
  groups: readonly StepChatGroup[],
  isHot: (s: SessionMetaDto) => boolean,
  /** 还没认出会话的标签算不算看着 / 在跑；刚开的标签所在的组也要开着 */
  isHotTab: (t: OpenTabRow) => boolean = () => false,
  /** 这一步发起的研讨算不算看着 / 在答 */
  isHotConsult: (id: string) => boolean = () => false,
): string | null {
  const all = (g: StepChatGroup) => [...g.rows, ...(g.lanes?.rows ?? []), ...g.after].map((r) => r.row.s);
  const tabsOf = (g: StepChatGroup) => [...g.tabs.head, ...g.tabs.lanes, ...g.tabs.tail].map((t) => t.tab);
  const hot = groups.find((g) => all(g).some(isHot) || tabsOf(g).some(isHotTab) || g.consults.some(isHotConsult));
  if (hot) return hot.step;
  let best: { step: string; at: string } | null = null;
  for (const g of groups) {
    for (const s of all(g)) {
      const at = s.updatedAt ?? s.createdAt ?? "";
      if (!best || at > best.at) best = { step: g.step, at };
    }
  }
  return best?.step ?? null;
}
