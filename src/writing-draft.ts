/** 综述试写与统稿候选的纯逻辑门禁。只生成候选判定，不写正式稿。 */

export type DraftMode = "section" | "batch";
export type DraftDecisionStatus = "ready" | "blocked" | "stale";

export interface DraftEvidence {
  evidenceId: string;
  sourceId: string;
  citationKey: string;
  sourceVersion: string;
  conditions: Record<string, string | number | null>;
  location?: string | null;
}

export interface WritingDraftCandidate {
  candidateId: string;
  sectionId: string;
  mode: DraftMode;
  text: string;
  claimIds: readonly string[];
  citationKeys: readonly string[];
  evidence: readonly DraftEvidence[];
  baselineVersion: string;
}

export interface WritingDraftContext {
  allowedSectionIds: readonly string[];
  allowedClaimIds: readonly string[];
  citationVersions: Readonly<Record<string, string>>;
  currentMaterialVersion: string;
  minWords?: number;
}

export interface DraftDecision {
  candidateId: string;
  sectionId: string;
  mode: DraftMode;
  status: DraftDecisionStatus;
  allowed: boolean;
  reasons: string[];
  affectedEvidenceIds: string[];
  preservedEvidence: DraftEvidence[];
}

export interface DraftingPlan {
  mode: DraftMode;
  ready: DraftDecision[];
  blocked: DraftDecision[];
  stoppedSectionIds: string[];
}

function words(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = trimmed.match(/[\u3400-\u9fff]/gu)?.length ?? 0;
  const latin = trimmed.replace(/[\u3400-\u9fff]/gu, " ").trim();
  return cjk + (latin ? latin.split(/\s+/u).length : 0);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function missing(values: readonly string[], allowed: ReadonlySet<string>): string[] {
  return unique(values).filter((value) => !allowed.has(value));
}

function cloneEvidence(rows: readonly DraftEvidence[]): DraftEvidence[] {
  return rows.map((row) => ({ ...row, conditions: { ...row.conditions } }));
}

/** 收窄主张后的新试写沿用原证据条件、来源版本和原文位置。 */
export function preserveDraftEvidence(rows: readonly DraftEvidence[], evidenceIds: readonly string[]): DraftEvidence[] {
  const wanted = new Set(unique(evidenceIds));
  return cloneEvidence(rows.filter((row) => wanted.has(row.evidenceId)));
}

/** 判定单个章节候选，材料失效只影响它自己。 */
export function evaluateDraftCandidate(candidate: WritingDraftCandidate, context: WritingDraftContext): DraftDecision {
  const reasons: string[] = [];
  const allowedSections = new Set(unique(context.allowedSectionIds));
  const allowedClaims = new Set(unique(context.allowedClaimIds));
  const allowedCitations = new Set(Object.keys(context.citationVersions).map((key) => key.trim()).filter(Boolean));
  if (!allowedSections.has(candidate.sectionId)) reasons.push("写作超出已批准章节范围");
  const extraClaims = missing(candidate.claimIds, allowedClaims);
  if (extraClaims.length) reasons.push(`主张超出已批准范围：${extraClaims.join("、")}`);
  const extraCitations = missing(candidate.citationKeys, allowedCitations);
  if (extraCitations.length) reasons.push(`引用不在已批准引文范围：${extraCitations.join("、")}`);
  const staleEvidence = candidate.evidence.filter((row) => context.citationVersions[row.citationKey] !== row.sourceVersion);
  if (staleEvidence.length || candidate.baselineVersion !== context.currentMaterialVersion) {
    reasons.push("材料或原文版本已变化，停止相关候选采纳，旧稿保持不变");
  }
  const minWords = Math.max(0, Math.floor(context.minWords ?? 0));
  if (minWords > 0 && words(candidate.text) < minWords) reasons.push("字数不足，不自动补写");
  const referencedEvidence = new Set(candidate.evidence.map((row) => row.citationKey));
  const unboundCitations = unique(candidate.citationKeys).filter((key) => !referencedEvidence.has(key));
  if (unboundCitations.length) reasons.push(`引用缺少对应原文证据：${unboundCitations.join("、")}`);
  const stale = staleEvidence.length > 0 || candidate.baselineVersion !== context.currentMaterialVersion;
  const status: DraftDecisionStatus = stale ? "stale" : reasons.length ? "blocked" : "ready";
  return {
    candidateId: candidate.candidateId,
    sectionId: candidate.sectionId,
    mode: candidate.mode,
    status,
    allowed: status === "ready",
    reasons,
    affectedEvidenceIds: staleEvidence.map((row) => row.evidenceId),
    preservedEvidence: preserveDraftEvidence(candidate.evidence, candidate.evidence.map((row) => row.evidenceId)),
  };
}

/** 按逐节或批量模式生成候选计划。一个章节被阻塞不会阻断其他章节。 */
export function planDrafting(candidates: readonly WritingDraftCandidate[], context: WritingDraftContext, mode: DraftMode): DraftingPlan {
  const selected = candidates.filter((candidate) => candidate.mode === mode);
  const decisions = selected.map((candidate) => evaluateDraftCandidate(candidate, context));
  return {
    mode,
    ready: decisions.filter((decision) => decision.allowed),
    blocked: decisions.filter((decision) => !decision.allowed),
    stoppedSectionIds: unique(decisions.filter((decision) => decision.status === "stale").map((decision) => decision.sectionId)),
  };
}
