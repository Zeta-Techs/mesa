/**
 * 会话树状态标记、reportSession 队列同步、空闲回收保护与「关闭视图 / 停止执行 / 归档」语义分离纯逻辑
 * （R20 · V20A / V20B，关闭 M06）。
 */
import {
  hasPendingAcpQueue,
  mergeAcpQueueIntoDraftText,
  type AcpQueueItem,
  type AcpQueueState,
} from "./acp-queue.ts";
import {
  draftKeyFor,
  readComposerDraft,
  writeComposerDraft,
  type StorageLike,
} from "./composer-drafts.ts";

/** TerminalPage reportSession 用于短路判等的会话镜像字段集合（必须纳入 acpQueue，M06） */
export interface SessionReportComparable {
  file: string | null;
  sessionId: string | null;
  title: string | null;
  agentId: string | null;
  state: unknown;
  sync: unknown;
  conv: unknown;
  checkpoints: unknown;
  pendingReply: boolean;
  convCursor: number | null;
  loadingOlder: boolean;
  confirmDetail: unknown;
  trustPrompt: unknown;
  menuPrompt: unknown;
  liveReply: unknown;
  liveReplySource: unknown;
  liveReplyStyled: unknown;
  liveTokens: number | null;
  liveThinking: string | null;
  promptSuggestion: string | null;
  tuiPanel: boolean;
  tuiNotice: unknown;
  waitScreen: unknown;
  firstRunNote: unknown;
  launchFailure: unknown;
  launchBlock: unknown;
  specialScreen: unknown;
  connIssue: unknown;
  quotaLimitHint?: unknown;
  grokLoginStuck: boolean;
  ptyQuiet: boolean;
  stalled: boolean;
  launchPick: unknown;
  relay: unknown;
  skills: unknown;
  mcps: unknown;
  channel: unknown;
  acpQueue: AcpQueueState;
}

/**
 * 判断两次上报的 SessionLinkState 是否完全未变：
 * 修复 M06——纳入 `acpQueue`（及 `quotaLimitHint`），确保无新模型流式输出时增、删、改、暂停待发消息立即刷新界面。
 */
export function sameSessionLinkReport(
  cur: SessionReportComparable | null | undefined,
  next: SessionReportComparable,
): boolean {
  if (!cur) return false;
  return (
    cur.file === next.file &&
    cur.sessionId === next.sessionId &&
    cur.title === next.title &&
    cur.agentId === next.agentId &&
    cur.state === next.state &&
    cur.sync === next.sync &&
    cur.conv === next.conv &&
    cur.checkpoints === next.checkpoints &&
    cur.pendingReply === next.pendingReply &&
    cur.convCursor === next.convCursor &&
    cur.loadingOlder === next.loadingOlder &&
    cur.confirmDetail === next.confirmDetail &&
    cur.trustPrompt === next.trustPrompt &&
    cur.menuPrompt === next.menuPrompt &&
    cur.liveReply === next.liveReply &&
    cur.liveReplySource === next.liveReplySource &&
    cur.liveReplyStyled === next.liveReplyStyled &&
    cur.liveTokens === next.liveTokens &&
    cur.liveThinking === next.liveThinking &&
    cur.promptSuggestion === next.promptSuggestion &&
    cur.tuiPanel === next.tuiPanel &&
    cur.tuiNotice === next.tuiNotice &&
    cur.waitScreen === next.waitScreen &&
    cur.firstRunNote === next.firstRunNote &&
    cur.launchFailure === next.launchFailure &&
    cur.launchBlock === next.launchBlock &&
    cur.specialScreen === next.specialScreen &&
    cur.connIssue === next.connIssue &&
    cur.quotaLimitHint === next.quotaLimitHint &&
    cur.grokLoginStuck === next.grokLoginStuck &&
    cur.ptyQuiet === next.ptyQuiet &&
    cur.stalled === next.stalled &&
    cur.launchPick === next.launchPick &&
    cur.relay === next.relay &&
    cur.skills === next.skills &&
    cur.mcps === next.mcps &&
    cur.channel === next.channel &&
    cur.acpQueue === next.acpQueue
  );
}

/** 汇总当前所有受保护免于后台回收（空闲回收、退出回收、温热预览池淘汰）的标签 ID 集合（M06 / V20B） */
export function buildProtectedTabSet(input: {
  activeId: string;
  extraPaneIds: readonly string[];
  collabMemberIds: readonly string[];
  draftByTab: Readonly<Record<string, boolean | undefined>>;
  queueByTab: Readonly<Record<string, AcpQueueState | null | undefined>>;
}): Set<string> {
  const kept = new Set<string>([
    input.activeId,
    ...input.extraPaneIds,
    ...input.collabMemberIds,
  ]);
  for (const [id, hasDraft] of Object.entries(input.draftByTab)) {
    if (hasDraft) kept.add(id);
  }
  for (const [id, q] of Object.entries(input.queueByTab)) {
    if (hasPendingAcpQueue(q)) kept.add(id);
  }
  return kept;
}

export type SessionExecutionKind = "confirm" | "working" | "queued" | "stopped";

export interface SessionExecutionBadge {
  kind: SessionExecutionKind;
  label: string;
  title: string;
}

export interface DerivedSessionExecutionState {
  primary: SessionExecutionKind | null;
  badges: SessionExecutionBadge[];
  queuedCount: number;
  isStopped: boolean;
}

/**
 * 将会话运行与队列状态明确拆分为「等确认」「正在执行」「待发 N」「已停」四类可见徽标：
 * - 正在执行且有排队消息时，同时给出 `正在执行` 与 `待发 N`，互不吞并；
 * - 停止或断连导致队列进入 `paused`、或上次中断未完（`cutOff`）时，标出 `已停`（及仍保留的 `待发 N`）。
 */
export function deriveSessionExecutionState(input: {
  running?: boolean;
  shell?: boolean;
  attention?: "done" | "working" | "confirm" | null;
  liveExternal?: boolean;
  queuedCount?: number;
  queuePaused?: boolean;
  cutOff?: boolean;
}): DerivedSessionExecutionState {
  const runningAgent = Boolean(input.running && !input.shell);
  const queuedCount = Math.max(0, Math.floor(input.queuedCount ?? 0));
  const queuePaused = Boolean(input.queuePaused && queuedCount > 0);
  const badges: SessionExecutionBadge[] = [];

  if (runningAgent && input.attention === "confirm") {
    badges.push({
      kind: "confirm",
      label: "等确认",
      title: "会话正在等待你批准或选择下一步",
    });
    if (queuedCount > 0) {
      badges.push({
        kind: "queued",
        label: `待发 ${queuedCount}`,
        title: `有 ${queuedCount} 条消息排在队列里，待当前确认与回合处理后再决定`,
      });
    }
    return { primary: "confirm", badges, queuedCount, isStopped: false };
  }

  if ((runningAgent && input.attention === "working") || (!runningAgent && input.liveExternal)) {
    badges.push({
      kind: "working",
      label: "正在执行",
      title: "Agent 正在执行当前回合",
    });
    if (queuedCount > 0) {
      badges.push({
        kind: "queued",
        label: `待发 ${queuedCount}`,
        title: queuePaused
          ? `已暂停自动续发，${queuedCount} 条待发消息保留在队列中`
          : `当前回合忙，${queuedCount} 条待发消息将在本轮完成后按序发出`,
      });
    }
    return { primary: "working", badges, queuedCount, isStopped: false };
  }

  const isStopped = queuePaused || Boolean(!runningAgent && input.cutOff);
  if (isStopped) {
    badges.push({
      kind: "stopped",
      label: "已停",
      title: queuePaused
        ? "当前执行已停止，排队的待发消息已暂停保留，不会自动补发"
        : "上次执行已停止，点开可查看记录并决定是否继续",
    });
    if (queuedCount > 0) {
      badges.push({
        kind: "queued",
        label: `待发 ${queuedCount}`,
        title: `有 ${queuedCount} 条待发消息已暂停保留，可编辑、撤回或手动发送`,
      });
    }
    return { primary: "stopped", badges, queuedCount, isStopped: true };
  }

  if (queuedCount > 0) {
    badges.push({
      kind: "queued",
      label: `待发 ${queuedCount}`,
      title: `有 ${queuedCount} 条待发消息在队列中`,
    });
    return { primary: "queued", badges, queuedCount, isStopped: false };
  }

  return { primary: null, badges: [], queuedCount: 0, isStopped: false };
}

export type CloseViewDecision =
  | {
      action: "detach_split_pane";
      stopsExecution: false;
      discardsQueue: false;
    }
  | {
      action: "leave_active_view_keep_background";
      stopsExecution: false;
      discardsQueue: false;
    }
  | {
      action: "close_idle_tab";
      stopsExecution: false;
      discardsQueue: false;
    };

/**
 * 「关闭视图」与「停止执行」严格分离（design-mesa-next.md §02 / §07）：
 * - 分屏副栏关闭视图：只从分屏布局移出，后台执行与队列原封保留；
 * - 主视图关闭视图且当前仍在运行、有待发队列或未发草稿：切离当前前景视图，保留后台标签与运行不中断；
 * - 完全空闲且无挂起内容的视图：安全收起空闲标签。
 */
export function planCloseViewOutcome(input: {
  inSplitView: boolean;
  isRunning: boolean;
  hasPendingQueue: boolean;
  hasDraft: boolean;
}): CloseViewDecision {
  if (input.inSplitView) {
    return { action: "detach_split_pane", stopsExecution: false, discardsQueue: false };
  }
  if (input.isRunning || input.hasPendingQueue || input.hasDraft) {
    return {
      action: "leave_active_view_keep_background",
      stopsExecution: false,
      discardsQueue: false,
    };
  }
  return { action: "close_idle_tab", stopsExecution: false, discardsQueue: false };
}

/** 归档会话前检查是否存在在途运行、待审批、待发队列或未发草稿；有则返回确认文案列出影响，无则返回 null */
export function describeSessionArchiveImpact(input: {
  title: string;
  running: boolean;
  awaitingConfirm: boolean;
  queuedCount: number;
  hasDraft?: boolean;
}): string | null {
  const impacts: string[] = [];
  if (input.awaitingConfirm) impacts.push("有待你确认的操作");
  else if (input.running) impacts.push("AI 正在执行");
  if (input.queuedCount > 0) impacts.push(`${input.queuedCount} 条待发消息仍在队列中`);
  if (input.hasDraft) impacts.push("输入框里有未发送的草稿");
  if (impacts.length === 0) return null;
  return (
    `归档「${input.title}」？\n\n` +
    `当前影响：${impacts.join("、")}。\n` +
    `归档只会把这段对话从日常列表收起（可在搜索或对话页「已归档」找回），不会替你自动发送待发消息；若需终止运行请先点「停止执行」。`
  );
}

/**
 * 关闭尚未落盘会话记录（无 sessionId）且仍含待发队列的标签前，将队列无损保存进目标输入草稿（M06）。
 */
export function salvageUnrecoverableQueueToDraft(input: {
  targetTabId: string | null | undefined;
  targetSessionId?: string | null;
  targetProject?: { path?: string | null; reuseKey?: string | null; isWindows: boolean };
  projectRoot?: string | null;
  items: readonly Pick<AcpQueueItem, "text">[];
  storage?: StorageLike | null;
}): string {
  const key = draftKeyFor({
    sessionId: input.targetSessionId,
    tabId: input.targetTabId,
    projectPath: input.targetProject?.path,
    reuseKey: input.targetProject?.reuseKey,
    isWindows: input.targetProject?.isWindows,
  });
  const existing = key ? readComposerDraft(key, input.storage) : null;
  const mergedText = mergeAcpQueueIntoDraftText(existing?.text ?? "", input.items);
  if (key && mergedText) {
    writeComposerDraft(
      key,
      {
        text: mergedText,
        paths: existing?.paths ?? [],
        quote: existing?.quote ?? null,
        annotations: existing?.annotations,
        linkedSessions: existing?.linkedSessions,
        recipientLabel: existing?.recipientLabel,
        projectRoot: existing?.projectRoot ?? input.projectRoot ?? undefined,
      },
      input.storage,
    );
  }
  return mergedText;
}

export type SessionLifecycleActionRequest =
  | { kind: "stop_execution"; tabId: string }
  | { kind: "close_view"; tabId: string };

type LifecycleListener = (req: SessionLifecycleActionRequest) => void;
const lifecycleListeners = new Set<LifecycleListener>();

export function requestSessionLifecycleAction(req: SessionLifecycleActionRequest): void {
  for (const fn of lifecycleListeners) {
    fn(req);
  }
}

export function subscribeSessionLifecycleAction(fn: LifecycleListener): () => void {
  lifecycleListeners.add(fn);
  return () => {
    lifecycleListeners.delete(fn);
  };
}
