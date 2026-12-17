/**
 * 来源证据五档深度、正文↔证据↔采纳意见↔任务书↔正式产物五向定位返回栈及成果过期「待核对」守卫
 * （R27，验收 V27A / V27B）：
 * - 区分五档证据深度：`bibliographic_only`（仅题录）、`abstract_only`（仅摘要）、`fulltext`（全文可用）、
 *   `located_passage`（已定位页码/段落/图表）、`human_verified`（已人工核实签字）；
 * - 支持从正文或表格具体数值（如表 2 单元格）一键跳转到绑定版本的原文页码与当时的采纳意见/任务书快照，
 *   并通过 `EvidenceJumpReturnStack` 返回原表格精确恢复文件、行号、单元格锚点与滚动位置（`V27A`）；
 * - 检测同名 PDF 冲突、原文版本/哈希变化、页码越界缺页与仅摘要支撑细节数值，统一标 `pending_verify`（「待核对」）；
 *   新材料导入或补齐只生成待复核影响项，已交付/已采纳正式稿件零自动改写（`V27B`）。
 */

import { pathKey } from "./path-utils.ts";

export type EvidenceDepthLevel =
  | "bibliographic_only"
  | "abstract_only"
  | "fulltext"
  | "located_passage"
  | "human_verified";

export const EVIDENCE_DEPTH_LABELS: Record<EvidenceDepthLevel, string> = {
  bibliographic_only: "仅题录",
  abstract_only: "仅摘要",
  fulltext: "全文",
  located_passage: "已定位段落",
  human_verified: "人工已核实",
};

export function classifyEvidenceDepth(input: {
  hasAbstract?: boolean;
  hasFulltextPdf?: boolean;
  hasPageOrLineLocator?: boolean;
  humanVerifiedAt?: string | null;
}): EvidenceDepthLevel {
  if (input.humanVerifiedAt && input.humanVerifiedAt.trim().length > 0) {
    return "human_verified";
  }
  if (input.hasFulltextPdf && input.hasPageOrLineLocator) {
    return "located_passage";
  }
  if (input.hasFulltextPdf) {
    return "fulltext";
  }
  if (input.hasAbstract) {
    return "abstract_only";
  }
  return "bibliographic_only";
}

export interface ManuscriptAnchorRef {
  anchorId: string;
  filePath: string;
  version: string;
  line: number;
  cellAnchor?: string | null;
  valueText?: string | null;
  requiresFulltextDetail?: boolean;
}

export interface SourceEvidenceBoundRef {
  bibKey: string;
  pdfPath?: string | null;
  doi?: string | null;
  boundVersion: string;
  boundSha256?: string | null;
  page?: number | null;
  figureOrTable?: string | null;
  quote?: string | null;
  depth: EvidenceDepthLevel;
}

export interface AdoptedDecisionRef {
  decisionId: string;
  reviewId?: string | null;
  suggestionId?: string | null;
  summary: string;
  adoptedVersion: string;
  adoptedAt: string;
}

export interface TaskbookSnapshotRef {
  stepName: string;
  draftRelPath: string;
  revision: string;
}

export interface AdoptedArtifactRef {
  filePath: string;
  formalVersion: string;
  acceptedAt: string;
}

export interface ProvenanceLinkRecord {
  linkId: string;
  manuscript: ManuscriptAnchorRef;
  evidence: SourceEvidenceBoundRef;
  decision?: AdoptedDecisionRef | null;
  taskbook?: TaskbookSnapshotRef | null;
  adoptedArtifact?: AdoptedArtifactRef | null;
}

export interface ViewReturnBookmark {
  bookmarkId: string;
  filePath: string;
  version: string;
  line: number;
  cellAnchor: string | null;
  scrollTop: number;
  selectionText: string | null;
}

/** 阅读与核对往返位置栈（V27A）：从表 2 一个数跳去原文和采纳意见后，点返回原样恢复表格行号、单元格锚点与滚动位置。 */
export class EvidenceJumpReturnStack {
  private readonly stack: ViewReturnBookmark[] = [];
  private seq = 0;

  pushOrigin(origin: Omit<ViewReturnBookmark, "bookmarkId">): ViewReturnBookmark {
    this.seq += 1;
    const item: ViewReturnBookmark = {
      ...origin,
      bookmarkId: `ret-${this.seq}`,
    };
    this.stack.push(item);
    if (this.stack.length > 32) {
      this.stack.shift();
    }
    return { ...item };
  }

  peekLatest(): ViewReturnBookmark | null {
    const top = this.stack[this.stack.length - 1];
    return top ? { ...top } : null;
  }

  popReturnLocation(): ViewReturnBookmark | null {
    const top = this.stack.pop();
    return top ? { ...top } : null;
  }

  size(): number {
    return this.stack.length;
  }

  clear(): void {
    this.stack.length = 0;
  }
}

export const sharedEvidenceJumpReturnStack = new EvidenceJumpReturnStack();

/** 正文 ↔ 证据 ↔ 采纳意见 ↔ 任务书 ↔ 已采纳正式文件的五向关联表（V27A）。 */
export class EvidenceProvenanceRegistry {
  private readonly links = new Map<string, ProvenanceLinkRecord>();

  registerLink(record: ProvenanceLinkRecord): void {
    this.links.set(record.linkId, {
      ...record,
      manuscript: { ...record.manuscript },
      evidence: { ...record.evidence },
      decision: record.decision ? { ...record.decision } : null,
      taskbook: record.taskbook ? { ...record.taskbook } : null,
      adoptedArtifact: record.adoptedArtifact ? { ...record.adoptedArtifact } : null,
    });
  }

  resolveFromManuscriptAnchor(
    filePath: string,
    cellOrLine: { cellAnchor?: string | null; line?: number; isWindows?: boolean },
  ): ProvenanceLinkRecord[] {
    const targetKey = pathKey(filePath, Boolean(cellOrLine.isWindows));
    const out: ProvenanceLinkRecord[] = [];
    for (const rec of this.links.values()) {
      if (pathKey(rec.manuscript.filePath, Boolean(cellOrLine.isWindows)) !== targetKey) {
        continue;
      }
      if (
        cellOrLine.cellAnchor &&
        rec.manuscript.cellAnchor &&
        rec.manuscript.cellAnchor === cellOrLine.cellAnchor
      ) {
        out.push(rec);
        continue;
      }
      if (typeof cellOrLine.line === "number" && rec.manuscript.line === cellOrLine.line) {
        out.push(rec);
      }
    }
    return out;
  }

  resolveFromEvidenceKey(bibKey: string): ProvenanceLinkRecord[] {
    const clean = bibKey.trim();
    return [...this.links.values()].filter((r) => r.evidence.bibKey === clean);
  }

  resolveFromDecisionId(decisionId: string): ProvenanceLinkRecord[] {
    const clean = decisionId.trim();
    return [...this.links.values()].filter((r) => r.decision?.decisionId === clean);
  }

  jumpFromManuscriptToEvidence(
    input: {
      filePath: string;
      version: string;
      line: number;
      cellAnchor?: string | null;
      scrollTop: number;
      selectionText?: string | null;
      isWindows?: boolean;
    },
    returnStack: EvidenceJumpReturnStack,
  ): {
    returnBookmark: ViewReturnBookmark;
    resolved: ProvenanceLinkRecord;
  } | null {
    const hits = this.resolveFromManuscriptAnchor(input.filePath, {
      cellAnchor: input.cellAnchor,
      line: input.line,
      isWindows: input.isWindows,
    });
    const exactVersionHit =
      hits.find((h) => h.manuscript.version === input.version) ?? hits[0] ?? null;
    if (!exactVersionHit) return null;
    const bookmark = returnStack.pushOrigin({
      filePath: input.filePath,
      version: input.version,
      line: input.line,
      cellAnchor: input.cellAnchor ?? null,
      scrollTop: input.scrollTop,
      selectionText: input.selectionText ?? exactVersionHit.manuscript.valueText ?? null,
    });
    return {
      returnBookmark: bookmark,
      resolved: exactVersionHit,
    };
  }
}

export function createEvidenceProvenanceRegistry(): EvidenceProvenanceRegistry {
  return new EvidenceProvenanceRegistry();
}

export type ProvenanceAnomalyReason =
  | "duplicate_pdf_basename"
  | "source_version_changed"
  | "source_missing"
  | "page_out_of_range"
  | "abstract_only_detail_claim";

export interface LibraryPdfAssetSnapshot {
  pdfPath: string;
  version: string;
  sha256: string;
  totalPages: number;
  doi?: string | null;
}

export interface EvidenceFreshnessVerdict {
  status: "verified_fresh" | "pending_verify";
  badgeLabel: string;
  depthLabel: string;
  reasons: ProvenanceAnomalyReason[];
  explanation: string;
}

function pdfBasenameLower(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/**
 * 核验来源证据是否出现同名 PDF 歧义、文件换版、页码越界缺页或仅摘要支撑具体数值（V27B）：
 * 命中任一情形一律标 `pending_verify`（「待核对」）并给出明确原因。
 */
export function evaluateEvidenceProvenanceFreshness(input: {
  link: ProvenanceLinkRecord;
  libraryPdfs: readonly LibraryPdfAssetSnapshot[];
  isWindows?: boolean;
}): EvidenceFreshnessVerdict {
  const { link, libraryPdfs } = input;
  const ev = link.evidence;
  const depthLabel = EVIDENCE_DEPTH_LABELS[ev.depth];
  const reasons: ProvenanceAnomalyReason[] = [];
  const notes: string[] = [];

  if (
    (ev.depth === "abstract_only" || ev.depth === "bibliographic_only") &&
    (link.manuscript.requiresFulltextDetail ?? true)
  ) {
    reasons.push("abstract_only_detail_claim");
    notes.push(`该来源当前为「${depthLabel}」，不足以直接核实正文/表格具体数值或细节论断`);
  }

  if (ev.pdfPath && ev.pdfPath.trim()) {
    const targetBase = pdfBasenameLower(ev.pdfPath);
    const sameBasenameAssets = libraryPdfs.filter(
      (a) => pdfBasenameLower(a.pdfPath) === targetBase,
    );
    const distinctHashes = new Set(sameBasenameAssets.map((a) => a.sha256));
    if (sameBasenameAssets.length > 1 && distinctHashes.size > 1) {
      reasons.push("duplicate_pdf_basename");
      notes.push(`存在 ${sameBasenameAssets.length} 份同名 PDF「${targetBase}」内容不同，需人工确认对应原件`);
    }

    const exactAsset =
      libraryPdfs.find(
        (a) => pathKey(a.pdfPath, Boolean(input.isWindows)) === pathKey(ev.pdfPath!, Boolean(input.isWindows)),
      ) ?? sameBasenameAssets[0];

    if (!exactAsset) {
      reasons.push("source_missing");
      notes.push(`未找到绑定的原文 PDF（${ev.pdfPath}）`);
    } else {
      const versionChanged =
        (ev.boundVersion && exactAsset.version !== ev.boundVersion) ||
        (ev.boundSha256 && exactAsset.sha256 !== ev.boundSha256);
      if (versionChanged) {
        reasons.push("source_version_changed");
        notes.push(`原文版本已由 ${ev.boundVersion} 变为 ${exactAsset.version}`);
      }
      if (typeof ev.page === "number" && (ev.page <= 0 || ev.page > exactAsset.totalPages)) {
        reasons.push("page_out_of_range");
        notes.push(
          `引用页码 p.${ev.page} 超出当前 PDF 实际页数（共 ${exactAsset.totalPages} 页）`,
        );
      }
    }
  }

  if (reasons.length > 0) {
    return {
      status: "pending_verify",
      badgeLabel: "待核对",
      depthLabel,
      reasons,
      explanation: notes.join("；"),
    };
  }

  return {
    status: "verified_fresh",
    badgeLabel: depthLabel,
    depthLabel,
    reasons: [],
    explanation: `已绑定版本 ${ev.boundVersion}（${depthLabel}）`,
  };
}

/**
 * 新材料补充或换版时的受影响锚点规划（V27B）：
 * 仅输出待复核锚点清单，绝不静默改写任何已交付或已采纳的正式稿件字节。
 */
export function planNewMaterialArrivalWithoutAutoRewrite(input: {
  deliveredManuscripts: Readonly<Record<string, string>>;
  registry: EvidenceProvenanceRegistry;
  updatedBibKeys: readonly string[];
}): {
  affectedAnchors: ManuscriptAnchorRef[];
  manuscriptsAfter: Record<string, string>;
  autoRewrittenFiles: [];
  deliveredBytesUnchanged: true;
} {
  const manuscriptsAfter: Record<string, string> = { ...input.deliveredManuscripts };
  const seenAnchorIds = new Set<string>();
  const affectedAnchors: ManuscriptAnchorRef[] = [];

  for (const key of input.updatedBibKeys) {
    for (const link of input.registry.resolveFromEvidenceKey(key)) {
      if (seenAnchorIds.has(link.manuscript.anchorId)) continue;
      seenAnchorIds.add(link.manuscript.anchorId);
      affectedAnchors.push({ ...link.manuscript });
    }
  }

  return {
    affectedAnchors,
    manuscriptsAfter,
    autoRewrittenFiles: [],
    deliveredBytesUnchanged: true,
  };
}
