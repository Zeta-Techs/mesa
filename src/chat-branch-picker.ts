/**
 * 新对话输入框「分支 / 工作树」选择器纯逻辑（与 DOM / Tauri 解耦，配 tests/chat-branch-picker.test.ts）。
 * 规则：
 * - 随手聊与裸主目录不查 git，不露分支芯片；
 * - 已有工作树全部可直接点选切入对应目录（主目录排最前、当前目录其次）；
 * - 尚未建工作树的本地分支点选后由调用方调用 `coding_create_worktree(Local)` 挂独立工作树，绝不原地切主目录；
 * - 底部「在新工作树中开始」留空分支名时自动生成不冲突的 `chat/MMdd-HHmm` 分支名。
 */
import type { CodingOverviewDto } from "./types.ts";
import { abbrevHome, pathWithin, samePath } from "./path-utils.ts";
import { isScratchCwd } from "./quick-chat.ts";
import { branchNameProblem } from "./coding-team.ts";

export interface BranchPickerWorktreeRow {
  path: string;
  branch: string;
  isPrimary: boolean;
  isBase: boolean;
  dirty: boolean;
  dirtyCount: number;
  detached: boolean;
  current: boolean;
  /** 关联工作树的简洁展示路径（相对主仓优先，否则折 ~） */
  pathLabel: string;
}

export interface BranchPickerLocalRow {
  name: string;
  isBase: boolean;
  ahead: number;
  behind: number;
}

export interface BranchPickerModel {
  repoPath: string;
  repoName: string;
  baseBranch: string;
  currentWorktree: BranchPickerWorktreeRow | null;
  activeLabel: string;
  inLinkedWorktree: boolean;
  worktrees: BranchPickerWorktreeRow[];
  unattachedBranches: BranchPickerLocalRow[];
  totalCount: number;
}

/** 只有明确落在具体项目或普通文件夹时才查 Git（跳过随手聊与主目录） */
export function shouldLoadBranchPicker(
  cwd: string,
  homeDir: string,
  isWindows = false,
): boolean {
  const raw = cwd.trim();
  if (!raw || raw === "~") return false;
  if (homeDir && samePath(raw, homeDir, isWindows)) return false;
  if (isScratchCwd(raw, isWindows)) return false;
  return true;
}

/** 把绝对路径转成下拉列表里易读的短路径：落在主仓内部时写相对段（如 `.claude/worktrees/…`），否则折 `~` */
export function formatWorktreePathLabel(
  wtPath: string,
  repoPath: string,
  homeDir: string,
  isWindows = false,
): string {
  const normWt = wtPath.replace(/[\\/]+$/, "");
  const normRepo = repoPath.replace(/[\\/]+$/, "");
  if (normRepo && !samePath(normWt, normRepo, isWindows) && pathWithin(normWt, normRepo, isWindows)) {
    const rel = normWt.slice(normRepo.length).replace(/^[\\/]+/, "");
    if (rel) return rel;
  }
  return homeDir ? abbrevHome(normWt, homeDir, isWindows) : normWt;
}

function repoBaseName(repoPath: string): string {
  return repoPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || repoPath;
}

/** 找出 cwd 当前所在的工作树：精确匹配优先，否则取嵌套最深的一棵 */
function findCurrentWorktreePath(
  overview: CodingOverviewDto,
  cwd: string,
  isWindows: boolean,
): string | null {
  let best: string | null = null;
  for (const wt of overview.worktrees) {
    if (samePath(wt.path, cwd, isWindows)) return wt.path;
    if (pathWithin(cwd, wt.path, isWindows)) {
      if (!best || wt.path.length > best.length) best = wt.path;
    }
  }
  return best;
}

/** 组装分支与工作树菜单模型：已有工作树在上、未建工作树的本地分支在下，支持按关键词过滤 */
export function buildBranchPickerModel(
  overview: CodingOverviewDto,
  cwd: string,
  homeDir: string,
  isWindows = false,
  query = "",
): BranchPickerModel {
  const currentPath = findCurrentWorktreePath(overview, cwd, isWindows);
  const allWorktrees: BranchPickerWorktreeRow[] = overview.worktrees.map((w) => ({
    path: w.path,
    branch: w.detached ? "游离 HEAD" : w.branch || overview.baseBranch || "HEAD",
    isPrimary: w.isPrimary,
    isBase: w.isBase,
    dirty: w.dirty,
    dirtyCount: w.dirtyCount ?? 0,
    detached: w.detached,
    current: currentPath !== null && samePath(w.path, currentPath, isWindows),
    pathLabel: formatWorktreePathLabel(w.path, overview.repoPath, homeDir, isWindows),
  }));

  allWorktrees.sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    if (a.current !== b.current) return a.current ? -1 : 1;
    return a.branch.localeCompare(b.branch);
  });

  const allUnattached: BranchPickerLocalRow[] = overview.branches
    .filter((b) => !b.worktreePath)
    .map((b) => ({
      name: b.name,
      isBase: b.isBase,
      ahead: b.ahead,
      behind: b.behind,
    }))
    .sort((a, b) => {
      if (a.isBase !== b.isBase) return a.isBase ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  const q = query.trim().toLowerCase();
  const worktrees = q
    ? allWorktrees.filter(
        (w) =>
          w.branch.toLowerCase().includes(q) ||
          w.pathLabel.toLowerCase().includes(q),
      )
    : allWorktrees;
  const unattachedBranches = q
    ? allUnattached.filter((b) => b.name.toLowerCase().includes(q))
    : allUnattached;

  const currentWorktree = allWorktrees.find((w) => w.current) ?? allWorktrees.find((w) => w.isPrimary) ?? null;

  return {
    repoPath: overview.repoPath,
    repoName: repoBaseName(overview.repoPath),
    baseBranch: overview.baseBranch || "main",
    currentWorktree,
    activeLabel: currentWorktree?.branch || overview.baseBranch || "HEAD",
    inLinkedWorktree: Boolean(currentWorktree && !currentWorktree.isPrimary),
    worktrees,
    unattachedBranches,
    totalCount: allWorktrees.length + allUnattached.length,
  };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 留空分支名时自动起一个不与现有本地分支撞车的短名（如 `chat/1204-1305`） */
export function suggestNewChatBranch(
  existingBranches: readonly string[],
  now: Date = new Date(),
): string {
  const taken = new Set(existingBranches.map((b) => b.toLowerCase()));
  const base = `chat/${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}-${Date.now() % 10000}`;
}

/** 校验自定义分支名：留空返回 null（代表使用自动建议名），非空走 Git 分支名规则 */
export function validateNewChatBranch(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return branchNameProblem(trimmed);
}
