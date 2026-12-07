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
