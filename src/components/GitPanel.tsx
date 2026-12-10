import { memo, useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  ClipboardCheck,
  FileText,
  FolderGit2,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  MessageSquarePlus,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  TriangleAlert,
  X,
} from "lucide-react";
import type {
  ArtifactEntryDto,
  GitCommitResultDto,
  GitFileDto,
  GitStatusDto,
  WorkspaceDiffDto,
} from "../types";
import {
  Checkbox,
  compactPrimaryActionClass,
  EmptyState,
  fieldClass,
  FoldMark,
  hoverRevealClass,
  LoadingRows,
  InlineNotice,
  primaryActionClass,
  secondaryActionClass,
} from "./PageFrame";
import { confirmDialog } from "./ConfirmDialog";
import ImagePairView, { isImagePath } from "./ImagePairView";
import GitWorktreeMergeBar from "./GitWorktreeMergeBar";
import type { WorktreeMergeTarget } from "../collab-desk-layout";
import { useAppStore } from "../store";
import { defaultCommitMessage } from "../git-commit-message";
import { GitInstallOffer } from "../dep-install";
import { FileTypeGlyph } from "./FileTypeMark";
import DiffFileTree, { DIFF_STATUS_TEXT, DiffActiveFileBar, DiffStatusGlyph, DiffTreeCompactRow } from "./DiffFileTree";
import { groupFilesByStatus, statusBadgeTitle } from "../git-status-groups";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import { joinRepoPath, pathWithin, previewRoot, relativeUnder, revealFolderLabel, samePath } from "../path-utils";
import { fileExt } from "../project-files";
import { diffLineNumbers, hunkLabel, pairIntraline, parseHunkHeader } from "../diff-intraline";
import { gitPanelPollIntervalMs, usePolling } from "../polling";
import {
  formatDiffReviewComments,
  type DiffReviewComment,
  type SessionTouchedFile,
} from "../right-pane";
import {
  BULK_EXPAND_CAP,
  DIFF_FILE_VIEW_MODE_KEY,
  buildDiffFileTree,
  flattenDiffTreeFiles,
  formatCommitAgeZh,
  isLargeDiff,
  pickBulkExpandPaths,
  pruneExpandedPaths,
  toggleExpandedPath,
  type DiffFileViewMode,
} from "../git-diff-views";
import { buildTurnDiffCache, resolveTurnDiffFocus, type TurnDiffViewData } from "../turn-diff";

/** 提货单里 Mesa 可直接预览的文件后缀（除压缩包/未知二进制外均可就地看） */
const PREVIEWABLE_ARTIFACT_EXTS = new Set([
  "pdf", "docx", "xlsx", "xlsm", "xls", "ods", "csv", "tsv",
  "pptx", "pptm", "ppsx", "potx", "ipynb",
  "png", "jpg", "jpeg", "gif", "webp", "svg",
  "md", "markdown", "qmd", "txt", "json", "yaml", "yml", "toml", "xml", "html", "htm", "tex", "bib",
  "mp3", "wav", "m4a", "mp4", "mov", "webm",
]);

function isArtifactPreviewable(path: string): boolean {
  return PREVIEWABLE_ARTIFACT_EXTS.has(fileExt(path));
}

function fileChangeSig(f: GitFileDto | undefined): string {
  return f ? `${f.status}|${f.additions ?? ""}|${f.deletions ?? ""}` : "";
}

interface GitFileDiffDto {
  text: string;
  binary: boolean;
  truncated: boolean;
}

type DiffViewScope = "working" | "branch" | "commit" | "turn";

interface GitBranchDiffDto {
  baseBranch: string;
  mergeBase: string;
  availableBases: string[];
  files: GitFileDto[];
  totalAdd: number;
  totalDel: number;
}

interface GitRecentCommitDto {
  hash: string;
  shortHash: string;
  subject: string;
  relativeTime: string;
  timestamp: number;
  author: string;
}

interface GitCommitListDto {
  totalCount: number;
  commits: GitRecentCommitDto[];
}

interface GitCommitFilesDto {
  commit: string;
  files: GitFileDto[];
  totalAdd: number;
  totalDel: number;
}

interface FileDiffEntry {
  detail: GitFileDiffDto | null;
  hunks: GitHunkDto[] | null;
  hunksStaged: boolean;
  loading: boolean;
  error: string | null;
  sig: string;
}

/** 逐 hunk 验收 v1：未提交改动的单块补丁（含完整文件头，后端可直接 git apply） */
interface GitHunkDto {
  index: number;
  header: string;
  patch: string;
}

interface GitFileHunksDto {
  hunks: GitHunkDto[];
  staged: boolean;
}

/** hunk patch 去掉文件头与 @@ 行，只留展示用内容行；空新文件无 @@ 时返回空数组 */
function hunkBodyLines(patch: string): string[] {
  const lines = patch.split("\n");
  const at = lines.findIndex((l) => l.startsWith("@@"));
  if (at < 0) return [];
  const body = lines.slice(at + 1);
  if (body.length > 0 && body[body.length - 1] === "") body.pop();
  return body;
}

/**
 * diff 正文（2026-10-26 对照 Claude 桌面版重排）：每行 = 左缘色条 · 行号 · +/- 标记 · 正文四列，
 * 增删只铺淡底 + 左缘一道语义色，正文保持阅读色；长行折行（窄栏里每块各带一条横向滚动条没法读，2026-10-23 用户），
 * 折下来的行对齐正文列；行号与标记不进复制；成对的删加行标出改了的那一段（diff-intraline.ts pairIntraline）。
 * start 给了是逐块正文（@@ 已去掉），不给是整段 diff 文本
 */
function DiffBody({
  lines,
  start,
  filePath,
  canComment = false,
  comments,
  draftKey = null,
  draftText = "",
  onStartComment,
  onDraftTextChange,
  onSaveComment,
  onCancelComment,
  onRemoveComment,
}: {
  lines: readonly string[];
  start?: { oldStart: number; newStart: number };
  filePath?: string;
  canComment?: boolean;
  comments?: readonly DiffReviewComment[];
  draftKey?: string | null;
  draftText?: string;
  onStartComment?: (key: string) => void;
  onDraftTextChange?: (text: string) => void;
  onSaveComment?: (item: { lineNumber: number | null; lineText: string }) => void;
  onCancelComment?: () => void;
  onRemoveComment?: (id: string) => void;
}) {
  const marks = pairIntraline(lines);
  const numbers = diffLineNumbers(lines, start);
  const digits = Math.max(2, ...numbers.map((n) => (n == null ? 0 : String(n).length)));
  const fileComments = filePath && comments?.length ? comments.filter((c) => c.file === filePath) : [];
  const commentImeRef = useRef(createImeLock());
  useEffect(() => () => commentImeRef.current.dispose(), []);
  return (
    <div className="py-1 font-mono text-xs leading-5">
      {lines.map((line, index) => {
        const key = `${index}:${line.slice(0, 24)}`;
        const n = numbers[index];
        if (n == null) {
          // 文件头 / 「\ No newline」等：整行弱化，不占行号列
          const hunk = line.startsWith("@@") ? hunkLabel(line) : null;
          return (
            <div
              key={key}
              className={`whitespace-pre-wrap pr-2 pl-[calc(0.5rem+3px)] [overflow-wrap:anywhere] ${hunk ? "bg-inset text-l3" : "text-l4"}`}
              title={hunk ? line : undefined}
            >
              {hunk ? (hunk.context ? `${hunk.line} · ${hunk.context}` : hunk.line) : line || " "}
            </div>
          );
        }
        const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : "ctx";
        const text = line.slice(1);
        const mark = marks.get(index);
        const lineCommentKey = filePath ? `${filePath}:${start?.newStart ?? 0}:${n}:${index}` : null;
        const editingHere = Boolean(canComment && lineCommentKey && draftKey === lineCommentKey);
        const lineComments = fileComments.filter((c) => c.line === n);
        return (
          <div key={key}>
            <div
              className={`group/line flex ${kind === "add" ? "bg-diff-add-bg" : kind === "del" ? "bg-diff-del-bg" : ""}`}
            >
              <span
                aria-hidden="true"
                className={`w-[3px] shrink-0 ${kind === "add" ? "bg-add" : kind === "del" ? "bg-del" : ""}`}
              />
              <span
                className="relative shrink-0 select-none pr-2 pl-1.5 text-right text-l4 tabular-nums"
                style={{ width: `calc(${digits}ch + 0.875rem)` }}
              >
                {n}
                {canComment && lineCommentKey && onStartComment && (
                  <button
                    type="button"
                    onClick={() => onStartComment(lineCommentKey)}
                    title={`在第 ${n} 行添加修改批注`}
                    aria-label={`在第 ${n} 行添加批注`}
                    className="absolute inset-y-0 left-0.5 my-auto flex size-4 items-center justify-center rounded-sm bg-raised text-l2 opacity-0 transition-opacity hover:bg-seg-sel hover:text-l1 group-hover/line:opacity-100 focus-visible:opacity-100"
                  >
                    <Plus size={10} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                )}
              </span>
              <span
                aria-hidden="true"
                className={`w-[2ch] shrink-0 select-none ${kind === "add" ? "text-add" : kind === "del" ? "text-del" : ""}`}
              >
                {kind === "add" ? "+" : kind === "del" ? "-" : ""}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap pr-2 text-l2 [overflow-wrap:anywhere]">
                {mark ? (
                  <>
                    {text.slice(0, mark[0])}
                    <span className={kind === "add" ? "ccode-diff-hl-add" : "ccode-diff-hl-del"}>
                      {text.slice(mark[0], mark[1])}
                    </span>
                    {text.slice(mark[1])}
                  </>
                ) : (
                  text || " "
                )}
              </span>
            </div>
            {lineComments.map((comment) => (
              <div
                key={comment.id}
                className="flex items-start gap-2 border-y border-warn-text/20 bg-warn/10 px-2.5 py-1.5 font-sans text-xs text-l2"
              >
                <MessageSquarePlus size={12} strokeWidth={1.8} className="mt-0.5 shrink-0 text-warn-text" aria-hidden="true" />
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{comment.text}</span>
                {onRemoveComment && (
                  <button
                    type="button"
                    onClick={() => onRemoveComment(comment.id)}
                    title="删除这条批注"
                    aria-label="删除批注"
                    className="flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <X size={11} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
            {editingHere && onDraftTextChange && onSaveComment && onCancelComment && (
              <div className="flex items-center gap-1.5 border-y border-field bg-strip px-2.5 py-1.5 font-sans">
                <input
                  autoFocus
                  value={draftText}
                  onChange={(e) => onDraftTextChange(e.target.value)}
                  onCompositionStart={commentImeRef.current.onCompositionStart}
                  onCompositionEnd={commentImeRef.current.onCompositionEnd}
                  onKeyDown={(e) => {
                    if (commentImeRef.current.blocksKey(e)) return;
                    if (e.key === "Enter" && draftText.trim()) {
                      e.preventDefault();
                      onSaveComment({ lineNumber: n, lineText: text.trim() });
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      onCancelComment();
                    }
                  }}
                  placeholder={`对第 ${n} 行写修改意见，Enter 保存`}
                  aria-label={`第 ${n} 行修改批注`}
                  className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
                />
                <button
                  type="button"
                  disabled={!draftText.trim()}
                  onClick={() => onSaveComment({ lineNumber: n, lineText: text.trim() })}
                  className="h-7 shrink-0 rounded-md bg-cta px-2.5 text-xs font-medium text-cta-text transition-colors hover:brightness-110 disabled:opacity-40"
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={onCancelComment}
                  className="h-7 shrink-0 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  取消
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** 面板宽到这么多才把文件列放到 diff 右边（左 diff 至少四百来像素 + 右列 w-44） */
const SPLIT_MIN_WIDTH = 640;

/** 看 diff 时右边文件列收起与否（localStorage） */
const LIST_COLLAPSED_KEY = "ccode.gitPanel.listCollapsed";

/** 左右分栏时右侧目录/文件树宽度（像素，localStorage 持久化） */
const RAIL_WIDTH_KEY = "ccode.gitPanel.railWidth";
const RAIL_MIN_WIDTH = 136;
const RAIL_MAX_WIDTH = 460;
const LEFT_MIN_WIDTH = 160;

function clampRailWidth(desired: number, panelWidth: number): number {
  const max = panelWidth > 0
    ? Math.max(RAIL_MIN_WIDTH, Math.min(RAIL_MAX_WIDTH, panelWidth - LEFT_MIN_WIDTH))
    : RAIL_MAX_WIDTH;
  return Math.max(RAIL_MIN_WIDTH, Math.min(max, Math.round(desired)));
}

/** 路径分级：目录段弱化、文件名加粗（扫视找文件名不费力） */
function PathLabel({ path, status }: { path: string; status: string }) {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dir = idx >= 0 ? path.slice(0, idx + 1) : "";
  const base = idx >= 0 ? path.slice(idx + 1) : path;
  return (
    <span className="min-w-0 flex-1 truncate font-sans text-[12.5px]">
      {dir && <span className="text-l3">{dir}</span>}
      <span className={`font-medium ${DIFF_STATUS_TEXT[status] ?? "text-l1"}`}>
        {base}
      </span>
    </span>
  );
}

/** 内联 diff 渲染行数上限：超出只渲染前 N 行并提示，防超大 diff 的全量 span 拖垮面板 */
const DIFF_LINE_CAP = 2000;

/** 产物大小的人类可读格式（与 ProjectGroup 的 formatSize 同规则） */
function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** 文件类型符号图标（固定识别色，浅色自动压暗；与 FileTypeMark 同一套） */
function FileTypeBadge({ path }: { path: string }) {
  return (
    <span aria-hidden="true" className="flex h-4 w-4 shrink-0 items-center justify-center">
      <FileTypeGlyph path={path} size={15} />
    </span>
  );
}

/** 改动面板上报给终端页的状态摘要：标签条变更芯片（改动数 + 分支 + 快速保存）与页签徽标共用 */
export interface GitSummary {
  add: number;
  del: number;
  isRepo: boolean;
  branch: string;
  /** 领先/落后远程的提交数（状态条「⇧ 推送」按 ahead 决定是否出现） */
  ahead: number;
  behind: number;
  /** 任务工作区视图（提交时 paths 传 null 全量提交，与面板「保存到历史」同口径） */
  inWorkspace: boolean;
  files: GitFileDto[];
}

/**
 * 改动面板：活动标签 cwd 的 git 状态（8s 轮询）+ 提交/推送。
 * 输入提交信息时直接使用；留空点击则用本地规则生成默认信息。显式点击即视为用户同意，不再二次确认。
 */
function GitPanel({
  cwd,
  visible,
  panelOpen = true,
  activeWork = false,
  refreshKey,
  onTotals,
  onOpenFile,
  onOpenReview,
  onOpenPr,
  worktreeMerge,
  onWorktreeRemoved,
  onInsertToChat,
  recentTouchedFiles,
  readOnly = false,
}: {
  cwd: string;
  /** 页面可见时轮询；不可见时暂停轮询 */
  visible: boolean;
  /** 改动面板自身是否正展开给用户看；缺省 true（会话页等独立挂载）；工作台收起右栏或切到别的标签时传 false */
  panelOpen?: boolean;
  /** 是否有运行中的标签页（可能执行 git commit 等不触发非 .git 文件监听的操作） */
  activeWork?: boolean;
  /** 外部刷新信号（如 fs-changed 文件监听事件），变化时立即刷新 */
  refreshKey?: number;
  onTotals: (t: GitSummary) => void;
  /** 从改动行打开文件到右侧文件查看面板；缺省时回落 previewReq */
  onOpenFile?: (absPath: string) => void;
  /** 工作区任务进入全宽审阅；普通仓库不显示入口。 */
  onOpenReview?: (cwd: string, runId?: string | null) => void;
  /** 编程工作树推送成功后打开 PR；缺省不渲染。GitPanel 不识别 GitHub。 */
  onOpenPr?: (cwd: string) => void | Promise<void>;
  /** 独立分支工作树一键合回主分支与顺手清理（协作桌 / 编程工作树共用） */
  worktreeMerge?: WorktreeMergeTarget | null;
  /** 独立分支工作树删除成功回调（收起已失效栏位并切回主仓） */
  onWorktreeRemoved?: (worktreePath: string, repoPath: string) => void;
  /** 把 Diff 行级评审批注发回主对话输入框 */
  onInsertToChat?: (text: string) => void;
  /** 非 Git 目录下兜底展示本次对话修改过的文件 */
  recentTouchedFiles?: readonly SessionTouchedFile[];
  /** 会话页只展示当前项目状态，不允许从历史上下文提交或推送。 */
  readOnly?: boolean;
}) {
  const [status, setStatus] = useState<GitStatusDto | null>(null);
  /** 活动标签 cwd 落在工作区里时为任务累计 diff（W3），否则为 null */
  const [wsDiff, setWsDiff] = useState<WorkspaceDiffDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState<"commit" | "push" | "abort" | null>(
    null,
  );
  const [output, setOutput] = useState<{
    phase: "push" | "error";
    text: string;
  } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // 提货单（§11.3 机制五）：仅工作区任务视图加载；产物本体不进 git，清单随提交传递
  const [artifacts, setArtifacts] = useState<ArtifactEntryDto[]>([]);
  const [registering, setRegistering] = useState(false);
  // 提货单产物「查看」：复用文件预览链路
  const setPreviewReq = useAppStore((s) => s.setPreviewReq);
  const setPage = useAppStore((s) => s.setPage);
  const diffFocusReq = useAppStore((s) => s.diffFocusReq);
  const setDiffFocusReq = useAppStore((s) => s.setDiffFocusReq);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const expandedPathsRef = useRef<Set<string>>(expandedPaths);
  expandedPathsRef.current = expandedPaths;
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null);
  const [diffCache, setDiffCache] = useState<Record<string, FileDiffEntry>>({});
  const diffCacheRef = useRef<Record<string, FileDiffEntry>>(diffCache);
  diffCacheRef.current = diffCache;
  const diffEpochRef = useRef(0);
  const diffReqSeqRef = useRef<Record<string, number>>({});
  const fileCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [imageRev, setImageRev] = useState(0);
  // 量面板自身宽度：宽栏（≥ 640px）默认左右分栏；点「文件树」时只要宽度 ≥ 340px 即直接切为「左改动 + 右文件树」
  const rootRef = useRef<HTMLDivElement>(null);
  const [panelWidth, setPanelWidth] = useState(0);
  const wide = panelWidth >= SPLIT_MIN_WIDTH;
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setPanelWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 看 diff 时右边那列文件名与提交记录可收起，让 diff 占满整栏（2026-10-23 用户）；记住上次的选择
  const [listCollapsed, setListCollapsed] = useState(
    () => typeof localStorage !== "undefined" && localStorage.getItem(LIST_COLLAPSED_KEY) === "1",
  );
  // 左右分栏中间分割线可拖拽调整右侧文件树/目录宽度（记住上次宽度，双击恢复默认）
  const [savedRailWidth, setSavedRailWidth] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem(RAIL_WIDTH_KEY);
      if (!raw) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= RAIL_MIN_WIDTH ? n : null;
    } catch {
      return null;
    }
  });
  const [railDragging, setRailDragging] = useState(false);
  const railDragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const defaultRailWidth = wide ? 224 : 188;
  const effectiveRailWidth = clampRailWidth(savedRailWidth ?? defaultRailWidth, panelWidth);
  const effectiveRailWidthRef = useRef(effectiveRailWidth);
  effectiveRailWidthRef.current = effectiveRailWidth;
  function persistRailWidth(next: number | null) {
    try {
      if (next === null) localStorage.removeItem(RAIL_WIDTH_KEY);
      else localStorage.setItem(RAIL_WIDTH_KEY, String(Math.round(next)));
    } catch {
      /* 忽略存储失败 */
    }
  }
  function toggleList() {
    setListCollapsed((v) => {
      try {
        localStorage.setItem(LIST_COLLAPSED_KEY, v ? "0" : "1");
      } catch {}
      return !v;
    });
  }
  const [hunkBusy, setHunkBusy] = useState(false);
  const refreshReqRef = useRef(0);
  const commitImeRef = useRef(createImeLock());
  // 成功 toast（主题 CTA 绿，右下角浮出 2.5s 自动淡出）；失败仍走 output 红字详情
  const [toast, setToast] = useState<{
    text: string;
    hiding: boolean;
    afterPush?: boolean;
  } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [prOpening, setPrOpening] = useState(false);
  // 面板内文件筛选 + 文件树/列表切换 + 行级 Diff 批注 + 非 Git 仓库初始化状态
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [fileViewMode, setFileViewMode] = useState<DiffFileViewMode>(() => {
    try {
      return localStorage.getItem(DIFF_FILE_VIEW_MODE_KEY) === "list" ? "list" : "tree";
    } catch {
      return "tree";
    }
  });
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  function toggleFileViewMode() {
    setFileViewMode((cur) => {
      const next: DiffFileViewMode = cur === "tree" ? "list" : "tree";
      try {
        localStorage.setItem(DIFF_FILE_VIEW_MODE_KEY, next);
      } catch {
        /* 忽略存储失败 */
      }
      if (next === "tree") {
        setListCollapsed(false);
        try {
          localStorage.setItem(LIST_COLLAPSED_KEY, "0");
        } catch {
          /* 忽略存储失败 */
        }
      }
      return next;
    });
  }
  function toggleDirCollapsed(dirPath: string) {
    setCollapsedDirs((cur) => toggleExpandedPath(cur, dirPath));
  }
  const [reviewComments, setReviewComments] = useState<DiffReviewComment[]>([]);
  const [draftCommentKey, setDraftCommentKey] = useState<string | null>(null);
  const [draftCommentText, setDraftCommentText] = useState("");
  const commentSeqRef = useRef(1);
  const [initRepoBusy, setInitRepoBusy] = useState(false);
  // 多视图差异切换（未提交 / 本分支全部对比自定义基准 / 提交记录）
  const [diffScope, setDiffScope] = useState<DiffViewScope>("working");
  const returnScopeRef = useRef<"working" | "branch">("working");
  const [customBase, setCustomBase] = useState<string | null>(null);
  const [baseMenuOpen, setBaseMenuOpen] = useState(false);
  const baseMenuRef = useRef<HTMLDivElement>(null);
  const [branchDiff, setBranchDiff] = useState<GitBranchDiffDto | null>(null);
  const [branchDiffLoading, setBranchDiffLoading] = useState(false);
  const [branchDiffError, setBranchDiffError] = useState<string | null>(null);
  const [recentCommits, setRecentCommits] = useState<GitRecentCommitDto[]>([]);
  const [commitTotalCount, setCommitTotalCount] = useState(0);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [commitsDrawerOpen, setCommitsDrawerOpen] = useState(false);
  const commitsAutoOpenedRef = useRef(false);
  const commitsLoadedForRef = useRef<string | null>(null);
  const [selectedCommit, setSelectedCommit] = useState<string | null>(null);
  const [commitFiles, setCommitFiles] = useState<GitCommitFilesDto | null>(null);
  const [commitDiffLoading, setCommitDiffLoading] = useState(false);
  const [commitDiffError, setCommitDiffError] = useState<string | null>(null);
  const [turnView, setTurnView] = useState<TurnDiffViewData | null>(null);
  const turnViewRef = useRef<TurnDiffViewData | null>(turnView);
  turnViewRef.current = turnView;
  const diffScopeRef = useRef<DiffViewScope>(diffScope);
  diffScopeRef.current = diffScope;
  const branchDiffRef = useRef(branchDiff);
  branchDiffRef.current = branchDiff;
  const selectedCommitRef = useRef(selectedCommit);
  selectedCommitRef.current = selectedCommit;

  // 宽栏首次展开时默认把右下角「提交记录」打开，方便直接扫览并切回「所有更改」
  useEffect(() => {
    if (wide && !commitsAutoOpenedRef.current) {
      commitsAutoOpenedRef.current = true;
      setCommitsDrawerOpen(true);
    }
  }, [wide]);

  // 点击外部或 Esc 收起基准分支下拉菜单
  useEffect(() => {
    if (!baseMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (baseMenuRef.current && !baseMenuRef.current.contains(e.target as Node)) {
        setBaseMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setBaseMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [baseMenuOpen]);

  useEffect(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setReviewComments([]);
    setDraftCommentKey(null);
    setDraftCommentText("");
  }, [cwd]);

  const canReviewComment = Boolean(onInsertToChat && !readOnly);

  const startLineComment = useCallback((key: string) => {
    setDraftCommentKey(key);
    setDraftCommentText("");
  }, []);

  const cancelLineComment = useCallback(() => {
    setDraftCommentKey(null);
    setDraftCommentText("");
  }, []);

  const saveLineComment = useCallback(
    (filePath: string, item: { lineNumber: number | null; lineText: string }) => {
      const comment = draftCommentText.trim();
      if (!comment) return;
      const id = `rc-${commentSeqRef.current++}`;
      setReviewComments((prev) => [
        ...prev,
        {
          id,
          file: filePath,
          line: item.lineNumber,
          text: comment,
        },
      ]);
      setDraftCommentKey(null);
      setDraftCommentText("");
    },
    [draftCommentText],
  );

  const removeReviewComment = useCallback((id: string) => {
    setReviewComments((prev) => prev.filter((item) => item.id !== id));
  }, []);

  async function initGitRepoHere() {
    if (initRepoBusy || readOnly) return;
    setInitRepoBusy(true);
    setError(null);
    try {
      await invoke("ensure_git_repo", { path: cwd });
      showToast("已初始化 Git 仓库");
      await refresh({ forceDiff: true });
    } catch (e) {
      setError(String(e));
    } finally {
      setInitRepoBusy(false);
    }
  }

  function showToast(text: string, afterPush = false) {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ text, hiding: false, afterPush });
    toastTimerRef.current = setTimeout(() => {
      setToast((t) => (t ? { ...t, hiding: true } : t));
      toastTimerRef.current = setTimeout(() => setToast(null), 300);
    }, 2200);
  }

  /** ◈ AI 生成提交信息：填入输入框由用户审阅后再提交（不自动提交；直连模式下实时流式填充） */
  async function genMessage() {
    const paths = wsDiff?.inWorkspace
      ? null
      : (status?.files ?? [])
          .filter((file) => selectedPaths.has(file.path))
          .map((file) => file.path);
    setAiBusy(true);
    const streamId = `commit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let streamed = "";
    let unlisten: (() => void) | null = null;
    try {
      unlisten = await listen<{ delta?: string }>(`ai-stream-${streamId}`, (ev) => {
        const delta = ev.payload?.delta;
        if (!delta) return;
        streamed += delta;
        setMessage(streamed.trimStart());
      });
    } catch {
      /* 非 Tauri 环境跳过流式监听 */
    }
    try {
      const text = await invoke<string>("ai_commit_message", { cwd, paths, streamId });
      setMessage(text.trim());
      setError(null);
    } catch (e) {
      setError(`${e}（检查设置页「AI 专用配置」是否可用，或换更快的模型）`);
    } finally {
      unlisten?.();
      setAiBusy(false);
    }
  }

  const loadExpandedDiffRef = useRef<
    (file: GitFileDto, opts?: { silent?: boolean; wsOverride?: boolean }) => Promise<void>
  >(async () => {});

  const refresh = useCallback(
    async (opts?: { forceDiff?: boolean; showSpinner?: boolean }) => {
      const req = ++refreshReqRef.current;
      if (opts?.showSpinner) setRefreshing(true);
      try {
        // 两个查询同时发（原先串行：工作区探测慢时分支 / 改动要等它一起才出来，2026-10-23 用户：接着聊时不会一下显示）
        const diffReq = invoke<WorkspaceDiffDto>("workspace_diff", { worktreePath: cwd }).catch(
          () => null,
        );
        let s: GitStatusDto | null = null;
        try {
          s = await invoke<GitStatusDto>("git_status", { cwd });
          if (req !== refreshReqRef.current) return null;
          setStatus((prev) =>
            prev && JSON.stringify(prev) === JSON.stringify(s) ? prev : s,
          );
          setError((prev) => (prev === null ? prev : null));
        } catch (e) {
          if (req !== refreshReqRef.current) return null;
          setStatus(null);
          setError(String(e));
        }
        // 工作区探测：cwd 落在 worktree 里时切任务 diff 视图；失败/非工作区保持普通视图
        const diff = await diffReq;
        if (req !== refreshReqRef.current) return null;
        const d: WorkspaceDiffDto | null = diff?.inWorkspace ? diff : null;
        setWsDiff((prev) =>
          prev === d || (prev && d && JSON.stringify(prev) === JSON.stringify(d)) ? prev : d,
        );
        // 提货单：工作区根的 artifacts.yaml（未提交也可见，提交后才随分支传递）
        if (d) {
          try {
            const list = await invoke<ArtifactEntryDto[]>("read_artifacts_manifest", {
              repoPath: cwd,
            });
            if (req !== refreshReqRef.current) return null;
            setArtifacts((prev) =>
              prev.length === list.length && JSON.stringify(prev) === JSON.stringify(list) ? prev : list,
            );
          } catch {
            if (req !== refreshReqRef.current) return null;
            setArtifacts((prev) => (prev.length === 0 ? prev : []));
          }
        } else {
          setArtifacts((prev) => (prev.length === 0 ? prev : []));
        }
        if (d) {
          setSelectedPaths((prev) => (prev.size === 0 ? prev : new Set()));
        } else if (s) {
          const current = new Set(s.files.map((file) => file.path));
          setSelectedPaths((selected) => {
            if (selected.size === 0) return selected;
            let changed = false;
            for (const p of selected) {
              if (!current.has(p)) {
                changed = true;
                break;
              }
            }
            return changed ? new Set([...selected].filter((path) => current.has(path))) : selected;
          });
        }
        const nextFiles = d ? d.files : (s?.files ?? []);
        onTotals({
          add: d ? d.totalAdd : (s?.totalAdd ?? 0),
          del: d ? d.totalDel : (s?.totalDel ?? 0),
          isRepo: s?.isRepo ?? false,
          branch: s?.branch ?? "",
          ahead: s?.ahead ?? 0,
          behind: s?.behind ?? 0,
          inWorkspace: d !== null,
          files: nextFiles,
        });
        // 所有已展开的未提交文件 diff / 图片对比随磁盘或轮询变化静默刷新，不停在旧快照
        if (diffScopeRef.current === "working") {
          let refreshedImage = false;
          for (const openPath of expandedPathsRef.current) {
            const hit = nextFiles.find((file) => file.path === openPath);
            if (!hit) continue;
            const nextSig = fileChangeSig(hit);
            const prevSig = diffCacheRef.current[openPath]?.sig ?? "";
            if (opts?.forceDiff || nextSig !== prevSig) {
              if (isImagePath(hit.path)) {
                refreshedImage = true;
              } else {
                void loadExpandedDiffRef.current(hit, {
                  silent: true,
                  wsOverride: d !== null,
                });
              }
            }
          }
          if (refreshedImage) setImageRev((n) => n + 1);
        }
        return { files: nextFiles, inWs: d !== null };
      } finally {
        if (opts?.showSpinner && req === refreshReqRef.current) {
          setRefreshing(false);
        }
      }
    },
    [cwd, onTotals],
  );

  // git 缺失时的一键安装出口见 GitInstallOffer（与设置页诊断区共用 dep-install 管线）

  // 仅 cwd 变化时清空旧仓库状态与展开 diff，切页（visible 变化）保留勾选与展开状态
  useEffect(() => {
    refreshReqRef.current += 1;
    diffEpochRef.current += 1;
    diffReqSeqRef.current = {};
    fileCardRefs.current = {};
    commitsLoadedForRef.current = null;
    setDiffScope("working");
    returnScopeRef.current = "working";
    setCustomBase(null);
    setBaseMenuOpen(false);
    setBranchDiff(null);
    setBranchDiffError(null);
    setRecentCommits([]);
    setCommitTotalCount(0);
    setSelectedCommit(null);
    setCommitFiles(null);
    setCommitDiffError(null);
    setTurnView(null);
    setStatus(null);
    setWsDiff(null);
    setArtifacts([]);
    setError(null);
    setOutput(null);
    setMessage("");
    setSelectedPaths(new Set());
    setCollapsedDirs(new Set());
    setExpandedPaths(new Set());
    setActiveDiffPath(null);
    setDiffCache({});
    void refresh();
  }, [cwd, refresh]);

  // 切回页面 / 展开改动面板 / 后台运行刚结束时立即静默刷新一次
  const prevVisibleRef = useRef(visible);
  const prevPanelOpenRef = useRef(panelOpen);
  const prevActiveWorkRef = useRef(activeWork);
  useEffect(() => {
    const becameVisible = visible && !prevVisibleRef.current;
    const becameOpen = visible && panelOpen && !prevPanelOpenRef.current;
    const workJustFinished = visible && !panelOpen && prevActiveWorkRef.current && !activeWork;
    prevVisibleRef.current = visible;
    prevPanelOpenRef.current = panelOpen;
    prevActiveWorkRef.current = activeWork;
    if (becameVisible || becameOpen || workJustFinished) {
      void refresh({ forceDiff: becameVisible || becameOpen });
    }
  }, [visible, panelOpen, activeWork, refresh]);

  usePolling(() => refresh(), gitPanelPollIntervalMs(visible, panelOpen, activeWork));

  // 外部刷新信号（fs-changed 文件监听等）：刷新列表并静默更新已展开的 diff/图片对比
  useEffect(() => {
    if (!refreshKey) return;
    void refresh({ forceDiff: true });
  }, [refreshKey, refresh]);

  // 卸载时清理 toast 定时器与 IME 锁
  useEffect(() => {
    const ime = commitImeRef.current;
    return () => {
      ime.dispose();
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  async function abortMerge() {
    if (running || readOnly) return;
    if (
      !(await confirmDialog("取消这次合并？未解决的冲突会丢弃。", {
        danger: true,
        confirmText: "取消合并",
      }))
    ) {
      return;
    }
    setRunning("abort");
    setOutput(null);
    try {
      const text = await invoke<string>("git_abort_merge", { cwd });
      setOutput({ phase: "push", text: text || "已取消合并" });
      await refresh();
    } catch (reason) {
      setOutput({ phase: "error", text: String(reason) });
    } finally {
      setRunning(null);
    }
  }

  async function doCommit(push: boolean) {
    const selectedFiles = wsDiff?.inWorkspace
      ? (status?.files ?? [])
      : (status?.files ?? []).filter((file) => selectedPaths.has(file.path));
    const commitMessage = message.trim() || defaultCommitMessage(selectedFiles);
    setRunning(push ? "push" : "commit");
    setOutput(null);
    // Git 阶段失败时保留本地生成结果，用户可直接重试或编辑。
    if (!message.trim()) setMessage(commitMessage);
    try {
      const out = await invoke<GitCommitResultDto>("git_commit", {
        cwd,
        message: commitMessage,
        push,
        paths: wsDiff?.inWorkspace ? null : selectedFiles.map((file) => file.path),
      });
      // 提交输出首行形如 [branch abc1234] msg，提取出来让 toast 带提交号
      const bracket = out.output.match(/\[([^\]]+)\]/)?.[1];
      const title = commitMessage.split(/\r?\n/, 1)[0];
      setMessage("");
      setSelectedPaths(new Set());
      if (out.failedPhase === "push") {
        setOutput({ phase: "push", text: `${out.message}\n${out.output}`.trim() });
      } else {
        showToast(
          `${out.message}${bracket ? ` · ${bracket}` : ""} · ${title}`,
          push,
        );
      }
    } catch (e) {
      setOutput({ phase: "error", text: String(e) });
    } finally {
      setRunning(null);
      void refresh();
    }
  }

  /** 提交已成功但 push 失败时，只重试 push，避免再次提交。 */
  async function retryPush() {
    setRunning("push");
    setOutput(null);
    try {
      await invoke<string>("git_push", { cwd });
      showToast("推送成功", true);
      setError(null);
    } catch (e) {
      setOutput({ phase: "push", text: `推送仍未完成：${e}` });
    } finally {
      setRunning(null);
      void refresh();
    }
  }

  /** 登记产物：系统对话框选文件 → 写入工作区根 artifacts.yaml（同路径重复登记会更新条目） */
  async function registerArtifact() {
    const selected = await open({
      multiple: false,
      directory: false,
      title: "选择要交给下一步的文件",
    });
    if (typeof selected !== "string") return;
    setRegistering(true);
    setOutput(null);
    try {
      const name = selected.split(/[\\/]/).pop() ?? selected;
      const entry = await invoke<ArtifactEntryDto>("register_artifact", {
        worktreePath: cwd,
        name,
        artifactPath: selected,
      });
      showToast(`已加入「${entry.name}」`);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setRegistering(false);
      void refresh();
    }
  }

  const clearExpandedDiffs = useCallback(() => {
    diffEpochRef.current += 1;
    diffReqSeqRef.current = {};
    setExpandedPaths(new Set());
    setActiveDiffPath(null);
    setDiffCache({});
  }, []);

  // 多视图差异按需拉取（切到「本分支全部」或切换对比基准时加载）
  const loadBranchDiff = useCallback(
    async (baseOverride?: string | null) => {
      setBranchDiffLoading(true);
      setBranchDiffError(null);
      try {
        const dto = await invoke<GitBranchDiffDto>("git_branch_diff_summary", {
          cwd,
          baseBranch: baseOverride === undefined ? customBase : baseOverride,
        });
        setBranchDiff(dto);
      } catch (e) {
        setBranchDiff(null);
        setBranchDiffError(String(e));
      } finally {
        setBranchDiffLoading(false);
      }
    },
    [cwd, customBase],
  );

  const loadCommitFiles = useCallback(
    async (hash: string) => {
      setSelectedCommit(hash);
      setCommitDiffLoading(true);
      setCommitDiffError(null);
      try {
        const dto = await invoke<GitCommitFilesDto>("git_commit_files", { cwd, commit: hash });
        setCommitFiles(dto);
      } catch (e) {
        setCommitFiles(null);
        setCommitDiffError(String(e));
      } finally {
        setCommitDiffLoading(false);
      }
    },
    [cwd],
  );

  const loadRecentCommits = useCallback(
    async (opts?: { selectFirst?: boolean }) => {
      setCommitsLoading(true);
      try {
        const dto = await invoke<GitCommitListDto>("git_recent_commits", { cwd, limit: 50 });
        commitsLoadedForRef.current = cwd;
        setRecentCommits(dto.commits);
        setCommitTotalCount(dto.totalCount);
        if (opts?.selectFirst) {
          const target =
            (selectedCommitRef.current && dto.commits.some((c) => c.hash === selectedCommitRef.current)
              ? selectedCommitRef.current
              : dto.commits[0]?.hash) ?? null;
          if (target) {
            await loadCommitFiles(target);
          } else {
            setSelectedCommit(null);
            setCommitFiles(null);
          }
        }
      } catch (e) {
        setRecentCommits([]);
        setCommitTotalCount(0);
        if (opts?.selectFirst) {
          setCommitFiles(null);
          setCommitDiffError(String(e));
        }
      } finally {
        setCommitsLoading(false);
      }
    },
    [cwd, loadCommitFiles],
  );

  // 确认是 Git 仓库后静默加载一次最近 50 条提交与总数，支撑右下角「提交记录」抽屉
  useEffect(() => {
    if (!visible || !status?.isRepo) return;
    if (commitsLoadedForRef.current === cwd) return;
    void loadRecentCommits();
  }, [visible, status?.isRepo, cwd, loadRecentCommits]);

  function switchDiffScope(next: DiffViewScope) {
    if (next === diffScope) return;
    clearExpandedDiffs();
    setBaseMenuOpen(false);
    setDiffScope(next);
    if (next === "working" || next === "branch") {
      returnScopeRef.current = next;
    }
    if (next === "branch") {
      void loadBranchDiff();
    } else if (next === "commit") {
      void loadRecentCommits({ selectFirst: true });
    }
  }

  function selectCommitFromDrawer(hash: string) {
    clearExpandedDiffs();
    setBaseMenuOpen(false);
    if (diffScope === "working" || diffScope === "branch") {
      returnScopeRef.current = diffScope;
    }
    setDiffScope("commit");
    void loadCommitFiles(hash);
  }

  function returnToAllChanges() {
    const target = inWs ? "working" : returnScopeRef.current;
    clearExpandedDiffs();
    setDiffScope(target);
    if (target === "branch") void loadBranchDiff();
  }

  function pickCompareBase(base: string) {
    setBaseMenuOpen(false);
    if (base === branchDiff?.baseBranch) return;
    clearExpandedDiffs();
    setCustomBase(base);
    void loadBranchDiff(base);
  }

  const hasChanges = (status?.files.length ?? 0) > 0;
  const inWs = wsDiff?.inWorkspace === true;
  const isHistoryScope = diffScope !== "working";
  const workingFiles = inWs ? wsDiff!.files : (status?.files ?? []);
  const files = diffScope === "branch" ? (branchDiff?.files ?? []) : diffScope === "commit" ? (commitFiles?.files ?? []) : diffScope === "turn" ? (turnView?.files ?? []) : workingFiles;
  const viewTotalAdd = diffScope === "branch" ? (branchDiff?.totalAdd ?? 0) : diffScope === "commit" ? (commitFiles?.totalAdd ?? 0) : diffScope === "turn" ? (turnView?.totalAdd ?? 0) : inWs ? (wsDiff?.totalAdd ?? 0) : (status?.totalAdd ?? 0);
  const viewTotalDel = diffScope === "branch" ? (branchDiff?.totalDel ?? 0) : diffScope === "commit" ? (commitFiles?.totalDel ?? 0) : diffScope === "turn" ? (turnView?.totalDel ?? 0) : inWs ? (wsDiff?.totalDel ?? 0) : (status?.totalDel ?? 0);
  const largeDiff = isLargeDiff(files.length, viewTotalAdd, viewTotalDel);
  const selectedFiles = inWs
    ? (status?.files ?? [])
    : (status?.files ?? []).filter((file) => selectedPaths.has(file.path));
  const canCommit = !isHistoryScope && selectedFiles.length > 0 && running === null && !aiBusy;
  const allSelected =
    !isHistoryScope && !inWs && workingFiles.length > 0 && selectedPaths.size === workingFiles.length;

  useEffect(() => {
    const livePaths = files.map((f) => f.path);
    setExpandedPaths((cur) => {
      const next = pruneExpandedPaths(cur, livePaths);
      return next.size === cur.size ? cur : next;
    });
    if (activeDiffPath && !livePaths.includes(activeDiffPath)) {
      setActiveDiffPath(null);
    }
  }, [files, activeDiffPath]);

  function togglePath(path: string, checked: boolean) {
    setSelectedPaths((current) => {
      const next = new Set(current);
      if (checked) next.add(path);
      else next.delete(path);
      return next;
    });
  }

  function openFileInPane(relPath: string) {
    const abs = joinRepoPath(cwd, relPath);
    if (onOpenFile) {
      onOpenFile(abs);
      return;
    }
    const cleanRel = relPath.replace(/\\/g, "/");
    setPreviewReq({ path: abs, name: cleanRel.split("/").pop() ?? cleanRel, root: cwd });
  }

  /** 按文件加载 diff 到 diffCache：支持多文件并发加载与轮询静默刷新 */
  async function loadExpandedDiff(
    file: GitFileDto,
    opts?: { silent?: boolean; wsOverride?: boolean },
  ) {
    const epoch = diffEpochRef.current;
    const seq = (diffReqSeqRef.current[file.path] ?? 0) + 1;
    diffReqSeqRef.current[file.path] = seq;
    const isWs = opts?.wsOverride ?? inWs;
    const sig = fileChangeSig(file);

    const isFresh = () =>
      epoch === diffEpochRef.current && diffReqSeqRef.current[file.path] === seq;

    if (isImagePath(file.path)) {
      setDiffCache((cur) => ({
        ...cur,
        [file.path]: {
          detail: null,
          hunks: null,
          hunksStaged: false,
          loading: false,
          error: null,
          sig,
        },
      }));
      return;
    }

    if (!opts?.silent) {
      setDiffCache((cur) => ({
        ...cur,
        [file.path]: {
          detail: cur[file.path]?.detail ?? null,
          hunks: cur[file.path]?.hunks ?? null,
          hunksStaged: cur[file.path]?.hunksStaged ?? false,
          loading: true,
          error: null,
          sig,
        },
      }));
    }

    try {
      const scopeNow = diffScopeRef.current;
      if (scopeNow === "turn") {
        const tv = turnViewRef.current;
        const needsLive = Boolean(tv && !tv.hasRecordedDiff.has(file.path) && tv.livePaths.has(file.path));
        if (!needsLive) {
          const detail = tv?.diffs[file.path] ?? { text: "", binary: false, truncated: false };
          setDiffCache((cur) => ({ ...cur, [file.path]: { detail, hunks: null, hunksStaged: false, loading: false, error: null, sig } }));
          return;
        }
      }
      if (scopeNow === "branch" || scopeNow === "commit") {
        const detail = await invoke<GitFileDiffDto>("git_scoped_file_diff", {
          cwd,
          scope: scopeNow,
          path: file.path,
          commit: scopeNow === "commit" ? selectedCommitRef.current : null,
          mergeBase: scopeNow === "branch" ? (branchDiffRef.current?.mergeBase ?? null) : null,
        });
        if (!isFresh()) return;
        setDiffCache((cur) => ({
          ...cur,
          [file.path]: {
            detail,
            hunks: null,
            hunksStaged: false,
            loading: false,
            error: null,
            sig,
          },
        }));
        return;
      }

      if (!readOnly) {
        try {
          const dto = await invoke<GitFileHunksDto>("git_file_hunks", {
            cwd,
            path: file.path,
          });
          if (!isFresh()) return;
          if (dto.hunks.length > 0) {
            setDiffCache((cur) => ({
              ...cur,
              [file.path]: {
                detail: null,
                hunks: dto.hunks,
                hunksStaged: dto.staged,
                loading: false,
                error: null,
                sig,
              },
            }));
            return;
          }
          const stagedFlag = dto.staged;
          const detail = isWs
            ? {
                text: await invoke<string>("workspace_file_diff", {
                  worktreePath: cwd,
                  path: file.path,
                }),
                binary: file.additions === null && file.deletions === null,
                truncated: false,
              }
            : await invoke<GitFileDiffDto>("git_file_diff", {
                cwd,
                path: file.path,
              });
          if (!isFresh()) return;
          setDiffCache((cur) => ({
            ...cur,
            [file.path]: {
              detail,
              hunks: null,
              hunksStaged: stagedFlag,
              loading: false,
              error: null,
              sig,
            },
          }));
          return;
        } catch {
          // 二进制/过大/非 UTF-8/不在未提交清单 → 回落只读文本
        }
      }

      const detail = isWs
        ? {
            text: await invoke<string>("workspace_file_diff", {
              worktreePath: cwd,
              path: file.path,
            }),
            binary: file.additions === null && file.deletions === null,
            truncated: false,
          }
        : await invoke<GitFileDiffDto>("git_file_diff", {
            cwd,
            path: file.path,
          });
      if (!isFresh()) return;
      setDiffCache((cur) => ({
        ...cur,
        [file.path]: {
          detail,
          hunks: null,
          hunksStaged: false,
          loading: false,
          error: null,
          sig,
        },
      }));
    } catch (e) {
      if (!isFresh()) return;
      setDiffCache((cur) => ({
        ...cur,
        [file.path]: {
          detail: null,
          hunks: null,
          hunksStaged: false,
          loading: false,
          error: String(e),
          sig,
        },
      }));
    }
  }
  loadExpandedDiffRef.current = loadExpandedDiff;

  /** 按块操作：暂存（git apply --cached）/ 丢弃（git apply -R 工作树）。
   *  成功后一律重新拉取该文件的 hunks 与 status，不保留旧 hunk 索引。 */
  async function applyHunk(path: string, hunk: GitHunkDto, mode: "stage" | "discard") {
    if (hunkBusy) return;
    if (
      mode === "discard" &&
      !(await confirmDialog("丢弃这块改动？不可恢复（除非已提交）", {
        danger: true,
      }))
    )
      return;
    setHunkBusy(true);
    try {
      const s = await invoke<GitStatusDto>("apply_hunk", {
        cwd,
        path,
        patch: hunk.patch,
        mode,
      });
      setStatus(s);
      showToast(
        mode === "stage"
          ? "已暂存这块改动；勾选该文件点「提交」时只提交已暂存的块"
          : "已丢弃这块改动",
      );
    } catch (e) {
      setDiffCache((cur) => ({
        ...cur,
        [path]: {
          detail: cur[path]?.detail ?? null,
          hunks: cur[path]?.hunks ?? null,
          hunksStaged: cur[path]?.hunksStaged ?? false,
          loading: false,
          error: String(e),
          sig: cur[path]?.sig ?? "",
        },
      }));
    } finally {
      setHunkBusy(false);
      const latest = await refresh();
      if (expandedPathsRef.current.has(path) && latest) {
        const hit = latest.files.find((f) => f.path === path);
        if (hit) {
          await loadExpandedDiff(hit, { silent: true, wsOverride: latest.inWs });
        }
      }
    }
  }

  /** 取消指定文件的暂存状态（工作树修改原样保留） */
  async function unstageFile(path: string) {
    if (hunkBusy || readOnly) return;
    setHunkBusy(true);
    try {
      const s = await invoke<GitStatusDto>("git_unstage_file", { cwd, path });
      setStatus(s);
      showToast("已取消暂存，修改保留在工作区");
    } catch (e) {
      setDiffCache((cur) => ({
        ...cur,
        [path]: {
          detail: cur[path]?.detail ?? null,
          hunks: cur[path]?.hunks ?? null,
          hunksStaged: cur[path]?.hunksStaged ?? false,
          loading: false,
          error: String(e),
          sig: cur[path]?.sig ?? "",
        },
      }));
    } finally {
      setHunkBusy(false);
      const latest = await refresh();
      if (expandedPathsRef.current.has(path) && latest) {
        const hit = latest.files.find((f) => f.path === path);
        if (hit) {
          await loadExpandedDiff(hit, { silent: true, wsOverride: latest.inWs });
        }
      }
    }
  }

  /** 丢弃整文件的未提交改动（已跟踪还原到 HEAD，新文件移入系统回收站） */
  async function discardFile(file: GitFileDto) {
    if (hunkBusy || readOnly) return;
    const isNew = file.status === "??";
    const prompt = isNew
      ? `丢弃新文件「${file.path}」？文件将移入系统回收站。`
      : `丢弃「${file.path}」的全部未提交改动？将还原到最近一次提交，无法恢复。`;
    if (!(await confirmDialog(prompt, { danger: true, confirmText: "丢弃改动" }))) {
      return;
    }
    setHunkBusy(true);
    try {
      const s = await invoke<GitStatusDto>("git_discard_file", {
        cwd,
        path: file.path,
      });
      setStatus(s);
      showToast(isNew ? "已将新文件移入回收站" : "已丢弃该文件的改动");
    } catch (e) {
      setError(String(e));
    } finally {
      setHunkBusy(false);
      const latest = await refresh();
      if (expandedPathsRef.current.has(file.path) && latest) {
        const hit = latest.files.find((f) => f.path === file.path);
        if (hit) {
          await loadExpandedDiff(hit, { silent: true, wsOverride: latest.inWs });
        }
      }
    }
  }

  const focusSeen = useRef<string | null>(null);
  useEffect(() => {
    if (!diffFocusReq) { focusSeen.current = null; return; }
    if (!samePath(diffFocusReq.cwd, cwd, IS_WINDOWS)) return;
    if (!status && !error) return;
    const mark = `${diffFocusReq.cwd}:${diffFocusReq.path ?? ""}:${diffFocusReq.turnSummary?.files.length ?? 0}`;
    if (focusSeen.current === mark) return;
    focusSeen.current = mark;
    const req = diffFocusReq;
    const targetPath = req.path
      ? pathWithin(req.path, cwd, IS_WINDOWS) ? relativeUnder(req.path, cwd, IS_WINDOWS) : req.path
      : null;
    setDiffFocusReq(null);
    focusSeen.current = null;
    const liveList = inWs ? (wsDiff?.files ?? []) : (status?.files ?? []);
    if (req.turnSummary) {
      const plan = resolveTurnDiffFocus(req.turnSummary, cwd, liveList, targetPath, IS_WINDOWS);
      if (plan.mode === "working") {
        setDiffScope("working");
        const toOpen = pickBulkExpandPaths(plan.files.map((f) => f.path), BULK_EXPAND_CAP);
        setActiveDiffPath(plan.focusPath);
        setExpandedPaths((cur) => (targetPath ? new Set([...cur, ...toOpen]) : new Set(toOpen)));
        for (const lf of plan.files) if (toOpen.includes(lf.path)) void loadExpandedDiff(lf);
        requestAnimationFrame(() => fileCardRefs.current[plan.focusPath]?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
        return;
      }
      // 已提交 / 部分已提交 / 非 Git 目录：留在右侧改动面板直接展示本轮差异，绝不跳去文件预览
      clearExpandedDiffs();
      if (diffScopeRef.current === "working" || diffScopeRef.current === "branch") returnScopeRef.current = diffScopeRef.current;
      turnViewRef.current = plan.view;
      setTurnView(plan.view);
      setDiffScope("turn");
      const toOpen = pickBulkExpandPaths(plan.openPaths, BULK_EXPAND_CAP);
      setExpandedPaths(new Set(toOpen));
      setActiveDiffPath(plan.focusPath);
      const cachedPaths = toOpen.filter(
        (p) => plan.view.hasRecordedDiff.has(p) || !plan.view.livePaths.has(p),
      );
      setDiffCache(buildTurnDiffCache(plan.view, cachedPaths));
      for (const p of toOpen) {
        if (!cachedPaths.includes(p)) {
          const f = plan.view.files.find((x) => x.path === p);
          if (f) void loadExpandedDiff(f);
        }
      }
      if (plan.focusPath) {
        requestAnimationFrame(() => fileCardRefs.current[plan.focusPath!]?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
      }
      return;
    }
    if (!targetPath) return;
    const file = liveList.find((item) => samePath(item.path, targetPath, IS_WINDOWS));
    if (!file) { openFileInPane(targetPath); return; }
    setDiffScope("working");
    setActiveDiffPath(file.path);
    setExpandedPaths((cur) => new Set([...cur, file.path]));
    void loadExpandedDiff(file);
    requestAnimationFrame(() => { fileCardRefs.current[file.path]?.scrollIntoView({ behavior: "smooth", block: "nearest" }); });
  }, [cwd, diffFocusReq, error, inWs, setDiffFocusReq, status, wsDiff]);

  function toggleDiff(file: GitFileDto) {
    const opening = !expandedPathsRef.current.has(file.path);
    setExpandedPaths((cur) => toggleExpandedPath(cur, file.path));
    if (opening) {
      setActiveDiffPath(file.path);
      const cached = diffCacheRef.current[file.path];
      if (!cached || (!cached.loading && cached.sig !== fileChangeSig(file))) {
        void loadExpandedDiff(file);
      }
    } else if (activeDiffPath === file.path) {
      setActiveDiffPath(null);
    }
  }

  /** 右侧文件目录点击：确保文件展开并平滑滚动到左侧连续差异流对应位置 */
  function jumpToFileInStream(file: GitFileDto) {
    setActiveDiffPath(file.path);
    if (!expandedPathsRef.current.has(file.path)) {
      setExpandedPaths((cur) => new Set([...cur, file.path]));
      const cached = diffCacheRef.current[file.path];
      if (!cached || (!cached.loading && cached.sig !== fileChangeSig(file))) {
        void loadExpandedDiff(file);
      }
    }
    requestAnimationFrame(() => {
      fileCardRefs.current[file.path]?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  function expandVisibleBatch(visibleFiles: readonly GitFileDto[]) {
    const targets = pickBulkExpandPaths(
      visibleFiles.map((f) => f.path),
      BULK_EXPAND_CAP,
    );
    const targetSet = new Set(targets);
    setExpandedPaths((cur) => new Set([...cur, ...targets]));
    for (const f of visibleFiles) {
      if (!targetSet.has(f.path)) continue;
      const cached = diffCacheRef.current[f.path];
      if (!cached || (!cached.loading && cached.sig !== fileChangeSig(f))) {
        void loadExpandedDiff(f);
      }
    }
  }

  function collapseAllDiffs() {
    setExpandedPaths(new Set());
    setActiveDiffPath(null);
  }

  /** 文件在当前 status 里是否有未提交改动（工作区模式下仅未提交文件支持整文件丢弃） */
  const uncommittedSet = new Set((status?.files ?? []).map((file) => file.path));

  /** 连续多文件差异流中的单文件行（支持同时展开多个文件从上往下通读） */
  function renderFullRow(f: GitFileDto) {
    const expanded = expandedPaths.has(f.path);
    const active = activeDiffPath === f.path;
    const canOpen = f.status !== "D";
    const canDiscard = !isHistoryScope && !readOnly && uncommittedSet.has(f.path);
    return (
      <div
        key={`${f.status}:${f.path}`}
        ref={(el) => {
          fileCardRefs.current[f.path] = el;
        }}
        className="mb-1 last:mb-0"
      >
        <div
          className={`group flex h-8 items-center gap-1 rounded-md px-1.5 text-xs transition-colors ${
            active ? "bg-seg-sel/85" : expanded ? "bg-inset/75" : "hover:bg-hover"
          }`}
        >
          {!isHistoryScope && !inWs && !readOnly && (
            <Checkbox
              checked={selectedPaths.has(f.path)}
              onChange={(checked) => togglePath(f.path, checked)}
              label={<span className="sr-only">选择 {f.path}</span>}
            />
          )}
          <button
            type="button"
            onClick={() => toggleDiff(f)}
            title={`${expanded ? "收起" : "展开"} ${f.path} 的差异`}
            className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <FoldMark open={expanded} />
            <span title={statusBadgeTitle(f.status)} className="contents">
              <FileTypeBadge path={f.path} />
            </span>
            <PathLabel path={f.path} status={f.status} />
            {((f.additions !== null && f.additions > 0) || (f.deletions !== null && f.deletions > 0)) && (
              <span className="shrink-0 font-mono text-micro tabular-nums">
                {f.additions !== null && f.additions > 0 && (
                  <span className="text-add">+{f.additions}</span>
                )}
                {f.additions !== null && f.additions > 0 && f.deletions !== null && f.deletions > 0 ? " " : ""}
                {f.deletions !== null && f.deletions > 0 && (
                  <span className="text-del">-{f.deletions}</span>
                )}
              </span>
            )}
            <DiffStatusGlyph status={f.status} />
          </button>
          <span className={`${hoverRevealClass} flex shrink-0 items-center gap-0.5`}>
            {canOpen && (
              <button
                type="button"
                onClick={() => openFileInPane(f.path)}
                title="在文件面板打开查看 / 编辑"
                aria-label={`打开 ${f.path}`}
                className="flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                <FileText size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            {canOpen && wide && (
              <button
                type="button"
                onClick={() =>
                  void invoke("reveal_in_folder", { path: joinRepoPath(cwd, f.path) }).catch((e) => setError(String(e)))
                }
                title={revealFolderLabel(IS_MAC, IS_WINDOWS)}
                aria-label={revealFolderLabel(IS_MAC, IS_WINDOWS)}
                className="flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                <FolderOpen size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            {canDiscard && (
              <button
                type="button"
                disabled={hunkBusy}
                onClick={() => void discardFile(f)}
                title={f.status === "??" ? "将新文件移入回收站" : "丢弃这个文件的未提交改动"}
                aria-label={`丢弃 ${f.path} 的改动`}
                className="flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-warn-text disabled:opacity-40"
              >
                <RotateCcw size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </span>
        </div>
        {expanded && <div className="mt-1 mb-2 pl-1 pr-0.5">{renderDiffContent(f)}</div>}
      </div>
    );
  }

  /** 分栏模式右栏紧凑文件目录行：点一下自动展开并滚到左侧对应差异卡 */
  function renderCompactRow(f: GitFileDto) {
    return (
      <DiffTreeCompactRow
        key={`${f.status}:${f.path}`}
        file={f}
        active={activeDiffPath === f.path}
        expanded={expandedPaths.has(f.path)}
        selectable={!isHistoryScope && !inWs && !readOnly}
        selected={selectedPaths.has(f.path)}
        onToggleSelect={togglePath}
        onSelect={jumpToFileInStream}
      />
    );
  }

  /** 竖排可折叠「提交记录」抽屉（含顶部「所有更改」返回入口 + 作者与中文相对时间） */
  function renderCommitsDrawer(compact = false) {
    if (!status?.isRepo) return null;
    const allActive = diffScope !== "commit";
    return (
      <div
        className={`flex shrink-0 flex-col border-t border-hairline bg-strip/40 ${
          commitsDrawerOpen ? (compact ? "max-h-56" : "max-h-[46%]") : ""
        }`}
      >
        <button
          type="button"
          onClick={() => {
            const next = !commitsDrawerOpen;
            setCommitsDrawerOpen(next);
            if (next && recentCommits.length === 0 && !commitsLoading) {
              void loadRecentCommits();
            }
          }}
          aria-expanded={commitsDrawerOpen}
          className="flex h-7 w-full shrink-0 items-center gap-1.5 px-2.5 text-left text-micro font-medium text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          <FoldMark open={commitsDrawerOpen} />
          <span>提交记录</span>
          {commitTotalCount > 0 && (
            <span className="ml-auto font-mono tabular-nums text-l4">{commitTotalCount}</span>
          )}
        </button>
        {commitsDrawerOpen && (
          <div className="ccode-chat-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-1.5">
            <button
              type="button"
              onClick={returnToAllChanges}
              className={`flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors ${
                allActive
                  ? "bg-seg-sel font-medium text-l1"
                  : "text-l2 hover:bg-hover hover:text-l1"
              }`}
            >
              <span className="min-w-0 flex-1 truncate">所有更改</span>
              {allActive && <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />}
            </button>
            {commitsLoading && recentCommits.length === 0 ? (
              <p className="px-2 py-2 text-micro text-l4">读取提交记录中…</p>
            ) : recentCommits.length === 0 ? (
              <p className="px-2 py-2 text-micro text-l4">暂无提交记录</p>
            ) : (
              recentCommits.map((c) => {
                const active = diffScope === "commit" && selectedCommit === c.hash;
                const age = formatCommitAgeZh(c.timestamp, c.relativeTime);
                return (
                  <button
                    key={c.hash}
                    type="button"
                    title={`${c.shortHash} · ${c.subject}\n${c.author} · ${age}`}
                    onClick={() => selectCommitFromDrawer(c.hash)}
                    className={`flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors ${
                      active ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <span className="truncate text-xs leading-snug">{c.subject}</span>
                    <span className="truncate font-mono text-micro text-l4">
                      {c.shortHash} · {c.author} · {age}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  }

  /** 单文件 diff 展开体：逐 hunk / 只读文本 / 图片对比 */
  function renderDiffContent(f: GitFileDto) {
    const entry = diffCache[f.path];
    const diffDetail = entry?.detail ?? null;
    const diffLoading = entry?.loading ?? (!isImagePath(f.path) && !entry);
    const diffError = entry?.error ?? null;
    const hunks = entry?.hunks ?? null;
    const hunksStaged = entry?.hunksStaged ?? false;
    const diffLines = diffDetail ? diffDetail.text.split("\n") : null;
    const canOpen = f.status !== "D";
    return (
      <div className="overflow-hidden rounded-lg border border-hairline bg-canvas">
        {(diffDetail?.binary || diffDetail?.truncated) && (
          <div className="flex h-7 items-center gap-1.5 border-b border-hairline bg-strip px-2.5 text-micro text-l4">
            {diffDetail?.binary && (
              <span className="rounded-md bg-inset px-1.5 py-0.5 text-l3">二进制</span>
            )}
            {diffDetail?.truncated && (
              <span className="rounded-md bg-warn/20 px-1.5 py-0.5 text-warn-text">已截断</span>
            )}
          </div>
        )}
        {isImagePath(f.path) ? (
          <ImagePairView cwd={cwd} path={f.path} revision={imageRev} />
        ) : diffLoading ? (
          <div className="p-2">
            <LoadingRows compact />
          </div>
        ) : hunks && hunks.length > 0 ? (
          // 逐 hunk 验收：未暂存改动按块展示，块头右侧「丢弃 / 暂存」
          <div>
            {diffError && (
              <InlineNotice tone="err" size="micro" className="border-b border-hairline px-2 py-1">{diffError}</InlineNotice>
            )}
            {hunksStaged && !inWs && (
              <div className="flex items-center gap-2 border-b border-hairline bg-warn/25 px-2.5 py-1.5 text-micro text-warn-text">
                <span className="min-w-0 flex-1">
                  该文件已有部分内容暂存；勾选后点「提交」只提交已暂存的块，下方未暂存的块留在工作区
                </span>
                {!readOnly && (
                  <button
                    type="button"
                    disabled={hunkBusy}
                    onClick={() => void unstageFile(f.path)}
                    className="shrink-0 rounded-md border border-current/35 px-2 py-0.5 transition-colors hover:bg-hover disabled:opacity-50"
                  >
                    取消暂存
                  </button>
                )}
              </div>
            )}
            {hunks.map((h) => {
              const body = hunkBodyLines(h.patch);
              return (
                <div
                  key={`${h.index}:${h.header}`}
                  className="border-b border-hairline/60 last:border-b-0"
                >
                  <div className="flex items-center gap-1 border-b border-hairline/60 bg-strip px-2.5 py-1">
                    {/* 块头白话「第 340 行 · 小标题」，git 原样的 @@ 头放悬停 */}
                    <span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-micro" title={h.header}>
                      <span className="shrink-0 font-medium text-l3">{hunkLabel(h.header).line}</span>
                      {hunkLabel(h.header).context && (
                        <span className="min-w-0 truncate text-l4">{hunkLabel(h.header).context}</span>
                      )}
                    </span>
                    {!readOnly && (
                      <>
                        <button
                          type="button"
                          disabled={hunkBusy}
                          onClick={() => void applyHunk(f.path, h, "discard")}
                          title="丢弃这块改动，恢复到暂存区状态（不可恢复，除非已提交）"
                          className="shrink-0 rounded-md px-2 py-0.5 text-micro text-warn-text transition-colors hover:bg-hover disabled:opacity-50"
                        >
                          丢弃
                        </button>
                        {!inWs && (
                          <button
                            type="button"
                            disabled={hunkBusy}
                            onClick={() => void applyHunk(f.path, h, "stage")}
                            title="把这块改动放进暂存区；勾选此文件点「提交」时只提交已暂存的块"
                            className="shrink-0 rounded-md px-2 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                          >
                            暂存
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  {body.length === 0 ? (
                    <p className="px-2 py-1.5 text-micro text-l4">空文件</p>
                  ) : (
                    <DiffBody
                      lines={body.slice(0, DIFF_LINE_CAP)}
                      start={parseHunkHeader(h.header) ?? { oldStart: 1, newStart: 1 }}
                      filePath={f.path}
                      canComment={canReviewComment}
                      comments={reviewComments}
                      draftKey={draftCommentKey}
                      draftText={draftCommentText}
                      onStartComment={startLineComment}
                      onDraftTextChange={setDraftCommentText}
                      onSaveComment={(item) => saveLineComment(f.path, item)}
                      onCancelComment={cancelLineComment}
                      onRemoveComment={removeReviewComment}
                    />
                  )}
                  {body.length > DIFF_LINE_CAP && (
                    <p className="flex items-center justify-between gap-2 border-t border-hairline px-2 py-1 text-micro text-l4">
                      <span>
                        仅渲染前 {DIFF_LINE_CAP} 行（共 {body.length} 行）
                        {inWs && onOpenReview ? "，完整内容见审阅视图" : ""}
                      </span>
                      {canOpen && (
                        <button
                          type="button"
                          onClick={() => openFileInPane(f.path)}
                          className="shrink-0 text-l3 underline-offset-2 hover:text-l1 hover:underline"
                        >
                          打开完整文件
                        </button>
                      )}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        ) : diffError ? (
          <p className="p-2 text-xs text-err-text">{diffError}</p>
        ) : diffLines ? (
          <>
            {hunksStaged && !inWs && (
              <div className="flex items-center gap-2 border-b border-hairline bg-strip px-2.5 py-1.5 text-micro text-l3">
                <span className="min-w-0 flex-1">改动已全部暂存；勾选后点「提交」将提交这些内容</span>
                {!readOnly && (
                  <button
                    type="button"
                    disabled={hunkBusy}
                    onClick={() => void unstageFile(f.path)}
                    className="shrink-0 rounded-md border border-field px-2 py-0.5 text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                  >
                    取消暂存
                  </button>
                )}
              </div>
            )}
            <DiffBody
              lines={diffLines.slice(0, DIFF_LINE_CAP)}
              filePath={f.path}
              canComment={canReviewComment}
              comments={reviewComments}
              draftKey={draftCommentKey}
              draftText={draftCommentText}
              onStartComment={startLineComment}
              onDraftTextChange={setDraftCommentText}
              onSaveComment={(item) => saveLineComment(f.path, item)}
              onCancelComment={cancelLineComment}
              onRemoveComment={removeReviewComment}
            />
            {diffLines.length > DIFF_LINE_CAP && (
              <p className="flex items-center justify-between gap-2 border-t border-hairline px-2 py-1 text-micro text-l4">
                <span>
                  仅渲染前 {DIFF_LINE_CAP} 行（共 {diffLines.length} 行）
                  {inWs && onOpenReview ? "，完整内容见审阅视图" : ""}
                </span>
                {canOpen && (
                  <button
                    type="button"
                    onClick={() => openFileInPane(f.path)}
                    className="shrink-0 text-l3 underline-offset-2 hover:text-l1 hover:underline"
                  >
                    打开完整文件
                  </button>
                )}
              </p>
            )}
          </>
        ) : null}
      </div>
    );
  }

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col">
      {/* 头部（次工具条 h-8 bg-strip，与预览/版本工具条同规格）：分支 / 任务基准 / 总增删 / 去评审 / 刷新 */}
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-hairline bg-strip px-3 text-xs">
        {status?.isRepo ? (
          inWs ? (
            <>
              <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-l1">
                <GitBranch size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="truncate">{status.branch}</span>
              </span>
              <span
                className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3"
                title={
                  wsDiff!.baseBranch === "HEAD"
                    ? "隔离运行的改动：相对这棵树最近一次提交，加上还没跟踪的新文件"
                    : `merge-base：任务改动是相对主分支 ${wsDiff!.baseBranch} 的共同起点（${wsDiff!.mergeBase.slice(0, 7)}）计算的`
                }
              >
                {/* Run 隔离树的基准是 HEAD，写「相对主分支 HEAD」读不通 */}
                {wsDiff!.baseBranch === "HEAD" ? "未提交的改动" : `相对主分支 ${wsDiff!.baseBranch}`}
              </span>
              {(wsDiff!.totalAdd > 0 || wsDiff!.totalDel > 0) && (
                <span className="ml-auto shrink-0 font-mono text-micro tabular-nums">
                  <span className="text-add">+{wsDiff!.totalAdd}</span>{" "}
                  <span className="text-del">-{wsDiff!.totalDel}</span>
                </span>
              )}
              {onOpenReview && (
                <button
                  type="button"
                  onClick={() => onOpenReview(cwd)}
                  title="打开工作区评审（查看完整改动、核验并合并回主项目）"
                  className={`${wsDiff!.totalAdd > 0 || wsDiff!.totalDel > 0 ? "" : "ml-auto"} inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-field bg-canvas px-2 text-xs font-medium text-l1 transition-colors hover:bg-hover`}
                >
                  <ClipboardCheck aria-hidden="true" size={13} strokeWidth={1.8} />
                  去评审
                </button>
              )}
            </>
          ) : (
            <>
              <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-l1">
                <GitBranch size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="truncate">{status.branch}</span>
              </span>
              {(status.ahead > 0 || status.behind > 0) && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-inset px-1.5 py-0.5 font-mono text-micro tabular-nums text-l3">
                  {status.ahead > 0 && (
                    <span className="inline-flex items-center gap-0.5">
                      <ArrowUp size={11} strokeWidth={2} aria-hidden="true" />
                      {status.ahead}
                    </span>
                  )}
                  {status.behind > 0 && (
                    <span className="inline-flex items-center gap-0.5 text-warn-text">
                      <ArrowDown size={11} strokeWidth={2} aria-hidden="true" />
                      {status.behind}
                    </span>
                  )}
                </span>
              )}
              {diffScope === "working" && (status.totalAdd > 0 || status.totalDel > 0) && (
                <span className="ml-auto shrink-0 font-mono text-micro tabular-nums">
                  <span className="text-add">+{status.totalAdd}</span>{" "}
                  <span className="text-del">-{status.totalDel}</span>
                </span>
              )}
            </>
          )
        ) : (
          <span className="inline-flex items-center gap-1.5 text-l4">
            <GitBranch size={13} strokeWidth={1.8} aria-hidden="true" />
            git
          </span>
        )}
        {status?.isRepo && files.length > 0 && fileViewMode !== "tree" && (
          <button
            type="button"
            onClick={() => {
              setSearchOpen((v) => {
                if (v) setSearchQuery("");
                return !v;
              });
            }}
            aria-pressed={searchOpen}
            aria-label="筛选改动文件"
            title="按文件名筛选改动列表"
            className={`${
              (inWs && (wsDiff!.totalAdd > 0 || wsDiff!.totalDel > 0 || Boolean(onOpenReview))) ||
              (!inWs && diffScope === "working" && (status.totalAdd > 0 || status.totalDel > 0))
                ? ""
                : "ml-auto"
            } flex size-6 shrink-0 items-center justify-center rounded-md transition-colors ${
              searchOpen || searchQuery
                ? "bg-seg-sel text-l1"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <Search size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        {status?.isRepo && (
          <button
            type="button"
            onClick={toggleFileViewMode}
            aria-pressed={fileViewMode === "tree"}
            aria-label={fileViewMode === "tree" ? "切回分组列表" : "切回目录文件树"}
            title={
              fileViewMode === "tree"
                ? "当前为目录文件树，点击切回状态分组列表"
                : "切换到目录文件树视图"
            }
            className={`${
              (files.length > 0 && fileViewMode !== "tree") ||
              (inWs && (wsDiff!.totalAdd > 0 || wsDiff!.totalDel > 0 || Boolean(onOpenReview))) ||
              (!inWs && diffScope === "working" && (status.totalAdd > 0 || status.totalDel > 0))
                ? ""
                : "ml-auto"
            } flex size-6 shrink-0 items-center justify-center rounded-md transition-colors ${
              fileViewMode === "tree"
                ? "bg-seg-sel text-l1"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <FolderTree size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        {status?.isRepo && wide && fileViewMode !== "tree" && (
          <button
            type="button"
            onClick={toggleList}
            title={listCollapsed ? "展开右侧文件目录与提交记录" : "收起右侧目录，差异占满整栏"}
            aria-label={listCollapsed ? "展开右侧目录" : "收起右侧目录"}
            aria-pressed={!listCollapsed}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            {listCollapsed ? (
              <PanelRightOpen size={13} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <PanelRightClose size={13} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            void refresh({ forceDiff: true, showSpinner: true });
            void loadRecentCommits();
            if (diffScope === "branch") void loadBranchDiff();
            else if (diffScope === "commit" && selectedCommit) void loadCommitFiles(selectedCommit);
          }}
          disabled={refreshing}
          title="刷新改动状态、提交记录与已展开 diff"
          aria-label="刷新改动"
          className={`${
            status?.isRepo ? "" : "ml-auto"
          } flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40`}
        >
          <RefreshCw
            size={13}
            strokeWidth={1.8}
            aria-hidden="true"
            className={refreshing ? "animate-spin" : undefined}
          />
        </button>
      </div>
      {(status?.isRepo || (diffScope === "turn" && turnView)) && (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-hairline bg-strip/50 px-2.5 py-1 text-micro">
          {status?.isRepo &&
            (inWs
              ? ([{ id: "working", label: "工作区改动" }] as const)
              : ([
                  { id: "working", label: "未提交" },
                  { id: "branch", label: "本分支全部" },
                ] as const)
            ).map((tab) => {
              const active = diffScope === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => switchDiffScope(tab.id)}
                  className={`rounded-md px-2 py-0.5 transition-colors ${
                    active ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          {diffScope === "branch" && branchDiff && (
            <div ref={baseMenuRef} className="relative">
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={baseMenuOpen}
                onClick={() => setBaseMenuOpen((v) => !v)}
                title="切换对比基准分支"
                className="inline-flex h-5 items-center gap-1 rounded-md border border-field bg-canvas px-1.5 font-mono text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                <span className="max-w-[7.5rem] truncate">{branchDiff.baseBranch}</span>
                <span className="text-l4">→ 工作树</span>
                <ChevronDown
                  size={11}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className={`shrink-0 text-l4 transition-transform ${baseMenuOpen ? "rotate-180" : ""}`}
                />
              </button>
              {baseMenuOpen && (
                <div
                  role="menu"
                  aria-label="选择对比基准分支"
                  className="ccode-float-surface ccode-menu-surface absolute left-0 top-full z-30 mt-1 max-h-56 w-52 overflow-y-auto rounded-xl border border-field p-1 text-xs"
                >
                  <div className="px-2 py-1 text-micro text-l4">对比基准分支</div>
                  {(branchDiff.availableBases ?? [branchDiff.baseBranch]).map((base) => {
                    const active = base === branchDiff.baseBranch;
                    return (
                      <button
                        key={base}
                        type="button"
                        role="menuitem"
                        onClick={() => pickCompareBase(base)}
                        className={`flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left font-mono text-micro transition-colors ${
                          active ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">{base}</span>
                        {active && <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {diffScope === "commit" && selectedCommit && (
            <span className="inline-flex items-center gap-1 rounded-md bg-seg-sel px-2 py-0.5 text-l1">
              <GitCommitHorizontal size={11} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
              <span className="font-mono">{selectedCommit.slice(0, 7)}</span>
              <button
                type="button"
                onClick={returnToAllChanges}
                className="ml-1 text-l3 underline-offset-2 hover:text-l1 hover:underline"
              >
                返回所有更改
              </button>
            </span>
          )}
          {diffScope === "turn" && turnView && (
            <span className="inline-flex items-center gap-1 rounded-md bg-seg-sel px-2 py-0.5 text-l1">
              <span>本轮改动 · {turnView.files.length} 个文件</span>
              <button
                type="button"
                onClick={returnToAllChanges}
                title={status?.isRepo ? "返回所有更改" : "退出本轮视图"}
                aria-label={status?.isRepo ? "返回所有更改" : "退出本轮视图"}
                className="ml-0.5 inline-flex size-4 items-center justify-center rounded text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                <X size={11} strokeWidth={2} aria-hidden="true" />
              </button>
            </span>
          )}
          {largeDiff && (
            <span
              className="rounded-md bg-inset px-1.5 py-0.5 text-l3"
              title={`共 ${files.length} 个文件（+${viewTotalAdd} -${viewTotalDel}），改动较大已默认保持收起以防卡顿`}
            >
              大型差异
            </span>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {(diffScope === "branch" || diffScope === "commit" || diffScope === "turn") &&
              (viewTotalAdd > 0 || viewTotalDel > 0) && (
                <span className="font-mono tabular-nums text-l4">
                  {viewTotalAdd > 0 && <span className="text-add">+{viewTotalAdd}</span>}
                  {viewTotalAdd > 0 && viewTotalDel > 0 ? " " : ""}
                  {viewTotalDel > 0 && <span className="text-del">-{viewTotalDel}</span>}
                </span>
              )}
            {files.length > 0 && (fileViewMode !== "tree" || wide || panelWidth >= 560) && (
              expandedPaths.size > 0 ? (
                <button
                  type="button"
                  onClick={collapseAllDiffs}
                  title="收起全部已展开的文件差异"
                  className="inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  <ChevronsDownUp size={11.5} strokeWidth={1.8} aria-hidden="true" />
                  <span>全部收起</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    const q = searchQuery.trim().toLowerCase();
                    const list = q
                      ? files.filter((f) => f.path.toLowerCase().includes(q))
                      : files;
                    expandVisibleBatch(list);
                  }}
                  title={
                    files.length > BULK_EXPAND_CAP
                      ? `展开前 ${BULK_EXPAND_CAP} 个文件差异连续查看（防止一次性渲染过多卡顿）`
                      : "展开全部文件差异连续查看"
                  }
                  className="inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  <ChevronsUpDown size={11.5} strokeWidth={1.8} aria-hidden="true" />
                  <span>{files.length > BULK_EXPAND_CAP ? `展开前 ${BULK_EXPAND_CAP}` : "展开全部"}</span>
                </button>
              )
            )}
          </div>
        </div>
      )}
      {status?.isRepo && searchOpen && fileViewMode !== "tree" && (
        <div className="shrink-0 border-b border-hairline bg-strip/50 px-2.5 py-1.5">
          <div className="relative flex items-center">
            <Search
              size={12}
              strokeWidth={1.8}
              aria-hidden="true"
              className="pointer-events-none absolute left-2 text-l4"
            />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchQuery("");
                  setSearchOpen(false);
                }
              }}
              placeholder="按文件名或路径筛选改动…"
              aria-label="按文件名筛选改动"
              className="h-7 w-full rounded-md bg-inset pl-6 pr-6 text-xs text-l2 outline-none placeholder:text-l4 focus:bg-raised"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="清空筛选"
                className="absolute right-1 flex size-5 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                <X size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}
      {worktreeMerge && !readOnly && !status?.merging && (
        <GitWorktreeMergeBar
          target={worktreeMerge}
          onInsertToChat={onInsertToChat}
          onRemoved={onWorktreeRemoved}
          onChanged={() => void refresh()}
        />
      )}
      {status?.merging && !readOnly && (
        <div className="mx-2.5 mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-warn-text/25 bg-warn/20 px-3 py-2 text-xs text-warn-text">
          <TriangleAlert size={14} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            正在合并，有冲突。解决后提交，或取消合并。
          </span>
          {onInsertToChat && (
            <button
              type="button"
              onClick={() =>
                onInsertToChat(
                  `当前目录（${cwd}）合并出现冲突。请运行 git status 查看全部冲突文件并妥善解决冲突，验证通过后告诉我。`,
                )
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-xs font-medium text-cta-text hover:brightness-105"
            >
              <Sparkles size={11} strokeWidth={2} aria-hidden="true" />
              <span>让 AI 解冲突</span>
            </button>
          )}
          <button
            type="button"
            className="shrink-0 rounded-md border border-field bg-strip px-2.5 py-1 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
            disabled={running !== null}
            onClick={() => void abortMerge()}
          >
            {running === "abort" ? "取消中…" : "取消合并"}
          </button>
        </div>
      )}

      {/* 改动主从视图：未选中全宽文件列表；选中后左栏 diff 主区 + 右栏紧凑文件列 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {error ? (
          <div className="p-3">
            <p className="text-xs text-err-text">{error}</p>
            {/* git 缺失（后端固定错误串，见 dep-check.ts）：错误行旁给一键安装出口 */}
            <GitInstallOffer error={error} onInstalled={() => void refresh()} />
          </div>
        ) : !status && diffScope !== "turn" ? (
          <div className="p-3"><LoadingRows compact /></div>
        ) : !status?.isRepo && diffScope !== "turn" ? (
          <div className="flex h-full flex-col overflow-auto p-3">
            {recentTouchedFiles && recentTouchedFiles.length > 0 ? (
              <div className="space-y-3">
                <div className="rounded-lg border border-hairline bg-strip/60 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-l1">非 Git 目录 · 本次对话改动</span>
                    {!readOnly && (
                      <button
                        type="button"
                        disabled={initRepoBusy}
                        onClick={() => void initGitRepoHere()}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-field bg-canvas px-2 text-micro font-medium text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                      >
                        <FolderGit2 size={12} strokeWidth={1.8} aria-hidden="true" />
                        {initRepoBusy ? "初始化中…" : "初始化 Git"}
                      </button>
                    )}
                  </div>
                  <p className="mt-1 text-micro leading-relaxed text-l4">
                    当前目录未启用版本管理，下面汇总了本段对话中 AI 写入或修改过的文件。
                  </p>
                </div>
                <div className="space-y-0.5">
                  {recentTouchedFiles.map((item) => (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => {
                        if (onOpenFile) onOpenFile(item.path);
                        else {
                          setPreviewReq({
                            path: item.path,
                            name: item.name,
                            root: previewRoot(item.path, cwd, IS_WINDOWS),
                          });
                          setPage("terminal");
                        }
                      }}
                      title={item.path}
                      className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors hover:bg-hover"
                    >
                      <FileTypeBadge path={item.rel} />
                      <span className="min-w-0 flex-1 truncate font-mono text-l2">
                        {item.rel}
                      </span>
                      <span className="shrink-0 text-micro text-l4">查看</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center">
                <EmptyState title="不是 git 仓库" detail={cwd} />
                {!readOnly && (
                  <button
                    type="button"
                    disabled={initRepoBusy}
                    onClick={() => void initGitRepoHere()}
                    className={`${secondaryActionClass} mt-1 inline-flex items-center gap-1.5`}
                  >
                    <FolderGit2 size={13} strokeWidth={1.8} aria-hidden="true" />
                    {initRepoBusy ? "初始化中…" : "初始化 Git 仓库"}
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (() => {
          const q = searchQuery.trim().toLowerCase();
          const visibleFiles = q
            ? files.filter((f) => f.path.toLowerCase().includes(q))
            : files;
          const fileTree = fileViewMode === "tree" ? buildDiffFileTree(visibleFiles) : null;
          // 宽栏（≥ 560px）切「左侧连续差异 + 右侧目录文件树」；常规侧栏宽度走「上纯目录树 + 下全宽单文件差异」
          const treeSplit = fileViewMode === "tree" && panelWidth >= 560;
          const useSplitLayout = wide || treeSplit;
          const scopeBusyOrError =
            (diffScope === "branch" && (branchDiffLoading || Boolean(branchDiffError))) ||
            (diffScope === "commit" && (commitDiffLoading || Boolean(commitDiffError)));

          if (!useSplitLayout && fileTree && files.length > 0 && !scopeBusyOrError) {
            const activeFile =
              (activeDiffPath && files.find((f) => f.path === activeDiffPath)) ||
              files.find((f) => expandedPaths.has(f.path)) ||
              null;
            return (
              <div className="flex h-full flex-col overflow-hidden">
                <div
                  className={`ccode-chat-scroll overflow-y-auto px-2 py-2 ${
                    activeFile ? "max-h-[42%] shrink-0" : "min-h-0 flex-1"
                  }`}
                >
                  <DiffFileTree
                    nodes={fileTree}
                    collapsedDirs={collapsedDirs}
                    onToggleDir={toggleDirCollapsed}
                    activeDiffPath={activeFile?.path ?? null}
                    expandedPaths={expandedPaths}
                    selectable={!isHistoryScope && !inWs && !readOnly}
                    selectedPaths={selectedPaths}
                    onToggleSelect={togglePath}
                    onSelectFile={(f) => {
                      if (activeFile?.path === f.path && expandedPaths.has(f.path)) {
                        toggleDiff(f);
                      } else {
                        setActiveDiffPath(f.path);
                        setExpandedPaths(new Set([f.path]));
                        const cached = diffCacheRef.current[f.path];
                        if (!cached || (!cached.loading && cached.sig !== fileChangeSig(f))) {
                          void loadExpandedDiff(f);
                        }
                      }
                    }}
                    emptyLabel={`没有匹配「${searchQuery.trim()}」的改动文件`}
                    showSearch={true}
                    searchQuery={searchQuery}
                    onSearchChange={setSearchQuery}
                  />
                </div>
                {activeFile && (
                  <div className="flex min-h-0 flex-1 flex-col border-t border-hairline">
                    <DiffActiveFileBar
                      file={activeFile}
                      onOpenFile={openFileInPane}
                      onClose={() => toggleDiff(activeFile)}
                    />
                    <div className="ccode-chat-scroll min-h-0 flex-1 overflow-y-auto p-2">
                      {renderDiffContent(activeFile)}
                    </div>
                  </div>
                )}
                {renderCommitsDrawer(true)}
              </div>
            );
          }

          const mainBody =
            diffScope === "branch" && branchDiffLoading ? (
              <div className="p-3"><LoadingRows compact /></div>
            ) : diffScope === "branch" && branchDiffError ? (
              <div className="p-3 text-xs text-err-text">{branchDiffError}</div>
            ) : diffScope === "commit" && commitDiffLoading ? (
              <div className="p-3"><LoadingRows compact /></div>
            ) : diffScope === "commit" && commitDiffError ? (
              <div className="p-3 text-xs text-err-text">{commitDiffError}</div>
            ) : files.length === 0 ? (
              <div className="p-3">
                <EmptyState
                  title={
                    diffScope === "branch"
                      ? "本分支相对基准暂无改动"
                      : diffScope === "commit"
                        ? recentCommits.length === 0
                          ? "暂无提交记录"
                          : "这次提交没有文件差异"
                        : "没有未提交的改动"
                  }
                  detail={
                    diffScope === "branch"
                      ? branchDiff
                        ? `当前与 ${branchDiff.baseBranch} 一致，可点击上方基准下拉切换对比分支。`
                        : "切回「未提交」查看工作区状态。"
                      : diffScope === "commit"
                        ? "在「提交记录」列表里切换其他提交或返回「所有更改」。"
                        : inWs
                          ? "可以继续下一步，或在下方「提交记录」回看历史改动。"
                          : "工作区很干净，可切换「本分支全部」或在「提交记录」里回看历史改动。"
                  }
                />
              </div>
            ) : fileTree ? (
              visibleFiles.length === 0 ? (
                <div className="px-2 py-6 text-center text-xs text-l4">
                  没有匹配「{searchQuery.trim()}」的改动文件
                </div>
              ) : (
                flattenDiffTreeFiles(fileTree).map((f) => renderFullRow(f))
              )
            ) : visibleFiles.length === 0 ? (
              <div className="px-2 py-6 text-center text-xs text-l4">
                没有匹配「{searchQuery.trim()}」的改动文件
              </div>
            ) : (
              groupFilesByStatus(visibleFiles).map((group) => (
                <div key={group.key} className="mt-2.5 first:mt-0">
                  <div
                    className={`mb-1 flex items-center gap-1.5 px-1.5 text-micro ${
                      group.key === "unmerged" ? "text-warn-text" : "text-l4"
                    }`}
                  >
                    {group.key === "unmerged" && (
                      <TriangleAlert size={11} strokeWidth={2} aria-hidden="true" />
                    )}
                    <span className="font-medium">{group.label}</span>
                    <span className="rounded-full bg-inset px-1.5 py-px tabular-nums text-l3">
                      {group.files.length}
                    </span>
                  </div>
                  {group.files.map((f) => renderFullRow(f))}
                </div>
              ))
            );

          if (useSplitLayout) {
            const showSideRail = treeSplit || !listCollapsed;
            return (
              <div className={`flex h-full ${railDragging ? "select-none" : ""}`}>
                {/* 左侧主区：改动文件与可同时展开的连续差异流 */}
                <div className="ccode-chat-scroll min-w-0 flex-1 overflow-y-auto p-2.5">
                  {mainBody}
                </div>
                {/* 右侧栏：中间分割线支持左右拖拽调宽、双击复原，左右各留抓手热区不被裁切 */}
                {showSideRail && (
                  <>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="拖动调整左侧改动与右侧文件树宽度"
                      aria-valuemin={RAIL_MIN_WIDTH}
                      aria-valuemax={
                        panelWidth > 0
                          ? Math.max(RAIL_MIN_WIDTH, Math.min(RAIL_MAX_WIDTH, panelWidth - LEFT_MIN_WIDTH))
                          : RAIL_MAX_WIDTH
                      }
                      aria-valuenow={effectiveRailWidth}
                      tabIndex={0}
                      title="拖动调整左右分栏宽度，双击恢复默认"
                      onPointerDown={(event) => {
                        event.preventDefault();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        railDragRef.current = {
                          startX: event.clientX,
                          startWidth: effectiveRailWidthRef.current,
                        };
                        setRailDragging(true);
                      }}
                      onPointerMove={(event) => {
                        const drag = railDragRef.current;
                        if (!drag) return;
                        const next = clampRailWidth(
                          drag.startWidth + (drag.startX - event.clientX),
                          panelWidth,
                        );
                        setSavedRailWidth(next);
                      }}
                      onPointerUp={(event) => {
                        if (!railDragRef.current) return;
                        railDragRef.current = null;
                        setRailDragging(false);
                        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                          event.currentTarget.releasePointerCapture(event.pointerId);
                        }
                        persistRailWidth(effectiveRailWidthRef.current);
                      }}
                      onPointerCancel={() => {
                        railDragRef.current = null;
                        setRailDragging(false);
                      }}
                      onDoubleClick={() => {
                        setSavedRailWidth(null);
                        persistRailWidth(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                        event.preventDefault();
                        const delta = event.key === "ArrowLeft" ? 16 : -16;
                        const next = clampRailWidth(effectiveRailWidthRef.current + delta, panelWidth);
                        setSavedRailWidth(next);
                        persistRailWidth(next);
                      }}
                      className="group relative z-20 w-px shrink-0 cursor-col-resize bg-hairline outline-none"
                    >
                      <span className="absolute inset-y-0 -left-1.5 -right-1.5 flex justify-center">
                        <span
                          className={`h-full w-0.5 transition-colors ${
                            railDragging
                              ? "bg-l3"
                              : "bg-transparent group-hover:bg-field group-focus-visible:bg-l3"
                          }`}
                        />
                      </span>
                    </div>
                    <div
                      style={{ width: effectiveRailWidth }}
                      className="flex shrink-0 flex-col overflow-hidden"
                    >
                      <div className="ccode-chat-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
                        {fileTree ? (
                          <DiffFileTree
                            nodes={fileTree}
                            collapsedDirs={collapsedDirs}
                            onToggleDir={toggleDirCollapsed}
                            activeDiffPath={activeDiffPath}
                            expandedPaths={expandedPaths}
                            selectable={!isHistoryScope && !inWs && !readOnly}
                            selectedPaths={selectedPaths}
                            onToggleSelect={togglePath}
                            onSelectFile={jumpToFileInStream}
                            emptyLabel={files.length === 0 ? "当前视图无改动文件" : "无匹配文件"}
                            showSearch={true}
                            searchQuery={searchQuery}
                            onSearchChange={setSearchQuery}
                          />
                        ) : visibleFiles.length === 0 ? (
                          <p className="px-2 py-3 text-micro text-l4">
                            {files.length === 0 ? "当前视图无改动文件" : "无匹配文件"}
                          </p>
                        ) : (
                          groupFilesByStatus(visibleFiles).map((group) => (
                            <div key={group.key} className="mt-2 first:mt-0">
                              <div className="mb-0.5 flex items-center gap-1 px-1.5 text-micro text-l4">
                                <span className="font-medium">{group.label}</span>
                                <span className="tabular-nums">{group.files.length}</span>
                              </div>
                              {group.files.map((f) => renderCompactRow(f))}
                            </div>
                          ))
                        )}
                      </div>
                      {renderCommitsDrawer(false)}
                    </div>
                  </>
                )}
              </div>
            );
          }

          return (
            <div className="flex h-full flex-col overflow-hidden">
              <div className="ccode-chat-scroll min-h-0 flex-1 overflow-y-auto p-2">
                {mainBody}
              </div>
              {renderCommitsDrawer(true)}
            </div>
          );
        })()}
      </div>

      {/* 行级 Diff 评审批注汇总条：有批注时悬浮在提交区上方，一键带回主对话让 AI 按条修改 */}
      {reviewComments.length > 0 && onInsertToChat && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-warn-text/25 bg-warn/15 px-3 py-1.5 text-xs">
          <span className="truncate text-warn-text">
            已写 <span className="font-medium tabular-nums">{reviewComments.length}</span> 条行级批注
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setReviewComments([])}
              className="rounded-md px-1.5 py-0.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              清空
            </button>
            <button
              type="button"
              onClick={() => {
                const formatted = formatDiffReviewComments(reviewComments);
                if (formatted) {
                  onInsertToChat(formatted);
                  setReviewComments([]);
                }
              }}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-warn-text/30 bg-canvas px-2 text-xs font-medium text-warn-text transition-colors hover:bg-hover"
            >
              <Send size={11} strokeWidth={2} aria-hidden="true" />
              发回主对话修改
            </button>
          </div>
        </div>
      )}

      {/* 交给下一步的文件（内部叫提货单 artifacts.yaml，仅工作区任务视图）：产物本身不进 git，
          清单随提交传递，下一步开工时列进任务书。界面不露 md5 / 工作区名，收进悬停 */}
      {inWs && (
        <div className="shrink-0 border-t border-hairline px-3 py-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-l3">交给下一步的文件</span>
            {!readOnly && (
              <button
                type="button"
                onClick={() => void registerArtifact()}
                disabled={registering}
                className="shrink-0 rounded-md px-2 py-1 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                {registering ? "加入中…" : "加入文件…"}
              </button>
            )}
          </div>
          {artifacts.length === 0 ? (
            <p className="text-xs leading-relaxed text-l4">
              PDF、Word 等成品不在上面的改动里，加到这里下一步的 AI 才读得到
            </p>
          ) : (
            <ul className="max-h-32 space-y-0.5 overflow-auto">
              {artifacts.map((a) => (
                <li
                  key={a.path}
                  title={`${a.path}\n${formatSize(a.size)} · 来自工作区「${a.producedBy}」 · 校验值 ${a.hash.slice(0, 8)}`}
                  className="rounded-md px-1.5 py-1 text-xs transition-colors hover:bg-hover"
                >
                  <div className="flex items-center gap-1.5">
                    <FileTypeBadge path={a.path} />
                    <span className="min-w-0 flex-1 truncate text-l2">{a.name}</span>
                    <span className="shrink-0 text-micro tabular-nums text-l4">{formatSize(a.size)}</span>
                    {isArtifactPreviewable(a.path) && (
                      <button
                        type="button"
                        onClick={() => {
                          if (onOpenFile) {
                            onOpenFile(a.path);
                          } else {
                            setPreviewReq({
                              path: a.path,
                              name: a.name,
                              root: previewRoot(a.path, cwd, IS_WINDOWS),
                            });
                            setPage("terminal");
                          }
                        }}
                        title="在 Mesa 里预览这份文件"
                        className="shrink-0 rounded-md px-1.5 py-0.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
                      >
                        查看
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        void invoke("reveal_in_folder", { path: a.path }).catch((e) => setError(String(e)))
                      }
                      className="shrink-0 rounded-md px-1.5 py-0.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
                    >
                      {revealFolderLabel(IS_MAC, IS_WINDOWS)}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 提交区：干净且无待推送提交/无报错时收起；回看分支/历史提交视图时隐藏 */}
      {status?.isRepo && !isHistoryScope && !readOnly && (hasChanges || status.ahead > 0 || output !== null) && (
        <div className="shrink-0 border-t border-hairline bg-strip/60 p-2.5">
          {hasChanges && (
            <div className="mb-2 flex items-center justify-between text-xs text-l3">
              <span className="tabular-nums">
                {/* 工作区模式上面列的是累计改动，提交的只是还没提交的那部分：写清楚，免得和列表条数对不上 */}
                {inWs
                  ? `这次提交 ${selectedFiles.length} 个未提交的文件`
                  : `${selectedFiles.length} / ${files.length}`}
              </span>
              {!inWs && (
                <button
                  type="button"
                  onClick={() =>
                    setSelectedPaths(allSelected ? new Set() : new Set(files.map((file) => file.path)))
                  }
                  className="rounded-md px-1.5 py-0.5 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  {allSelected ? "清空" : "全选"}
                </button>
              )}
            </div>
          )}
          {!hasChanges && status.ahead > 0 ? (
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-xs text-l3">
                本地有 {status.ahead} 个提交未推送到远程
              </span>
              <button
                type="button"
                onClick={() => void retryPush()}
                disabled={running !== null}
                title="git push：推送本地未推送的提交到远程"
                className={`${primaryActionClass} shrink-0`}
              >
                {running === "push" ? "推送中…" : `推送 ↑${status.ahead}`}
              </button>
            </div>
          ) : hasChanges ? (
            <>
              <div className="mb-2 flex items-center gap-1.5">
                <input
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  onCompositionStart={commitImeRef.current.onCompositionStart}
                  onCompositionEnd={commitImeRef.current.onCompositionEnd}
                  onKeyDown={(e) => {
                    if (commitImeRef.current.blocksKey(e)) return;
                    // Enter / ⌘Enter 都是「快速提交」（按钮上标注 ⌘Enter 是熟手提示）
                    if (e.key === "Enter" && canCommit) void doCommit(false);
                  }}
                  placeholder="说明（可空）"
                  disabled={running !== null || aiBusy}
                  className={`${fieldClass} h-8 disabled:opacity-50`}
                />
                <button
                  type="button"
                  onClick={genMessage}
                  disabled={!canCommit || aiBusy || running !== null}
                  aria-label="AI 生成提交说明"
                  title="生成 Commit Message（AI 分析 diff 后填入输入框，可再改；速度取决于模型）"
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-field bg-strip text-l2 transition-colors hover:bg-inset hover:text-l1 disabled:cursor-not-allowed disabled:opacity-45 ${
                    aiBusy ? "animate-pulse text-cta" : ""
                  }`}
                >
                  <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void doCommit(false)}
                  disabled={!canCommit}
                  title={`git commit：把勾选的改动提交到当前分支（${IS_MAC ? "⌘" : "Ctrl+"}Enter）`}
                  className={`${primaryActionClass} flex-1`}
                >
                  {running === "commit" ? "提交中…" : "提交"}
                </button>
                <button
                  type="button"
                  onClick={() => void doCommit(true)}
                  disabled={!canCommit}
                  title="git commit + push：提交到当前分支并推送到远程"
                  className={`${secondaryActionClass} flex-1`}
                >
                  {running === "push" ? "推送中…" : "提交并推送"}
                </button>
              </div>
            </>
          ) : null}
          {output && (
            <div className="mt-2 rounded-lg ccode-well p-2.5 text-xs">
              <pre
                className={`max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono ${
                  output.phase === "push" ? "text-warn-text" : "text-err-text"
                }`}
              >
                {output.text}
              </pre>
              {output.phase === "push" && (
                <button
                  type="button"
                  onClick={() => void retryPush()}
                  disabled={running !== null}
                  className={`${compactPrimaryActionClass} mt-2`}
                >
                  {running === "push" ? "推送中…" : "重试推送"}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {/* 提交/推送成功 toast：主题 CTA 绿，右下角浮出，2.5s 自动淡出 */}
      {toast && (
        <div
          className={`ccode-float-surface fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-lg border border-cta-bd bg-cta px-3.5 py-2 text-xs font-medium text-cta-text transition-all duration-300 ${
            toast.hiding ? "translate-y-1 opacity-0" : "translate-y-0 opacity-100"
          }`}
        >
          <Check size={14} strokeWidth={2.2} aria-hidden="true" />
          <span>{toast.text}</span>
          {toast.afterPush && onOpenPr && (
            <button
              type="button"
              className="ml-1 underline decoration-cta-text/50 underline-offset-2 hover:decoration-cta-text disabled:no-underline disabled:opacity-80"
              disabled={prOpening}
              onClick={() => {
                if (prOpening) return;
                if (toastTimerRef.current) {
                  clearTimeout(toastTimerRef.current);
                  toastTimerRef.current = null;
                }
                setPrOpening(true);
                void Promise.resolve(onOpenPr(cwd)).finally(() => {
                  setPrOpening(false);
                  setToast((t) => (t ? { ...t, hiding: true } : t));
                  toastTimerRef.current = setTimeout(() => setToast(null), 300);
                });
              }}
            >
              {prOpening ? "打开中…" : "打开 Pull Request"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** memo：父级重渲染不级联到 git 面板（其内部轮询/状态自更新不受影响） */
export default memo(GitPanel);
