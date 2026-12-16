/**
 * 核验清单纯逻辑（2026-11-02，docs/design-research-moat.md §3.1）：评审页读 `.ccode/checks/` 的核验项
 * （research_checks_read），按三档分组展示。三档口径：passed 只表示机器能确定的事实成立；
 * blocked 是机器确定有问题；needs_human 要人看。这里不做任何汇总打分、不把待你判断折进通过。
 */

import {
  createEvidenceProvenanceRegistry,
  EVIDENCE_DEPTH_LABELS,
  evaluateEvidenceProvenanceFreshness,
  planNewMaterialArrivalWithoutAutoRewrite,
  type EvidenceDepthLevel,
  type EvidenceFreshnessVerdict,
  type LibraryPdfAssetSnapshot,
  type ProvenanceLinkRecord,
} from "./evidence-provenance.ts";

export type CheckStatus = "passed" | "blocked" | "needs_human";
export type CheckTrustLevel = "ai_self_check" | "mesa_verified";

export interface CheckItem {
  id: string;
  kind: string;
  status: CheckStatus;
  title: string;
  target?: { file: string; line?: number };
  evidence?: {
    source?: string;
    quote?: string;
    page?: number;
    detail?: string;
    depth?: EvidenceDepthLevel;
    boundVersion?: string;
  };
  checker?: string;
  at?: string;
  /** R05：工作区 `.ccode/checks/*.jsonl` 统一标为 `"ai_self_check"`；仅 Mesa 独立核对为 `"mesa_verified"` */
  trustLevel?: CheckTrustLevel;
}

export interface ChecksDto {
  items: CheckItem[];
  files: string[];
  skipped: number;
}

export interface CheckCounts {
  passed: number;
  blocked: number;
  needsHuman: number;
}

export const CHECK_STATUS_LABEL: Record<CheckStatus, string> = {
  blocked: "拦下",
  needs_human: "待你判断",
  passed: "通过",
};

/** 分组顺序：先看拦下的，再看要人判断的，通过的放最后 */
export const CHECK_STATUS_ORDER: CheckStatus[] = ["blocked", "needs_human", "passed"];

export function countChecks(items: readonly CheckItem[]): CheckCounts {
  const counts: CheckCounts = { passed: 0, blocked: 0, needsHuman: 0 };
  for (const item of items) {
    if (item.status === "passed") counts.passed += 1;
    else if (item.status === "blocked") counts.blocked += 1;
    else counts.needsHuman += 1;
  }
  return counts;
}

/** 基础检查行里那颗按钮的字：总数 + 有才写的拦下 / 待你判断；全是通过时写「通过」 */
export function checkChipText(items: readonly CheckItem[]): string {
  const c = countChecks(items);
  const parts = [`核验 ${items.length} 项`];
  if (c.blocked) parts.push(`拦下 ${c.blocked}`);
  if (c.needsHuman) parts.push(`待你判断 ${c.needsHuman}`);
  if (!c.blocked && !c.needsHuman) parts.push("通过");
  return parts.join(" · ");
}

export function groupChecks(items: readonly CheckItem[]): { status: CheckStatus; items: CheckItem[] }[] {
  return CHECK_STATUS_ORDER.map((status) => ({
    status,
    items: items.filter((item) => item.status === status),
  })).filter((group) => group.items.length > 0);
}

export function checkLocation(item: CheckItem): string {
  if (!item.target?.file) return "";
  return item.target.line ? `${item.target.file}:${item.target.line}` : item.target.file;
}

/** 核验清单一条「加进意见」：写成交给 AI 能照着改的一句（2026-11-11 评审页意见栏） */
export function checkReviewNote(item: CheckItem): string {
  return `${checkNoteBase(item)}：请改`;
}

function checkNoteBase(item: CheckItem): string {
  const where = checkLocation(item);
  return `- ${item.title}${where ? `（${where}）` : ""}`;
}

/** 「全部加进意见」：拦下与待你判断的一并交给 AI，让它逐条判断——该改的改，不用改的说明理由，不照单全改（2026-11-11 用户） */
export const CHECK_BATCH_LEAD = "核验清单里的这几条请逐条判断：确实有问题的改掉；判断不用改的，在回复里写明理由，不要硬改。";

export function checkBatchNote(items: readonly CheckItem[]): string {
  const open = items.filter((item) => item.status !== "passed");
  if (open.length === 0) return "";
  return [CHECK_BATCH_LEAD, ...open.map(checkNoteBase)].join("\n");
}

/** 这一条是否已经在意见里（按「标题 + 位置」整行认，单条加和批量加的写法都算，同标题不同文件不串） */
export function checkNoted(notes: string, item: CheckItem): boolean {
  const base = checkNoteBase(item);
  return notes.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed === base || trimmed.startsWith(`${base}：`) || trimmed.startsWith(`${base}:`);
  });
}

/** 摘录后面跟的页码说明：p.N 来自 Agent 标注，实际在哪页写在 detail 里 */
export function checkQuoteLine(item: CheckItem): string {
  const quote = item.evidence?.quote?.trim();
  if (!quote) return "";
  return item.evidence?.page ? `「${quote}」（标注 p.${item.evidence.page}）` : `「${quote}」`;
}

/** R05：仅 Mesa 独立核对项属于可信机器核对；凡标 `ai_self_check` 或来自工作区文件的均属 AI 自查 */
export function isTrustedMachineCheck(item: CheckItem): boolean {
  if (item.trustLevel === "mesa_verified") return true;
  if (item.trustLevel === "ai_self_check") return false;
  return item.checker === "mesa";
}

/** 这一项是谁查的（2026-12-14 R05）：Mesa 独立核对与工作区 AI 自查清晰分开，后者绝不冒充可信机器放行凭证 */
export function checkSourceLabel(item: CheckItem): string {
  if (isTrustedMachineCheck(item)) return "Mesa 核对";
  const c = item.checker ?? "";
  if (c.startsWith("pack:")) return "AI 自查（任务包脚本）";
  if (c.startsWith("agent") || c === "" || c === "mesa") return "AI 自查";
  return "AI 自查（核验脚本）";
}

export const CHECK_DISCLAIMER =
  "工作区核验脚本与 AI 检查均属「AI 自查」，不作为可信机器放行凭证；仅标「Mesa 核对」的条目由 Mesa 独立核对，这段话是否支持论断，仍要你判断。";

/**
 * 「请几家研讨这一条」（2026-11-11 研讨二期）：核验清单里待你判断的一条带进研讨——标题、落点、摘录、说明原样写进问题；
 * 落点文件取前后各 15 行作材料，来源若是项目里的文件也进材料（存不存在由调用方再筛）。研讨只给意见，判断仍由人定
 */
export function checkConsultSeed(item: CheckItem): { question: string; materials: { path: string; range: string }[] } {
  const lines = [`核验清单里这一条要我判断：${item.title}`];
  const where = checkLocation(item);
  if (where) lines.push(`位置：${where}`);
  const quote = checkQuoteLine(item);
  if (quote) lines.push(`原文摘录：${quote}`);
  if (item.evidence?.detail) lines.push(`说明：${item.evidence.detail}`);
  if (item.evidence?.source) lines.push(`来源：${item.evidence.source}`);
  if (item.evidence?.depth) {
    lines.push(`证据深度：${EVIDENCE_DEPTH_LABELS[item.evidence.depth]}`);
  }
  lines.push("", "这一处的论断有没有被摘录或原文撑住？要不要改、怎么改？各自说理由；判断由我来定。");
  const materials: { path: string; range: string }[] = [];
  const file = item.target?.file?.trim();
  if (file) {
    const line = item.target?.line;
    materials.push({ path: file, range: line ? `${Math.max(1, line - 15)}-${line + 15}` : "" });
  }
  const src = item.evidence?.source?.trim();
  if (src && /\.[A-Za-z0-9]{1,8}$/.test(src) && !/^[a-z]+:\/\//i.test(src) && src !== file) materials.push({ path: src, range: "" });
  return { question: lines.join("\n"), materials };
}

/** R27：核对单条证据绑定版本、同名 PDF、缺页与仅摘要越界，并在新材料到达时保持正式稿零自动改写。 */
export function auditProvenanceLinksOnMaterialUpdate(input: {
  links: readonly ProvenanceLinkRecord[];
  libraryPdfs: readonly LibraryPdfAssetSnapshot[];
  deliveredManuscripts: Readonly<Record<string, string>>;
  updatedBibKeys: readonly string[];
  isWindows?: boolean;
}): {
  verdicts: { linkId: string; verdict: EvidenceFreshnessVerdict }[];
  affectedAnchorIds: string[];
  deliveredBytesUnchanged: true;
} {
  const reg = createEvidenceProvenanceRegistry();
  for (const l of input.links) reg.registerLink(l);
  const verdicts = input.links.map((link) => ({
    linkId: link.linkId,
    verdict: evaluateEvidenceProvenanceFreshness({
      link,
      libraryPdfs: input.libraryPdfs,
      isWindows: input.isWindows,
    }),
  }));
  const impact = planNewMaterialArrivalWithoutAutoRewrite({
    deliveredManuscripts: input.deliveredManuscripts,
    registry: reg,
    updatedBibKeys: input.updatedBibKeys,
  });
  return {
    verdicts,
    affectedAnchorIds: impact.affectedAnchors.map((a) => a.anchorId),
    deliveredBytesUnchanged: impact.deliveredBytesUnchanged,
  };
}
