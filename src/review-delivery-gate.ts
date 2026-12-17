/** 独立评审、作者裁决与交付门禁的纯逻辑。只返回候选状态，不写稿或发布。 */

export type ReviewSeatKind = "argument" | "evidence";
export type ReviewAuthorAction = "accept" | "reject" | "modify";
export type ReviewDeliveryStatus = "ready" | "partial" | "blocked";

export interface IndependentFinding {
  findingId: string;
  seat: ReviewSeatKind;
  sectionId: string;
  note: string;
  claimIds: readonly string[];
  citationKeys: readonly string[];
  sourceLocations: readonly string[];
}

export interface IndependentReviewReport {
  reportId: string;
  seat: ReviewSeatKind;
  revision: string;
  findings: readonly IndependentFinding[];
  readonlyVerified: boolean;
}

export interface AuthorReviewDecision {
  findingId: string;
  action: ReviewAuthorAction;
  note?: string | null;
}

export interface ReviewDeliveryInput {
  reports: readonly IndependentReviewReport[];
  decisions: readonly AuthorReviewDecision[];
  requiredRevision: string;
  newMaterial?: {
    citationKeys: readonly string[];
    authorConfirmed: boolean;
    affectedClaims: readonly { claimId: string; sectionId: string; citationKeys: readonly string[] }[];
  };
  delivery: {
    coreEvidenceMissing?: boolean;
    strengthenedTone?: boolean;
    failedDeclarations?: boolean;
    deliveryFilesFailed?: boolean;
  };
  unchangedSectionIds?: readonly string[];
}

export interface ReviewDeliveryDecision {
  findingId: string;
  action: ReviewAuthorAction;
  sectionId: string;
  claimIds: string[];
  citationKeys: string[];
  note: string;
}

export interface ReviewDeliveryResult {
  status: ReviewDeliveryStatus;
  independentSeats: ReviewSeatKind[];
  missingSeats: ReviewSeatKind[];
  readonlyVerified: boolean;
  adopted: ReviewDeliveryDecision[];
  affectedClaimsForReview: { claimId: string; sectionId: string; citationKeys: string[] }[];
  preservedSectionIds: string[];
  blockers: string[];
}

export interface FullReviewPathInput {
  questionId: string;
  firstRoundCalls: number;
  formalWrites: number;
  selectedFindingId: string;
  addedMaterialCitationKey: string;
  oldResultRevision: string;
  currentRevision: string;
  authorConfirmedNewMaterial: boolean;
}

export interface FullReviewPathResult {
  questionId: string;
  firstRoundCalls: number;
  formalWrites: 0;
  rerunCalls: 0;
  selectedFindingId: string;
  oldResultNeedsReview: boolean;
  affectedCitationKeys: string[];
  traceable: boolean;
}

const SEATS: ReviewSeatKind[] = ["argument", "evidence"];

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function cloneAffected(rows: readonly { claimId: string; sectionId: string; citationKeys: readonly string[] }[]) {
  return rows.map((row) => ({ claimId: row.claimId, sectionId: row.sectionId, citationKeys: unique(row.citationKeys) }));
}

/** 汇总首轮两席，并把作者逐条决定回绑到评审原文位置。 */
export function evaluateReviewDelivery(input: ReviewDeliveryInput): ReviewDeliveryResult {
  const validReports = input.reports.filter((report) => report.revision === input.requiredRevision);
  const independentSeats = SEATS.filter((seat) => validReports.some((report) => report.seat === seat));
  const missingSeats = SEATS.filter((seat) => !independentSeats.includes(seat));
  const readonlyVerified = validReports.every((report) => report.readonlyVerified);
  const findings = validReports.flatMap((report) => report.findings);
  const byId = new Map(findings.map((finding) => [finding.findingId, finding]));
  const adopted: ReviewDeliveryDecision[] = [];
  for (const decision of input.decisions) {
    const finding = byId.get(decision.findingId);
    if (!finding || decision.action === "reject") continue;
    adopted.push({
      findingId: finding.findingId,
      action: decision.action,
      sectionId: finding.sectionId,
      claimIds: unique(finding.claimIds),
      citationKeys: unique(finding.citationKeys),
      note: decision.action === "modify" ? (decision.note?.trim() ?? "") : finding.note,
    });
  }
  const blockers: string[] = [];
  if (missingSeats.length) blockers.push(`独立评审缺席：${missingSeats.join("、")}`);
  if (!readonlyVerified) blockers.push("评审结果未通过只读校验");
  if (input.delivery.coreEvidenceMissing) blockers.push("核心证据仍缺，不能宣称可投稿");
  if (input.delivery.strengthenedTone) blockers.push("语气由可能变成证实，需按观点变更重新评审");
  if (input.delivery.failedDeclarations) blockers.push("作者或投稿声明未通过核对");
  if (input.delivery.deliveryFilesFailed) blockers.push("交付文件生成或核验失败");
  const confirmedMaterial = input.newMaterial?.authorConfirmed === true;
  const affectedClaimsForReview = confirmedMaterial ? cloneAffected(input.newMaterial?.affectedClaims ?? []) : [];
  if (confirmedMaterial && affectedClaimsForReview.length) blockers.push("新材料已确认，关联主张与引用位置需复审");
  const status: ReviewDeliveryStatus = blockers.length > 0 ? (missingSeats.length && blockers.length === 1 ? "partial" : "blocked") : "ready";
  return {
    status,
    independentSeats,
    missingSeats,
    readonlyVerified,
    adopted,
    affectedClaimsForReview,
    preservedSectionIds: unique(input.unchangedSectionIds ?? []),
    blockers,
  };
}

/** I21 合成路径：补入新材料只使旧结果进入复核，不自动重跑或写正式文件。 */
export function replayFullReviewPath(input: FullReviewPathInput): FullReviewPathResult {
  const selected = input.selectedFindingId.trim();
  const citation = input.addedMaterialCitationKey.trim();
  const oldResultNeedsReview = input.authorConfirmedNewMaterial && input.oldResultRevision.trim() !== input.currentRevision.trim();
  return {
    questionId: input.questionId.trim(),
    firstRoundCalls: Math.max(0, Math.floor(input.firstRoundCalls)),
    formalWrites: 0,
    rerunCalls: 0,
    selectedFindingId: selected,
    oldResultNeedsReview,
    affectedCitationKeys: oldResultNeedsReview && citation ? [citation] : [],
    traceable: Boolean(input.questionId.trim() && selected && input.firstRoundCalls === 2 && input.formalWrites === 0),
  };
}
