/**
 * 科研补料版本差异与下游影响清单纯逻辑、共读比对核心与跟进选择持久化
 * （T17a / R4，对应 docs/design-research-main-chat.md §04 S12、§08、§11 A37/A38；通用命名供 R27 成果过期复用）：
 * - 记录比对严格遵循 §08 判定顺序：稳定记录标识（`id`）→ 归一 DOI → 引用键（`bibKey`）；
 *   标题与 PDF 文件名仅作「疑似同一篇」线索归入 `ambiguous`（需你确认），绝不自动合并；
 * - 与后端 `src-tauri/src/research_impact.rs` 共读 `tests/fixtures/research-impact-f2.json` 交叉校验，
 *   并供 `src/step-loop.ts`（`notesFollowupIds` / `notesDroppedIds` / `catchUpProbes`）与 `src/research-checklist.ts` 共用同一口径；
 * - 只读原则：所有查询与用户在主对话卡片上的跟进范围勾选均不修改项目目录下的任何笔记、大纲、稿件或台账文件。
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys.ts";
import { pathKey } from "./path-utils.ts";

export interface ResearchRecordBriefDto {
  recordKey: string;
  id: string;
  doi: string;
  bibKey: string;
  title: string;
  pdf: string;
  hasFulltext: boolean;
  sourceLine?: number;
}

export interface CompletedRecordDiffDto {
  base: ResearchRecordBriefDto;
  target: ResearchRecordBriefDto;
  matchedBy: "id" | "doi" | "bibKey" | string;
}

export interface AmbiguousRecordDiffDto {
  kind:
    | "id_doi_conflict"
    | "id_bibkey_conflict"
    | "doi_bibkey_conflict"
    | "bibkey_doi_conflict"
    | "multi_match"
    | "cross_identifier_conflict"
    | "title_clue_only"
    | "pdf_clue_only"
    | string;
  reason: string;
  base?: ResearchRecordBriefDto | null;
  target?: ResearchRecordBriefDto | null;
}

export type ResearchVersionDiffMode =
  | "no_formal_baseline"
  | "candidate_vs_formal"
  | "initial_formal"
  | "formal_vs_previous";

export type VersionFreshnessStatus =
  | "no_baseline"
  | "candidate_pending"
  | "initial"
  | "compared"
  | "unknown";

export interface ResearchVersionDiffDto {
  mode: ResearchVersionDiffMode | string;
  freshness: VersionFreshnessStatus | string;
  freshnessLabel: string;
  freshnessReason?: string | null;
  stepName?: string | null;
  workspaceName?: string | null;
  candidateWorktreePath?: string | null;
  formalCount: number;
  previousFormalCount?: number | null;
  candidateCount?: number | null;
  currentVersionId?: string | null;
  previousVersionId?: string | null;
  added: ResearchRecordBriefDto[];
  completed: CompletedRecordDiffDto[];
  removed: ResearchRecordBriefDto[];
  unchangedCount: number;
  ambiguous: AmbiguousRecordDiffDto[];
  hasChanges: boolean;
  headline: string;
}

export interface ImpactLocationDto {
  file: string;
  line?: number | null;
  exists: boolean;
  snippet?: string | null;
}

export interface ImpactItemDto {
  id: string;
  category: "notes" | "outline" | "manuscript" | "figures" | string;
  changeKind: string;
  recordKey?: string | null;
  bibKey?: string | null;
  title: string;
  basis: string;
  advisoryOnly: boolean;
  locations: ImpactLocationDto[];
}

export interface ImpactGroupDto {
  key: "notes" | "outline" | "manuscript" | "figures" | string;
  label: string;
  summary: string;
  items: ImpactItemDto[];
}

export type ImpactFollowupOptionId =
  | "read_added"
  | "reread_completed"
  | "check_outline"
  | "check_draft_citations"
  | "revise_affected_passages";

export interface ImpactFollowupOptionDto {
  id: ImpactFollowupOptionId | string;
  label: string;
  description: string;
  defaultChecked: boolean;
  targetStepName?: string | null;
}

export interface ResearchImpactReportDto {
  diff: ResearchVersionDiffDto;
  hasDownstreamArtifacts: boolean;
  reuseUnchangedNote?: string | null;
  groups: ImpactGroupDto[];
  followupOptions: ImpactFollowupOptionDto[];
  stateDeltaSummary: string;
}

export interface OutlineRemovedCitation {
  key: string;
  file: string;
  line: number | null;
}

/**
 * 大纲里还引用着的、已移出清单的文献。初稿保存前（writing-draft-gate.ts）按大纲核对拟引用，
 * 这些键核不到一手材料会拦下，所以只改初稿之前要先提醒改大纲。
 */
export function outlineRemovedCitations(report: ResearchImpactReportDto): OutlineRemovedCitation[] {
  return report.groups
    .filter((g) => g.key === "outline")
    .flatMap((g) => g.items)
    .filter((i) => i.changeKind === "removed_citation" && i.locations.length > 0)
    .map((i) => ({
      key: i.bibKey ? `@${i.bibKey}` : (i.recordKey ?? i.title),
      file: i.locations[0]!.file,
      line: i.locations[0]!.line ?? null,
    }));
}

export interface NormalizedIncludedRecord {
  id: string;
  doi: string;
  bibKey: string;
  title: string;
  titleNorm: string;
  pdf: string;
  pdfBase: string;
  hasFulltext: boolean;
  decision: string;
  sourceLine?: number;
  raw: Record<string, unknown>;
}

export interface RecordComparisonResult {
  baseCount: number;
  targetCount: number;
  added: ResearchRecordBriefDto[];
  completed: CompletedRecordDiffDto[];
  removed: ResearchRecordBriefDto[];
  unchangedCount: number;
  ambiguous: AmbiguousRecordDiffDto[];
}

/** 提取并归一裸 DOI（小写，剥除 URL 前缀、查询串与末尾标点），与 Rust `normalize_bare_doi` 完全同口径 */
export function normalizeBareDoi(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const m = /10\.\d{4,9}\/[^\s"<>{}]+/.exec(lower);
  if (!m) return "";
  let slice = m[0];
  const q = slice.search(/[?#]/);
  if (q >= 0) slice = slice.slice(0, q);
  slice = slice.replace(/[.,;)\]]+$/g, "");
  const slash = slice.indexOf("/");
  return slash >= 0 && slice.length > slash + 1 ? slice : "";
}

export function normalizeBibKey(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim();
}

export function normalizeTitleClue(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
}

function pdfBasenameLower(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").trim().toLowerCase();
}

export function extractRecordsArray(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["records", "items", "papers", "entries", "included", "notes"]) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
    if (Object.keys(obj).length === 0) return [];
  }
  return null;
}

function pickStrField(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** 定位记录在 json 原文里的行号。整份只拆一次行、id 建表：上百篇的清单逐条重拆会随篇数平方变慢（2026-12-25 百篇压测）。 */
function recordLineLocator(rawText: string | undefined) {
  if (!rawText) return () => undefined;
  const lines = rawText.split(/\r?\n/);
  const idLines = new Map<string, number>();
  lines.forEach((ln, i) => {
    if (!ln.includes('"id"')) return;
    for (const m of ln.matchAll(/"([^"]*)"/g)) if (!idLines.has(m[1]!)) idLines.set(m[1]!, i + 1);
  });
  let lower: string[] | null = null;
  const first = (list: readonly string[], text: string) => {
    const at = list.findIndex((ln) => ln.includes(text));
    return at < 0 ? undefined : at + 1;
  };
  return (id: string, doi: string, bibKey: string, title: string): number | undefined =>
    (id ? idLines.get(id) : undefined) ??
    (doi ? first((lower ??= lines.map((ln) => ln.toLowerCase())), doi) : undefined) ??
    (bibKey ? first(lines, bibKey) : undefined) ??
    (title ? first(lines, title) : undefined);
}

export function parseNormalizedIncludedRecords(
  input: string | unknown,
  opts?: {
    onlyIncluded?: boolean;
    foundFulltextIds?: ReadonlySet<string>;
  },
): NormalizedIncludedRecord[] | null {
  const onlyIncluded = opts?.onlyIncluded ?? true;
  let parsed: unknown = input;
  let rawText: string | undefined;
  if (typeof input === "string") {
    rawText = input;
    try {
      parsed = JSON.parse(input);
    } catch {
      return null;
    }
  }
  const arr = extractRecordsArray(parsed);
  if (!arr) return null;

  const locate = recordLineLocator(rawText);
  const out: NormalizedIncludedRecord[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const decision = pickStrField(obj, ["decision"]).toLowerCase();
    if (onlyIncluded && decision !== "included" && decision !== "include") {
      continue;
    }
    const id = pickStrField(obj, ["id"]);
    let doi = normalizeBareDoi(pickStrField(obj, ["doi"]));
    if (!doi) doi = normalizeBareDoi(pickStrField(obj, ["url"]));
    if (!doi) doi = normalizeBareDoi(id);
    const bibKey = normalizeBibKey(
      pickStrField(obj, ["bibKey", "bib_key", "citationKey", "citeKey"]),
    );
    const title = pickStrField(obj, ["title"]);
    const titleNorm = normalizeTitleClue(title);
    const pdf = pickStrField(obj, ["pdf"]);
    const pdfBase = pdfBasenameLower(pdf);
    const ftStatus = pickStrField(obj, ["fulltextStatus", "fulltext_status"]).toLowerCase();
    const explicitFt = obj.hasFulltext === true;
    const diskFound = Boolean(id && opts?.foundFulltextIds?.has(id));
    const hasFulltext = Boolean(pdf) || ftStatus === "fulltext" || explicitFt || diskFound;
    const sourceLine =
      typeof obj.sourceLine === "number"
        ? obj.sourceLine
        : locate(id, doi, bibKey, title);
    out.push({
      id,
      doi,
      bibKey,
      title,
      titleNorm,
      pdf,
      pdfBase,
      hasFulltext,
      decision,
      sourceLine,
      raw: obj,
    });
  }
  return out;
}

function toBriefDto(r: NormalizedIncludedRecord): ResearchRecordBriefDto {
  const recordKey = r.id || r.bibKey || r.doi || r.title;
  return {
    recordKey,
    id: r.id,
    doi: r.doi,
    bibKey: r.bibKey,
    title: r.title,
    pdf: r.pdf,
    hasFulltext: r.hasFulltext,
    ...(r.sourceLine !== undefined ? { sourceLine: r.sourceLine } : {}),
  };
}

/**
 * 按 §08 判定顺序比对两版纳入记录（与后端 `research_impact::compare_included_records` 1:1 镜像）：
 * 1. 稳定记录标识 `id`
 * 2. 归一 `doi`
 * 3. 引用键 `bibKey`
 * 4. 标题或 PDF 文件名仅作「疑似同一篇」线索列入 `ambiguous`（需你确认），绝不自动合并
 */
export function compareIncludedRecords(
  base: readonly NormalizedIncludedRecord[],
  target: readonly NormalizedIncludedRecord[],
): RecordComparisonResult {
  const baseById = new Map<string, number[]>();
  const baseByDoi = new Map<string, number[]>();
  const baseByBib = new Map<string, number[]>();
  base.forEach((r, idx) => {
    if (r.id) baseById.set(r.id, [...(baseById.get(r.id) ?? []), idx]);
    if (r.doi) baseByDoi.set(r.doi, [...(baseByDoi.get(r.doi) ?? []), idx]);
    if (r.bibKey) baseByBib.set(r.bibKey, [...(baseByBib.get(r.bibKey) ?? []), idx]);
  });

  const targetById = new Map<string, number[]>();
  const targetByDoi = new Map<string, number[]>();
  const targetByBib = new Map<string, number[]>();
  target.forEach((r, idx) => {
    if (r.id) targetById.set(r.id, [...(targetById.get(r.id) ?? []), idx]);
    if (r.doi) targetByDoi.set(r.doi, [...(targetByDoi.get(r.doi) ?? []), idx]);
    if (r.bibKey) targetByBib.set(r.bibKey, [...(targetByBib.get(r.bibKey) ?? []), idx]);
  });

  const usedBase = new Array<boolean>(base.length).fill(false);
  const usedTarget = new Array<boolean>(target.length).fill(false);
  const completed: CompletedRecordDiffDto[] = [];
  let unchangedCount = 0;
  const ambiguous: AmbiguousRecordDiffDto[] = [];

  // Pass 1: id
  for (let ti = 0; ti < target.length; ti += 1) {
    if (usedTarget[ti]) continue;
    const t = target[ti]!;
    if (!t.id) continue;
    const bAll = baseById.get(t.id);
    if (!bAll || bAll.length === 0) continue;
    const tAll = targetById.get(t.id) ?? [];
    if (bAll.length !== 1 || tAll.length !== 1) {
      for (const bi of bAll) usedBase[bi] = true;
      for (const oti of tAll) usedTarget[oti] = true;
      ambiguous.push({
        kind: "multi_match",
        reason: `多条记录共享同一稳定标识「${t.id}」，需人工确认归属`,
        base: toBriefDto(base[bAll[0]!]!),
        target: toBriefDto(t),
      });
      continue;
    }
    const bi = bAll[0]!;
    if (usedBase[bi]) {
      usedTarget[ti] = true;
      ambiguous.push({
        kind: "multi_match",
        reason: `记录标识「${t.id}」存在重复映射，需人工确认`,
        base: toBriefDto(base[bi]!),
        target: toBriefDto(t),
      });
      continue;
    }
    const b = base[bi]!;
    const doiConflict = Boolean(b.doi && t.doi && b.doi !== t.doi);
    const bibConflict = Boolean(b.bibKey && t.bibKey && b.bibKey !== t.bibKey);
    const crossDoi = Boolean(t.doi && (baseByDoi.get(t.doi) ?? []).some((obi) => obi !== bi));
    const crossBib = Boolean(t.bibKey && (baseByBib.get(t.bibKey) ?? []).some((obi) => obi !== bi));

    usedBase[bi] = true;
    usedTarget[ti] = true;

    if (doiConflict) {
      ambiguous.push({
        kind: "id_doi_conflict",
        reason: `记录标识均为「${t.id}」，但 DOI 不一致（${b.doi} vs ${t.doi}），需人工确认`,
        base: toBriefDto(b),
        target: toBriefDto(t),
      });
    } else if (bibConflict) {
      ambiguous.push({
        kind: "id_bibkey_conflict",
        reason: `记录标识均为「${t.id}」，但引用键不一致（@${b.bibKey} vs @${t.bibKey}），需人工确认`,
        base: toBriefDto(b),
        target: toBriefDto(t),
      });
    } else if (crossDoi || crossBib) {
      ambiguous.push({
        kind: "cross_identifier_conflict",
        reason: `记录「${t.id}」的 DOI 或引用键与另一条既有记录交叉冲突，需人工确认`,
        base: toBriefDto(b),
        target: toBriefDto(t),
      });
    } else if (!b.hasFulltext && t.hasFulltext) {
      completed.push({ base: toBriefDto(b), target: toBriefDto(t), matchedBy: "id" });
    } else {
      unchangedCount += 1;
    }
  }

  // Pass 2: doi
  for (let ti = 0; ti < target.length; ti += 1) {
    if (usedTarget[ti]) continue;
    const t = target[ti]!;
    if (!t.doi) continue;
    const bAll = baseByDoi.get(t.doi);
    if (!bAll || bAll.length === 0) continue;
    const bUnused = bAll.filter((bi) => !usedBase[bi]);
    const tUnused = (targetByDoi.get(t.doi) ?? []).filter((oti) => !usedTarget[oti]);

    if (bAll.length !== 1 || bUnused.length !== 1 || tUnused.length !== 1) {
      for (const bi of bUnused) usedBase[bi] = true;
      for (const oti of tUnused) usedTarget[oti] = true;
      const refBi = bUnused[0] ?? bAll[0]!;
      ambiguous.push({
        kind: "multi_match",
        reason: `DOI「${t.doi}」对应多条记录或与已匹配记录重复，需人工确认`,
        base: toBriefDto(base[refBi]!),
        target: toBriefDto(t),
      });
      continue;
    }

    const bi = bUnused[0]!;
    const b = base[bi]!;
    const bibConflict = Boolean(b.bibKey && t.bibKey && b.bibKey !== t.bibKey);
    const crossBib = Boolean(t.bibKey && (baseByBib.get(t.bibKey) ?? []).some((obi) => obi !== bi));

    usedBase[bi] = true;
    usedTarget[ti] = true;

    if (bibConflict) {
      ambiguous.push({
        kind: "doi_bibkey_conflict",
        reason: `DOI 相同（${t.doi}），但引用键不同（@${b.bibKey} vs @${t.bibKey}），需人工确认`,
        base: toBriefDto(b),
        target: toBriefDto(t),
      });
    } else if (crossBib) {
      ambiguous.push({
        kind: "cross_identifier_conflict",
        reason: `DOI「${t.doi}」匹配记录与另一条既有记录的引用键 @${t.bibKey} 冲突，需人工确认`,
        base: toBriefDto(b),
        target: toBriefDto(t),
      });
    } else if (!b.hasFulltext && t.hasFulltext) {
      completed.push({ base: toBriefDto(b), target: toBriefDto(t), matchedBy: "doi" });
    } else {
      unchangedCount += 1;
    }
  }

  // Pass 3: bibKey
  for (let ti = 0; ti < target.length; ti += 1) {
    if (usedTarget[ti]) continue;
    const t = target[ti]!;
    if (!t.bibKey) continue;
    const bAll = baseByBib.get(t.bibKey);
    if (!bAll || bAll.length === 0) continue;
    const bUnused = bAll.filter((bi) => !usedBase[bi]);
    const tUnused = (targetByBib.get(t.bibKey) ?? []).filter((oti) => !usedTarget[oti]);

    if (bAll.length !== 1 || bUnused.length !== 1 || tUnused.length !== 1) {
      for (const bi of bUnused) usedBase[bi] = true;
      for (const oti of tUnused) usedTarget[oti] = true;
      const refBi = bUnused[0] ?? bAll[0]!;
      ambiguous.push({
        kind: "multi_match",
        reason: `引用键「@${t.bibKey}」对应多条记录或与已匹配记录重复，需人工确认`,
        base: toBriefDto(base[refBi]!),
        target: toBriefDto(t),
      });
      continue;
    }

    const bi = bUnused[0]!;
    const b = base[bi]!;
    const doiConflict = Boolean(b.doi && t.doi && b.doi !== t.doi);

    usedBase[bi] = true;
    usedTarget[ti] = true;

    if (doiConflict) {
      ambiguous.push({
        kind: "bibkey_doi_conflict",
        reason: `引用键相同（@${t.bibKey}），但 DOI 不同（${b.doi} vs ${t.doi}），需人工确认`,
        base: toBriefDto(b),
        target: toBriefDto(t),
      });
    } else if (!b.hasFulltext && t.hasFulltext) {
      completed.push({ base: toBriefDto(b), target: toBriefDto(t), matchedBy: "bibKey" });
    } else {
      unchangedCount += 1;
    }
  }

  // Pass 4: 标题或 PDF 文件名线索（禁止自动当成同一篇合并）
  for (let ti = 0; ti < target.length; ti += 1) {
    if (usedTarget[ti]) continue;
    const t = target[ti]!;
    let titleHit = -1;
    if ([...t.titleNorm].length >= 8) {
      titleHit = base.findIndex((b, bi) => !usedBase[bi] && b.titleNorm === t.titleNorm);
      if (titleHit < 0) {
        titleHit = base.findIndex((b) => b.titleNorm === t.titleNorm);
      }
    }
    if (titleHit >= 0) {
      usedTarget[ti] = true;
      if (!usedBase[titleHit]) usedBase[titleHit] = true;
      ambiguous.push({
        kind: "title_clue_only",
        reason: `标题与既有记录相同（《${t.title}》），但缺少一致的记录标识、DOI 或引用键，疑似同一篇，需人工确认`,
        base: toBriefDto(base[titleHit]!),
        target: toBriefDto(t),
      });
      continue;
    }

    let pdfHit = -1;
    if (t.pdfBase) {
      pdfHit = base.findIndex((b, bi) => !usedBase[bi] && b.pdfBase === t.pdfBase);
      if (pdfHit < 0) {
        pdfHit = base.findIndex((b) => b.pdfBase === t.pdfBase);
      }
    }
    if (pdfHit >= 0) {
      usedTarget[ti] = true;
      if (!usedBase[pdfHit]) usedBase[pdfHit] = true;
      ambiguous.push({
        kind: "pdf_clue_only",
        reason: `PDF 文件名与既有记录相同（${t.pdfBase}），但缺少一致的记录标识、DOI 或引用键，疑似同一篇，需人工确认`,
        base: toBriefDto(base[pdfHit]!),
        target: toBriefDto(t),
      });
    }
  }

  // Pass 5: 剩余归入新增 / 删除
  const added: ResearchRecordBriefDto[] = [];
  target.forEach((r, ti) => {
    if (!usedTarget[ti]) added.push(toBriefDto(r));
  });
  const removed: ResearchRecordBriefDto[] = [];
  base.forEach((r, bi) => {
    if (!usedBase[bi]) removed.push(toBriefDto(r));
  });

  return {
    baseCount: base.length,
    targetCount: target.length,
    added,
    completed,
    removed,
    unchangedCount,
    ambiguous,
  };
}

export function formatCandidateDiffHeadline(
  formalCount: number,
  candidateCount: number,
  cmp: Pick<RecordComparisonResult, "added" | "completed" | "removed" | "ambiguous">,
): string {
  const hasAny =
    cmp.added.length > 0 ||
    cmp.completed.length > 0 ||
    cmp.removed.length > 0 ||
    cmp.ambiguous.length > 0;
  if (!hasAny) {
    return `当前正式清单 ${formalCount} 篇（候选副本尚无清单差异）`;
  }
  if (
    cmp.added.length > 0 &&
    cmp.completed.length === 0 &&
    cmp.removed.length === 0 &&
    cmp.ambiguous.length === 0 &&
    candidateCount >= formalCount
  ) {
    return `候选比正式多 ${cmp.added.length} 篇，待审`;
  }
  const parts = [
    `新增 ${cmp.added.length}`,
    `补齐 ${cmp.completed.length}`,
    `删除 ${cmp.removed.length}`,
  ];
  if (cmp.ambiguous.length > 0) {
    parts.push(`需你确认 ${cmp.ambiguous.length}`);
  }
  return `候选待审（正式 ${formalCount} 篇，候选 ${candidateCount} 篇）：${parts.join("、")}`;
}

type RecordKey = "id" | "doi" | "bibKey";
const poolIndex = new WeakMap<readonly NormalizedIncludedRecord[], Record<RecordKey, Map<string, NormalizedIncludedRecord[]>>>();

/** 候选池按键建表，同一份池子只建一次；逐条 filter 会随篇数平方变慢 */
function poolHits(pool: readonly NormalizedIncludedRecord[], key: RecordKey, value: string): NormalizedIncludedRecord[] {
  let index = poolIndex.get(pool);
  if (!index) {
    index = { id: new Map(), doi: new Map(), bibKey: new Map() };
    for (const row of pool) {
      for (const k of ["id", "doi", "bibKey"] as const) {
        const v = row[k];
        if (!v) continue;
        const list = index[k].get(v);
        if (list) list.push(row);
        else index[k].set(v, [row]);
      }
    }
    poolIndex.set(pool, index);
  }
  return index[key].get(value) ?? [];
}

/** 按 `id → doi → bibKey` 在候选池中定位无歧义匹配的记录（供 `step-loop.ts` 统一增量判定复用） */
export function findMatchingRecordByPriority(
  needle: Pick<NormalizedIncludedRecord, "id" | "doi" | "bibKey">,
  pool: readonly NormalizedIncludedRecord[],
): NormalizedIncludedRecord | null {
  if (needle.id) {
    const hits = poolHits(pool, "id", needle.id);
    if (hits.length === 1) {
      const h = hits[0]!;
      const doiConflict = Boolean(needle.doi && h.doi && needle.doi !== h.doi);
      const bibConflict = Boolean(needle.bibKey && h.bibKey && needle.bibKey !== h.bibKey);
      if (!doiConflict && !bibConflict) return h;
    }
    if (hits.length > 0) return null;
  }
  if (needle.doi) {
    const hits = poolHits(pool, "doi", needle.doi);
    if (hits.length === 1) {
      const h = hits[0]!;
      const bibConflict = Boolean(needle.bibKey && h.bibKey && needle.bibKey !== h.bibKey);
      if (!bibConflict) return h;
    }
    if (hits.length > 0) return null;
  }
  if (needle.bibKey) {
    const hits = poolHits(pool, "bibKey", needle.bibKey);
    if (hits.length === 1) {
      const h = hits[0]!;
      const doiConflict = Boolean(needle.doi && h.doi && needle.doi !== h.doi);
      if (!doiConflict) return h;
    }
  }
  return null;
}

// ===== 跟进范围用户勾选持久化（仅记在前端 localStorage，为 T17b 预留读取契约，零项目文件写入） =====

export interface ImpactFollowupSelectionDraft {
  versionId: string;
  selectedOptionIds: string[];
  confirmed: boolean;
  dismissed?: boolean;
  updatedAt: string;
}

const SELECTION_STORAGE_PREFIX = "ccode.researchImpactSelection.v1:";

export function buildImpactSelectionStorageKey(
  projectRoot: string,
  versionId: string | null | undefined,
  isWindows = IS_WINDOWS,
): string {
  const pk = pathKey(projectRoot, isWindows) || projectRoot.trim();
  const ver = (versionId ?? "").trim() || "current";
  return `${SELECTION_STORAGE_PREFIX}${pk}::${ver}`;
}

export function readImpactFollowupSelection(
  projectRoot: string,
  versionId: string | null | undefined,
  isWindows = IS_WINDOWS,
): ImpactFollowupSelectionDraft | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(buildImpactSelectionStorageKey(projectRoot, versionId, isWindows));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ImpactFollowupSelectionDraft> | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.selectedOptionIds)) {
      return null;
    }
    return {
      versionId: typeof parsed.versionId === "string" ? parsed.versionId : (versionId ?? "current"),
      selectedOptionIds: parsed.selectedOptionIds.filter((x): x is string => typeof x === "string"),
      confirmed: Boolean(parsed.confirmed),
      dismissed: Boolean(parsed.dismissed),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

export function writeImpactFollowupSelection(
  projectRoot: string,
  versionId: string | null | undefined,
  draft: ImpactFollowupSelectionDraft,
  isWindows = IS_WINDOWS,
): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      buildImpactSelectionStorageKey(projectRoot, versionId, isWindows),
      JSON.stringify(draft),
    );
  } catch {
    /* localStorage 受限时保持内存态可用 */
  }
}

export function resolveInitialCheckedOptionIds(
  options: readonly ImpactFollowupOptionDto[],
  saved: ImpactFollowupSelectionDraft | null,
): string[] {
  const validIds = new Set(options.map((o) => o.id));
  if (saved) {
    return saved.selectedOptionIds.filter((id) => validIds.has(id));
  }
  return options.filter((o) => o.defaultChecked).map((o) => o.id);
}

// ===== 后端只读命令封装与进程内刷新通知总线 =====

export type ResearchImpactInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

function isValidResearchVersionDiffDto(
  val: unknown,
): val is ResearchVersionDiffDto {
  if (!val || typeof val !== "object") return false;
  const v = val as Partial<ResearchVersionDiffDto>;
  return (
    typeof v.mode === "string" &&
    typeof v.freshness === "string" &&
    typeof v.formalCount === "number" &&
    Array.isArray(v.added) &&
    Array.isArray(v.completed) &&
    Array.isArray(v.removed) &&
    Array.isArray(v.ambiguous)
  );
}

function isValidResearchImpactReportDto(
  val: unknown,
): val is ResearchImpactReportDto {
  if (!val || typeof val !== "object") return false;
  const r = val as Partial<ResearchImpactReportDto>;
  return (
    isValidResearchVersionDiffDto(r.diff) &&
    Array.isArray(r.groups) &&
    Array.isArray(r.followupOptions)
  );
}

export async function fetchResearchVersionDiff(
  projectRoot: string,
  opts?: {
    stepName?: string | null;
    candidateWorktreePath?: string | null;
    invoke?: ResearchImpactInvoke;
  },
): Promise<ResearchVersionDiffDto | null> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_version_diff", {
    projectRoot,
    stepName: opts?.stepName ?? null,
    candidateWorktreePath: opts?.candidateWorktreePath ?? null,
  });
  return isValidResearchVersionDiffDto(raw) ? raw : null;
}

export async function fetchResearchDownstreamImpact(
  projectRoot: string,
  opts?: {
    stepName?: string | null;
    candidateWorktreePath?: string | null;
    invoke?: ResearchImpactInvoke;
  },
): Promise<ResearchImpactReportDto | null> {
  const inv = opts?.invoke ?? tauriInvoke;
  const raw = await inv<unknown>("research_downstream_impact", {
    projectRoot,
    stepName: opts?.stepName ?? null,
    candidateWorktreePath: opts?.candidateWorktreePath ?? null,
  });
  return isValidResearchImpactReportDto(raw) ? raw : null;
}

const impactListeners = new Set<(projectRoot: string) => void>();

export function notifyResearchImpactChanged(projectRoot: string): void {
  for (const fn of impactListeners) fn(projectRoot);
}

export function subscribeResearchImpactChanged(
  listener: (projectRoot: string) => void,
): () => void {
  impactListeners.add(listener);
  return () => {
    impactListeners.delete(listener);
  };
}
