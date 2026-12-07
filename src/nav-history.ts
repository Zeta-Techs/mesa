/**
 * 全局前进/后退导航历史栈 + 标签关闭运行态防误关纯逻辑（tests/nav-history.test.ts）。
 * - 导航历史：按页面、当前对话标签或项目路径去重记账，支持 ⌘[ / ⌘]（Windows Alt+← / Alt+→）与鼠标侧键；
 * - 防误关：覆盖原生协议回合中、待审批、ACP 排队消息、运行中子 Agent/后台命令、思考中侧边对话与 PTY 进程。
 */

export interface NavLocation {
  page: string;
  tabId?: string | null;
  projectPath?: string | null;
}

export interface NavHistoryState {
  entries: NavLocation[];
  index: number;
}

export const NAV_HISTORY_CAP = 50;

export function normalizeNavLocation(loc: NavLocation): NavLocation {
  if (loc.page === "terminal") {
    return { page: "terminal", tabId: loc.tabId?.trim() || null };
  }
  if (loc.page === "workspaces") {
    return { page: "workspaces", projectPath: loc.projectPath?.trim() || null };
  }
  return { page: loc.page };
}

export function navLocationEquals(a: NavLocation | null | undefined, b: NavLocation | null | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizeNavLocation(a);
  const nb = normalizeNavLocation(b);
  return na.page === nb.page && (na.tabId ?? null) === (nb.tabId ?? null) && (na.projectPath ?? null) === (nb.projectPath ?? null);
}

export function createNavHistory(initial: NavLocation): NavHistoryState {
  return { entries: [normalizeNavLocation(initial)], index: 0 };
}

/** 记录一次新跳转：与当前相同不重复压栈，从中间分叉时裁掉旧的前进记录，超出上限丢弃最早记录 */
export function pushNavHistory(
  state: NavHistoryState,
  next: NavLocation,
  cap = NAV_HISTORY_CAP,
): NavHistoryState {
  const norm = normalizeNavLocation(next);
  const cur = state.entries[state.index];
  if (navLocationEquals(cur, norm)) return state;
  const head = state.entries.slice(0, state.index + 1);
  head.push(norm);
  const trimmed = head.length > cap ? head.slice(head.length - cap) : head;
  return { entries: trimmed, index: trimmed.length - 1 };
}

export function canGoBack(state: NavHistoryState): boolean {
  return state.index > 0;
}

export function canGoForward(state: NavHistoryState): boolean {
  return state.index >= 0 && state.index < state.entries.length - 1;
}

/** 步进历史栈（-1 后退 / +1 前进），返回新状态与目标位置（不可移动时返回 null） */
export function stepNavHistory(
  state: NavHistoryState,
  delta: -1 | 1,
): { state: NavHistoryState; target: NavLocation } | null {
  const nextIndex = state.index + delta;
  if (nextIndex < 0 || nextIndex >= state.entries.length) return null;
  const target = state.entries[nextIndex];
  if (!target) return null;
  return {
    state: { entries: state.entries, index: nextIndex },
    target,
  };
}

/** 识别全局前进/后退快捷键（macOS: ⌘[ / ⌘]；Windows/Linux: Alt+← / Alt+→） */
export function navHistoryShortcutDirection(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  isMac: boolean,
): -1 | 1 | null {
  if (isMac) {
    if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (e.key === "[") return -1;
      if (e.key === "]") return 1;
    }
    return null;
  }
  if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
    if (e.key === "ArrowLeft") return -1;
    if (e.key === "ArrowRight") return 1;
  }
  return null;
}

export interface TabCloseLiveInput {
  attention?: "done" | "working" | "confirm" | null;
  pendingReply?: boolean;
  channelTurnStatus?: string | null;
  queuedCount?: number;
  runningSubagents?: number;
  runningBgTasks?: number;
  asideBusy?: boolean;
  ptyAlive?: boolean;
}

/** 汇总关闭该对话标签会中断的所有在途活动（空数组 = 安全可直接关闭） */
export function tabCloseBlockers(input: TabCloseLiveInput): string[] {
  const reasons: string[] = [];
  const awaiting =
    input.attention === "confirm" || input.channelTurnStatus === "awaiting_approval";
  const working =
    input.attention === "working" ||
    Boolean(input.pendingReply) ||
    input.channelTurnStatus === "running" ||
    input.channelTurnStatus === "starting";

  if (awaiting) {
    reasons.push("有待你确认的操作");
  } else if (working) {
    reasons.push("AI 正在回复");
  }
  if ((input.queuedCount ?? 0) > 0) {
    reasons.push(`${input.queuedCount} 条排队消息尚未发出`);
  }
  if ((input.runningSubagents ?? 0) > 0) {
    reasons.push(`${input.runningSubagents} 个子 Agent 正在运行`);
  }
  if ((input.runningBgTasks ?? 0) > 0) {
    reasons.push(`${input.runningBgTasks} 个后台命令正在运行`);
  }
  if (input.asideBusy) {
    reasons.push("侧边对话正在思考");
  }
  if (reasons.length === 0 && input.ptyAlive) {
    reasons.push("Agent 进程仍在运行");
  }
  return reasons;
}

export function formatTabCloseWarning(reasons: readonly string[]): string {
  if (reasons.length === 0) return "";
  return (
    `关掉这段对话？\n\n` +
    `当前有：${reasons.join("、")}。关掉会中断它们；历史记录仍在侧栏，点开就能接着聊。`
  );
}
