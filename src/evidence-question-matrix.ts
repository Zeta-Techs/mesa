/** 按研究问题组织证据矩阵与主张的纯逻辑。 */

export type EvidenceRelation = "supports" | "counterexample" | "not-comparable" | "insufficient";
export type EvidenceStrength = "fulltext" | "abstract" | "metadata" | "unverified";

export interface QuestionEvidence {
  evidenceId: string;
  questionId: string;
  sourceId: string;
  datasetId?: string | null;
  relation: EvidenceRelation;
  strength: EvidenceStrength;
  conditions: Record<string, string | number | null>;
  sourceLocation?: string | null;
  followupPath?: string | null;
  withdrawn?: boolean;
}

export interface EvidenceQuestionGroup {
  questionId: string;
  evidence: QuestionEvidence[];
  independentEvidenceIds: string[];
  duplicateDatasetIds: string[];
  canDraft: boolean;
  notes: string[];
}

export function buildEvidenceQuestionGroup(questionId: string, rows: readonly QuestionEvidence[]): EvidenceQuestionGroup {
  const evidence = rows.filter((row) => row.questionId === questionId && !row.withdrawn).map((row) => ({ ...row, conditions: { ...row.conditions } }));
  const seenDataset = new Map<string, string>();
  const duplicateDatasetIds: string[] = [];
  const independentEvidenceIds: string[] = [];
  for (const row of evidence) {
    const key = row.datasetId?.trim() || `source:${row.sourceId}`;
    if (seenDataset.has(key)) duplicateDatasetIds.push(row.evidenceId);
    else {
      seenDataset.set(key, row.evidenceId);
      independentEvidenceIds.push(row.evidenceId);
    }
  }
  const notes: string[] = [];
  if (duplicateDatasetIds.length) notes.push("同一数据集的重复报告不计为独立证据");
  if (evidence.some((row) => row.relation === "not-comparable")) notes.push("条件不同的研究仅并列描述，不作因果归因");
  if (evidence.some((row) => row.strength !== "fulltext")) notes.push("低于全文证据的材料只能提示补证或收窄主张");
  if (evidence.some((row) => followupForInsufficient(row))) notes.push("信息不足的材料保留补全文路径");
  const base = { questionId, evidence, independentEvidenceIds, duplicateDatasetIds, canDraft: evidence.length > 0 && evidence.every((row) => row.strength === "fulltext" && row.relation !== "insufficient"), notes };
  return { ...base, canDraft: draftClaimGuard(base, "占位主张").allowed };
}

export function draftClaimGuard(group: EvidenceQuestionGroup, claim: string): { allowed: boolean; reason: string } {
  if (!group.canDraft) return { allowed: false, reason: "当前证据不足，先补全文、保留争议或收窄主张" };
  if (!claim.trim()) return { allowed: false, reason: "主张不能为空" };
  if (group.evidence.some((row) => row.relation === "not-comparable")) return { allowed: false, reason: "条件不可直接比较，禁止自动写成因果结论" };
  return { allowed: true, reason: "仅可按已列证据和适用条件起草" };
}

export function followupForInsufficient(row: QuestionEvidence): string | null {
  if (row.strength === "fulltext" && row.relation !== "insufficient") return null;
  return row.followupPath?.trim() || null;
}
