/** 结构化精读与字段抽查的纯逻辑。 */

export type FieldState = "value" | "zero" | "unreported" | "missing-source" | "unreadable" | "pending";
export type EvidenceKind = "primary-fulltext" | "primary-abstract" | "review" | "withdrawn" | "unknown";

export interface ReadingField {
  candidateId: string;
  field: string;
  value: string | number | null;
  unit?: string | null;
  state: FieldState;
  source: EvidenceKind;
  sourceVersion?: string | null;
  location?: string | null;
  verified: boolean;
}

export interface FieldCorrectionPreview {
  field: string;
  candidateIds: string[];
  before: ReadingField[];
  after: ReadingField[];
  blockedIds: string[];
  notes: string[];
}

const COMPARABLE = new Set<EvidenceKind>(["primary-fulltext"]);

function numeric(value: ReadingField): number | null {
  return typeof value.value === "number" && Number.isFinite(value.value) ? value.value : null;
}

function previewFieldCorrection(
  fields: readonly ReadingField[],
  correction: Pick<ReadingField, "field" | "candidateId" | "value" | "unit" | "state" | "location">,
): FieldCorrectionPreview {
  const sameField = fields.filter((field) => field.field === correction.field);
  const comparable = sameField.filter((field) => COMPARABLE.has(field.source));
  const blocked = sameField.filter((field) => !COMPARABLE.has(field.source) || field.state === "missing-source" || field.state === "unreadable");
  const target = comparable.find((field) => field.candidateId === correction.candidateId);
  const after = target
    ? [{ ...target, value: correction.value, unit: correction.unit, state: correction.state, location: correction.location, verified: false }]
    : [];
  const notes: string[] = [];
  if (blocked.length) notes.push("摘要、综述卡、撤回材料或缺原件不会进入可比较的一手证据");
  if (correction.state === "zero") notes.push("零值按真实观测保留，不当作未报告");
  if (correction.state === "unreported") notes.push("未报告保持缺失状态，不补填推断值");
  return { field: correction.field, candidateIds: comparable.map((field) => field.candidateId), before: target ? [{ ...target }] : [], after, blockedIds: blocked.map((field) => field.candidateId), notes };
}

export function fieldDisplayState(field: Pick<ReadingField, "value" | "state">): string {
  if (field.state === "zero") return "0（已报告）";
  if (field.state === "unreported") return "未报告";
  if (field.state === "missing-source") return "缺原件";
  if (field.state === "unreadable") return "无法识别";
  if (field.state === "pending" || !field.state) return "待核实";
  return field.value == null ? "待核实" : String(field.value);
}

function comparableFieldValues(fields: readonly ReadingField[], fieldName: string): ReadingField[] {
  return fields.filter((field) => field.field === fieldName && COMPARABLE.has(field.source) && field.verified);
}

function unitRatio(value: ReadingField, targetUnit: string, factor: number): ReadingField {
  const n = numeric(value);
  if (n == null || !value.unit || value.unit === targetUnit) return { ...value };
  return { ...value, value: n * factor, unit: targetUnit, verified: false, state: "pending" };
}

export function buildStructuredFieldReview(
  fields: readonly ReadingField[],
  correction: Pick<ReadingField, "field" | "candidateId" | "value" | "unit" | "state" | "location">,
  conversion?: { targetUnit: string; factor: number },
): { preview: FieldCorrectionPreview; comparable: ReadingField[]; converted: ReadingField | null } {
  const comparable = comparableFieldValues(fields, correction.field);
  const target = fields.find((field) => field.candidateId === correction.candidateId && field.field === correction.field);
  return {
    preview: previewFieldCorrection(fields, correction),
    comparable,
    converted: target && conversion ? unitRatio(target, conversion.targetUnit, conversion.factor) : null,
  };
}

export function readingFieldHint(fields: readonly ReadingField[], fieldName: string): string {
  const comparable = fields.filter((field) => field.field === fieldName && COMPARABLE.has(field.source) && field.verified);
  const pending = fields.filter((field) => field.field === fieldName && !field.verified).length;
  const sample = fields.find((field) => field.field === fieldName);
  const preview = sample ? buildStructuredFieldReview(fields, { ...sample, value: sample.value, state: sample.state, location: sample.location }) : null;
  return `${comparable.length} 条一手全文可比较，${pending} 条待核实${preview ? "，修正只影响当前字段" : ""}`;
}
