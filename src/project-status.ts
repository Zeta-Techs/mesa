/**
 * 项目页状态行、工作区排序、笔记过滤、办公继续上次 / 路径展示 / 问 AI 建议等纯逻辑。
 * 与 DOM/Tauri 解耦，供 node --test 直接测。
 */
import { pathWithin, samePath } from "./path-utils.ts";
import { sessionExcludedFromProjectList } from "./session-filter.ts";
import { deriveCodingKind, officeDocKind, type OfficeDocKind } from "./work-mode.ts";
import { acceptedGoalOutputs, goalBucket, goalDisplayName } from "./project-tasks.ts";

export function codingStatusLine(input: {
  worktrees: readonly {
    isBase: boolean;
    isPrimary: boolean;
    dirty: boolean;
    ahead: number;
    behind: number;
    merging?: boolean;
  }[];
  merging?: boolean;
}): string {
  const n = input.worktrees.length;
  let ready = 0;
  let sync = 0;
  for (const w of input.worktrees) {
    const kind = deriveCodingKind({
      isBase: w.isBase,
      isPrimary: w.isPrimary,
      dirty: w.dirty,
      ahead: w.ahead,
      behind: w.behind,
      hasWorktree: true,
    });
    if (kind === "ready") ready += 1;
    if (kind === "sync") sync += 1;
  }
  const parts = [`${n} 个工作树`];
  if (input.merging || input.worktrees.some((w) => w.merging)) {
    parts.push("有冲突");
  }
  if (ready > 0) parts.push(`${ready} 个待合并`);
  if (sync > 0) parts.push(`${sync} 个需同步`);
  return parts.join(" · ");
}

/** 冲突 / 等你验收排最前；同档保持原序。 */
export function workspaceAttentionRank(input: {
  status: string;
  mergedAt: string | null;
  ahead?: number;
  conflict?: boolean | null;
  canResolveMerge?: boolean;
  readyToMerge?: boolean;
}): number {
  if (input.canResolveMerge || input.conflict) return 0;
  if (input.readyToMerge) return 1;
  if (input.status === "active" && !input.mergedAt && (input.ahead ?? 0) > 0) {
    return 1;
  }
  return 2;
}

export function sortWorkspacesByAttention<
  T extends { status: string; mergedAt: string | null },
>(
  list: readonly T[],
  info: (item: T) => {
    ahead?: number;
    conflict?: boolean | null;
    canResolveMerge?: boolean;
    readyToMerge?: boolean;
  },
): T[] {
  return [...list]
    .map((item, index) => ({ item, index, rank: workspaceAttentionRank({ ...item, ...info(item) }) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((row) => row.item);
}

export function officeKindCounts(
  paths: readonly string[],
): Record<OfficeDocKind | "all", number> {
  const out: Record<OfficeDocKind | "all", number> = {
    all: paths.length,
    doc: 0,
    sheet: 0,
    slide: 0,
    pdf: 0,
    image: 0,
    other: 0,
  };
  for (const p of paths) {
    out[officeDocKind(p)] += 1;
  }
  return out;
}

/** 本项目会话：主仓 + 工作树路径都算；置顶在前，其余保持原序。
 *  雷达解读 / 定时巡检 / 问 AI / 阅读区注入不进此列表。 */
export function filterProjectSessions<
  T extends {
    projectPath: string;
    pinned?: boolean;
    archived?: boolean;
    internal?: boolean;
    source?: string;
    title?: string | null;
    customTitle?: string | null;
  },
>(
  sessions: readonly T[],
  projectPath: string,
  extraRoots: readonly string[] = [],
  opts?: { limit?: number; isWindows?: boolean },
): T[] {
  const isWindows = opts?.isWindows ?? false;
  const matched: T[] = [];
  for (const session of sessions) {
    if (session.archived) continue;
    if (sessionExcludedFromProjectList(session)) continue;
    if (samePath(session.projectPath, projectPath, isWindows)) {
      matched.push(session);
      continue;
    }
    if (
      extraRoots.some(
        (root) =>
          samePath(session.projectPath, root, isWindows) ||
          pathWithin(session.projectPath, root, isWindows),
      )
    ) {
      matched.push(session);
    }
  }
  const pinned = matched.filter((s) => s.pinned);
  const rest = matched.filter((s) => !s.pinned);
  const ranked = [...pinned, ...rest];
  return opts?.limit != null ? ranked.slice(0, opts.limit) : ranked;
}

export function filterPortsForRepo<T extends { cwd: string | null }>(
  ports: readonly T[],
  roots: readonly string[],
  isWindows = false,
): T[] {
  if (roots.length === 0) return [];
  return ports.filter((p) => {
    if (!p.cwd) return false;
    return roots.some((root) => pathWithin(p.cwd!, root, isWindows));
  });
}

export type ProjectNowTask = {
  name: string;
  status: string;
  description?: string | null;
};

/** 进行中 / 待验收 / 没做完：雷达应让路。未开始不算。 */
export function goalsNeedAttention(
  tasks: readonly { status: string }[],
): boolean {
  return tasks.some((task) => {
    const bucket = goalBucket(task.status);
    return bucket === "review" || bucket === "running" || bucket === "stuck";
  });
}

/** 任务页头部一行：项目现在怎样。不出现 Run。 */
export function projectNowLine(tasks: readonly ProjectNowTask[]): string | null {
  if (tasks.length === 0) return null;
  const order = ["review", "running", "stuck", "open", "done"] as const;
  const buckets: Record<string, ProjectNowTask[]> = {
    review: [],
    running: [],
    stuck: [],
    open: [],
    done: [],
  };
  for (const task of tasks) {
    buckets[goalBucket(task.status)].push(task);
  }
  const parts: string[] = [];
  for (const bucket of order) {
    for (const task of buckets[bucket]) {
      const name = goalDisplayName(task);
      if (!name) continue;
      if (bucket === "review") parts.push(`${name}待验收`);
      else if (bucket === "running") parts.push(`${name}进行中`);
      else if (bucket === "done") parts.push(`${name}已接受`);
      else if (bucket === "stuck") parts.push(`${name}没做完`);
      else parts.push(`${name}未开始`);
      if (parts.length >= 4) {
        return `项目现在：${parts.join(" · ")}`;
      }
    }
  }
  return parts.length ? `项目现在：${parts.join(" · ")}` : null;
}

export type AcceptanceLogView = {
  goalName: string;
  filesLabel: string;
  note: string;
  decidedAt: string;
};

/** 账本一行的展示字段；时间由界面用 relTime 另附，便于单测不绑墙钟。 */
export function acceptanceLogView(entry: {
  goalName: string;
  paths?: readonly string[];
  note?: string | null;
  decidedAt: string;
}): AcceptanceLogView {
  const paths = (entry.paths ?? [])
    .map((item) => item.trim())
    .filter((item) => item && item !== ".");
  const filesLabel =
    paths.length === 0 ? "未写入文件" : paths.length === 1 ? paths[0] : `${paths.length} 个文件`;
  return {
    goalName: entry.goalName.trim() || "目标",
    filesLabel,
    note: entry.note?.trim() ?? "",
    decidedAt: entry.decidedAt,
  };
}

/** 账本按写入顺序追加；展示取最近若干条（新的在前）。空账本不展示。 */
export function recentAcceptanceLog<T>(entries: readonly T[], limit = 8): T[] {
  if (limit <= 0 || entries.length === 0) return [];
  return [...entries].reverse().slice(0, limit);
}

export function goalCardMeta(input: {
  agentLabel?: string | null;
  outputPaths?: readonly string[];
  adoptedPaths?: readonly string[];
  reviewRequired: boolean;
  workMode?: string | null;
}): string {
  const bits: string[] = [];
  const agent = input.agentLabel?.trim();
  if (agent) bits.push(agent);
  if (!input.reviewRequired) {
    bits.push("只讨论");
    return bits.join(" · ");
  }
  const adoptedCount = new Set(acceptedGoalOutputs([], input.adoptedPaths)).size;
  const scopeCount = new Set(acceptedGoalOutputs(input.outputPaths, [])).size;
  if (adoptedCount) bits.push(`已写入 ${adoptedCount} 项`);
  else if (scopeCount) bits.push(`输出范围 ${scopeCount} 项`);
  else bits.push(input.workMode === "office" ? "验收后写入文档" : "验收后写入项目");
  return bits.join(" · ");
}
