/**
 * 科研项目主对话「清单」派生纯逻辑（T03，对应 docs/design-research-main-chat.md §03、§06.C、§10 及附录）：
 * - 一律按项目声明「待确认 / 待获取全文」人工事项的**检索步**定位台账读源，绝不跟随右栏当前选中的签字步骤漂移；
 * - 「待获取全文还缺几篇」与 `missingToFetchWithFiles` 同口径（扣除已打 ✓、`[已补]`、项目根 `papers/` 已匹配 PDF 与仅摘要项，并在 `---` 分隔线处停读）；
 * - 顶栏按**事项组**计数（待确认文献 >0 算 1 组、待获取全文 >0 算 1 组、待审成果 >0 算 1 组）；
 * - 读取或解析失败显式标为 `status: "error"`，严禁静默折叠成 `0` 或「暂无」；
 * - 同时提供科研主对话顶部异常单行提示纯判定 `deriveResearchTopAlert`（常态返回 null）。
 */
import type { HostJobAttemptDto, WriterIsolationAssessment } from "./host-jobs.ts";
import { samePath } from "./path-utils.ts";
import { isStepSavedToRoot, resolveLedgerReadRoots } from "./research-signoff.ts";
import { parseIncludedRecords } from "./screening-review.ts";
import {
  isPaywallTaskTitle,
  isPendingConfirmTaskTitle,
  missingToFetchCount,
  parseToFetchItems,
} from "./step-flow.ts";
import type { ProjectStepDto, WorkspaceDto } from "./types.ts";
import type { RecoveryTicketItem } from "./workspace-flow.ts";

export interface LiteratureSearchStepMatch {
  step: ProjectStepDto;
  stepIndex: number;
  hasPendingTask: boolean;
  hasPaywallTask: boolean;
}

/** 从项目步骤表中定位承担文献确认/全文补齐人工事项的检索步（不依赖右栏当前选中哪一步） */
export function findLiteratureSearchStep(
  steps: readonly ProjectStepDto[],
): LiteratureSearchStepMatch | null {
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    const tasks = step.humanTasks ?? [];
    const hasPendingTask = tasks.some((h) => isPendingConfirmTaskTitle(h.title));
    const hasPaywallTask = tasks.some((h) => isPaywallTaskTitle(h.title));
    if (hasPendingTask || hasPaywallTask) {
      return { step, stepIndex: i, hasPendingTask, hasPaywallTask };
    }
  }
  return null;
}

/** 定位检索步关联的工作区（优先同项目 active 副本，其次回退同名已归档/已合并记录以判定是否已保存进项目根） */
export function resolveSearchStepWorkspace(
  step: Pick<ProjectStepDto, "workspaceName">,
  workspaces: readonly WorkspaceDto[],
  projectRoot: string,
  isWindows = false,
): WorkspaceDto | null {
  const mine = workspaces.filter((w) => samePath(w.repoPath, projectRoot, isWindows));
  return (
    mine.find((w) => w.name === step.workspaceName && w.status === "active") ??
    mine.find((w) => w.name === step.workspaceName) ??
    null
  );
}

/** 计算检索步台账的读取候选根顺序（未合入活跃副本读 `[worktree, projectRoot]`，已保存/归档只读 `[projectRoot]`） */
export function resolveSearchStepReadRoots(input: {
  projectRoot: string;
  step: Pick<ProjectStepDto, "workspaceName">;
  workspaces: readonly WorkspaceDto[];
  isWindows?: boolean;
}): { searchWorkspace: WorkspaceDto | null; readRoots: string[]; savedToRoot: boolean } {
  const isWindows = input.isWindows ?? false;
  const searchWorkspace = resolveSearchStepWorkspace(
    input.step,
    input.workspaces,
    input.projectRoot,
    isWindows,
  );
  const savedToRoot = isStepSavedToRoot({
    workspaceStatus: searchWorkspace?.status ?? null,
    mergedAt: searchWorkspace?.mergedAt ?? null,
  });
  const readRoots = resolveLedgerReadRoots({
    projectRoot: input.projectRoot,
    dataWsPath: searchWorkspace?.worktreePath ?? null,
    saved: savedToRoot,
    workspaceStatus: searchWorkspace?.status ?? null,
    mergedAt: searchWorkspace?.mergedAt ?? null,
    isWindows,
  });
  return { searchWorkspace, readRoots, savedToRoot };
}

/**
 * 识别「台账文件尚未由检索步生成」的良性不存在错误：
 * - 仅匹配单纯的路径不存在（ENOENT / No such file / 系统找不到 / 文件不存在）；
 * - 权限拒绝、超出项目根、超大截断、文件损坏或检索完成后明确报告「清单缺失」等一律视为真错误，不得吞成 0。
 */
export function isBenignMissingLedgerError(reason: unknown): boolean {
  const msg = reason instanceof Error ? reason.message : String(reason ?? "");
  if (!msg) return false;
  if (/权限|拒绝访问|Access is denied|Permission denied|超出项目根|超过.*MB|截断|损坏|清单文件缺失/i.test(msg)) {
    return false;
  }
  return /文件不存在|No such file|cannot find the (?:file|path)|系统找不到|ENOENT/i.test(msg);
}

/** 与 `missingToFetchWithFiles` 完全同口径的纯计算：根据未打勾条目的 `papers/` 匹配结果与仅摘要集合计算还缺几篇全文 */
export function computeMissingFulltextCount(
  toFetchText: string,
  matchedPaperFiles: readonly (string | null | undefined)[],
  skippedKeys?: ReadonlySet<string>,
): number {
  const unchecked = parseToFetchItems(toFetchText).filter((it) => !it.done);
  const doneByLine: Record<number, string> = {};
  unchecked.forEach((it, idx) => {
    const hit = matchedPaperFiles[idx];
    if (hit) doneByLine[it.line] = hit;
  });
  return missingToFetchCount(toFetchText, doneByLine, skippedKeys);
}

function validateIncludedJsonSyntax(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return null;
    if (parsed && typeof parsed === "object") return null;
    return "papers/included.json 格式无效";
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return `解析 papers/included.json 失败：${detail}`;
  }
}

export interface ReviewableCandidateSummary {
  workspaceId: string;
  workspaceName: string;
  stepName: string;
  worktreePath: string;
}

export interface ResearchChecklistSnapshot {
  status: "loading" | "ready" | "error";
  projectRoot: string;
  searchStepName: string | null;
  searchStepIndex: number;
  hasPendingTask: boolean;
  hasPaywallTask: boolean;
  searchWorkspaceId: string | null;
  searchWorktreePath: string | null;
  /** 顶栏事项组数（0..3） */
  groupCount: number;
  /** 待确认文献篇数 */
  pendingConfirmCount: number;
  /** 待获取全文还缺篇数 */
  missingFulltextCount: number;
  /** 待审成果份数 */
  reviewCandidateCount: number;
  reviewCandidates: ReviewableCandidateSummary[];
  /** 读取失败详情（status === "error" 时非空） */
  error: string | null;
}

export function createLoadingChecklistSnapshot(projectRoot: string): ResearchChecklistSnapshot {
  return {
    status: "loading",
    projectRoot,
    searchStepName: null,
    searchStepIndex: -1,
    hasPendingTask: false,
    hasPaywallTask: false,
    searchWorkspaceId: null,
    searchWorktreePath: null,
    groupCount: 0,
    pendingConfirmCount: 0,
    missingFulltextCount: 0,
    reviewCandidateCount: 0,
    reviewCandidates: [],
    error: null,
  };
}

export function createErrorChecklistSnapshot(
  projectRoot: string,
  error: string,
): ResearchChecklistSnapshot {
  return {
    ...createLoadingChecklistSnapshot(projectRoot),
    status: "error",
    error: error.trim() || "读取科研清单失败",
  };
}

export interface DeriveResearchChecklistInput {
  projectRoot: string;
  steps: readonly ProjectStepDto[];
  workspaces: readonly WorkspaceDto[];
  healthByWsId: Record<string, { readyToMerge?: boolean; conflict?: boolean | null } | undefined>;
  /** 从检索步读源读取到的 `papers/included.json` 文本（尚未生成时传 null） */
  includedJsonText: string | null;
  /** 从检索步读源读取到的 `papers/to-fetch.md` 文本（尚未生成时传 null） */
  toFetchText: string | null;
  /** `to_fetch_progress` 对 `parseToFetchItems(toFetchText).filter(i => !i.done)` 的逐项匹配结果 */
  matchedPaperFiles?: readonly (string | null | undefined)[];
  /** 用户标记「仅摘要 / 跳过」的键集合 */
  skippedKeys?: ReadonlySet<string>;
  /** 上游读取阶段捕获的错误（非空时直接产出 error 状态，不降级为 0） */
  readError?: string | null;
  isWindows?: boolean;
}

/**
 * 从原始步骤、工作区健康度与检索步台账文本派生统一的科研清单快照（顶栏「清单 n」与右栏「任务与清单」同源消费）。
 */
export function deriveResearchChecklist(
  input: DeriveResearchChecklistInput,
): ResearchChecklistSnapshot {
  const isWindows = input.isWindows ?? false;
  if (input.readError && input.readError.trim()) {
    return createErrorChecklistSnapshot(input.projectRoot, input.readError);
  }

  const match = findLiteratureSearchStep(input.steps);
  const searchWs = match
    ? resolveSearchStepWorkspace(match.step, input.workspaces, input.projectRoot, isWindows)
    : null;

  if (input.includedJsonText != null) {
    const syntaxErr = validateIncludedJsonSyntax(input.includedJsonText);
    if (syntaxErr) return createErrorChecklistSnapshot(input.projectRoot, syntaxErr);
  }

  const pendingConfirmCount =
    match?.hasPendingTask && input.includedJsonText != null
      ? parseIncludedRecords(input.includedJsonText).filter((r) => r.decision === "pending").length
      : 0;

  const missingFulltextCount =
    match?.hasPaywallTask && input.toFetchText != null
      ? computeMissingFulltextCount(
          input.toFetchText,
          input.matchedPaperFiles ?? [],
          input.skippedKeys,
        )
      : 0;

  const mineActiveUnmerged = input.workspaces.filter(
    (w) => samePath(w.repoPath, input.projectRoot, isWindows) && w.status === "active" && !w.mergedAt,
  );
  const reviewCandidates: ReviewableCandidateSummary[] = [];
  for (const ws of mineActiveUnmerged) {
    const h = input.healthByWsId[ws.id];
    if (!h?.readyToMerge || h.conflict) continue;
    const step = input.steps.find((s) => s.workspaceName === ws.name);
    reviewCandidates.push({
      workspaceId: ws.id,
      workspaceName: ws.name,
      stepName: step?.name ?? ws.name,
      worktreePath: ws.worktreePath,
    });
  }

  const reviewCandidateCount = reviewCandidates.length;
  const groupCount =
    (pendingConfirmCount > 0 ? 1 : 0) +
    (missingFulltextCount > 0 ? 1 : 0) +
    (reviewCandidateCount > 0 ? 1 : 0);

  return {
    status: "ready",
    projectRoot: input.projectRoot,
    searchStepName: match?.step.name ?? null,
    searchStepIndex: match?.stepIndex ?? -1,
    hasPendingTask: match?.hasPendingTask ?? false,
    hasPaywallTask: match?.hasPaywallTask ?? false,
    searchWorkspaceId: searchWs?.id ?? null,
    searchWorktreePath: searchWs?.worktreePath ?? null,
    groupCount,
    pendingConfirmCount,
    missingFulltextCount,
    reviewCandidateCount,
    reviewCandidates,
    error: null,
  };
}

export interface ResearchTopAlert {
  kind: "recovery_ticket" | "host_job" | "isolation";
  text: string;
  actionLabel: string;
  targetModule: "tasks";
}

/**
 * 科研主对话顶部单行异常提示判定（常态一律返回 null，绝不展示常驻工作指引横幅）：
 * 仅在存在限流恢复票据、长作业运行中或需人工处理（争用/冻结/异常/待清理）、或隔离体检要求人确认时返回单行提示。
 */
export function deriveResearchTopAlert(input: {
  tickets: readonly RecoveryTicketItem[];
  hasQuotaLimitRun?: boolean;
  hostJobs: readonly HostJobAttemptDto[];
  hasPendingCleanupPlan?: boolean;
  isolation?: WriterIsolationAssessment | null;
}): ResearchTopAlert | null {
  if (input.tickets.length > 0) {
    const manual = input.tickets.filter((t) => t.status === "downgraded_manual").length;
    const detail = manual > 0 ? `（${manual} 条需人工确认）` : "";
    return {
      kind: "recovery_ticket",
      text: `限流恢复票据 ${input.tickets.length} 条待处理${detail}`,
      actionLabel: "去后台任务处理",
      targetModule: "tasks",
    };
  }
  if (input.hasQuotaLimitRun) {
    return {
      kind: "recovery_ticket",
      text: "当前对话触发限流，可预约 30 分钟后核实额度",
      actionLabel: "去后台任务预约",
      targetModule: "tasks",
    };
  }

  const iso = input.isolation;
  const isolationNeedsConfirm = Boolean(
    iso &&
      (!iso.concurrentDispatchAllowed ||
        !iso.verifyAllowed ||
        Boolean(iso.verifyBlockReason) ||
        iso.effectiveMode === "text_only_or_wait" ||
        iso.effectiveMode === "per_command_human_confirm"),
  );

  const running = input.hostJobs.filter(
    (j) => j.state === "launching" || j.state === "running" || j.state === "stopping",
  );
  const attention = input.hostJobs.filter(
    (j) =>
      j.freezesDestructive ||
      j.state === "stop_unconfirmed" ||
      j.state === "identity_mismatch" ||
      j.state === "unknown" ||
      j.state === "failed" ||
      j.state === "interrupted",
  );
  if (running.length > 0 || attention.length > 0 || input.hasPendingCleanupPlan) {
    const parts: string[] = [];
    if (running.length > 0) parts.push(`长作业运行 ${running.length}`);
    if (attention.length > 0) parts.push(`需人工处理 ${attention.length}`);
    if (input.hasPendingCleanupPlan) parts.push("暂存清理待确认");
    if (isolationNeedsConfirm) parts.push("边算边写隔离需确认");
    return {
      kind: "host_job",
      text: parts.join(" · "),
      actionLabel: "查看后台任务",
      targetModule: "tasks",
    };
  }

  if (isolationNeedsConfirm && iso) {
    return {
      kind: "isolation",
      text: `边算边写隔离需确认：${iso.verifyBlockReason || iso.warning}`,
      actionLabel: "查看隔离体检",
      targetModule: "tasks",
    };
  }

  return null;
}
