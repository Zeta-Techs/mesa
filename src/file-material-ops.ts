/**
 * 右栏与项目文件视图的新建、从对话创建 Markdown/CSV、另存为、资料导入三路分流与外链状态纯逻辑（R07 / V07A / V07B）。
 *
 * 与 `src-tauri/src/fs_tree/material_ops.rs` 保持伪二进制扩展名黑名单及回执状态镜像。
 */

export const NON_CREATABLE_BINARY_EXTS = [
  "docx", "doc", "docm", "dotx", "xlsx", "xls", "xlsm", "xlsb", "pptx", "ppt", "pptm", "ppsx",
  "odt", "ods", "odp", "pdf", "epub",
  "zip", "7z", "rar", "tar", "gz", "bz2", "xz", "tgz",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "tif", "mp3", "wav", "flac", "m4a",
  "ogg", "mp4", "mov", "avi", "mkv", "webm",
  "sqlite", "sqlite3", "db", "parquet", "feather", "npy", "npz", "pkl", "h5", "hdf5", "exe",
  "dll", "so", "dylib", "wasm",
] as const;

const BINARY_EXT_SET = new Set<string>(NON_CREATABLE_BINARY_EXTS);

export type FileCreateFormat = "md" | "csv" | "txt" | "folder";
export type FileCreateConflictPolicy = "reject" | "keep_both" | "overwrite";
export type MaterialImportMode = "copy" | "link" | "attach_once";
export type MaterialConflictPolicy = "skip" | "keep_both" | "overwrite";

export interface MaterialImportPreviewItemDto {
  sourcePath: string;
  name: string;
  exists: boolean;
  isDir: boolean;
  size: number;
  destPath: string;
  conflictKind: "none" | "same_content" | "different_content";
  alreadyLinked: boolean;
  suggestedResourceKind: string;
  error: string | null;
}

export interface MaterialImportItemReceiptDto {
  sourcePath: string;
  name: string;
  status: "copied" | "linked" | "skipped_identical" | "skipped_conflict" | "failed";
  targetPath: string | null;
  size: number;
  message: string;
}

export interface MaterialImportBatchResultDto {
  mode: string;
  items: MaterialImportItemReceiptDto[];
  succeededCount: number;
  skippedCount: number;
  failedCount: number;
  config?: unknown;
}

export interface ExternalLinkStatusDto {
  path: string;
  name: string;
  title: string;
  kind: string;
  isZotero: boolean;
  exists: boolean;
  size: number;
  modified: string | null;
  brokenReason: string | null;
}

/** 从对话选区或外部发起的「在右栏创建/另存文件」请求 */
export interface RightPaneCreateFileSeed {
  token: number;
  format: "md" | "csv" | "txt";
  suggestedName: string;
  initialContent: string;
  targetDir?: string | null;
  sourceLabel?: string;
}

export function lowerFileExtension(fileName: string): string {
  const trimmed = fileName.trim();
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot >= base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isNonCreatableBinaryExt(fileName: string): boolean {
  const ext = lowerFileExtension(fileName);
  return ext.length > 0 && BINARY_EXT_SET.has(ext);
}

/** 校验空白新建或从文本创建的文件名：拦截路径分隔符、非法字符与无模板伪二进制格式 */
export function validateCreatableTextFilename(fileName: string): string | null {
  const trimmed = fileName.trim();
  if (!trimmed) return "请输入文件名";
  if (trimmed === "." || trimmed === "..") return "文件名无效";
  if (/[\\/:*?"<>|]/.test(trimmed)) return "文件名不能包含路径分隔符或特殊符号（\\ / : * ? \" < > |）";
  if (isNonCreatableBinaryExt(trimmed)) {
    const ext = lowerFileExtension(trimmed);
    return `不能直接创建空白或纯文本伪装的 .${ext} 二进制文件（外部软件打开会提示文件损坏）。请改建 Markdown（.md）或 CSV（.csv），或从已有模板另存`;
  }
  return null;
}

/** 校验「另存为」目标文件名：有文本覆写时等同新建文本文件；原样字节复制时禁止跨后缀伪装二进制容器 */
export function validateSaveAsFilename(
  srcPath: string,
  targetName: string,
  hasTextOverride: boolean,
): string | null {
  if (hasTextOverride) return validateCreatableTextFilename(targetName);
  const trimmed = targetName.trim();
  if (!trimmed) return "请输入另存文件名";
  if (trimmed === "." || trimmed === "..") return "文件名无效";
  if (/[\\/:*?"<>|]/.test(trimmed)) return "文件名不能包含路径分隔符或特殊符号";
  if (isNonCreatableBinaryExt(trimmed)) {
    const srcExt = lowerFileExtension(srcPath);
    const dstExt = lowerFileExtension(trimmed);
    if (srcExt !== dstExt) {
      return `不能直接修改扩展名将文件另存为 .${dstExt} 二进制格式（会产生损坏伪文件）`;
    }
  }
  return null;
}

/** 用户在对应预设格式下未写扩展名时自动补齐对应后缀；若用户显式写了后缀则保留以便校验拦截伪二进制 */
export function ensureFormatExtension(rawName: string, format: FileCreateFormat): string {
  const trimmed = rawName.trim();
  if (!trimmed || format === "folder") return trimmed;
  if (lowerFileExtension(trimmed)) return trimmed;
  return `${trimmed}.${format}`;
}

/** 根据对话文本首行生成安全的默认文件名主干 */
export function suggestStemFromChatText(text: string, fallback: string): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.replace(/^[#>*\-\d.\s|`]+/, "").trim())
      .find((l) => l.length > 0) ?? "";
  const cleaned = firstLine
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 28);
  return cleaned || fallback;
}

function escapeCsvCell(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (/[",\n]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

/** 将 DOM `<table>` 转为标准 RFC 4180 CSV 文本 */
export function tableToCsv(table: {
  rows: ArrayLike<{ cells: ArrayLike<{ textContent: string | null }> }>;
}): string {
  const lines: string[] = [];
  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    if (!row) continue;
    const cells: string[] = [];
    for (let c = 0; c < row.cells.length; c++) {
      const cell = row.cells[c];
      cells.push(escapeCsvCell(cell?.textContent ?? ""));
    }
    if (cells.length > 0) lines.push(cells.join(","));
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/** 若选中文本是 GFM 管道表格，将其解析为标准 CSV；否则返回 null */
export function markdownTableToCsv(text: string): string | null {
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.includes("|"));
  if (rawLines.length < 2) return null;
  const parseRow = (line: string): string[] => {
    let body = line;
    if (body.startsWith("|")) body = body.slice(1);
    if (body.endsWith("|")) body = body.slice(0, -1);
    return body.split("|").map((cell) => cell.trim());
  };
  const dividerRe = /^:?-{2,}:?$/;
  const dataRows = rawLines
    .map(parseRow)
    .filter((cells) => cells.length > 0 && !cells.every((c) => dividerRe.test(c)));
  if (dataRows.length === 0) return null;
  return `${dataRows.map((cells) => cells.map(escapeCsvCell).join(",")).join("\n")}\n`;
}

/** 从批量导入回执中提取失败项的原始路径，供「仅重试失败项」精准重跑而不重复复制已成功项 */
export function failedSourcePathsForRetry(
  result: MaterialImportBatchResultDto | null | undefined,
): string[] {
  if (!result) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of result.items) {
    if (item.status === "failed" && item.sourcePath && !seen.has(item.sourcePath)) {
      seen.add(item.sourcePath);
      out.push(item.sourcePath);
    }
  }
  return out;
}

export function summarizeMaterialSources(
  localFileCount: number,
  externalLinks: readonly Pick<ExternalLinkStatusDto, "exists" | "isZotero">[],
): {
  localCount: number;
  linkedCount: number;
  healthyLinkedCount: number;
  brokenLinkedCount: number;
  zoteroLinkedCount: number;
} {
  let healthyLinkedCount = 0;
  let brokenLinkedCount = 0;
  let zoteroLinkedCount = 0;
  for (const link of externalLinks) {
    if (link.exists) healthyLinkedCount += 1;
    else brokenLinkedCount += 1;
    if (link.isZotero) zoteroLinkedCount += 1;
  }
  return {
    localCount: Math.max(0, localFileCount),
    linkedCount: externalLinks.length,
    healthyLinkedCount,
    brokenLinkedCount,
    zoteroLinkedCount,
  };
}

export function formatMaterialBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

type RightPaneCreateFileListener = (seed: RightPaneCreateFileSeed) => void;
const rightPaneCreateFileListeners = new Set<RightPaneCreateFileListener>();
let createFileTokenSeq = 1;

/** 请求当前活动右栏「文件」模块打开预填好内容的「新建 Markdown / CSV / 文本」弹窗（不静默写盘）。 */
export function requestRightPaneCreateFile(
  seed: Omit<RightPaneCreateFileSeed, "token">,
): RightPaneCreateFileSeed {
  const full: RightPaneCreateFileSeed = {
    ...seed,
    token: Date.now() * 100 + (createFileTokenSeq++ % 100),
  };
  for (const fn of rightPaneCreateFileListeners) {
    fn(full);
  }
  return full;
}

export function subscribeRightPaneCreateFile(
  listener: RightPaneCreateFileListener,
): () => void {
  rightPaneCreateFileListeners.add(listener);
  return () => {
    rightPaneCreateFileListeners.delete(listener);
  };
}

