/**
 * 只读审稿人、长期要求沉淀与 K12 转载许可提前提醒纯逻辑（docs/design-expert-roster.md §9 / §7.7 / K12，P3）。
 */

export const REVIEWER_BINDING_SLOT = "reviewer";

/** 进程级只读四家（与 Rust `consult::INSPECT_AGENTS` 严格镜像） */
export const REVIEWER_INSPECT_AGENTS = new Set(["claude-code", "codex", "kimi", "grok"]);

export interface ReviewerFindingDto {
  location?: string | null;
  note: string;
  severity: "issue" | "question" | "suggestion" | string;
  /** P0（一票否决硬伤）| P1（核心提分缺口）| P2（表述与细节） */
  priority?: "P0" | "P1" | "P2" | string | null;
}

export interface ReviewerReportDto {
  stepKey: string;
  stepName: string;
  commitSha: string;
  at: string;
  agent: string;
  modelLabel: string;
  costUsd?: number | null;
  findings: ReviewerFindingDto[];
  rawSummary: string;
  readonlyVerified: boolean;
  skippedReason?: string | null;
}

export interface ReviewerReadDto {
  autoReviewEnabled: boolean;
  eligibleAgent: boolean;
  unavailableReason?: string | null;
  connectionLabel?: string | null;
  /** 审稿人与项目默认使用同一家模型/连接（容易同源盲区） */
  sameAsDefaultAgent?: boolean;
  /** 审稿人当前模型是否支持多模态看图 */
  seesImages?: boolean;
  report?: ReviewerReportDto | null;
}

export function summarizeFindingPriorities(
  findings: readonly Pick<ReviewerFindingDto, "priority">[],
): { p0: number; p1: number; p2: number; totalTagged: number } {
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  for (const f of findings) {
    const p = (f.priority ?? "").toUpperCase();
    if (p === "P0") p0 += 1;
    else if (p === "P1") p1 += 1;
    else if (p === "P2") p2 += 1;
  }
  return { p0, p1, p2, totalTagged: p0 + p1 + p2 };
}

export interface FigurePermitNoticeDto {
  file: string;
  line: number;
  excerpt: string;
}

export interface RememberRuleResultDto {
  stepName: string;
  ruleText: string;
  updatedPackName?: string | null;
}

export function isReviewerInspectAgent(agentId: string): boolean {
  return REVIEWER_INSPECT_AGENTS.has(agentId);
}

/** §9 自动看触发判定：仅 writing / final 步骤、项目开启自动审、连接支持只读、本提交尚未看过 */
export function shouldAutoRunReviewer(input: {
  stepKind: string;
  autoReviewEnabled: boolean;
  eligibleAgent: boolean;
  hasCachedReport: boolean;
  commitSha: string;
  /** 这一步的负责人还在这个工作区里跑：它写文件会让只读校验误报，也审不到最终稿 */
  ownerRunning?: boolean;
}): boolean {
  if (!input.autoReviewEnabled || !input.eligibleAgent || input.hasCachedReport || input.ownerRunning) {
    return false;
  }
  if (!input.commitSha.trim()) {
    return false;
  }
  return input.stepKind === "writing" || input.stepKind === "final";
}

const PERMIT_KEYWORDS = [
  "直接引原图",
  "引用原图",
  "原图引用",
  "转载原图",
  "转载许可",
  "版权许可",
  "reproduced from",
  "reprinted from",
  "adapted from",
  "permission required",
];

/** K12 纯文本检测：初稿里出现直接引原图时提前标出要申请转载许可的位置 */
export function detectOriginalFigurePermits(
  content: string,
  file = "manuscript/draft.md",
): FigurePermitNoticeDto[] {
  const hits: FigurePermitNoticeDto[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (PERMIT_KEYWORDS.some((kw) => lower.includes(kw))) {
      hits.push({
        file,
        line: i + 1,
        excerpt: trimmed.slice(0, 120),
      });
    }
  }
  return hits;
}

export function formatRuleTargetLine(stepName: string, packName?: string | null): string {
  return packName
    ? `将同时写入本项目「${stepName}」简报与我的团「${packName} · ${stepName}」（已有其他项目不受影响）`
    : `将写入本项目「${stepName}」简报的「本步补充要求」（以后新开对话也会带着）`;
}

/**
 * 审稿缓存用的版本键：有评审冻结的提交号就用它；没有时（还没提交的改动）用工作区 id + 改动清单摘要，
 * 改动变了键就变，不会一直拿旧报告冒充（原先固定用工作区 id，后续改动永远命中旧缓存）
 */
export function reviewerRevisionKey(
  reviewedSha: string | null | undefined,
  workspaceId: string,
  files: readonly { path: string; status?: string; additions?: number | null; deletions?: number | null }[],
): string {
  if (reviewedSha?.trim()) return reviewedSha.trim();
  const sig = files
    .map((f) => `${f.path}|${f.status ?? ""}|${f.additions ?? ""}|${f.deletions ?? ""}`)
    .sort()
    .join("\n");
  let h = 5381;
  for (let i = 0; i < sig.length; i++) h = ((h << 5) + h + sig.charCodeAt(i)) >>> 0;
  return `wt:${workspaceId}:${h.toString(36)}`;
}
