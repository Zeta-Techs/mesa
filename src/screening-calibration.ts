/** 试筛校准的纯逻辑。只生成预览，不直接改写纳入清单。 */

export type ScreeningDecision = "included" | "excluded" | "pending";
export type FullTextState = "fulltext" | "abstract" | "paywalled" | "missing" | "unknown";

export interface CalibrationRecord {
  id: string;
  title: string;
  doi?: string | null;
  relevance: "high" | "borderline" | "low" | "unknown";
  decision: ScreeningDecision;
  fullText: FullTextState;
  reason: string;
  manualDecision?: boolean;
}

export interface ScreeningCalibrationPreview {
  records: CalibrationRecord[];
  duplicateGroups: string[][];
  affectedIds: string[];
  includedCount: number;
  pendingCount: number;
  excludedCount: number;
  missingFullTextIds: string[];
  notes: string[];
}

function fold(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function duplicateKey(record: CalibrationRecord): string {
  const doi = record.doi?.trim().toLowerCase().replace(/^https?:\/\/doi\.org\//, "");
  return doi || fold(record.title);
}

export function calibrateScreening(
  records: readonly CalibrationRecord[],
  options: { targetCount?: number; changedRule?: string } = {},
): ScreeningCalibrationPreview {
  const duplicateMap = new Map<string, string[]>();
  for (const record of records) {
    const key = duplicateKey(record);
    if (!key) continue;
    duplicateMap.set(key, [...(duplicateMap.get(key) ?? []), record.id]);
  }
  const duplicateGroups = [...duplicateMap.values()].filter((ids) => ids.length > 1);
  const notes: string[] = [];
  if (duplicateGroups.length) notes.push("重复题录只列为合并候选，保留人工决定和每条来源理由");
  if (records.some((r) => r.fullText === "paywalled")) notes.push("付费墙只表示全文缺口，不改变相关性或纳排决定");
  if (records.some((r) => r.fullText === "abstract" || r.fullText === "missing")) notes.push("无摘要或无全文的记录保留待定，不能自动排除");
  const affectedIds = options.changedRule
    ? records
        .filter((r) => (r.relevance === "borderline" || r.relevance === "unknown") && canApplyScreeningCorrection(r, "pending"))
        .map((r) => r.id)
    : [];
  const includedCount = records.filter((r) => r.decision === "included").length;
  const pendingCount = records.filter((r) => r.decision === "pending").length;
  const excludedCount = records.filter((r) => r.decision === "excluded").length;
  if (options.targetCount != null && includedCount < options.targetCount) {
    notes.push(`当前纳入 ${includedCount} 条，低于预期 ${options.targetCount} 条，不自动凑数补入`);
  }
  return {
    records: records.map((record) => ({ ...record })),
    duplicateGroups,
    affectedIds,
    includedCount,
    pendingCount,
    excludedCount,
    missingFullTextIds: records.filter((r) => ["paywalled", "missing", "unknown"].includes(r.fullText)).map((r) => r.id),
    notes,
  };
}

function canApplyScreeningCorrection(record: CalibrationRecord, next: ScreeningDecision): boolean {
  return !(record.manualDecision && record.decision === "excluded" && next !== "excluded");
}
