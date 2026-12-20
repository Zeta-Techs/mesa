/** 结构化精读与字段抽查的纯逻辑。 */

export type FieldState = "value" | "zero" | "unreported" | "missing-source" | "unreadable" | "pending";
export type EvidenceKind = "primary-fulltext" | "primary-abstract" | "missing-source" | "review" | "withdrawn" | "unknown";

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

export const READING_FIELDS = ["研究问题", "方法与条件", "核心发现", "局限", "与主题的关系"] as const;
export type ReadingFieldName = typeof READING_FIELDS[number];

export const READING_SOURCE_LABEL: Record<EvidenceKind, string> = {
  "primary-fulltext": "一手全文", "primary-abstract": "仅摘要", "missing-source": "缺原件",
  review: "综述卡", withdrawn: "已撤回材料", unknown: "材料类型待核实",
};

export function readingEvidenceKind(fulltext: boolean, hasPdf: boolean, kind: string | null): EvidenceKind {
  switch (kind?.trim().toLowerCase()) {
    case "review": return "review";
    case "retracted":
    case "withdrawn": return "withdrawn";
    case "other": return fulltext && !hasPdf ? "missing-source" : "unknown";
    default: return fulltext ? (hasPdf ? "primary-fulltext" : "missing-source") : "primary-abstract";
  }
}

function comparableSource(field: ReadingField): boolean {
  return field.source === "primary-fulltext" && field.state !== "missing-source" && field.state !== "unreadable";
}

function numeric(value: ReadingField): number | null {
  return typeof value.value === "number" && Number.isFinite(value.value) ? value.value : null;
}

function previewFieldCorrection(
  fields: readonly ReadingField[],
  correction: Pick<ReadingField, "field" | "candidateId" | "value" | "unit" | "state" | "location">,
): FieldCorrectionPreview {
  const sameField = fields.filter((field) => field.field === correction.field);
  const comparable = sameField.filter((field) => comparableSource(field)
    && (field.candidateId === correction.candidateId || field.state === "value" || field.state === "zero"));
  const blocked = sameField.filter((field) => !comparableSource(field));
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
  return fields.filter((field) => field.field === fieldName && comparableSource(field) && field.verified && (field.state === "value" || field.state === "zero"));
}

function unitRatio(value: ReadingField, targetUnit: string, factor: number): ReadingField | null {
  const n = numeric(value);
  if (!comparableSource(value) || n == null || !value.unit || value.unit === targetUnit
    || !Number.isFinite(factor) || factor <= 0 || !Number.isFinite(n * factor)) return null;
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
  const comparable = comparableFieldValues(fields, fieldName);
  const pending = fields.filter((field) => field.field === fieldName && (!field.verified || field.state === "pending")).length;
  return `${comparable.length} 条一手全文可比较，${pending} 条待核实`;
}

const FIELD_ALIASES: Record<ReadingFieldName, RegExp> = {
  研究问题: /^(?:研究问题|课题问题|research question)$/i,
  方法与条件: /^(?:方法(?:与条件)?|样本|对照|时长|单位|基准|材料|测量条件|methods?)$/i,
  核心发现: /^(?:核心发现|关键发现|主要(?:结果|结论)|原始(?:观测)?值|定量指标|findings?|results?)$/i,
  局限: /^(?:局限(?:性)?|limitations?)$/i,
  与主题的关系: /^(?:与(?:本课题|课题|主题|综述)(?:的)?关系|主题关联|relevance)$/i,
};

function fieldName(raw: string): ReadingFieldName | undefined {
  const key = raw.replace(/[*_\x60]/g, "").replace(/^\d+[.、]\s*/, "").trim();
  return READING_FIELDS.find((name) => FIELD_ALIASES[name].test(key));
}

function explicitState(value: string): FieldState {
  if (!value || /^(?:[—–-]+|待核(?:实|查|对)?|尚未核实|待查|pending)[。.]?$/i.test(value)) return "pending";
  if (/^(?:原文)?(?:未报告|未提供|not reported)[。.]?$/i.test(value)) return "unreported";
  if (/^(?:缺原件|无原文|未获取原文)[。.]?$/.test(value)) return "missing-source";
  if (/^(?:原文未核清|无法(?:识别|辨认)|看不清|unreadable)[。.]?$/i.test(value)) return "unreadable";
  return "value";
}

const NUMERIC_VALUE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%µμ°⁰¹²³⁻][\w%µμ°⁰¹²³⁻\/·^ −-]*)?$/i;
const LOCATION = /(?:p{1,2}\.\s*\d+(?:[-–]\d+)?|第\s*\d+\s*页|(?:图|表|fig\.?|table)\s*[A-Z]?\s*\d+(?:[.\-]\d+)?)/gi;

function readingValues(markdown: string) {
  const values = new Map<ReadingFieldName, string[]>();
  let current: ReadingFieldName | undefined;
  let tableHeader: Array<ReadingFieldName | undefined> | null = null;
  let fenced = false;
  const append = (name: ReadingFieldName, text: string) => {
    if (!text.trim()) return;
    const lines = values.get(name) ?? [];
    lines.push(text.trim());
    values.set(name, lines);
  };
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:~~~|\x60{3})/.test(line)) { fenced = !fenced; continue; }
    if (fenced || line.startsWith(">")) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      current = fieldName(heading[1]);
      tableHeader = null;
      continue;
    }
    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
      if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
      const name = fieldName(cells[0]);
      if (name && cells.length === 2 && !fieldName(cells[1])) append(name, cells[1]);
      else if (cells.some(fieldName)) tableHeader = cells.map(fieldName);
      else if (tableHeader) tableHeader.forEach((column, index) => { if (column) append(column, cells[index] ?? ""); });
      else if (current) append(current, line);
      continue;
    }
    tableHeader = null;
    const pair = /^(?:[-*+]\s+)?([^：:]+)[：:]\s*(.+)$/.exec(line);
    const name = pair ? fieldName(pair[1]) : undefined;
    if (name && pair) append(name, pair[2]);
    else if (current) append(current, line);
  }
  return values;
}

export function extractStructuredReadingFields(
  markdown: string,
  evidence: Pick<ReadingField, "candidateId" | "source" | "sourceVersion"> & {
    indexedVersion?: string | null;
    sourceVersionChanged?: boolean;
  },
): ReadingField[] {
  const values = readingValues(markdown);
  const declaredVersion = /^>?\s*(?:原文版本|来源版本)\s*[:：]\s*(.+)$/m.exec(markdown)?.[1].trim();
  const isSha256 = (v?: string | null) => Boolean(v && /^[0-9a-f]{64}$/i.test(v.trim()));
  const priorHash = isSha256(evidence.indexedVersion)
    ? evidence.indexedVersion!.trim()
    : isSha256(declaredVersion)
      ? declaredVersion!.trim()
      : null;
  const drifted = Boolean(
    evidence.sourceVersionChanged
      || (priorHash && isSha256(evidence.sourceVersion) && priorHash.toLowerCase() !== evidence.sourceVersion!.trim().toLowerCase()),
  );
  return READING_FIELDS.map((field) => {
    const raw = (values.get(field) ?? []).join("\n");
    const value = raw.replace(/^[-*]\s+/, "").replace(/^\*\*(.+)\*\*$/, "$1").trim();
    const locations = [...new Set(raw.match(LOCATION) ?? [])];
    const measure = NUMERIC_VALUE.exec(value.replace(LOCATION, "").replace(/[（()）·,，;；\s]+$/, "").trim());
    const numericValue = measure ? Number(measure[1]) : Number.NaN;
    const state = evidence.source === "missing-source" ? "missing-source" : explicitState(value);
    const canPreserveValue = state === "value" || (state === "missing-source" && Boolean(raw));
    return {
      candidateId: evidence.candidateId,
      source: evidence.source,
      field,
      value: canPreserveValue ? (Number.isFinite(numericValue) ? numericValue : raw) : null,
      unit: measure?.[2]?.trim() ?? null,
      state: state === "value" && numericValue === 0 ? "zero" : state,
      location: locations.length ? locations.join(" · ") : null,
      sourceVersion: drifted ? priorHash ?? declaredVersion ?? evidence.sourceVersion ?? null : evidence.sourceVersion ?? declaredVersion ?? null,
      verified: false,
    };
  });
}
