/** 试筛校准只读取纳入清单与全文核对结果。 */
import { borderlineTagOf, hasReadableAbstract, includedRecordKey, type IncludedRecord } from "./screening-review.ts";

export type ScreeningDecision = "included" | "excluded" | "pending" | "unknown";
export type FullTextState = "fulltext" | "abstract" | "paywalled" | "missing" | "unknown";
type Relevance = "high" | "borderline" | "low" | "unknown";

export interface CalibrationRecord {
  id: string;
  title: string;
  doi: string;
  relevance: Relevance;
  decision: ScreeningDecision;
  fullText: FullTextState;
  hasAbstract: boolean;
  reason: string;
  source: string;
  rule: string;
  manualDecision: boolean;
}

export function toCalibrationRecord(
  record: IncludedRecord,
  pdf: boolean | null,
  awaitingFullText: boolean,
): CalibrationRecord {
  const reason = record.reason;
  const relevance = record.relevance?.toLowerCase();
  const access = record.fullTextStatus?.toLowerCase();
  const hasAbstract = hasReadableAbstract(record.abstract);
  let level: Relevance = "unknown";
  if (relevance === "high" || relevance === "高相关") level = "high";
  else if (relevance === "low" || relevance === "低相关") level = "low";
  else if (relevance === "borderline" || relevance === "边界" || record.borderline) level = "borderline";
  else if (/低相关|不相关|不直接相关|主题无关|无关主题/.test(reason)) level = "low";
  else if ((borderlineTagOf(record) ?? "缺摘要") !== "缺摘要") level = "borderline";
  else if (/高度?相关|直接相关/.test(reason)) level = "high";
  let fullText: FullTextState = "unknown";
  if (pdf) fullText = "fulltext";
  else if (awaitingFullText || access === "paywalled" || access === "paywall" || /付费墙|paywall/i.test(reason)) fullText = "paywalled";
  else if (hasAbstract && (pdf === false || !record.pdf)) fullText = "abstract";
  else if (pdf === false) fullText = "missing";
  const decision = record.decision;
  return {
    id: includedRecordKey(record), title: record.title, doi: record.doi ?? "", relevance: level,
    decision: decision === "included" || decision === "excluded" || decision === "pending" ? decision : "unknown",
    fullText, hasAbstract, reason, source: record.source, rule: record.screeningRule ?? "",
    manualDecision: record.manualDecision === true,
  };
}

function fold(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function groupBy(records: readonly CalibrationRecord[], keyOf: (record: CalibrationRecord) => string) {
  const groups = new Map<string, CalibrationRecord[]>();
  for (const record of records) {
    const key = keyOf(record);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  return groups;
}

function duplicateCandidates(records: readonly CalibrationRecord[]) {
  const doiOf = (record: CalibrationRecord) => record.doi.trim().toLowerCase()
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/, "").replace(/[.,;]+$/, "");
  const groups = [...groupBy(records, doiOf)].flatMap(([key, rows]) =>
    rows.length > 1 ? [{ basis: `DOI ${key}`, rows }] : []);
  for (const rows of groupBy(records, (record) => fold(record.title)).values()) {
    const dois = new Set(rows.map(doiOf).filter(Boolean));
    if (rows.length < 2 || dois.size > 1 || (dois.size === 1 && rows.every(doiOf))) continue;
    groups.push({ basis: "归一题名", rows });
  }
  return groups;
}

export function pickHeterogeneousCalibrationSample(records: readonly CalibrationRecord[]) {
  const pools = [
    { label: "高相关", choices: records.filter((row) => row.relevance === "high") },
    { label: "边界争议", choices: records.filter((row) => row.relevance === "borderline") },
    { label: "低相关反例", choices: records.filter((row) => row.relevance === "low") },
    { label: "缺摘要或付费墙", choices: records.filter((row) => !row.hasAbstract || row.fullText === "paywalled") },
  ];
  const picked = new Map<string, number>();
  function assign(pool: number, seen: Set<string>): boolean {
    for (const row of pools[pool].choices) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const previous = picked.get(row.id);
      if (previous !== undefined && !assign(previous, seen)) continue;
      picked.set(row.id, pool);
      return true;
    }
    return false;
  }
  pools.forEach((_, index) => assign(index, new Set()));
  return pools.map(({ label, choices }, index) => ({
    label,
    record: choices.find((row) => picked.get(row.id) === index) ?? null,
  }));
}

export function calibrateScreening(records: readonly CalibrationRecord[], changedRule: string) {
  const rule = changedRule.trim().toLowerCase();
  const knownRule = records.some((row) => row.rule.toLowerCase() === rule && !!row.rule);
  const affected = rule ? records.filter((row) =>
    (row.relevance === "borderline" || row.relevance === "unknown")
    && !row.manualDecision
    && (!knownRule || !row.rule || row.rule.toLowerCase() === rule),
  ) : [];
  const relevance = { high: 0, borderline: 0, low: 0, unknown: 0 };
  const decisions = { included: 0, pending: 0, excluded: 0, unknown: 0 };
  const fullText = { fulltext: 0, abstract: 0, paywalled: 0, missing: 0, unknown: 0 };
  for (const row of records) {
    relevance[row.relevance] += 1;
    decisions[row.decision] += 1;
    fullText[row.fullText] += 1;
  }
  return { relevance, decisions, fullText, duplicateGroups: duplicateCandidates(records), affected, knownRule };
}
