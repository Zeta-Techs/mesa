/**
 * 科研项目主对话「清单」派生纯逻辑（T03，对应 docs/design-research-main-chat.md §03、§06.C、§10 及附录）：
 * - 一律按项目声明「待确认 / 待获取全文」人工事项的**检索步**定位台账读源，绝不跟随右栏当前选中的签字步骤漂移；
 * - 「待获取全文还缺几篇」与 `missingToFetchWithFiles` 同口径（扣除已打 ✓、`[已补]`、项目根 `papers/` 已匹配 PDF 与仅摘要项，并在 `---` 分隔线处停读）；
 * - 顶栏按**事项组**计数（待确认文献 >0 算 1 组、待获取全文 >0 算 1 组、待审成果 >0 算 1 组）；
 * - 读取或解析失败显式标为 `status: "error"`，严禁静默折叠成 `0` 或「暂无」；
 * - 同时提供科研主对话顶部异常单行提示纯判定 `deriveResearchTopAlert`（常态返回 null）。
 */
import type { HostJobAttemptDto, WriterIsolationAssessment } from "./host-jobs.ts";
import { searchPdfProbes, searchProgress } from "./notes-progress.ts";
import { samePath } from "./path-utils.ts";
import {
  compareIncludedRecords,
  formatCandidateDiffHeadline,
  parseNormalizedIncludedRecords,
  type ResearchVersionDiffDto,
} from "./research-impact.ts";
import {
  isStepSavedToRoot,
  resolveLedgerReadRoots,
  resolveLedgerWriteRoot,
} from "./research-signoff.ts";
import {
  displayCitationTitle,
  includedRecordKey,
  includedRecordMeta,
  parseIncludedRecords,
} from "./screening-review.ts";
import {
  isPaywallTaskTitle,
  isPendingConfirmTaskTitle,
  isToFetchSkipped,
  missingToFetchCount,
  parseToFetchItems,
  toFetchItemKey,
  toFetchSkippedCount,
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

/** 计算检索步台账的读取候选根顺序与唯一写入根（未合入活跃副本读 `[worktree, projectRoot]` 且写 `worktree`；已保存/归档只读写 `projectRoot`） */
export function resolveSearchStepReadRoots(input: {
  projectRoot: string;
  step: Pick<ProjectStepDto, "workspaceName">;
  workspaces: readonly WorkspaceDto[];
  isWindows?: boolean;
}): {
  searchWorkspace: WorkspaceDto | null;
  readRoots: string[];
  writeRoot: string;
  savedToRoot: boolean;
} {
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
  const writeRoot = resolveLedgerWriteRoot({
    projectRoot: input.projectRoot,
    dataWsPath: searchWorkspace?.worktreePath ?? null,
    saved: savedToRoot,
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
  return { searchWorkspace, readRoots, writeRoot, savedToRoot };
}

/**
 * 识别「台账文件尚未由检索步生成」的良性不存在错误：
 * - 仅匹配单纯的路径不存在（ENOENT / No such file / 系统找不到 / 文件不存在）；
 * - 权限拒绝、超出项目根、超大截断、文件损坏或检索完成后明确报告「清单缺失」等一律视为真错误，不得吞成 0。
 */
export function isBenignMissingLedgerError(reason: unknown): boolean {
  const msg = reason instanceof Error ? reason.message : String(reason ?? "");
  if (!msg) return false;
  if (/权限|拒绝访问|Access is denied|Permission denied|超出项目根|超过.*MB|超过.*KB|截断|损坏|清单文件缺失/i.test(msg)) {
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

export function validateIncludedJsonSyntax(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return null;
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (["records", "items", "papers", "entries", "included"].some((k) => Array.isArray(obj[k]))) {
        return null;
      }
      if (Object.keys(obj).length === 0) return null;
    }
    return "解析 papers/included.json 失败：顶层不是题录数组";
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

export interface ChecklistToFetchEntry {
  line: number;
  title: string;
  url: string;
  venue: string;
  done: boolean;
  matchedPdf: string | null;
  skipped: boolean;
}

export interface ChecklistCandidateDiffSummary {
  formalCount: number;
  candidateCount: number;
  addedCount: number;
  completedCount: number;
  removedCount: number;
  unchangedCount: number;
  ambiguousCount: number;
  hasChanges: boolean;
  summaryText: string;
}

export interface ChecklistIncludedRow {
  key: string;
  title: string;
  meta: string;
  hasFulltext: boolean;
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
  searchWorkspaceStatus: string | null;
  searchWorkspaceMergedAt: string | null;
  /** R12 检索步待获取清单唯一写入根目录 */
  toFetchWriteRoot: string;
  /** 顶栏事项组数（0..3） */
  groupCount: number;
  /** 已纳入文献总篇数（已有正式清单时恒锚定项目根正式版本，采纳前绝不提前变成候选数） */
  includedCount: number;
  /** 已有 PDF 全文篇数 */
  fulltextCount: number;
  /** 标记为仅摘要（含 `[仅摘要]`/`[跳过]` 前缀与旧 localStorage 只读兼容）篇数 */
  abstractOnlyCount: number;
  /** 待确认文献篇数 */
  pendingConfirmCount: number;
  /** 待获取全文还缺篇数 */
  missingFulltextCount: number;
  /** 采纳前候选副本相对项目根正式清单的差异摘要（尚无正式基线或无活跃候选时为 null） */
  candidateDiff: ChecklistCandidateDiffSummary | null;
  /** 检索步读源里判为纳入的文献（签字页直接列出来，不让人去翻文件） */
  includedRows: ChecklistIncludedRow[];
  /** 检索步读源里是否已有 `papers/included.json`；没有 = 还没有检索结果，不能说成「已清零」 */
  hasIncludedFile: boolean;
  /** 是否已存在 `papers/to-fetch.md` */
  hasToFetchFile: boolean;
  /** 检索步 `papers/to-fetch.md` 同源解析列表（停在 `---` 分隔线前，已结合 `papers/` 只读探测结果） */
  toFetchEntries: ChecklistToFetchEntry[];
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
    searchWorkspaceStatus: null,
    searchWorkspaceMergedAt: null,
    toFetchWriteRoot: projectRoot,
    groupCount: 0,
    includedCount: 0,
    fulltextCount: 0,
    abstractOnlyCount: 0,
    pendingConfirmCount: 0,
    missingFulltextCount: 0,
    candidateDiff: null,
    includedRows: [],
    hasIncludedFile: false,
    hasToFetchFile: false,
    toFetchEntries: [],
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
  healthByWsId: Record<
    string,
    { readyToMerge?: boolean; conflict?: boolean | null; ahead?: number; uncommitted?: boolean } | undefined
  >;
  /** 从检索步当前活跃读源读取到的 `papers/included.json` 文本（尚未生成时传 null） */
  includedJsonText: string | null;
  /** 从项目根读取到的正式 `papers/included.json` 文本（用于补料轮采纳前锚定正式篇数与计算候选差异；无活跃未合入副本或尚未首次采纳时可省） */
  formalIncludedJsonText?: string | null;
  /** 后端 `research_version_diff` 返回的权威版本差异（有则优先采用，缺省时按共读比对核心派生） */
  versionDiff?: ResearchVersionDiffDto | null;
  /** 从检索步读源读取到的 `papers/to-fetch.md` 文本（尚未生成时传 null） */
  toFetchText: string | null;
  /** `to_fetch_progress_readonly` 对 `parseToFetchItems(toFetchText).filter(i => !i.done)` 的逐项匹配结果 */
  matchedPaperFiles?: readonly (string | null | undefined)[];
  /** `included.json` 中未填 `pdf` 字段但在项目根 `papers/` 下探测到全文的条目 id 集合 */
  foundIncludedIds?: ReadonlySet<string>;
  /** 正式 `papers/included.json` 在项目根 `papers/` 下探测到全文的条目 id 集合 */
  formalFoundIncludedIds?: ReadonlySet<string>;
  /** 用户标记「仅摘要 / 跳过」的旧 localStorage 只读兼容键集合 */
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
  const searchRoots = match
    ? resolveSearchStepReadRoots({
        projectRoot: input.projectRoot,
        step: match.step,
        workspaces: input.workspaces,
        isWindows,
      })
    : null;
  const searchWs = searchRoots?.searchWorkspace ?? null;
  const toFetchWriteRoot = searchRoots?.writeRoot ?? input.projectRoot;

  if (input.includedJsonText != null) {
    const syntaxErr = validateIncludedJsonSyntax(input.includedJsonText);
    if (syntaxErr) return createErrorChecklistSnapshot(input.projectRoot, syntaxErr);
  }
  if (input.formalIncludedJsonText != null) {
    const formalSyntaxErr = validateIncludedJsonSyntax(input.formalIncludedJsonText);
    if (formalSyntaxErr) return createErrorChecklistSnapshot(input.projectRoot, formalSyntaxErr);
  }

  const parsedToFetch = input.toFetchText != null ? parseToFetchItems(input.toFetchText) : [];
  const unchecked = parsedToFetch.filter((it) => !it.done);
  const doneByLine: Record<number, string> = {};
  const matchedToFetchKeys = new Set<string>();
  unchecked.forEach((it, idx) => {
    const hit = (input.matchedPaperFiles ?? [])[idx];
    if (hit) {
      doneByLine[it.line] = hit;
      const k = toFetchItemKey(it);
      if (k) matchedToFetchKeys.add(k);
    }
  });

  const effectiveFoundIds = new Set<string>(input.foundIncludedIds ?? []);
  if (input.includedJsonText != null && matchedToFetchKeys.size > 0) {
    for (const p of searchPdfProbes(input.includedJsonText)) {
      const k = toFetchItemKey(p);
      if (k && matchedToFetchKeys.has(k)) effectiveFoundIds.add(p.id);
    }
  }

  const searchProg =
    input.includedJsonText != null
      ? searchProgress(input.includedJsonText, effectiveFoundIds)
      : null;

  const searchWsHealth = searchWs ? input.healthByWsId[searchWs.id] : undefined;
  const hasActiveCandidateSearchWs = Boolean(
    searchWs &&
      searchWs.status === "active" &&
      !samePath(searchWs.worktreePath, input.projectRoot, isWindows) &&
      (!searchWs.mergedAt ||
        (searchWsHealth?.ahead ?? 0) > 0 ||
        Boolean(searchWsHealth?.uncommitted)),
  );

  const formalProg =
    input.formalIncludedJsonText != null
      ? searchProgress(
          input.formalIncludedJsonText,
          input.formalFoundIncludedIds ?? effectiveFoundIds,
        )
      : null;

  let candidateDiff: ChecklistCandidateDiffSummary | null = null;
  if (input.versionDiff && input.versionDiff.mode === "candidate_vs_formal") {
    const vd = input.versionDiff;
    candidateDiff = {
      formalCount: vd.formalCount,
      candidateCount: vd.candidateCount ?? vd.formalCount,
      addedCount: vd.added.length,
      completedCount: vd.completed.length,
      removedCount: vd.removed.length,
      unchangedCount: vd.unchangedCount,
      ambiguousCount: vd.ambiguous.length,
      hasChanges: vd.hasChanges,
      summaryText: vd.headline,
    };
  } else if (
    hasActiveCandidateSearchWs &&
    input.formalIncludedJsonText != null &&
    input.includedJsonText != null
  ) {
    const baseRecs = parseNormalizedIncludedRecords(input.formalIncludedJsonText, {
      onlyIncluded: true,
      foundFulltextIds: input.formalFoundIncludedIds ?? effectiveFoundIds,
    });
    const candRecs = parseNormalizedIncludedRecords(input.includedJsonText, {
      onlyIncluded: true,
      foundFulltextIds: effectiveFoundIds,
    });
    if (baseRecs && candRecs) {
      const cmp = compareIncludedRecords(baseRecs, candRecs);
      const hasChanges =
        cmp.added.length > 0 ||
        cmp.completed.length > 0 ||
        cmp.removed.length > 0 ||
        cmp.ambiguous.length > 0;
      candidateDiff = {
        formalCount: cmp.baseCount,
        candidateCount: cmp.targetCount,
        addedCount: cmp.added.length,
        completedCount: cmp.completed.length,
        removedCount: cmp.removed.length,
        unchangedCount: cmp.unchangedCount,
        ambiguousCount: cmp.ambiguous.length,
        hasChanges,
        summaryText: formatCandidateDiffHeadline(cmp.baseCount, cmp.targetCount, cmp),
      };
    }
  }

  const effectiveIncludedCount = candidateDiff
    ? candidateDiff.formalCount
    : (formalProg?.included ?? searchProg?.included ?? 0);
  const effectiveFulltextCount = formalProg
    ? formalProg.withPdf
    : (searchProg?.withPdf ?? 0);

  const sourceRecords = input.includedJsonText != null ? parseIncludedRecords(input.includedJsonText) : [];
  const includedRows: ChecklistIncludedRow[] = sourceRecords
    .filter((r) => r.decision === "included")
    .map((r) => ({
      key: includedRecordKey(r),
      title: displayCitationTitle(r.title),
      meta: includedRecordMeta(r),
      hasFulltext: Boolean(r.pdf) || effectiveFoundIds.has(r.id),
    }));
  const pendingConfirmCount = match?.hasPendingTask
    ? sourceRecords.filter((r) => r.decision === "pending").length
    : 0;

  const missingFulltextCount =
    match?.hasPaywallTask && input.toFetchText != null
      ? missingToFetchCount(input.toFetchText, doneByLine, input.skippedKeys)
      : 0;

  const abstractOnlyCount =
    match?.hasPaywallTask && input.toFetchText != null
      ? toFetchSkippedCount(parsedToFetch, doneByLine, input.skippedKeys)
      : 0;

  const toFetchEntries: ChecklistToFetchEntry[] = parsedToFetch.map((it) => {
    const matchedPdf = doneByLine[it.line] ?? null;
    const done = it.done || Boolean(matchedPdf);
    const skipped = !done && isToFetchSkipped(it, input.skippedKeys);
    return {
      line: it.line,
      title: it.title,
      url: it.url,
      venue: it.venue,
      done,
      matchedPdf,
      skipped,
    };
  });

  const mineActiveUnmerged = input.workspaces.filter((w) => {
    if (!samePath(w.repoPath, input.projectRoot, isWindows) || w.status !== "active") {
      return false;
    }
    if (!w.mergedAt) return true;
    return (input.healthByWsId[w.id]?.ahead ?? 0) > 0;
  });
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
    searchWorkspaceStatus: searchWs?.status ?? null,
    searchWorkspaceMergedAt: searchWs?.mergedAt ?? null,
    toFetchWriteRoot,
    groupCount,
    includedCount: effectiveIncludedCount,
    fulltextCount: effectiveFulltextCount,
    abstractOnlyCount,
    pendingConfirmCount,
    missingFulltextCount,
    candidateDiff,
    includedRows,
    hasIncludedFile: input.includedJsonText != null,
    hasToFetchFile: input.toFetchText != null,
    toFetchEntries,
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
