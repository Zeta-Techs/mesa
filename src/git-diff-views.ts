/**
 * 改动面板多文件连续通读、大差异保护与提交记录展示纯逻辑（tests/git-diff-views.test.ts）：
 * - 改动文件过多或增删总行数过大时判定为「大型差异」，默认保持全收起防卡顿；
 * - 一次性展开上限 `BULK_EXPAND_CAP` 避免数百文件同时渲染撑爆视图；
 * - 统一把 git 提交时间戳折成简洁中文相对时间，不受系统 git 语言环境影响。
 */

/** 触发「大型差异」保护提示的阈值 */
export const LARGE_DIFF_FILE_THRESHOLD = 25;
export const LARGE_DIFF_LINE_THRESHOLD = 1500;

/** 点击「展开全部」时单次最多展开的文件数（防止上百个文件同时渲染卡顿） */
export const BULK_EXPAND_CAP = 12;

export function isLargeDiff(
  fileCount: number,
  totalAdd: number,
  totalDel: number,
): boolean {
  return (
    fileCount >= LARGE_DIFF_FILE_THRESHOLD ||
    totalAdd + totalDel >= LARGE_DIFF_LINE_THRESHOLD
  );
}

/** 切换某个文件路径在已展开集合里的状态（支持同时展开多个文件连续阅读） */
export function toggleExpandedPath(
  current: ReadonlySet<string>,
  path: string,
): Set<string> {
  const next = new Set(current);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  return next;
}

/** 过滤掉当前文件列表中已不存在的路径，避免陈旧展开态滞留 */
export function pruneExpandedPaths(
  current: ReadonlySet<string>,
  livePaths: readonly string[],
): Set<string> {
  const live = new Set(livePaths);
  const next = new Set<string>();
  for (const p of current) {
    if (live.has(p)) next.add(p);
  }
  return next;
}

/** 计算本次「展开全部」实际要展开的前 N 个路径（受 BULK_EXPAND_CAP 保护） */
export function pickBulkExpandPaths(
  visiblePaths: readonly string[],
  cap = BULK_EXPAND_CAP,
): string[] {
  return visiblePaths.slice(0, Math.max(1, cap));
}

/** 改动面板文件列表呈现偏好键：list（按状态分组） / tree（按目录树折叠） */
export const DIFF_FILE_VIEW_MODE_KEY = "ccode.gitPanel.fileViewMode";
export type DiffFileViewMode = "list" | "tree";

export interface DiffTreeDirNode<T> {
  kind: "dir";
  path: string;
  name: string;
  children: DiffTreeNode<T>[];
  fileCount: number;
}

export interface DiffTreeFileNode<T> {
  kind: "file";
  path: string;
  name: string;
  file: T;
}

export type DiffTreeNode<T> = DiffTreeDirNode<T> | DiffTreeFileNode<T>;

interface MutableDir<T> {
  name: string;
  path: string;
  dirs: Map<string, MutableDir<T>>;
  files: DiffTreeFileNode<T>[];
}

function finalizeTreeDir<T>(dir: MutableDir<T>): DiffTreeDirNode<T> {
  const dirChildren = [...dir.dirs.values()]
    .map(finalizeTreeDir)
    .sort((a, b) => a.name.localeCompare(b.name));
  const fileChildren = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
  let node: DiffTreeDirNode<T> = {
    kind: "dir",
    path: dir.path,
    name: dir.name,
    children: [...dirChildren, ...fileChildren],
    fileCount:
      dirChildren.reduce((sum, d) => sum + d.fileCount, 0) + fileChildren.length,
  };
  // 合并单子目录链（如 src -> components 合成 src/components），窄栏下省缩进
  while (node.children.length === 1 && node.children[0]!.kind === "dir") {
    const only = node.children[0] as DiffTreeDirNode<T>;
    node = {
      kind: "dir",
      path: only.path,
      name: `${node.name}/${only.name}`,
      children: only.children,
      fileCount: only.fileCount,
    };
  }
  return node;
}

/** 将改动文件清单组织成按目录层级折叠的文件树（单子目录自动合并，文件夹在前、文件在后） */
export function buildDiffFileTree<T extends { path: string }>(
  files: readonly T[],
): DiffTreeNode<T>[] {
  const root: MutableDir<T> = { name: "", path: "", dirs: new Map(), files: [] };
  for (const file of files) {
    const norm = file.path.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = norm.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let cur = root;
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      acc = acc ? `${acc}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: acc, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    const base = parts[parts.length - 1]!;
    cur.files.push({ kind: "file", path: file.path, name: base, file });
  }
  const topDirs = [...root.dirs.values()]
    .map(finalizeTreeDir)
    .sort((a, b) => a.name.localeCompare(b.name));
  const topFiles = [...root.files].sort((a, b) => a.name.localeCompare(b.name));
  return [...topDirs, ...topFiles];
}

/** 按文件树的视觉遍历顺序平铺出文件数组（让宽栏左侧连续差异流与右侧树顺序一致） */
export function flattenDiffTreeFiles<T>(nodes: readonly DiffTreeNode<T>[]): T[] {
  const out: T[] = [];
  const walk = (list: readonly DiffTreeNode<T>[]) => {
    for (const node of list) {
      if (node.kind === "file") out.push(node.file);
      else walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/** 简洁中文相对时间（如「刚刚」「13 分钟前」「2 小时前」「5 天前」） */
export function formatCommitAgeZh(
  unixSeconds: number,
  fallback = "",
  nowMs = Date.now(),
): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return fallback;
  const diffSec = Math.max(0, Math.floor(nowMs / 1000 - unixSeconds));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  const years = Math.floor(days / 365);
  return `${years} 年前`;
}
