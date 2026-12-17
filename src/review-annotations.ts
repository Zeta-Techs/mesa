/**
 * 结构化行级审阅批注模型、定位与重定位、退回 Markdown 拼装及发回防重纯逻辑（T12，验收 A26、A28）：
 * - 工作区 slug 与后端 `projects::draft_step_slug` 双端镜像（共读 `tests/fixtures/review-workspace-slugs.json`）；
 * - 定位片段包含 `{ quote, prefix, suffix, line, endLine, markPath }` 与写批注时刻的文件 SHA-256 版本哈希；
 * - 目标文件变更后，严格按「前后上下文精确命中 → 核心片段唯一命中 → 单侧上下文唯一消歧」重定位并更新行号，
 *   找不到或命中多处一律标 `needs_relocate`（「需重新定位」），绝不按行号近似瞎猜；
 * - 发回防重：`sendKey = 候选标识 + 意见集合哈希 + 目标会话键`，支持同键并发在途合并与已完成幂等拦截。
 */

export type ReviewAnnotationSource = "selection" | "check" | "aside";
export type ReviewAnnotationStatus = "pending" | "sent" | "resolved" | "needs_relocate";
export type ReviewSendTargetKind = "original" | "fresh";

export interface ReviewAnnotationAnchor {
  quote: string;
  prefix: string;
  suffix: string;
  line?: number | null;
  endLine?: number | null;
  markPath?: string | null;
}

export interface ReviewAnnotationSendRecord {
  targetKind: ReviewSendTargetKind;
  targetKey: string;
  sendKey: string;
  sessionLabel: string;
  agentId?: string | null;
  sessionId?: string | null;
  round: number;
  candidateId?: string | null;
  sentAt: string;
}

export interface ReviewAnnotation {
  id: string;
  filePath: string;
  fileVersion: string;
  anchor: ReviewAnnotationAnchor;
  comment: string;
  source: ReviewAnnotationSource;
  status: ReviewAnnotationStatus;
  createdAt: string;
  updatedAt: string;
  sendRecords: ReviewAnnotationSendRecord[];
}

export interface ReviewAnnotationInput {
  id?: string | null;
  filePath: string;
  fileVersion: string;
  anchor: ReviewAnnotationAnchor;
  comment: string;
  source: ReviewAnnotationSource;
  status?: ReviewAnnotationStatus | null;
}

export interface ReviewAnnotationPatch {
  id: string;
  fileVersion?: string;
  anchor?: ReviewAnnotationAnchor;
  comment?: string;
  status?: ReviewAnnotationStatus;
}

export interface ReviewVersionEntry {
  versionNumber: number;
  headCommit?: string | null;
  candidateId?: string | null;
  runId?: string | null;
  recordedAt: string;
}

export interface ReviewRecordDto {
  schemaVersion: number;
  workspaceSlug: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  stepName?: string | null;
  currentVersion: number;
  versions: ReviewVersionEntry[];
  annotations: ReviewAnnotation[];
  sendDrafts: Record<string, string>;
  dispatchedSendKeys: string[];
}

export const REVIEW_ANNOTATION_SOURCE_LABEL: Record<ReviewAnnotationSource, string> = {
  selection: "正文划选",
  check: "核验清单",
  aside: "侧聊",
};

export const REVIEW_ANNOTATION_STATUS_LABEL: Record<ReviewAnnotationStatus, string> = {
  pending: "待发送",
  sent: "已发送",
  resolved: "已处理",
  needs_relocate: "需重新定位",
};

export const REVIEW_ANNOTATIONS_CHANGED_EVENT = "mesa:review-annotations-changed";

export function notifyReviewAnnotationsChanged(detail: {
  projectRoot: string;
  workspaceSlug: string;
}): void {
  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent(REVIEW_ANNOTATIONS_CHANGED_EVENT, { detail }));
    }
  } catch {
    /* Node 纯测试无 window 时静默跳过 */
  }
}

const FS_RESERVED = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const ALNUM_OR_SLUG_CHAR = /[\p{Alphabetic}\p{N}_-]/u;

/**
 * 与后端 `projects::draft_step_slug(step_name, workspace_name)` 完全同口径：
 * `workspaceName` 非空优先，否则取 `stepName`；非字母数字/`-`/`_` 替换为 `-`，剥掉首尾点与空白，
 * Windows 保留设备名补 `-`，清洗后若为空回落 `"draft"`。
 */
export function reviewWorkspaceSlug(
  stepName: string | null | undefined,
  workspaceName: string | null | undefined,
): string {
  const ws = (workspaceName ?? "").trim();
  const st = (stepName ?? "").trim();
  const raw = ws.length > 0 ? ws : st;
  let narrowed = "";
  for (const ch of raw) {
    narrowed += ALNUM_OR_SLUG_CHAR.test(ch) ? ch : "-";
  }
  const cleaned = narrowed.replace(/^[.\s]+|[.\s]+$/g, "");
  if (!cleaned) return "draft";
  const stem = (cleaned.split(".")[0] ?? cleaned).toUpperCase();
  if (FS_RESERVED.has(stem)) {
    return `${cleaned}-`;
  }
  return cleaned;
}

// ===== 零依赖确定性 UTF-8 SHA-256（与 Rust `Sha256::digest(text.as_bytes())` 逐字节一致） =====

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256HexUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const padLen = (((bytes.length + 9 + 63) >>> 6) << 6);
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, bitLenHi, false);
  view.setUint32(padLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

// ===== 定位片段构造与无猜测重新定位算法 =====

const CONTEXT_WINDOW_CHARS = 48;

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function lineNumberAt(normText: string, offset: number): number {
  let line = 1;
  const end = Math.min(Math.max(0, offset), normText.length);
  for (let i = 0; i < end; i += 1) {
    if (normText.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const hits: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    hits.push(idx);
    from = idx + 1;
  }
  return hits;
}

/** 折叠连续空白并剥去简单行内 Markdown 记号（`**`/`*`/`_`/`` ` ``），返回折叠串及每字符对应原串偏移 */
function buildFlexibleLookup(normText: string): {
  flat: string;
  startMap: number[];
  endMap: number[];
} {
  let flat = "";
  const startMap: number[] = [];
  const endMap: number[] = [];
  let i = 0;
  while (i < normText.length) {
    const ch = normText[i];
    if (ch === "*" || ch === "`") {
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      const wsStart = i;
      while (i < normText.length && /\s/.test(normText[i])) i += 1;
      if (flat.length > 0 && !flat.endsWith(" ")) {
        flat += " ";
        startMap.push(wsStart);
        endMap.push(i);
      }
      continue;
    }
    flat += ch;
    startMap.push(i);
    endMap.push(i + 1);
    i += 1;
  }
  return { flat, startMap, endMap };
}

function findAllFlexibleRanges(
  normText: string,
  quote: string,
): Array<{ start: number; end: number }> {
  const flatNeedle = quote
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flatNeedle) return [];
  const { flat, startMap, endMap } = buildFlexibleLookup(normText);
  const rawHits = findAllOccurrences(flat, flatNeedle);
  return rawHits
    .map((at) => {
      const s = startMap[at];
      const e = endMap[at + flatNeedle.length - 1];
      return s !== undefined && e !== undefined ? { start: s, end: e } : null;
    })
    .filter((x): x is { start: number; end: number } => x !== null);
}

/**
 * 在目标文件文本中构造定位片段（选中文本 + 前后各 48 字符上下文 + 1-based 起止行号）。
 * 若 `quote` 为空且给了 `lineHint`（例如核验清单指向某行），自动提取该行文本作为定位片段。
 */
export function buildAnnotationAnchor(
  fileText: string | null | undefined,
  selectedQuote: string,
  opts?: { lineHint?: number | null; markPath?: string | null },
): ReviewAnnotationAnchor {
  const cleanQuote = selectedQuote.trim();
  const markPath = opts?.markPath?.trim() || null;
  if (!fileText) {
    return {
      quote: cleanQuote,
      prefix: "",
      suffix: "",
      line: opts?.lineHint ?? null,
      endLine: opts?.lineHint ?? null,
      markPath,
    };
  }

  const norm = normalizeLf(fileText);

  // 无显式划选词但有行号提示（如核验项）：提取该行原文作为定位片段，后续文件变化才能可靠重定位
  if (!cleanQuote && opts?.lineHint && opts.lineHint >= 1) {
    const lines = norm.split("\n");
    if (opts.lineHint <= lines.length) {
      const targetLine = lines[opts.lineHint - 1].trim();
      if (targetLine) {
        let lineStart = 0;
        for (let idx = 0; idx < opts.lineHint - 1; idx += 1) {
          lineStart += lines[idx].length + 1;
        }
        const inLineIdx = lines[opts.lineHint - 1].indexOf(targetLine);
        const start = lineStart + Math.max(0, inLineIdx);
        const end = start + targetLine.length;
        return {
          quote: targetLine,
          prefix: norm.slice(Math.max(0, start - CONTEXT_WINDOW_CHARS), start),
          suffix: norm.slice(end, Math.min(norm.length, end + CONTEXT_WINDOW_CHARS)),
          line: opts.lineHint,
          endLine: opts.lineHint,
          markPath,
        };
      }
    }
  }

  if (!cleanQuote) {
    return {
      quote: "",
      prefix: "",
      suffix: "",
      line: opts?.lineHint ?? null,
      endLine: opts?.lineHint ?? null,
      markPath,
    };
  }

  const exactHits = findAllOccurrences(norm, cleanQuote).map((s) => ({
    start: s,
    end: s + cleanQuote.length,
  }));
  const ranges = exactHits.length > 0 ? exactHits : findAllFlexibleRanges(norm, cleanQuote);

  if (ranges.length === 0) {
    return {
      quote: cleanQuote,
      prefix: "",
      suffix: "",
      line: opts?.lineHint ?? null,
      endLine: opts?.lineHint ?? null,
      markPath,
    };
  }

  let chosen = ranges[0];
  if (ranges.length > 1 && opts?.lineHint && opts.lineHint >= 1) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const r of ranges) {
      const ln = lineNumberAt(norm, r.start);
      const dist = Math.abs(ln - opts.lineHint);
      if (dist < bestDist) {
        bestDist = dist;
        chosen = r;
      }
    }
  }

  const rawQuote = norm.slice(chosen.start, chosen.end);
  return {
    quote: rawQuote || cleanQuote,
    prefix: norm.slice(Math.max(0, chosen.start - CONTEXT_WINDOW_CHARS), chosen.start),
    suffix: norm.slice(chosen.end, Math.min(norm.length, chosen.end + CONTEXT_WINDOW_CHARS)),
    line: lineNumberAt(norm, chosen.start),
    endLine: lineNumberAt(norm, Math.max(chosen.start, chosen.end - 1)),
    markPath,
  };
}

export type RelocationOutcomeKind =
  | "unchanged"
  | "relocated"
  | "needs_relocate_not_found"
  | "needs_relocate_ambiguous"
  | "needs_relocate_no_anchor";

export interface RelocationResult {
  kind: RelocationOutcomeKind;
  changed: boolean;
  annotation: ReviewAnnotation;
}

/**
 * 目标文件变更后的确定性重定位纯函数（A26）：
 * - 文件版本未变：原样返回；
 * - 文件已删除（`nextFileText === null`）或无文字定位片段：标 `needs_relocate`；
 * - 有定位片段时：
 *   1. `prefix + quote + suffix` 完整上下文精确唯一命中 → 更新行号；若完整上下文命中多处 → `needs_relocate`；
 *   2. 核心 `quote` 唯一命中（含空白/行内格式折叠唯一命中） → 更新行号与最新上下文；
 *   3. 核心 `quote` 命中多处时，仅当 `prefix + quote` 或 `quote + suffix` 能无矛盾地唯一消歧到同一处才更新，
 *      否则一律标 `needs_relocate`（「需重新定位」），绝不按旧行号距离猜测。
 */
export function relocateAnnotation(
  annotation: ReviewAnnotation,
  nextFileText: string | null,
  nextFileVersion?: string | null,
): RelocationResult {
  // 无关联文件（如纯全局侧聊意见）或纯图片框选且无文字摘录：不做文本行号重定位
  if (!annotation.filePath.trim()) {
    return { kind: "unchanged", changed: false, annotation };
  }
  if (annotation.anchor.markPath && !annotation.anchor.quote.trim()) {
    return { kind: "unchanged", changed: false, annotation };
  }

  const computedVersion =
    nextFileVersion?.trim() || (nextFileText !== null ? sha256HexUtf8(nextFileText) : "");

  if (
    nextFileText !== null &&
    annotation.fileVersion &&
    computedVersion &&
    annotation.fileVersion === computedVersion &&
    annotation.status !== "needs_relocate"
  ) {
    return { kind: "unchanged", changed: false, annotation };
  }

  const markNeedsRelocate = (
    reasonKind:
      | "needs_relocate_not_found"
      | "needs_relocate_ambiguous"
      | "needs_relocate_no_anchor",
  ): RelocationResult => {
    if (
      annotation.status === "needs_relocate" &&
      (!computedVersion || annotation.fileVersion === computedVersion)
    ) {
      return { kind: reasonKind, changed: false, annotation };
    }
    return {
      kind: reasonKind,
      changed: true,
      annotation: {
        ...annotation,
        fileVersion: computedVersion || annotation.fileVersion,
        status: "needs_relocate",
      },
    };
  };

  if (nextFileText === null) {
    return markNeedsRelocate("needs_relocate_not_found");
  }

  const quote = annotation.anchor.quote;
  if (!quote || !quote.trim()) {
    return markNeedsRelocate("needs_relocate_no_anchor");
  }

  const norm = normalizeLf(nextFileText);
  const { prefix, suffix } = annotation.anchor;

  const applyHit = (start: number, end: number): RelocationResult => {
    const nextLine = lineNumberAt(norm, start);
    const nextEndLine = lineNumberAt(norm, Math.max(start, end - 1));
    const nextPrefix = norm.slice(Math.max(0, start - CONTEXT_WINDOW_CHARS), start);
    const nextSuffix = norm.slice(end, Math.min(norm.length, end + CONTEXT_WINDOW_CHARS));
    const nextStatus: ReviewAnnotationStatus =
      annotation.status === "needs_relocate" ? "pending" : annotation.status;
    const nextVer = computedVersion || annotation.fileVersion;
    const changed =
      annotation.anchor.line !== nextLine ||
      annotation.anchor.endLine !== nextEndLine ||
      annotation.anchor.prefix !== nextPrefix ||
      annotation.anchor.suffix !== nextSuffix ||
      annotation.fileVersion !== nextVer ||
      annotation.status !== nextStatus;
    if (!changed) {
      return { kind: "unchanged", changed: false, annotation };
    }
    return {
      kind: "relocated",
      changed: true,
      annotation: {
        ...annotation,
        fileVersion: nextVer,
        status: nextStatus,
        anchor: {
          ...annotation.anchor,
          line: nextLine,
          endLine: nextEndLine,
          prefix: nextPrefix,
          suffix: nextSuffix,
        },
      },
    };
  };

  // Tier 1：完整前后上下文精确匹配
  if (prefix || suffix) {
    const fullNeedle = `${prefix}${quote}${suffix}`;
    const fullHits = findAllOccurrences(norm, fullNeedle);
    if (fullHits.length === 1) {
      const start = fullHits[0] + prefix.length;
      return applyHit(start, start + quote.length);
    }
    if (fullHits.length > 1) {
      return markNeedsRelocate("needs_relocate_ambiguous");
    }
  }

  // Tier 2：核心片段匹配 + 单侧上下文唯一消歧
  const quoteHits = findAllOccurrences(norm, quote);
  if (quoteHits.length === 1) {
    return applyHit(quoteHits[0], quoteHits[0] + quote.length);
  }
  if (quoteHits.length > 1) {
    const matchByWindow = (winLen: number): number | null => {
      const p = prefix ? prefix.slice(-winLen) : "";
      const s = suffix ? suffix.slice(0, winLen) : "";
      const pHits =
        p.length > 0
          ? quoteHits.filter((pos) => pos >= p.length && norm.slice(pos - p.length, pos) === p)
          : [];
      const sHits =
        s.length > 0
          ? quoteHits.filter(
              (pos) => norm.slice(pos + quote.length, pos + quote.length + s.length) === s,
            )
          : [];
      if (pHits.length === 1 && sHits.length === 1) {
        return pHits[0] === sHits[0] ? pHits[0] : -1;
      }
      if (pHits.length === 1 && sHits.length === 0) return pHits[0];
      if (sHits.length === 1 && pHits.length === 0) return sHits[0];
      return null;
    };
    const fullDisambig = matchByWindow(CONTEXT_WINDOW_CHARS);
    if (fullDisambig !== null && fullDisambig >= 0) {
      return applyHit(fullDisambig, fullDisambig + quote.length);
    }
    if (fullDisambig === null) {
      const nearDisambig = matchByWindow(12);
      if (nearDisambig !== null && nearDisambig >= 0) {
        return applyHit(nearDisambig, nearDisambig + quote.length);
      }
    }
    return markNeedsRelocate("needs_relocate_ambiguous");
  }

  // Tier 3：空白与简单行内标记折叠后的唯一匹配（仅在完全唯一时采信）
  const flexHits = findAllFlexibleRanges(norm, quote);
  if (flexHits.length === 1) {
    return applyHit(flexHits[0].start, flexHits[0].end);
  }
  if (flexHits.length > 1) {
    return markNeedsRelocate("needs_relocate_ambiguous");
  }

  return markNeedsRelocate("needs_relocate_not_found");
}

/** 批量对已加载文件映射执行重定位，返回更新后的完整列表与需要写回后端的差异补丁 */
export function relocateAnnotationList(
  annotations: readonly ReviewAnnotation[],
  filesByPath: Readonly<Record<string, { text: string | null; version?: string | null }>>,
): {
  annotations: ReviewAnnotation[];
  patches: ReviewAnnotationPatch[];
} {
  const nextList: ReviewAnnotation[] = [];
  const patches: ReviewAnnotationPatch[] = [];
  for (const ann of annotations) {
    const rel = ann.filePath.trim().replace(/\\/g, "/");
    if (!rel || !(rel in filesByPath)) {
      nextList.push(ann);
      continue;
    }
    const entry = filesByPath[rel];
    const res = relocateAnnotation(ann, entry.text, entry.version);
    nextList.push(res.annotation);
    if (res.changed) {
      patches.push({
        id: res.annotation.id,
        fileVersion: res.annotation.fileVersion,
        anchor: res.annotation.anchor,
        status: res.annotation.status,
      });
    }
  }
  return { annotations: nextList, patches };
}

// ===== 挑选可发条目、拼装 `.ccode/review-notes.md` 与发回防重 =====

/**
 * 按目标会话与当前候选挑选本次要发送的批注：
 * - `resolved`（已处理）不发送；
 * - 若存在 `pending` / `needs_relocate` 的未发新批注，默认发送全部未处理且尚未在当前候选发给该 `targetKey` 的条目；
 * - 若所有未处理条目在当前候选刚发给 `original`，用户随即切换到 `fresh` 新会话交接，
 *   则这批尚未发给 `fresh` 的条目全部纳入新会话清单，而切回 `original` 时识别为已投递、不重复发给原会话（A28）。
 */
export function selectAnnotationsForSendTarget(
  annotations: readonly ReviewAnnotation[],
  targetKey: string,
  candidateKey: string,
): {
  toSend: ReviewAnnotation[];
  alreadySentToTarget: ReviewAnnotation[];
} {
  const cleanTarget = targetKey.trim() || "original";
  const cleanCand = candidateKey.trim() || "unverified";
  const active = annotations.filter((a) => a.status !== "resolved");
  const toSend: ReviewAnnotation[] = [];
  const alreadySentToTarget: ReviewAnnotation[] = [];

  for (const ann of active) {
    const sentHere = ann.sendRecords.some(
      (r) =>
        r.targetKey === cleanTarget &&
        (r.candidateId ?? "unverified") === cleanCand,
    );
    if (sentHere && ann.status === "sent") {
      alreadySentToTarget.push(ann);
    } else {
      toSend.push(ann);
    }
  }
  return { toSend, alreadySentToTarget };
}

/** 计算发回防重幂等键 = 审阅锁候选 + 意见集合哈希 + 目标会话键（A28） */
export function computeReviewSendKey(opts: {
  candidateKey: string;
  annotations: readonly Pick<
    ReviewAnnotation,
    "id" | "filePath" | "fileVersion" | "comment" | "anchor"
  >[];
  overallNotes?: string | null;
  targetDraft?: string | null;
  targetKey: string;
}): string {
  const cand = opts.candidateKey.trim() || "unverified";
  const target = opts.targetKey.trim() || "original";
  const canonicalPayload = JSON.stringify({
    items: [...opts.annotations]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a) => ({
        id: a.id,
        file: a.filePath,
        ver: a.fileVersion,
        line: a.anchor.line ?? null,
        quote: a.anchor.quote,
        comment: a.comment.trim(),
      })),
    overall: (opts.overallNotes ?? "").trim(),
    draft: (opts.targetDraft ?? "").trim(),
  });
  const opinionHash = sha256HexUtf8(canonicalPayload).slice(0, 16);
  return `${cand}::${opinionHash}::${target}`;
}

const inFlightReviewSends = new Map<string, Promise<boolean>>();
const completedReviewSendKeys = new Set<string>();

/**
 * 同键在途合并与已完成防重（复用 T09 `coalesceStepKickoff` 思路）：
 * 连点或重复确认同一 `(候选, 意见集合, 目标)` 只会实际投递 1 次；投递失败会释放键以允许重试。
 */
export function coalesceReviewSendBack(
  sendKey: string,
  persistedDispatchedKeys: readonly string[],
  factory: () => Promise<boolean>,
  completedSet: Set<string> = completedReviewSendKeys,
): Promise<boolean> {
  const key = sendKey.trim();
  if (!key) return factory();
  if (completedSet.has(key) || persistedDispatchedKeys.includes(key)) {
    return Promise.resolve(false);
  }
  const existing = inFlightReviewSends.get(key);
  if (existing) return existing;
  const task = factory()
    .then((ok) => {
      if (ok) completedSet.add(key);
      return ok;
    })
    .finally(() => {
      if (inFlightReviewSends.get(key) === task) {
        inFlightReviewSends.delete(key);
      }
    });
  inFlightReviewSends.set(key, task);
  return task;
}

/**
 * 将结构化行级批注、总体意见（`review-notes.ts`）与本目标附言一起拼装为写入工作副本 `.ccode/review-notes.md` 的规范 Markdown。
 */
export function formatCombinedReviewNotesMd(opts: {
  stepName?: string | null;
  workspaceName?: string | null;
  versionNumber?: number | null;
  candidateId?: string | null;
  headCommit?: string | null;
  annotations: readonly ReviewAnnotation[];
  overallNotes?: string | null;
  targetDraft?: string | null;
}): string {
  const stepLabel = opts.stepName?.trim() || opts.workspaceName?.trim() || "当前步骤";
  const ver =
    typeof opts.versionNumber === "number" && opts.versionNumber >= 1
      ? Math.trunc(opts.versionNumber)
      : 1;
  const candShort =
    opts.candidateId?.trim().slice(0, 12) ||
    opts.headCommit?.trim().slice(0, 8) ||
    "未核验";

  const sections: string[] = [
    `# 审阅退回意见 · ${stepLabel} v${ver}`,
    "",
    `- 锁定候选：\`${candShort}\``,
  ];
  if (opts.workspaceName?.trim()) {
    sections.push(`- 目标工作区：\`${opts.workspaceName.trim()}\``);
  }

  if (opts.annotations.length > 0) {
    sections.push("", `## 行级批注（${opts.annotations.length} 条）`, "");
    opts.annotations.forEach((ann, idx) => {
      const srcLabel = REVIEW_ANNOTATION_SOURCE_LABEL[ann.source] ?? "批注";
      const loc = ann.filePath
        ? ann.anchor.line
          ? `\`${ann.filePath}:${ann.anchor.line}\``
          : `\`${ann.filePath}\``
        : "（全局）";
      const verTag = ann.fileVersion ? `（文件版本 \`${ann.fileVersion.slice(0, 8)}\`）` : "";
      const relocateWarn = ann.status === "needs_relocate" ? " ⚠️需重新核对位置" : "";
      sections.push(`${idx + 1}. **[${srcLabel}]** ${loc}${verTag}${relocateWarn}`);
      if (ann.anchor.quote.trim()) {
        const oneLine = ann.anchor.quote.replace(/\s+/g, " ").trim();
        sections.push(`   > 摘录：「${oneLine}」`);
      }
      if (ann.anchor.markPath) {
        sections.push(`   > 标注图：\`${ann.anchor.markPath}\``);
      }
      sections.push(`   - 修改意见：${ann.comment.trim()}`);
    });
  }

  const overall = (opts.overallNotes ?? "").trim();
  if (overall) {
    sections.push("", "## 总体意见", "", overall);
  }

  const draft = (opts.targetDraft ?? "").trim();
  if (draft) {
    sections.push("", "## 本次交接附言", "", draft);
  }

  return `${sections.join("\n").trim()}\n`;
}
