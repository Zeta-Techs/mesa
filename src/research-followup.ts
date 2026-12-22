/**
 * 科研补料按选定范围跟进链、输入快照冻结与逐项授权前端逻辑（T17b / R4，验收 A39）：
 * - 复用 `src/step-loop.ts` 的 `chainNext`、`chainWhere`、`followupPrompt`、`catchUpPrompt` 与 `ReworkDto`，不另建任务引擎；
 * - 授权按用户在 T17a 影响卡上勾选的项逐项生效：只批准「补读」与「检查大纲」时绝不将初稿放入跟进链、禁止改写正文或外发，
 *   「检查大纲」只产出 `outline-check.md` 检查结果；
 * - 开工时冻结输入版本快照，执行期间上游再变时保留原快照并提示「继续旧目标」或「按新版重开」，绝不静默替换；
 * - 绝不自动合并或保存候选，前一项正式验收后才解锁下一项。
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { ResearchImpactInvoke, ResearchImpactReportDto } from "./research-impact.ts";
import {
  catchUpPrompt,
  chainNext,
  chainWhere,
  followupPrompt,
  type CatchUpProbe,
  type ReworkDto,
} from "./step-loop.ts";

export interface FrozenInputFileDto {
  path: string;
  existedAtFreeze: boolean;
  sha256: string;
  lineCount: number;
  includedCount?: number | null;
  snapshotRelPath: string;
}

export interface FrozenStepSnapshotManifestDto {
  reworkId: string;
  stepName: string;
  workspaceName: string;
  attempt: number;
  frozenAt: string;
  gitHead?: string | null;
  latestAcceptanceVersionId?: string | null;
  worktreeFrozenDir?: string | null;
  files: FrozenInputFileDto[];
}

export interface FollowupInputDriftItemDto {
  path: string;
  frozenSha256: string;
  currentSha256: string;
  frozenSnapshotRelPath: string;
  diffSummary: string;
}

export interface FollowupUpstreamDriftDto {
  detected: boolean;
  resolution: "none" | "pending_decision" | "keep_frozen" | string;
  summary: string;
  changes: FollowupInputDriftItemDto[];
  /** 上游改判，每条一句 */
  verdictChanges?: string[];
  /** 裁决没法比较时的说明（旧快照没有记录） */
  verdictNote?: string | null;
}

export interface FollowupStepStatusDto {
  stepName: string;
  workspaceName: string;
  scopeMode: "notes_incremental" | "outline_check_only" | "draft_citation_check_only" | "draft_local_revision" | string;
  approvedOptionIds: string[];
  approvedLabels: string[];
  allowedWritePrefixes: string[];
  allowFullManuscriptRewrite: boolean;
  allowOutbound: boolean;
  addedRecordKeys: string[];
  completedRecordKeys: string[];
  removedRecordKeys: string[];
  status: "waiting_prev" | "ready" | "running" | "done" | "stopped" | string;
  currentAttempt: number;
  startedAt?: string | null;
  acceptedAt?: string | null;
  boundWorktreePath?: string | null;
  frozenSnapshot?: FrozenStepSnapshotManifestDto | null;
  upstreamDrift: FollowupUpstreamDriftDto;
  /** 「只改受影响段落」批准改的段落 */
  revisionPassages?: { file: string; line: number; excerpt: string }[];
  /** 进行中改到选定段落之外的地方，每条一句 */
  scopeViolations?: string[];
}

export interface FollowupChainStatusDto {
  reworkId: string;
  rework: ReworkDto;
  sourceStepName: string;
  sourceVersionId?: string | null;
  anchorSavedAt: string;
  selectedOptionIds: string[];
  chainStatus: "active" | "done" | "stopped" | string;
  nextReadyStep?: string | null;
  autoSaveCandidates: boolean;
  stepSavedAt: Record<string, string>;
  steps: FollowupStepStatusDto[];
}

export interface FollowupScopeValidationDto {
  allowed: boolean;
  reason: string;
  rejectedPaths: string[];
}

/**
 * 复用 `src/step-loop.ts` 的 `chainNext` / `chainWhere` 派生当前跟进链流转节点。
 */
export function deriveChainProgression(status: FollowupChainStatusDto): {
  next: { step: string; prev: string; savedAt: string } | null;
  where: ReturnType<typeof chainWhere>;
} {
  const savedLookup = (stepName: string): string | null =>
    status.stepSavedAt[stepName] ?? null;
  return {
    next: chainNext(status.rework, savedLookup),
    where: chainWhere(status.rework, savedLookup),
  };
}

/**
 * 按已批准子项与冻结快照生成该步开工指令（复用 `src/step-loop.ts` 的 `followupPrompt` 与 `catchUpPrompt`）。
 */
export function buildAuthorizedFollowupPrompt(
  chain: FollowupChainStatusDto,
  step: FollowupStepStatusDto,
  impact: ResearchImpactReportDto | null,
): string {
  const diff = impact?.diff ?? null;
  const frozenFilesNote = step.frozenSnapshot
    ? step.frozenSnapshot.files
        .filter((f) => f.existedAtFreeze)
        .map((f) =>
          f.includedCount != null
            ? `${f.path}（纳入 ${f.includedCount} 篇）`
            : `${f.path}（${f.lineCount} 行）`,
        )
        .join("、")
    : "papers/included.json";

  const localRevision = step.scopeMode === "draft_local_revision";
  const boundaryFooter = [
    "",
    `【本轮冻结输入快照（第 ${Math.max(1, step.currentAttempt)} 次尝试）】已定格于工作区 \`.ccode/local/frozen-inputs/\`（包含：${frozenFilesNote}）。执行期间以本快照为准，若上游变化将由研究者决定继续旧目标或按新版重开。`,
    `【严格授权边界】本项仅获批准写入：${step.allowedWritePrefixes.join("、")}；${localRevision ? "稿件里只准改下面列出的段落，其余段落一个字都不动" : "严禁改写未授权的正文或全文（如 \`manuscript/draft.md\`）"}、严禁执行任何外发或对外分享操作；完成后保留在工作区待审阅，系统绝不自动合并保存。`,
  ].join("\n");

  if (step.scopeMode === "notes_incremental") {
    const includeAdded = step.approvedOptionIds.includes("read_added");
    const includeCompleted = step.approvedOptionIds.includes("reread_completed");
    const catchUpHits: Array<{ probe: CatchUpProbe; pdf: string }> = includeCompleted
      ? (diff?.completed ?? []).map((comp) => {
          const rec = comp.target;
          const pdfName = (rec.pdf || `${rec.id || rec.recordKey}.pdf`).replace(/^papers[\\/]/i, "");
          return {
            probe: {
              id: rec.id || rec.recordKey,
              bibKey: rec.bibKey || comp.base.bibKey || "",
              notePath: "",
              title: rec.title,
              url: rec.doi ? `https://doi.org/${rec.doi}` : "",
            },
            pdf: pdfName,
          };
        })
      : [];

    // 仅批准「补读（reread_completed）」而未勾「精读新增」时，直接走 catchUpPrompt，不夹带新增篇目
    if (!includeAdded && includeCompleted && catchUpHits.length > 0) {
      return `${catchUpPrompt(catchUpHits)}${boundaryFooter}`;
    }

    const basePrompt = followupPrompt({
      upstream: chain.sourceStepName,
      notesIds: includeAdded ? step.addedRecordKeys : [],
      droppedIds: step.removedRecordKeys,
      files: ["papers/included.json"],
      catchUp: catchUpHits,
    });
    return `${basePrompt}${boundaryFooter}`;
  }

  if (step.scopeMode === "outline_check_only") {
    const basePrompt = followupPrompt({
      upstream: chain.steps[0]?.stepName ?? chain.sourceStepName,
      notesIds: null,
      files: ["papers/included.json", "notes/index.json", "references.bib"],
      clause:
        "【仅大纲检查模式（check_only）】本轮只核对冻结大纲（.ccode/local/frozen-inputs/outline.md）中的引用键有效性、已删除文献残留引用及各章节证据覆盖，只输出检查结果报告 `outline-check.md`；严禁直接修改 `outline.md` 原文，严禁修改 `manuscript/` 下的任何稿件正文。",
    });
    return `${basePrompt}${boundaryFooter}`;
  }

  if (localRevision) {
    const passages = (step.revisionPassages ?? [])
      .map((p) => `- ${p.file} 第 ${p.line} 行起：${p.excerpt}`)
      .join("\n");
    const check = step.approvedOptionIds.includes("check_draft_citations")
      ? "另外核对全稿的引用键，写成 `manuscript/citation-check.md`；清单之外的问题只写进这份报告，不改正文。"
      : "发现清单之外的问题，写在回复里，不改正文。";
    const basePrompt = followupPrompt({
      upstream: chain.sourceStepName,
      notesIds: null,
      files: ["papers/included.json", "notes/index.json", "references.bib"],
      clause: `【只改受影响段落】直接在工作区的稿件里改，只改这几段：\n${passages}\n按最新的文献清单和笔记改：文献已移出的，换成仍在清单里的依据，没有就删掉这个说法或标 [待核实]；数字对不上的，以来源文件为准，同时更新 \`manuscript/numbers.json\`。不新增段落以外的内容，不统一全文措辞。${check}`,
    });
    return `${basePrompt}${boundaryFooter}`;
  }

  const basePrompt = followupPrompt({
    upstream: chain.sourceStepName,
    notesIds: null,
    files: ["papers/included.json", "notes/index.json", "references.bib", "outline.md"],
    clause:
      "【仅初稿引用检查模式（citation_check_only）】本轮只核对冻结初稿中的引用键有效性与待人工复核位置，只输出 `manuscript/citation-check.md` 检查报告；严禁直接改写 `manuscript/draft.md` 初稿正文。",
  });
  return `${basePrompt}${boundaryFooter}`;
}

function isValidFollowupChainStatusDto(val: unknown): val is FollowupChainStatusDto {
  if (!val || typeof val !== "object") return false;
  const v = val as Partial<FollowupChainStatusDto>;
  return (
    typeof v.reworkId === "string" &&
    Boolean(v.rework && typeof v.rework === "object") &&
    Array.isArray(v.steps)
  );
}

export async function createResearchFollowupChain(
  projectRoot: string,
  selectedOptionIds: string[],
  opts?: {
    sourceVersionId?: string | null;
    invoke?: ResearchImpactInvoke;
  },
): Promise<FollowupChainStatusDto> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_followup_create_chain", {
    projectRoot,
    selectedOptionIds,
    sourceVersionId: opts?.sourceVersionId ?? null,
  });
  if (!isValidFollowupChainStatusDto(raw)) {
    throw new Error("建立补料跟进链返回格式无效");
  }
  return raw;
}

export async function fetchResearchFollowupStatus(
  projectRoot: string,
  opts?: {
    reworkId?: string | null;
    invoke?: ResearchImpactInvoke;
  },
): Promise<FollowupChainStatusDto | null> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_followup_status", {
    projectRoot,
    reworkId: opts?.reworkId ?? null,
  });
  return isValidFollowupChainStatusDto(raw) ? raw : null;
}

export async function startResearchFollowupStep(
  projectRoot: string,
  reworkId: string,
  stepName: string,
  opts?: {
    worktreePath?: string | null;
    invoke?: ResearchImpactInvoke;
  },
): Promise<FollowupChainStatusDto> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_followup_start_step", {
    projectRoot,
    reworkId,
    stepName,
    worktreePath: opts?.worktreePath ?? null,
  });
  if (!isValidFollowupChainStatusDto(raw)) {
    throw new Error("启动跟进项并冻结输入返回格式无效");
  }
  return raw;
}

export async function resolveResearchFollowupDrift(
  projectRoot: string,
  reworkId: string,
  stepName: string,
  decision: "keep_frozen" | "restart_with_latest",
  opts?: {
    worktreePath?: string | null;
    invoke?: ResearchImpactInvoke;
  },
): Promise<FollowupChainStatusDto> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_followup_resolve_drift", {
    projectRoot,
    reworkId,
    stepName,
    decision,
    worktreePath: opts?.worktreePath ?? null,
  });
  if (!isValidFollowupChainStatusDto(raw)) {
    throw new Error("处理上游变化返回格式无效");
  }
  return raw;
}

export async function validateResearchFollowupAction(
  projectRoot: string,
  reworkId: string,
  stepName: string,
  actionKind: string,
  candidatePaths: string[],
  opts?: { invoke?: ResearchImpactInvoke },
): Promise<FollowupScopeValidationDto> {
  const inv = opts?.invoke ?? tauriInvoke;
  return await inv<FollowupScopeValidationDto>("research_followup_validate_action", {
    projectRoot,
    reworkId,
    stepName,
    actionKind,
    candidatePaths,
  });
}

export async function completeResearchFollowupCheckStep(
  projectRoot: string,
  reworkId: string,
  stepName: string,
  opts?: {
    worktreePath?: string | null;
    invoke?: ResearchImpactInvoke;
  },
): Promise<FollowupChainStatusDto> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_followup_complete_check_step", {
    projectRoot,
    reworkId,
    stepName,
    worktreePath: opts?.worktreePath ?? null,
  });
  if (!isValidFollowupChainStatusDto(raw)) {
    throw new Error("确认检查结果返回格式无效");
  }
  return raw;
}

export async function stopResearchFollowupChain(
  projectRoot: string,
  reworkId: string,
  opts?: { invoke?: ResearchImpactInvoke },
): Promise<FollowupChainStatusDto> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_followup_stop_chain", {
    projectRoot,
    reworkId,
  });
  if (!isValidFollowupChainStatusDto(raw)) {
    throw new Error("停止跟进链返回格式无效");
  }
  return raw;
}

const followupListeners = new Set<(projectRoot: string) => void>();

export function notifyResearchFollowupChanged(projectRoot: string): void {
  for (const fn of followupListeners) fn(projectRoot);
}

export function subscribeResearchFollowupChanged(
  listener: (projectRoot: string) => void,
): () => void {
  followupListeners.add(listener);
  return () => {
    followupListeners.delete(listener);
  };
}
