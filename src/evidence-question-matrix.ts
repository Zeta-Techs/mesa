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

export interface OutlineEvidence extends QuestionEvidence {
  key: string;
  title: string;
  version: string;
  review: boolean;
}

export interface OutlineClaim {
  label: string;
  question: string;
  section: string;
  text: string;
  line: number;
  evidence: OutlineEvidence[];
}

function records(text: string | null | undefined): Record<string, unknown>[] {
  try {
    const value = JSON.parse(text ?? "null");
    const rows = Array.isArray(value) ? value : ["records", "items", "notes", "papers", "entries"].map((key) => value?.[key]).find(Array.isArray);
    return rows?.filter((row: unknown) => row && typeof row === "object" && !Array.isArray(row)) ?? [];
  } catch { return []; }
}

function field(row: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const value = row?.[key];
    if ((typeof value === "string" && value.trim()) || typeof value === "number") return String(value).trim();
  }
  return "";
}

function identity(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** 论断编号和行号仅用于定位。 */
export function outlineClaimIdentity(claim: OutlineClaim) {
  return JSON.stringify([identity(claim.text), claim.evidence.map((row) => JSON.stringify([
    row.key, row.version, row.strength, row.relation, row.sourceLocation ?? "", row.datasetId ?? "", row.review,
    Object.entries(row.conditions).sort(([a], [b]) => a.localeCompare(b)),
  ])).sort()]);
}

export function alignOutlineClaimsAcrossRevisions(previous: readonly OutlineClaim[], current: readonly OutlineClaim[]) {
  const old = new Map<string, OutlineClaim[]>();
  for (const claim of previous) {
    const key = outlineClaimIdentity(claim);
    old.set(key, [...(old.get(key) ?? []), claim]);
  }
  return current.map((claim) => {
    const matches = old.get(outlineClaimIdentity(claim));
    return { claim, previous: matches?.length === 1 ? matches[0] : null };
  });
}

export function extractQuestionMatrixFromOutline(
  outline: string, indexes: readonly (string | null | undefined)[], included: string | null | undefined,
  citedKeys: (text: string) => string[],
): OutlineClaim[] {
  const indexed = new Map<string, Record<string, unknown>>();
  for (const note of indexes.flatMap(records)) {
    const key = field(note, "bibKey", "key").toLowerCase();
    if (key && !indexed.has(key)) indexed.set(key, note);
  }
  const refs = new Map(records(included).flatMap((row) => [field(row, "id"), field(row, "bibKey", "key")]
    .filter(Boolean).map((key) => [key.toLowerCase(), row] as const)));
  const definitions = new Map<string, { text: string; question: string; section: string; line: number }>();
  let section = "大纲";
  let question = "";
  let fence = false;
  const claims = new Map<string, OutlineClaim>();
  const lines = outline.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:~{3,}|\x60{3,})/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const heading = line.match(/^#{1,6}\s+(.+)/)?.[1];
    if (heading) { section = heading.trim(); question = ""; }
    const asked = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(?:核心|研究)?问题(?:\*\*)?\s*[:：]\s*(.+)/)?.[1];
    if (asked) question = asked.trim();
    const definition = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(?:论断\s*)?(C\d+)(?:\*\*)?\s*[:：.、]\s*(.+)/i);
    if (definition) definitions.set(definition[1].toUpperCase(), { text: definition[2], question, section, line: index + 1 });
  }
  const add = (label: string, definition: { text: string; section: string; question: string; line: number }, keys: string[], relation = "", conditions = "", location = "", dataset = "") => {
    const text = definition.text.replace(/\[[^\]]*@[^\]]*\]/g, "").trim();
    const question = definition.question || definition.section;
    if (!text || !keys.length) return;
    const id = JSON.stringify([label, identity(text), question]);
    const claim = claims.get(id) ?? { ...definition, label, text, question, evidence: [] };
    for (const key of [...new Set(keys)]) {
      if (claim.evidence.some((row) => row.key === key)) continue;
      const note = indexed.get(key.toLowerCase());
      const sourceId = field(note, "id") || key;
      const ref = refs.get(sourceId.toLowerCase()) ?? refs.get(key.toLowerCase());
      const decision = field(ref, "manualDecision", "decision").toLowerCase();
      if (/exclud|排除/.test(decision)
        || /retract|withdraw|撤回|撤稿/i.test(field(ref, "publicationStatus", "status") + " " + field(note, "publicationStatus", "status"))
        || ref?.retracted === true || ref?.withdrawn === true || ref?.isRetracted === true
        || note?.retracted === true || note?.withdrawn === true || note?.isRetracted === true) continue;
      const review = /review|综述|meta.analysis/i.test(field(note, "evidenceKind", "kind", "noteType", "articleType") + " " + field(ref, "kind", "publicationType")) || note?.isReview === true || ref?.isReview === true;
      const hasText = /^full-?text$/i.test(field(note, "fulltextStatus")) && /^(reviewed|done|read|complete[d]?|已读|已完成)$/i.test(field(note, "reviewStatus"));
      const strength = hasText ? "fulltext" : /abstract|摘要/i.test(field(note, "fulltextStatus")) ? "abstract" : "unverified";
      const rawConditions = note?.conditions;
      const noted = rawConditions && typeof rawConditions === "object" && !Array.isArray(rawConditions)
        ? Object.fromEntries(Object.entries(rawConditions).filter(([, value]) => typeof value === "number" || typeof value === "string" || value === null)) : {};
      const evidenceRelation: EvidenceRelation = !hasText || review || /insufficient|不足|缺全文/i.test(relation) ? "insufficient"
        : /not.comparable|不可比|仅并列/i.test(relation) ? "not-comparable"
        : /counterexample|反例|反驳|反对|相反/i.test(relation) ? "counterexample"
        : /support|支持/i.test(relation) ? "supports" : "insufficient";
      claim.evidence.push({
        key, title: field(ref, "title") || field(note, "title") || key, evidenceId: key, questionId: question, sourceId,
        datasetId: field(note, "datasetId", "supplementOf", "sourceId") || field(ref, "datasetId", "supplementOf", "sourceId") || dataset,
        relation: evidenceRelation, review, strength, version: field(note, "sourceVersion", "sourceSha256", "pdfSha256", "version", "revision"),
        conditions: Object.keys(noted).length ? noted : conditions ? { "研究条件": conditions } : {},
        sourceLocation: field(note, "sourceLocation", "location", "pages") || location,
        followupPath: !hasText ? "papers/to-fetch.md" : null,
      });
    }
    if (claim.evidence.length) claims.set(id, claim);
  };
  let header: string[] = [];
  section = "大纲";
  fence = false;
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:~{3,}|\x60{3,})/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const heading = line.match(/^#{1,6}\s+(.+)/)?.[1];
    if (heading) { section = heading.trim(); header = []; }
    if (!line.trim().startsWith("|")) { header = []; continue; }
    const cells = line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    if (!header.length) { header = cells; continue; }
    if (!/证据综合|证据矩阵|evidence/i.test(section) && !header.some((cell) => /原文位置|分歧|支持强度|证据关系/.test(cell))) continue;
    const pick = (pattern: RegExp) => cells[header.findIndex((name) => pattern.test(name))] ?? "";
    const label = pick(/论断(?:编号|ID)?$|主张编号|claim id/i).match(/\bC\d+\b/i)?.[0].toUpperCase() ?? "";
    const definition = definitions.get(label);
    const text = pick(/^(?:拟写)?主张$|论断(?:文本|内容)|statement/i) || definition?.text;
    if (!text) continue;
    add(label, { text, section: pick(/章节|^节$/) || definition?.section || section,
      question: pick(/研究问题|核心问题|^问题$|question/i) || definition?.question || "", line: definition && text === definition.text ? definition.line : index + 1 },
    citedKeys(cells.join(" ")), pick(/关系|分歧|支持强度|relation/i), pick(/条件|研究对象|实验设计|^设计$/), pick(/原文位置|页码|定位/), pick(/数据集|dataset/i));
  }
  const covered = new Set([...claims.values()].map((claim) => claim.label));
  for (const [label, definition] of definitions) if (!covered.has(label)) add(label, definition, citedKeys(definition.text));
  return [...claims.values()];
}
