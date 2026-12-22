import { blockerShortLabel, type RunBlocker } from "./run-blocker.ts";
import type { RailStep } from "./sidebar-chats.ts";
import { pathWithin, samePath } from "./path-utils.ts";
/**
 * 运行中总览（P5 聚合视图）的聚合/排序纯逻辑。
 * 输入全部由终端页现有 statuses 上报派生（TerminalView 本地轮询后镜像），
 * 不新增任何后端轮询；node --test 可直接单测。
 * 路径比较一律走 path-utils（分隔符 / verbatim 统一，Windows 折叠大小写）；
 * 平台由调用方显式传 isWindows，缺省 false = 大小写敏感（旧口径）。
 */

/** 工作区的终端注意力：cwd 落在该工作区内的运行标签。confirm > working > done。
 *  Agent 进程还在跑时不把中途助手正文当成「已跑完」。
 *  用途：流程线「已跑完」提示（ProjectGroup）与任务卡「继续/去终端看看」互斥
 *  （TaskCardsSection——在跑时点继续会在同一工作区并行第二条会话，两 Agent 并发写一棵树）。 */
export function stepAttention(
  ws: { worktreePath: string } | undefined,
  inputs: RunOverviewInput[],
  isWindows = false,
): "confirm" | "done" | "working" | null {
  if (!ws) return null;
  let found: "confirm" | "done" | "working" | null = null;
  for (const input of inputs) {
    if (!pathWithin(input.cwd, ws.worktreePath, isWindows)) continue;
    if (input.attention === "confirm") return "confirm";
    if (input.attention === "working") {
      found = "working";
      continue;
    }
    if (
      found !== "working" &&
      input.attention === "done" &&
      !(input.running && !input.shell)
    ) {
      found = "done";
    }
  }
  return found;
}

/** 流程线「停下」要关的标签：cwd 落在这一步工作区内、AI 还开着（不是回落的 shell）的那个。
 *  几个都开着时先关正在出字 / 等确认的；没有开着的 AI 返回 null（按钮不出）。 */
export function stepStopTab(
  ws: { worktreePath: string } | undefined,
  inputs: RunOverviewInput[],
  isWindows = false,
): string | null {
  if (!ws) return null;
  const open = inputs.filter(
    (input) => input.running && !input.shell && pathWithin(input.cwd, ws.worktreePath, isWindows),
  );
  const busy = open.find((input) => input.attention === "working" || input.attention === "confirm");
  return (busy ?? open[0])?.tabId ?? null;
}

/** 聚合输入的单项：TerminalPage 从 tabs + statuses 派生（无状态的标签由调用方填默认值） */
export interface RunOverviewInput {
  tabId: string;
  title: string;
  agentId: string;
  model: string;
  cwd: string;
  /** agent 正在运行 */
  running: boolean;
  /** 当前接的是 shell（有存活 PTY） */
  shell: boolean;
  /** 会话尾部注意力状态；无联动 / shell / 已退出 / 未知为 null */
  attention: "done" | "working" | "confirm" | null;
  /** 开聊复用键（办公问 AI 按文件）；恢复占位标签没有 */
  reuseKey?: string;
  /** 第 1 期 Run 身份；无头不进此列表 */
  runId?: string;
  /** 人声明目标身份（task:<id> 的 id 部分；重启恢复的标签 reuseKey 不在白名单里，靠它归属项目） */
  taskId?: string;
  /** 这个标签接着的会话（已接上的、或带着要接的）：侧栏对话行按它亮状态点、认「正在看的这段」 */
  sessionId?: string | null;
  /** 分叉标签：从这段会话分出来的（原会话 id）；侧栏没认出新会话前把这一行挂在原对话下面 */
  forkOf?: string | null;
  /** 卡在哪（2026-11-06 run-blocker.ts 唯一出处）：调度台、收件箱、手机只读它 */
  blocker?: RunBlocker | null;
  /** 用的哪条连接（线路体检后台复查认官方账号会话用） */
  profileId?: string | null;
  /** 从步骤开的标签（sidebar-chats RailStep）：会话还没认出来时侧栏挂在这一步下面 */
  railStep?: RailStep | null;
  /** 历史对话只读温热预览标签（尚未启动进程），不参与工作区 runId 归属推断 */
  preview?: boolean;
  /** Mesa 侧排队中的待发消息数（R20：区分正在执行 / 待发 / 已停） */
  queuedCount?: number;
  /** 待发队列是否因手动停止、失败或恢复待确认而处于暂停态 */
  queuePaused?: boolean;
  /** 最近一轮被人停下（不是答完） */
  turnCancelled?: boolean;
  /** 退出或中断时未完待续标记 */
  cutOff?: boolean;
  /** 当前标签是否正作为分屏副栏或当前可见视图展示（用于「关闭视图」与「停止执行」分离） */
  inSplitView?: boolean;
  /** 是否为只读讨论会话（R21：同目录单写者守卫跳过只读讨论标签） */
  readonly?: boolean;
}

/** 一个标签此刻的状态：等你处理 / 进行中 / 本轮答完 / 停着。没做完、没起来的都归「等你处理」，不当成完成 */
export interface RunTabState {
  kind: "awaiting" | "working" | "answered" | "idle";
  label: string;
  /** 完整原因（悬停看） */
  detail: string | null;
}

export function runTabState(input: RunOverviewInput): RunTabState {
  const blocker = input.blocker && input.blocker.kind !== "idle" ? input.blocker : null;
  if (blocker) return { kind: "awaiting", label: blockerShortLabel(blocker.kind), detail: blocker.text };
  const runningAgent = input.running && !input.shell;
  if (runningAgent && input.attention === "confirm") return { kind: "awaiting", label: "等你确认", detail: null };
  if (runningAgent && input.attention === "working") return { kind: "working", label: "进行中", detail: null };
  const queued = input.queuedCount ?? 0;
  if (input.queuePaused && queued > 0) {
    return { kind: "awaiting", label: `已暂停 · ${queued} 条待发`, detail: null };
  }
  if (!runningAgent && input.cutOff) return { kind: "awaiting", label: "上次中断，未完成", detail: null };
  if (runningAgent) {
    return { kind: "answered", label: input.turnCancelled ? "本轮已中断" : input.attention === "done" ? "本轮已答完" : "对话已打开", detail: null };
  }
  return { kind: "idle", label: "已停止 · 可查看", detail: null };
}

const TAB_STATE_ORDER: Record<RunTabState["kind"], number> = { awaiting: 0, working: 1, answered: 2, idle: 3 };

/** 同一处开着好几个标签时取最要紧的一个（同级取先开的） */
export function mostPressingTab(
  inputs: readonly RunOverviewInput[],
): { input: RunOverviewInput; state: RunTabState } | null {
  let best: { input: RunOverviewInput; state: RunTabState } | null = null;
  for (const input of inputs) {
    const state = runTabState(input);
    if (!best || TAB_STATE_ORDER[state.kind] < TAB_STATE_ORDER[best.state.kind]) best = { input, state };
  }
  return best;
}

/** 一个标签折成 RunOverviewInput。标签刚开、TerminalView 还没上报状态时先用开标签时就知道的（Agent / 目录 / 要接的会话）：
 *  否则侧栏这一拍认不出它是哪段对话，在最上面闪一行「其他打开的 · 新对话」又收回去，整列跳一下（2026-10-24 用户：切对话画面跳动） */
export function tabRunInput(
  tab: {
    id: string;
    initialTitle?: string;
    initialAgentId?: string;
    initialCwd?: string;
    resumeSessionId?: string;
    reuseKey?: string;
    runId?: string;
    taskId?: string;
    forkSource?: { agent: string; sessionId: string };
    railStep?: RailStep;
    preview?: boolean;
    readonly?: boolean;
    permission?: "discuss" | "write_tree" | null;
  },
  status:
    | {
        title: string;
        agentId: string;
        model: string;
        cwd: string;
        running: boolean;
        shell: boolean;
        attention: RunOverviewInput["attention"];
        runId?: string | null;
        sessionId: string | null;
        profileId?: string | null;
        readonly?: boolean;
      }
    | undefined,
): RunOverviewInput {
  const isReadonly = Boolean(status?.readonly ?? tab.readonly ?? tab.permission === "discuss");
  return {
    tabId: tab.id,
    title: status?.title ?? tab.initialTitle ?? "终端",
    agentId: status?.agentId ?? tab.initialAgentId ?? "",
    model: status?.model ?? "",
    cwd: status?.cwd ?? tab.initialCwd ?? "",
    running: status?.running ?? false,
    shell: status?.shell ?? false,
    attention: status?.attention ?? null,
    reuseKey: tab.reuseKey,
    runId: status?.runId ?? tab.runId,
    taskId: tab.taskId,
    sessionId: status ? status.sessionId : (tab.resumeSessionId ?? null),
    forkOf: tab.forkSource?.sessionId ?? null,
    profileId: status?.profileId ?? null,
    railStep: tab.railStep ?? null,
    ...(tab.preview ? { preview: true } : {}),
    ...(isReadonly ? { readonly: true } : {}),
  };
}

/** Resolve a Run only from the already-mirrored terminal identity, never by
 * letting the review surface infer it from an arbitrary cwd. */
export function runIdForPath(
  inputs: readonly RunOverviewInput[],
  path: string,
  isWindows = false,
): string | null {
  if (!path.replace(/[\\/]+$/, "")) return null;
  const matches = inputs.filter(
    (input) => !input.preview && input.runId != null && samePath(input.cwd, path, isWindows),
  );
  // A path is not a Run identity. Only use this legacy bridge when it is
  // unambiguous; otherwise the review entry must remain explicitly unbound.
  return matches.length === 1 ? matches[0]!.runId ?? null : null;
}

export interface RunOverviewItem extends RunOverviewInput {
  /** cwd 尾段（项目名 / 工作区名），缩短显示用 */
  cwdLabel: string;
  /** 排序优先级，数字越小越靠前（见 itemRank） */
  rank: number;
}

export interface RunOverviewSummary {
  /** 待确认 */
  confirm: number;
  /** 工作中 */
  working: number;
}

/** 路径尾段（项目名 / 工作区名）；空路径返回空串，纯 "~" 原样返回 */
export function cwdBasename(p: string): string {
  if (!p) return "";
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 该工作区还有活着的 Agent 进程（不是回落 shell）。
 *  只给步骤大圆：中途提交时圆仍停在进行中。流程线「去评审」不看这个——
 *  CLI 收完一轮后还坐在提示符上，进程活着，入口仍要给（见 workspaceAgentBusy）。 */
export function workspaceHasLiveAgent(
  worktreePath: string | undefined,
  inputs: readonly RunOverviewInput[],
  isWindows = false,
): boolean {
  if (!worktreePath) return false;
  return inputs.some((input) => {
    if (!input.running || input.shell) return false;
    return pathWithin(input.cwd, worktreePath, isWindows);
  });
}

/** Agent 正在出字或等确认。藏「去评审」、工作区行不喊「需要处理」。回合结束（done）不算。 */
export function workspaceAgentBusy(
  worktreePath: string | undefined,
  inputs: readonly RunOverviewInput[],
  isWindows = false,
): boolean {
  if (!worktreePath) return false;
  return inputs.some((input) => {
    if (input.attention !== "working" && input.attention !== "confirm") {
      return false;
    }
    return pathWithin(input.cwd, worktreePath, isWindows);
  });
}

/** 步骤大圆该不该因终端停在「进行中」。已保存进项目、又没有新提交的步骤，
 *  只在 Agent 真在出字 / 等确认时才算进行中——CLI 收完这一轮坐在提示符上不算，
 *  否则保存后终端没关，步骤会一直卡在进行中并挂着「去评审」。 */
export function stepHeldActiveByAgent(
  worktreePath: string | undefined,
  savedAndClean: boolean,
  inputs: readonly RunOverviewInput[],
  isWindows = false,
): boolean {
  return savedAndClean
    ? workspaceAgentBusy(worktreePath, inputs, isWindows)
    : workspaceHasLiveAgent(worktreePath, inputs, isWindows);
}

/** 项目列表行的状态点：待处理优先；否则只有 Agent 进程还在这个课题里跑才亮绿。
 *  未归档工作区、回合结束、回落 shell 都不亮。 */
export function projectRailStatus(input: {
  needsAttention: number;
  roots: readonly string[];
  runs: readonly RunOverviewInput[];
  /** 平台显式传入（Windows 折叠大小写）；缺省按大小写敏感比较 */
  isWindows?: boolean;
}): "warn" | "running" | null {
  if (input.needsAttention > 0) return "warn";
  const isWindows = input.isWindows ?? false;
  const roots = input.roots.filter((root) => root.replace(/[\\/]+$/, "").length > 0);
  const running = input.runs.some((run) => {
    if (!run.running || run.shell) return false;
    return roots.some((root) => pathWithin(run.cwd, root, isWindows));
  });
  return running ? "running" : null;
}

/** 收件箱「待评审」：可合并且无冲突，且 Agent 没在出字。 */
export function workspaceReviewInboxEligible(input: {
  readyToMerge?: boolean | null;
  conflict?: boolean | null;
  agentBusy: boolean;
}): boolean {
  return Boolean(input.readyToMerge) && !input.conflict && !input.agentBusy;
}

/** 「要你管」排序：待确认 > 工作中 > 其余 Agent 运行中 > shell / 已退出。
 *  「已回复」（done）不占档——回合结束不阻塞决策，归入普通运行/退出档 */
export function itemRank(input: RunOverviewInput): number {
  if (input.attention === "confirm") return 0;
  if (input.attention === "working") return 1;
  if (input.running) return 2;
  return 3;
}

/** 汇总全部终端标签：按「要你管」优先级稳定排序（同级保持标签原有顺序），并统计摘要 */
export function buildRunOverview(inputs: RunOverviewInput[]): {
  items: RunOverviewItem[];
  summary: RunOverviewSummary;
} {
  const items: RunOverviewItem[] = inputs.map((input) => ({
    ...input,
    cwdLabel: cwdBasename(input.cwd),
    rank: itemRank(input),
  }));
  // Array.prototype.sort 稳定：同 rank 保持传入顺序（即标签条顺序）
  items.sort((a, b) => a.rank - b.rank);
  const summary: RunOverviewSummary = { confirm: 0, working: 0 };
  for (const it of items) {
    if (it.attention === "confirm") summary.confirm++;
    else if (it.attention === "working") summary.working++;
  }
  return { items, summary };
}
