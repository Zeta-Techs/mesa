/** 综述试写与统稿候选的纯逻辑门禁。只生成候选判定，不写正式稿。 */

import { manuscriptCitations, readDoc } from "./draft-check.ts";

export type DraftMode = "section" | "batch";
export type DraftDecisionStatus = "ready" | "blocked" | "stale";
export type DraftFeedback = "claim" | "evidence" | "expression" | "style";

export function draftCalibration(feedback: DraftFeedback) {
  return {
    styleApproved: feedback === "style",
    claimsApproved: feedback === "expression" || feedback === "style",
  };
}

export interface DraftEvidence {
  evidenceId: string;
  sourceId: string;
  citationKey: string;
  sourceVersion: string;
  conditions: Record<string, string | number | null>;
  location: string;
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
  minWords: number;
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

interface DraftSection {
  id: string;
  title: string;
  claimIds: string[];
  citationKeys: string[];
  central: boolean;
  minWords: number;
  scope: string;
}

const CLAIM = /\bC\d+\b/gi;
const META = /^(?:摘要|引言|前言|参考文献|结论|总结|展望|致谢|abstract|introduction|bibliography|references?|conclusions?|summary|outlook|acknowledg[e]?ments?)(?:$|\s|[：:])/i;
const EXPLICIT_SECTION = /^(?:\[)?(S\d+)(?:\]|[\s.：:—-])/i;
const SECTION_ANCHOR = /\{#sec-(s\d+)(?:\s+[^}]*)?\}\s*$/i;
const WRITABLE = /(?:可写正文|可写)[^：:\n]{0,24}[：:](.*?)(?=(?:仅线索|线索)[^：:\n]{0,24}[：:]|$)/;

function titleKey(title: string) {
  return title.normalize("NFKC").toLowerCase().replace(/^[\s§]*\d+(?:\.\d+)*\.?\s*/, "").replace(/[^\p{L}\p{N}]/gu, "");
}

function sectionBlocks(text: string) {
  const blocks: { title: string; level: number; text: string }[] = [];
  const lines = text.split(/\r?\n/);
  for (const part of readDoc(text).paras) {
    if (part.heading) {
      const anchor = lines[part.line - 1].match(SECTION_ANCHOR)?.[0].trim();
      blocks.push({ title: anchor ? part.text + " " + anchor : part.text, level: part.level, text: "" });
    }
    else if (blocks.length) blocks[blocks.length - 1].text += part.text + "\n";
  }
  return blocks;
}

function sectionsIn(blocks: ReturnType<typeof sectionBlocks>, identity: (title: string) => string | undefined) {
  const found = new Map<string, string>();
  for (const [index, block] of blocks.entries()) {
    const key = identity(block.title);
    if (!key) continue;
    let content = block.text;
    for (let next = index + 1; next < blocks.length; next++) {
      if (blocks[next].level <= block.level || identity(blocks[next].title)) break;
      content += `\n${blocks[next].title}\n${blocks[next].text}`;
    }
    found.set(key, found.has(key) ? "" : content.trim());
  }
  return found;
}

function sectionSpecs(json: string) {
  let decoded: unknown;
  try { decoded = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(decoded)) return [];
  return decoded.flatMap((row) => {
    if (!row || typeof row.id !== "string" || !/^S\d+$/i.test(row.id) || typeof row.title !== "string" || !row.title.trim()) return [];
    return [{
      id: row.id.toUpperCase(),
      title: row.title.trim(),
      minWords: Number.isSafeInteger(row.minWords) && row.minWords > 0 ? row.minWords : 1,
      central: row.central === true,
    }];
  });
}

export function prepareWritingSections(outline: string, plan: string, manuscript: string) {
  const configured = sectionSpecs(plan);
  const identify = (title: string) => {
    const explicit = (SECTION_ANCHOR.exec(title)?.[1] ?? EXPLICIT_SECTION.exec(title)?.[1])?.toUpperCase();
    const matches = configured.filter((row) => explicit ? row.id === explicit : titleKey(row.title) === titleKey(title));
    return matches.length === 1 ? matches[0].id : undefined;
  };
  const outlineBlocks = sectionBlocks(outline);
  const matching = sectionsIn(outlineBlocks, identify);
  const centralClaims = new Set(outlineBlocks
    .filter((block) => /^(?:核心|中心)(?:论点|主张)/.test(block.title))
    .flatMap((block) => (block.text.match(CLAIM) ?? []).map((id) => id.toUpperCase())));
  const sections: DraftSection[] = configured.map((row) => {
    const scope = matching.get(row.id) ?? "";
    const claimIds = unique((scope.match(CLAIM) ?? []).map((claim) => claim.toUpperCase()));
    const citationKeys = unique(scope.split("\n").flatMap((line) => {
      // 与后端 writing_gate.rs writable_citations 同口径：先写「拟引用」，后面才分「可写 / 线索」
      const at = line.indexOf("拟引用");
      const writable = at >= 0 ? WRITABLE.exec(line.slice(at))?.[1] : undefined;
      return writable ? manuscriptCitations(writable).map((citation) => citation.key) : [];
    }));
    return {
      ...row, claimIds, citationKeys, scope,
      central: row.central || claimIds.some((claim) => centralClaims.has(claim)) || /(?:核心|中心)(?:论点|主张)/.test(scope),
    };
  });
  const manuscriptBlocks = sectionBlocks(manuscript);
  const levels = [...new Set(manuscriptBlocks.map((block) => block.level))].sort((a, b) => a - b);
  const manuscriptLevel = manuscriptBlocks.some((block) => block.level === levels[0] && identify(block.title))
    || manuscriptBlocks.filter((block) => block.level === levels[0]).length > 1 ? levels[0] : levels[1] ?? levels[0];
  const body = manuscriptBlocks.filter((block) => block.level === manuscriptLevel && (identify(block.title)
    || !META.test(block.title.replace(/^[\s§]*\d+(?:\.\d+)*\.?\s*/, ""))));
  const texts = sectionsIn(manuscriptBlocks, (title) => body.some((block) => block.title === title) ? identify(title) ?? titleKey(title) : undefined);
  const candidates = body.map((block) => {
    const section = sections.find((entry) => entry.id === identify(block.title));
    const text = texts.get(section?.id ?? titleKey(block.title)) ?? "";
    const citationKeys = unique(manuscriptCitations(text).map((citation) => citation.key));
    return {
      title: block.title.replace(SECTION_ANCHOR, "").trimEnd(),
      sectionId: section?.id ?? "",
      text,
      claimIds: unique((text.match(CLAIM) ?? []).map((claim) => claim.toUpperCase())),
      citationKeys,
    };
  });
  return { sections, candidates };
}

function words(text: string): number {
  const trimmed = text.replace(/<!--[^]*?-->|\[[^\]]*@[^\]]*\]|\[(?:待写|待补|待核实)\]|^(?:[-*]\s*)?(?:TODO|TBD).*$/gim, " ").trim();
  if (!trimmed) return 0;
  return trimmed.match(/\p{Script=Han}|[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu)?.length ?? 0;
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
  const minWords = Math.max(0, Math.floor(context.minWords));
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
export function planDrafting(sections: readonly { candidate: WritingDraftCandidate; context: WritingDraftContext }[], mode: DraftMode): DraftingPlan {
  const decisions = sections.map(({ candidate, context }) => evaluateDraftCandidate({ ...candidate, mode }, context));
  return {
    mode,
    ready: decisions.filter((decision) => decision.allowed),
    blocked: decisions.filter((decision) => !decision.allowed),
    stoppedSectionIds: unique(decisions.filter((decision) => decision.status === "stale").map((decision) => decision.sectionId)),
  };
}
