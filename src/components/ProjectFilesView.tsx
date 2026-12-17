import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AppWindow,
  BookOpen,
  BookmarkPlus,
  ChevronRight,
  Columns2,
  Copy,
  CopyPlus,
  ExternalLink,
  FilePlus,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSymlink,
  Link2Off,
  Locate,
  LocateFixed,
  Maximize2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  SquareCheck,
  SquareTerminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { openPath as openPathWithSystem, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useAppStore } from "../store";
import { beginAskAi } from "./AskAiModal";
import type { DirEntryDto, SearchResultDto } from "./FileTree";
import {
  ghostActionClass,
  iconActionClass,
  inlineActionClass,
  projectWellClass,
  rowActionClass,
  searchFieldClass,
} from "./PageFrame";
import FileKindFilters from "./FileKindFilters";
import ContextMenu from "./ContextMenu";
import { confirmDialog, confirmDialogOpen } from "./ConfirmDialog";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { parentDir, pathWithin, revealFolderLabel, samePath } from "../path-utils";
import { absTime, relTime } from "../rel-time";
import {
  ancestorDirsToReveal,
  batchAskPrompt,
  externalGroupLabel,
  fileMatchesProjectFilter,
  filterExternalLinkedFiles,
  flattenVisibleFiles,
  folderCountLabel,
  inTypingContext,
  neighborFile,
  projectFilePreviewKind,
  rangeSelect,
  supportsImmersiveReader,
  type ExternalLinkedFile,
  type ProjectFileFilter,
} from "../project-files";
import { displayFileTitle, LIT_STATE_LABELS, pdfLitState, type LitReadState } from "../lit-list";
import type { PaperNoteLink } from "../lit-watch";
import { toast } from "../toast";
import { officeKindCounts } from "../project-status";
import type { OfficeDocDto, RunDto, TaskDto, TaskReviewDto } from "../types";
import {
  declaredTaskKindsForMode,
  markForProjectFile,
  relativeProjectPath,
  visibleDeclaredTasks,
} from "../project-tasks";
import { goalReviewCopy } from "../goal-review";
import FileTypeMark from "./FileTypeMark";
import ProjectFilePreview from "./ProjectFilePreview";
import { cachedNotePaired, checkNotePaired, isMarkdownNote } from "../note-pdf-pair";
import { Modal } from "./Modal";
import { armDraftHandoff } from "../file-draft-handoff";
import { openFileInWindow, popOutFileToWindow } from "../file-window-open";
import { organizePdfExcerpt } from "../pdf-organize";
import {
  clampFileTreeWidth,
  FILE_TREE_DEFAULT_REM,
  FILE_TREE_MIN_REM,
  FILE_TREE_PREVIEW_MIN_REM,
  FILE_TREE_WIDTH_KEY,
  parseFileTreeWidth,
} from "../file-tree-width";
import { canHandleDragDrop } from "../drag-drop-arbitration";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import {
  dropTargetAt,
  duplicatePath,
  importDropped,
  nameDraftPrompt,
  pickMoveTarget,
  stemSelection,
  submitNameDraft as submitNameDraftCmd,
  type NameDraft,
} from "../file-ops";
import {
  CreateOrSaveAsFileModal,
  ImportMaterialModal,
  type SaveAsTargetSeed,
} from "./FileMaterialModal";
import { loadProjectExternalLinks } from "./ExternalLinksTreeSection";
import {
  PathMoveFollowupBanner,
  PathMoveImpactModal,
  usePathMoveController,
} from "./PathMoveImpactModal";

type EntryCache = Record<string, DirEntryDto[]>;

/** 目录重载的短路比较：字段级一致就当没变（name 由 path 派生，不重复比） */
function sameEntries(a: DirEntryDto[], b: DirEntryDto[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.path !== y.path ||
      x.isDir !== y.isDir ||
      x.size !== y.size ||
      x.modified !== y.modified ||
      x.childCount !== y.childCount
    ) {
      return false;
    }
  }
  return true;
}

/** 宽屏（Tailwind lg）判定；测试环境没有 matchMedia 时按宽屏 */
function wideQuery(): MediaQueryList | null {
  return typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 1024px)") : null;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

function modifiedLabel(iso: string | null | undefined): string {
  return relTime(iso ?? null);
}

/** 修改时间：行悬停时让位给行内图标（图标排在行尾、不再浮层压在上面——
 *  悬停底色是半透明的，压上去时间会从图标底下透出来，2026-10-17 用户截图） */
function FileModified({ iso }: { iso: string | null | undefined }) {
  const label = modifiedLabel(iso);
  if (!label) return null;
  return (
    <span
      className="shrink-0 text-micro text-l4 group-hover:hidden group-focus-within:hidden"
      title={absTime(iso ?? null) || undefined}
    >
      {label}
    </span>
  );
}

/** 文件夹行尾：里面有几项（与文件的修改时间同一位置，悬停同样让位给行内图标） */
function FolderCount({ count }: { count: number | undefined }) {
  const label = folderCountLabel(count);
  if (!label) return null;
  return (
    <span className="shrink-0 text-micro text-l4 group-hover:hidden group-focus-within:hidden">
      {label}
    </span>
  );
}

/** PDF 行的阅读状态（与资源列表同一套词与样式；未读不写） */
const LIT_PILL: Record<Exclude<LitReadState, "unread">, string> = {
  read: "bg-inset text-l3",
  queued: "border border-field bg-canvas text-l2",
  accumulated: "bg-canvas text-l4",
};
function LitPill({ state }: { state: LitReadState }) {
  if (state === "unread") return null;
  return (
    <span className={`inline-flex shrink-0 rounded-full px-1.5 py-px text-micro ${LIT_PILL[state]}`}>
      {LIT_STATE_LABELS[state]}
    </span>
  );
}

type LitFacts = {
  notes: PaperNoteLink[];
  included: { title: string }[];
  readingList: { title: string }[];
};
const NO_LIT_FACTS: LitFacts = { notes: [], included: [], readingList: [] };

function asFileEntry(file: {
  path: string;
  name: string;
  size?: number;
  modified?: string | null;
}): DirEntryDto {
  return {
    path: file.path,
    name: file.name,
    isDir: false,
    size: file.size ?? 0,
    modified: file.modified ?? null,
  };
}

export default function ProjectFilesView({
  projectPath,
  workMode,
  preferredAgent,
  preferredProfile,
  preferredModel,
  onError,
  focusPath,
  focusToken,
  onFocusHandled,
}: {
  projectPath: string;
  workMode?: string | null;
  preferredAgent?: string | null;
  preferredProfile?: string | null;
  preferredModel?: string | null;
  onError: (message: string) => void;
  /** 从待获取清单跳过来：展开父目录并打开这篇 */
  focusPath?: string | null;
  focusToken?: number | null;
  onFocusHandled?: () => void;
}) {
  const setPage = useAppStore((s) => s.setPage);
  const setReaderReq = useAppStore((s) => s.setReaderReq);
  /** 在这个目录开一个纯终端（shell）：侧栏所属文件夹下多一行「终端」（2026-10-24 起不再借「进入目录」改正在聊的那段） */
  const openShellAt = (path: string) => {
    const st = useAppStore.getState();
    st.setPendingTerminal({ cwd: path, extraEnv: {}, title: path.split(/[\\/]/).filter(Boolean).pop() ?? path, shellOnly: true });
    st.setPage("terminal");
  };
  const [cache, setCache] = useState<EntryCache>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<DirEntryDto | null>(null);
  /** 「对照」钉在左边的那份文件（宽屏与窗口预览里并排看两份；2026-10-26） */
  const [compare, setCompare] = useState<DirEntryDto | null>(null);
  const compareDirtyRef = useRef(false);
  const [windowed, setWindowed] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ProjectFileFilter>("all");
  const [officeDocs, setOfficeDocs] = useState<OfficeDocDto[]>([]);
  /** 项目外只读关联文件（如 Zotero 导入登记在 project.toml 的 PDF，不复制到项目目录） */
  const [externalFiles, setExternalFiles] = useState<
    (ExternalLinkedFile & { exists?: boolean; brokenReason?: string | null })[]
  >([]);
  const [externalOpen, setExternalOpen] = useState(false);
  const [createModalDir, setCreateModalDir] = useState<string | null>(null);
  const [saveAsModalSeed, setSaveAsModalSeed] = useState<SaveAsTargetSeed | null>(null);
  const [importModalState, setImportModalState] = useState<{
    dir: string;
    seedPaths?: string[];
  } | null>(null);
  const [searchHits, setSearchHits] = useState<SearchResultDto[] | null>(null);
  const [goalMarks, setGoalMarks] = useState<
    { relative: string; goalName: string; pending: boolean }[]
  >([]);
  // 文件行的「沉浸阅读」：PDF 永远有；md 笔记要配得上本篇 PDF 才有（note-pdf-pair.ts）。悬停 / 聚焦到这一行时才去问，
  // 问到了加一刷新这一列（2026-10-25 用户：没有 PDF 的文件也挂「沉浸阅读」有歧义）
  const [, setPairTick] = useState(0);
  function probeNotePair(path: string) {
    if (!isMarkdownNote(path) || cachedNotePaired(path) !== undefined) return;
    void checkNotePaired(path).then((ok) => {
      if (ok) setPairTick((n) => n + 1);
    });
  }
  function rowHasReader(path: string, name: string): boolean {
    return supportsImmersiveReader(name) && (!isMarkdownNote(name) || cachedNotePaired(path) === true);
  }
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    path: string;
    isDir: boolean;
  } | null>(null);
  const [previewMoreMenu, setPreviewMoreMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [createMenu, setCreateMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  /** 顶上名字输入行：新建文件 / 新建文件夹 / 重命名（file-ops.ts） */
  const [nameDraft, setNameDraft] = useState<NameDraft | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  /** 从访达拖进来时正悬停的落点文件夹（高亮用） */
  const [dropDir, setDropDir] = useState<string | null>(null);
  /** 命中 2000 项展示上限的目录（点名提示；低于上限的重载解除） */
  const [truncDir, setTruncDir] = useState<string | null>(null);
  /** 多选（只选文件）：⌘ / Ctrl 点加减、Shift 点连选；有选中时列表上方出批量操作条 */
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const pickAnchorRef = useRef<string | null>(null);
  /** PDF 行阅读状态的三份事实（笔记配对 / 精读清单 / 积累清单），项目切换与文件变化后重读 */
  const [litFacts, setLitFacts] = useState<LitFacts>(NO_LIT_FACTS);
  const pendingMark = goalReviewCopy(workMode).fileMark;
  const listRef = useRef<HTMLDivElement>(null);
  /** 当前预览的未保存编辑（编辑器上报；换/关预览经 confirmLoseDirty 确认） */
  const dirtyRef = useRef(false);
  // 侧栏预览（宽屏）与列表下方预览（窄屏）只挂一份：原先两份同时挂着、靠 CSS 藏一份，
  // 同一文件两个编辑器各自读盘监听。窗口宽窄切换时没保存的修改跟过去（file-draft-handoff）
  const [wide, setWide] = useState(() => wideQuery()?.matches ?? true);
  useEffect(() => {
    const mq = wideQuery();
    if (!mq) return;
    const onChange = () => {
      const path = previewPathRef.current;
      if (path && dirtyRef.current) armDraftHandoff(path);
      setWide(mq.matches);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  // 分栏时文件树的宽度（file-tree-width.ts）：拖分隔条改、双击回默认，记本机
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRem = () => parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 14;
  const [treeWidth, setTreeWidth] = useState(() => {
    try {
      return parseFileTreeWidth(localStorage.getItem(FILE_TREE_WIDTH_KEY), rootRem());
    } catch {
      return FILE_TREE_DEFAULT_REM * rootRem();
    }
  });
  function startTreeResize(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = (handle.parentElement?.getBoundingClientRect().width ?? 0) || treeWidth;
    const hostW = hostRef.current?.getBoundingClientRect().width || Number.POSITIVE_INFINITY;
    let last = startW;
    const move = (ev: PointerEvent) => {
      last = clampFileTreeWidth(startW + ev.clientX - startX, rootRem(), hostW);
      setTreeWidth(last);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      try {
        localStorage.setItem(FILE_TREE_WIDTH_KEY, String(last));
      } catch {
        /* 存不下只影响下次打开 */
      }
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }
  function resetTreeWidth() {
    setTreeWidth(FILE_TREE_DEFAULT_REM * rootRem());
    try {
      localStorage.removeItem(FILE_TREE_WIDTH_KEY);
    } catch {
      /* 同上 */
    }
  }

  /** quiet=true 给监听器的后台重载用：失败不弹错（目录多半已被 Agent 删/改名），
   *  并把该目录从展开集合与缓存里收掉——否则每轮 fs 事件都重拉死路径、反复报错 */
  const load = useCallback(
    async (path: string, quiet = false) => {
      try {
        const entries = await invoke<DirEntryDto[]>("list_dir", {
          path,
          showHidden: false,
          withCounts: true,
        });
        setCache((current) => {
          // 内容没变就保留旧引用：agent 持续写盘期间监听器每轮重载，
          // 不短路的话每 500ms 全树重渲一次
          const old = current[path];
          if (old && sameEntries(old, entries)) return current;
          return { ...current, [path]: entries };
        });
        setTruncDir((cur) =>
          entries.length >= 2000 ? path : cur === path ? null : cur,
        );
        return entries;
      } catch (reason) {
        if (quiet) {
          setExpanded((cur) => {
            if (!cur.has(path)) return cur;
            const next = new Set(cur);
            next.delete(path);
            return next;
          });
          setCache((cur) => {
            if (!(path in cur)) return cur;
            const next = { ...cur };
            delete next[path];
            return next;
          });
        } else {
          onError(`读取项目文件失败：${String(reason)}`);
        }
        return [] as DirEntryDto[];
      }
    },
    [onError],
  );

  /** 办公类清单（类型计数 + 「最近」视图的数据源，后端按修改时间降序） */
  const reloadOffice = useCallback((root: string) => {
    void invoke<OfficeDocDto[]>("list_office_docs", { root })
      .then(setOfficeDocs)
      .catch(() => setOfficeDocs([]));
  }, []);

  /** 读不到（非科研项目、没有 papers/）就当三份都空：PDF 行不标状态 */
  const reloadLitFacts = useCallback((root: string) => {
    void Promise.all([
      invoke<PaperNoteLink[]>("list_paper_notes", { projectRoot: root }).catch(() => []),
      invoke<{ title: string }[]>("list_included_entries", { projectRoot: root }).catch(() => []),
      invoke<{ title: string }[]>("list_reading_list_entries", { projectRoot: root }).catch(() => []),
    ]).then(([notes, included, readingList]) =>
      setLitFacts({ notes: notes ?? [], included: included ?? [], readingList: readingList ?? [] }),
    );
  }, []);

  /** 项目外只读关联资源（如从 Zotero 导入的 PDF，本体留在原库、登记在 project.toml resources） */
  const reloadExternal = useCallback((root: string) => {
    void loadProjectExternalLinks(root)
      .then((links) =>
        setExternalFiles(
          links.map((item) => ({
            path: item.path,
            name: item.name,
            title: item.title,
            isZotero: item.isZotero,
            rel: item.isZotero ? "Zotero · 只读" : "外链 · 只读",
            exists: item.exists,
            brokenReason: item.brokenReason,
          })),
        ),
      )
      .catch(() => setExternalFiles([]));
  }, []);

  useEffect(() => {
    setCache({});
    setExpanded(new Set());
    setPicked(new Set());
    pickAnchorRef.current = null;
    setLitFacts(NO_LIT_FACTS);
    reloadLitFacts(projectPath);
    setExternalFiles([]);
    setExternalOpen(false);
    reloadExternal(projectPath);
    setPreview(null);
    setCompare(null);
    compareDirtyRef.current = false;
    setWindowed(false);
    setQuery("");
    setFilter("all");
    setSearchHits(null);
    // 截断提示/右键菜单/新建输入也是项目局部状态，切课题一起清；
    // 脏标志不清会带着旧项目的「没保存修改」去误拦新项目
    setTruncDir(null);
    setMenu(null);
    setNameDraft(null);
    dirtyRef.current = false;
    setLoading(true);
    void load(projectPath).finally(() => setLoading(false));
    reloadOffice(projectPath);
    const kinds = declaredTaskKindsForMode(workMode);
    if (kinds.size === 0) {
      setGoalMarks([]);
    } else {
      void Promise.all([
        invoke<TaskDto[]>("task_list", { projectRoot: projectPath }),
        invoke<RunDto[]>("run_list", { projectRoot: projectPath }),
      ])
        .then(async ([tasks, runs]) => {
          const declared = visibleDeclaredTasks(tasks, kinds);
          const latest = new Map<string, RunDto>();
          for (const run of runs) {
            if (!latest.has(run.taskId)) latest.set(run.taskId, run);
          }
          const marks: { relative: string; goalName: string; pending: boolean }[] = [];
          for (const task of declared) {
            if (task.status !== "pending_review") continue;
            const run = latest.get(task.id);
            if (!run || run.status !== "completed") continue;
            try {
              const review = await invoke<TaskReviewDto>("task_output_changes", {
                runId: run.id,
              });
              for (const change of review.changes) {
                if (change.kind === "deleted") continue;
                marks.push({
                  relative: change.path,
                  goalName: task.name,
                  pending: true,
                });
              }
            } catch {
              /* 读不到变更时不标 */
            }
          }
          setGoalMarks(marks);
        })
        .catch(() => setGoalMarks([]));
    }
  }, [load, projectPath, reloadOffice, reloadLitFacts, reloadExternal, workMode]);

  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const onFocusHandledRef = useRef(onFocusHandled);
  onFocusHandledRef.current = onFocusHandled;

  // 文件监听（与终端树同一套 watch_dir/fs-changed，后端 500ms 防抖）：
  // Agent 写完的产物自动出现；监听失败退回手动刷新
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let watchId: string | null = null;
    // Agent 连续写盘时每 500ms 来一次事件：阅读状态要读三份清单，攒 1.5 秒再读一次
    let litTimer: number | undefined;
    void (async () => {
      try {
        watchId = await invoke<string>("watch_dir", { path: projectPath });
        if (cancelled) {
          invoke("unwatch_dir", { id: watchId }).catch(() => {});
          return;
        }
        const fn = await listen(`fs-changed-${watchId}`, () => {
          if (cancelled) return;
          for (const p of [projectPath, ...expandedRef.current])
            void load(p, true);
          reloadOffice(projectPath);
          window.clearTimeout(litTimer);
          litTimer = window.setTimeout(() => {
            if (cancelled) return;
            reloadLitFacts(projectPath);
            reloadExternal(projectPath);
          }, 1500);
        });
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
      } catch {
        // 目录不可读等：静默退回手动刷新
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(litTimer);
      unlisten?.();
      if (watchId) invoke("unwatch_dir", { id: watchId }).catch(() => {});
    };
  }, [projectPath, load, reloadOffice, reloadLitFacts, reloadExternal]);

  /** 刷新 = 根目录 + 已展开目录全部重拉（旧实现只重载根，子目录永远停在第一次展开） */
  function refresh() {
    for (const p of [projectPath, ...expandedRef.current]) void load(p);
    reloadOffice(projectPath);
    reloadLitFacts(projectPath);
    reloadExternal(projectPath);
  }

  useEffect(() => {
    if (!focusPath || focusToken == null || loading) return;
    let cancelled = false;
    void (async () => {
      // 当前预览有未保存编辑且用户拒绝丢弃：不替换预览，深链照常消费掉
      if (!(await confirmLoseDirty())) {
        onFocusHandledRef.current?.();
        return;
      }
      if (!pathWithin(focusPath, projectPath, IS_WINDOWS)) {
        const focusName = focusPath.split(/[\\/]/).pop() ?? focusPath;
        setExternalOpen(true);
        setPreview(asFileEntry({ path: focusPath, name: focusName }));
        setFilter("all");
        setQuery("");
        setWindowed(false);
        requestAnimationFrame(() => {
          const el = listRef.current?.querySelector(
            `[data-file-path="${CSS.escape(focusPath)}"]`,
          );
          el?.scrollIntoView({ block: "nearest" });
        });
        onFocusHandledRef.current?.();
        return;
      }
      const dirs = ancestorDirsToReveal(projectPath, focusPath, IS_WINDOWS);
      const nextExpanded = new Set(expandedRef.current);
      let listing = cacheRef.current[projectPath] ?? [];
      for (const dir of dirs) {
        if (cancelled) return;
        const name = dir.split(/[\\/]/).pop() ?? dir;
        const hit = listing.find(
          (entry) =>
            entry.isDir &&
            (samePath(entry.path, dir, IS_WINDOWS) || entry.name === name),
        );
        const dirPath = hit?.path ?? dir;
        nextExpanded.add(dirPath);
        listing = cacheRef.current[dirPath] ?? (await load(dirPath));
      }
      if (cancelled) return;
      const focusName = focusPath.split(/[\\/]/).pop() ?? focusPath;
      const dirHit = listing.find(
        (entry) =>
          entry.isDir &&
          (samePath(entry.path, focusPath, IS_WINDOWS) ||
            entry.name === focusName),
      );
      if (dirHit) {
        nextExpanded.add(dirHit.path);
        setExpanded(nextExpanded);
        await load(dirHit.path);
        if (cancelled) return;
        setPreview(null);
        setFilter("all");
        setQuery("");
        setWindowed(false);
        requestAnimationFrame(() => {
          const el = listRef.current?.querySelector(
            `[data-file-path="${CSS.escape(dirHit.path)}"]`,
          );
          el?.scrollIntoView({ block: "nearest" });
        });
        onFocusHandledRef.current?.();
        return;
      }
      setExpanded(nextExpanded);
      const file = listing.find(
        (entry) =>
          !entry.isDir &&
          (samePath(entry.path, focusPath, IS_WINDOWS) ||
            entry.name === focusName),
      );
      if (file) setPreview(file);
      else if (/\.[A-Za-z0-9]+$/.test(focusName)) void openPath(focusPath);
      setFilter("all");
      setQuery("");
      setWindowed(false);
      requestAnimationFrame(() => {
        const target = file?.path ?? focusPath;
        const el = listRef.current?.querySelector(
          `[data-file-path="${CSS.escape(target)}"]`,
        );
        el?.scrollIntoView({ block: "nearest" });
      });
      onFocusHandledRef.current?.();
    })();
    return () => {
      cancelled = true;
    };
  }, [focusPath, focusToken, loading, projectPath, load]);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    const timer = window.setTimeout(() => {
      invoke<SearchResultDto[]>("search_files", {
        root: projectPath,
        query: q,
        showHidden: false,
      })
        .then(setSearchHits)
        .catch(() => setSearchHits([]));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [projectPath, query]);

  const externalByPath = useMemo(
    () => new Map(externalFiles.map((file) => [file.path, file])),
    [externalFiles],
  );
  const isExternalPath = useCallback(
    (p: string) => !pathWithin(p, projectPath, IS_WINDOWS),
    [projectPath],
  );
  const fileRootFor = useCallback(
    (p: string) => (isExternalPath(p) ? (parentDir(p) ?? projectPath) : projectPath),
    [isExternalPath, projectPath],
  );
  const externalReadOnlyNote = useCallback(
    (p: string) =>
      isExternalPath(p)
        ? `${externalByPath.get(p)?.isZotero ? "Zotero 库" : "项目外"}只读引用（文件仍在原位置，不在此处修改）`
        : undefined,
    [externalByPath, isExternalPath],
  );

  const filtering = filter !== "all" || !!query.trim();
  const kindCounts = useMemo(
    () =>
      officeKindCounts([
        ...officeDocs.map((doc) => doc.path),
        ...externalFiles.map((file) => file.path),
      ]),
    [officeDocs, externalFiles],
  );

  const filteredFiles = useMemo(() => {
    const extMatches = filterExternalLinkedFiles(externalFiles, filter, query).map((file) => ({
      path: file.path,
      name: file.name,
      rel: file.rel,
      modified: null as string | null,
    }));
    const appendExt = (
      base: { path: string; name: string; rel?: string; modified?: string | null }[],
    ) => {
      if (extMatches.length === 0) return base;
      const seen = new Set(base.map((item) => item.path));
      return [...base, ...extMatches.filter((item) => !seen.has(item.path))];
    };
    if (searchHits) {
      return appendExt(
        searchHits.filter(
          (hit) => !hit.isDir && fileMatchesProjectFilter(hit.path, filter),
        ),
      );
    }
    if (filter === "all" && !query.trim()) return [];
    const q = query.trim().toLowerCase();
    const localMatches = officeDocs.filter((doc) => {
      if (filter !== "recent" && !fileMatchesProjectFilter(doc.path, filter))
        return false;
      if (!q) return true;
      return (
        doc.name.toLowerCase().includes(q) || doc.rel.toLowerCase().includes(q)
      );
    });
    return appendExt(localMatches);
  }, [externalFiles, filter, officeDocs, query, searchHits]);

  const visibleFiles = useMemo(() => {
    if (filtering) {
      return filteredFiles.map((file) => asFileEntry(file));
    }
    const local = flattenVisibleFiles(cache, projectPath, expanded);
    if (!externalOpen || externalFiles.length === 0) return local;
    return [...local, ...externalFiles.map((file) => asFileEntry(file))];
  }, [cache, expanded, externalFiles, externalOpen, filteredFiles, filtering, projectPath]);

  const prevFile = neighborFile(visibleFiles, preview?.path, -1);
  const nextFile = neighborFile(visibleFiles, preview?.path, 1);

  async function toggle(path: string) {
    const next = new Set(expanded);
    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
      if (!cache[path]) await load(path);
    }
    setExpanded(next);
  }

  /** 有未保存编辑时先经确认再换/关预览（终端页预览页签与终端树切根同款保护）。
   *  确认「继续」即视为丢弃已拍板：清掉脏标志，后续换文件不再重复问 */
  async function confirmLoseDirty(): Promise<boolean> {
    if (!dirtyRef.current) return true;
    const ok = await confirmDialog(
      "当前预览有没保存的修改，继续就会丢掉这些修改。仍要继续？",
      { danger: true, confirmText: "继续" },
    );
    if (ok) dirtyRef.current = false;
    return ok;
  }

  /** keepWindow=true 只换文件不动窗口态：窗口预览里 ↑/↓ 步进、点 md 链接
   *  跳转时大窗保持打开（旧行为；收窗口只发生在点列表行与关预览） */
  function applyPreview(entry: DirEntryDto | null, keepWindow = false) {
    dirtyRef.current = false;
    setPreview(entry);
    if (!keepWindow) setWindowed(false);
  }

  /** 侧栏 ⇄ 窗口预览：编辑器会换一个实例，先 arm 让没保存的修改跟过去（不再要人确认丢掉） */
  function moveHost(toWindow: boolean) {
    if (!preview || windowed === toWindow) return;
    if (dirtyRef.current) armDraftHandoff(preview.path);
    if (compare && compareDirtyRef.current) armDraftHandoff(compare.path);
    setWindowed(toWindow);
  }

  async function pickFile(entry: DirEntryDto) {
    if (preview && samePath(preview.path, entry.path, IS_WINDOWS)) {
      moveHost(false);
      return;
    }
    if (!(await confirmLoseDirty())) return;
    applyPreview(entry);
  }

  const visibleFilesRef = useRef(visibleFiles);
  visibleFilesRef.current = visibleFiles;
  const previewPathRef = useRef(preview?.path);
  previewPathRef.current = preview?.path;

  async function openPath(absPath: string) {
    if (preview && samePath(preview.path, absPath, IS_WINDOWS)) return;
    if (!(await confirmLoseDirty())) return;
    applyPreview(
      {
        path: absPath,
        name: absPath.split(/[\\/]/).pop() ?? absPath,
        isDir: false,
        size: 0,
        modified: null,
      },
      true,
    );
  }

  async function closePreview() {
    if (!(await confirmLoseDirty())) return;
    applyPreview(null);
    // 预览关了，对照也一起收（对照栏有没保存的修改时 closeCompare 会再问）
    if (compare) await closeCompare();
  }

  async function stepPreview(delta: -1 | 1) {
    const next = neighborFile(
      visibleFilesRef.current,
      previewPathRef.current,
      delta,
    );
    if (!next) return;
    if (!(await confirmLoseDirty())) return;
    applyPreview(asFileEntry(next), true);
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest("[data-file-path]")) {
      active.blur();
    }
  }

  function askAi(entry: DirEntryDto) {
    beginAskAi({
      path: entry.path,
      name: entry.name,
      cwd: projectPath,
      root: projectPath,
      reuseKey: `project-file:${projectPath}:${entry.path}`,
      preferredAgent,
      preferredProfile,
      preferredModel,
    });
  }

  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const pickedList = useMemo(() => [...picked], [picked]);
  const pickedPdfs = pickedList.filter((p) => /\.pdf$/i.test(p));
  const pickedHasExternal = pickedList.some((p) => isExternalPath(p));

  function clearPicked() {
    setPicked(new Set());
    pickAnchorRef.current = null;
  }

  // 换筛选 / 改搜索词后列表换了一批，留着看不见的选中容易误删：一起清掉
  useEffect(() => {
    clearPicked();
  }, [filter, query]);

  /** 点文件行：⌘（Windows / Linux 上 Ctrl）点加减选中，Shift 点从上次点的那行连选；
   *  普通点照旧预览，并清掉多选。正在预览的那份算「已经点过的」（Finder 同款：先点一份，再 ⌘ / Shift 点另一份） */
  function clickFile(event: React.MouseEvent, entry: DirEntryDto) {
    const additive = IS_MAC ? event.metaKey : event.ctrlKey;
    if (additive || event.shiftKey) {
      event.preventDefault();
      const order = visibleFilesRef.current.map((f) => f.path);
      const current = previewPathRef.current;
      const seed = current && order.includes(current) ? current : null;
      const anchor = pickAnchorRef.current ?? seed;
      setPicked((cur) => {
        const next = new Set(cur);
        if (next.size === 0 && seed) next.add(seed);
        if (event.shiftKey) {
          for (const p of rangeSelect(order, anchor, entry.path)) next.add(p);
        } else if (next.has(entry.path)) {
          next.delete(entry.path);
        } else {
          next.add(entry.path);
        }
        return next;
      });
      if (!event.shiftKey || !anchor) pickAnchorRef.current = entry.path;
      return;
    }
    if (pickedRef.current.size) setPicked(new Set());
    pickAnchorRef.current = entry.path;
    void pickFile(entry);
  }

  /** 右键菜单「选择」：不知道快捷键也能开始多选 */
  function addToPicked(path: string) {
    setPicked((cur) => new Set(cur).add(path));
    pickAnchorRef.current = path;
  }

  function askAiPicked() {
    const paths = pickedList;
    if (paths.length === 0) return;
    if (paths.length === 1) {
      askAi(asFileEntry({ path: paths[0], name: baseName(paths[0]) }));
      return;
    }
    beginAskAi({
      path: paths[0],
      name: `${paths.length} 个文件`,
      cwd: projectPath,
      root: projectPath,
      reuseKey: `project-files:${projectPath}:${[...paths].sort().join("|")}`,
      prompt: batchAskPrompt(paths),
      preferredAgent,
      preferredProfile,
      preferredModel,
    });
  }

  /** 选中的 PDF 一起进积累清单：题名先按项目题录找真名（与阅读区顶栏同一个查法），找不到用文件名 */
  async function accumulatePicked() {
    const pdfs = pickedPdfs;
    let added = 0;
    let already = 0;
    let firstError = "";
    for (const pdf of pdfs) {
      try {
        const known = await invoke<string | null>("reader_paper_title", {
          projectRoot: projectPath,
          pdfPath: pdf,
        }).catch(() => null);
        const res = await invoke<{ added: boolean }>("add_reading_list_entry", {
          projectRoot: projectPath,
          title: known?.trim() || displayFileTitle(baseName(pdf)),
          authorsYear: "",
          source: "",
          link: "",
        });
        if (res.added) added += 1;
        else already += 1;
      } catch (reason) {
        if (!firstError) firstError = String(reason);
      }
    }
    reloadLitFacts(projectPath);
    const failed = pdfs.length - added - already;
    const parts = [added ? `已加入积累 ${added} 篇` : "没有新加入的"];
    if (already) parts.push(`${already} 篇本来就在清单里`);
    if (failed) parts.push(`${failed} 篇没加上：${firstError}`);
    toast(parts.join("，"), failed && !added ? "error" : "info");
  }

  async function movePicked() {
    const paths = pickedList.filter((p) => !isExternalPath(p));
    if (paths.length === 0) return;
    const touchesPreview =
      preview && paths.some((p) => samePath(preview.path, p, IS_WINDOWS));
    if (touchesPreview && !(await confirmLoseDirty())) return;
    let dest: string | null;
    try {
      dest = await pickMoveTarget(parentDir(paths[0]) ?? projectPath, projectPath, IS_WINDOWS);
    } catch (reason) {
      onError(`移动失败：${String(reason)}`);
      return;
    }
    if (!dest) return;
    const failures: string[] = [];
    for (const path of paths) {
      try {
        const next = await invoke<string>("fs_move_path", { path, destDir: dest, root: projectPath });
        followCompare(path, next);
        if (preview && samePath(preview.path, path, IS_WINDOWS)) followMoved(preview.path, path, next);
      } catch (reason) {
        failures.push(`${baseName(path)}：${String(reason)}`);
      }
    }
    clearPicked();
    setExpanded((prev) => new Set(prev).add(dest));
    refresh();
    if (failures.length) onError(`有 ${failures.length} 个没移过去——${failures.join("；")}`);
  }

  async function deletePicked() {
    const paths = pickedList.filter((p) => !isExternalPath(p));
    if (paths.length === 0) return;
    const names = paths.map(baseName);
    const shown = names.slice(0, 5).join("、") + (names.length > 5 ? ` 等 ${names.length} 个` : "");
    if (
      !(await confirmDialog(`删除这 ${paths.length} 个文件（${shown}）？将移入系统回收站。`, {
        danger: true,
      }))
    )
      return;
    const failures: string[] = [];
    for (const path of paths) {
      try {
        await invoke("fs_delete_path", { path, root: projectPath });
        if (compare && samePath(compare.path, path, IS_WINDOWS)) {
          compareDirtyRef.current = false;
          setCompare(null);
        }
        if (preview && samePath(preview.path, path, IS_WINDOWS)) {
          dirtyRef.current = false;
          setPreview(null);
          setWindowed(false);
        }
      } catch (reason) {
        failures.push(`${baseName(path)}：${String(reason)}`);
      }
    }
    clearPicked();
    refresh();
    if (failures.length) onError(`有 ${failures.length} 个没删掉——${failures.join("；")}`);
  }

  // 有选中时 Esc 先取消选择（不关预览）；打字控件、菜单、弹窗里的 Esc 归它们自己
  useEffect(() => {
    if (picked.size === 0) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      const target = event.target as HTMLElement | null;
      if (inTypingContext(target) || menu || confirmDialogOpen()) return;
      if (document.querySelector(".ccode-modal-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      clearPicked();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picked, menu]);

  /** 每篇 PDF 的阅读状态，按三份事实算一次缓存住（行渲染时直接取） */
  const litStateOf = useMemo(() => {
    const memo = new Map<string, LitReadState>();
    return (path: string): LitReadState => {
      let state = memo.get(path);
      if (state === undefined) {
        state = pdfLitState(path, litFacts);
        memo.set(path, state);
      }
      return state;
    };
  }, [litFacts]);

  function readPdf(entry: DirEntryDto) {
    setReaderReq({ pdfPath: entry.path, projectRoot: projectPath });
    setPage("terminal");
  }

  /** md 笔记「⛶ 沉浸阅读」（与 ArtifactChecklist 同链路）：reader_for_note 一次给齐
   *  归属项目根 + 配对 PDF + 实际笔记路径；无配对 PDF（仅摘要笔记）/未合并等工作区
   *  场景的失败原因直接透出给用户 */
  async function readNote(entry: { path: string }) {
    try {
      const r = await invoke<{
        projectRoot: string;
        pdfPath: string;
        notePath: string;
      }>("reader_for_note", { notePath: entry.path });
      setReaderReq({
        pdfPath: r.pdfPath,
        projectRoot: r.projectRoot,
        notePath: r.notePath,
      });
      setPage("terminal");
    } catch (reason) {
      onError(String(reason));
    }
  }

  /** 行悬停/预览工具条共用的 ⺆ 入口分发：PDF 直接进；md 笔记经配对进 */
  function openImmersive(entry: DirEntryDto) {
    if (/\.pdf$/i.test(entry.name)) readPdf(entry);
    else void readNote(entry);
  }

  /** 搜索/筛选平铺里丢掉了目录上下文：定位 = 展开父链、退回树视图、滚到这一行。
   *  预览不换文件，未保存编辑不受影响 */
  async function locateInTree(absPath: string) {
    if (isExternalPath(absPath)) {
      setExternalOpen(true);
      setFilter("all");
      setQuery("");
      requestAnimationFrame(() => {
        const el = listRef.current?.querySelector(
          `[data-file-path="${CSS.escape(absPath)}"]`,
        );
        el?.scrollIntoView({ block: "nearest" });
      });
      return;
    }
    const dirs = ancestorDirsToReveal(projectPath, absPath, IS_WINDOWS);
    let listing = cacheRef.current[projectPath] ?? [];
    for (const dir of dirs) {
      const name = dir.split(/[\\/]/).pop() ?? dir;
      const hit = listing.find(
        (entry) =>
          entry.isDir &&
          (samePath(entry.path, dir, IS_WINDOWS) || entry.name === name),
      );
      if (!hit) break;
      // 必须用 load 的返回值：await 后 cacheRef 要到下一次渲染才刷新，
      // 立刻读会拿到旧缓存，父链连续两层未缓存时定位静默失败
      listing = cacheRef.current[hit.path] ?? (await load(hit.path));
      setExpanded((prev) => new Set(prev).add(hit.path));
    }
    setFilter("all");
    setQuery("");
    requestAnimationFrame(() => {
      const el = listRef.current?.querySelector(
        `[data-file-path="${CSS.escape(absPath)}"]`,
      );
      el?.scrollIntoView({ block: "nearest" });
    });
  }

  /** 右键删除：确认后走系统回收站（fs_delete_path 后端有保护路径/根目录护栏） */
  async function deleteMenuTarget(m: { path: string; isDir: boolean }) {
    const name = m.path.split(/[\\/]/).pop() ?? m.path;
    if (
      !(await confirmDialog(
        `删除「${name}」${m.isDir ? "（含全部内容）" : ""}？将移入系统回收站。`,
        { danger: true },
      ))
    )
      return;
    try {
      await invoke("fs_delete_path", { path: m.path, root: projectPath });
      // 把被删路径（含其下的展开项）从展开集合与缓存里收掉，
      // 否则 refresh 与后续 fs 事件还会重拉死路径、弹出成功删除却报错的提示
      setExpanded((cur) => {
        const next = new Set<string>();
        for (const p of cur) {
          if (p === m.path || pathWithin(p, m.path, IS_WINDOWS)) continue;
          next.add(p);
        }
        return next;
      });
      setCache((cur) => {
        const next: EntryCache = {};
        for (const [k, v] of Object.entries(cur)) {
          if (k === m.path || pathWithin(k, m.path, IS_WINDOWS)) continue;
          next[k] = v;
        }
        return next;
      });
      if (
        compare &&
        (samePath(compare.path, m.path, IS_WINDOWS) || pathWithin(compare.path, m.path, IS_WINDOWS))
      ) {
        compareDirtyRef.current = false;
        setCompare(null);
      }
      // 删的就是当前预览（或其所在目录）：直接关掉，不存在丢编辑的问题
      if (
        preview &&
        (samePath(preview.path, m.path, IS_WINDOWS) ||
          pathWithin(preview.path, m.path, IS_WINDOWS))
      ) {
        dirtyRef.current = false;
        setPreview(null);
        setWindowed(false);
      }
      refresh();
    } catch (reason) {
      onError(`删除失败：${String(reason)}`);
    }
  }

  const pathMove = usePathMoveController({
    root: projectPath,
    isWindows: IS_WINDOWS,
    onApplied: ({ oldPath, newPath }) => {
      forgetPath(oldPath);
      followCompare(oldPath, newPath);
      if (
        preview &&
        (samePath(preview.path, oldPath, IS_WINDOWS) || pathWithin(preview.path, oldPath, IS_WINDOWS))
      ) {
        followMoved(preview.path, oldPath, newPath);
      }
      const destParent = parentDir(newPath);
      if (destParent && pathWithin(destParent, projectPath, IS_WINDOWS)) {
        setExpanded((prev) => new Set(prev).add(destParent));
      }
      refresh();
    },
  });

  /** 提交顶上的名字输入：新建文件夹 / 新建文件 / 重命名 */
  async function submitNameDraft() {
    const d = nameDraft;
    setNameDraft(null);
    if (!d || !d.value.trim()) return;
    const verb = d.kind === "folder" ? "新建文件夹" : d.kind === "file" ? "新建文件" : "重命名";
    try {
      if (d.kind === "rename") {
        const renamingPreview =
          preview &&
          (samePath(preview.path, d.path, IS_WINDOWS) || pathWithin(preview.path, d.path, IS_WINDOWS));
        // 改的是正在预览（或它所在文件夹）的文件：先过未保存确认，改完预览跟到新路径
        if (renamingPreview && !(await confirmLoseDirty())) return;
        await pathMove.requestRename(d.path, d.value.trim(), menuIsDirRef.current);
        return;
      }
      const created = await submitNameDraftCmd(d, projectPath);
      // 新东西落在被右键的目录里：展开它才看得见；新建的文件直接打开
      setExpanded((prev) => new Set(prev).add(d.dir));
      if (d.kind === "file" && (await confirmLoseDirty())) {
        applyPreview(asFileEntry({ path: created, name: baseName(created) }));
      }
      refresh();
    } catch (reason) {
      onError(`${verb}失败：${String(reason)}`);
    }
  }

  /** 对照栏里的文件被改名 / 移走：跟到新路径 */
  function followCompare(from: string, to: string) {
    setCompare((c) => {
      if (!c) return c;
      if (!samePath(c.path, from, IS_WINDOWS) && !pathWithin(c.path, from, IS_WINDOWS)) return c;
      const moved = samePath(c.path, from, IS_WINDOWS) ? to : to + c.path.slice(from.length);
      return asFileEntry({ path: moved, name: baseName(moved) });
    });
  }

  /** 关对照栏：有没保存的修改先问 */
  async function closeCompare() {
    if (
      compareDirtyRef.current &&
      !(await confirmDialog("对照栏里的文件有没保存的修改，关掉就会丢掉。仍要关？", {
        danger: true,
        confirmText: "关掉",
      }))
    )
      return;
    compareDirtyRef.current = false;
    setCompare(null);
  }

  /** 预览中的文件（或它所在文件夹）被改名 / 移走：预览跟到新路径 */
  function followMoved(previewPath: string, from: string, to: string) {
    const moved = samePath(previewPath, from, IS_WINDOWS) ? to : to + previewPath.slice(from.length);
    applyPreview(asFileEntry({ path: moved, name: baseName(moved) }), true);
  }

  const menuIsDirRef = useRef(false);
  function startNameDraft(d: NameDraft) {
    setNameDraft(d);
    requestAnimationFrame(() => {
      const input = nameInputRef.current;
      if (!input) return;
      input.focus();
      if (d.kind === "rename") {
        const [a, b] = stemSelection(d.value, menuIsDirRef.current);
        input.setSelectionRange(a, b);
      }
    });
  }

  /** 路径被改名 / 移走后，把它（及其下）从展开集合与缓存里收掉，免得重拉死路径 */
  function forgetPath(path: string) {
    setExpanded((cur) => {
      const next = new Set<string>();
      for (const p of cur) {
        if (p === path || pathWithin(p, path, IS_WINDOWS)) continue;
        next.add(p);
      }
      return next;
    });
    setCache((cur) => {
      const next: EntryCache = {};
      for (const [k, v] of Object.entries(cur)) {
        if (k === path || pathWithin(k, path, IS_WINDOWS)) continue;
        next[k] = v;
      }
      return next;
    });
  }

  async function moveMenuTarget(m: { path: string; isDir: boolean }) {
    const affectsPreview =
      preview && (samePath(preview.path, m.path, IS_WINDOWS) || pathWithin(preview.path, m.path, IS_WINDOWS));
    if (affectsPreview && !(await confirmLoseDirty())) return;
    try {
      await pathMove.requestPickAndMove(m.path, m.isDir);
    } catch (reason) {
      onError(`移动失败：${String(reason)}`);
    }
  }

  async function duplicateMenuTarget(m: { path: string }) {
    try {
      await duplicatePath(m.path, projectPath);
      refresh();
    } catch (reason) {
      onError(`复制失败：${String(reason)}`);
    }
  }

  // 从访达 / 资源管理器拖进来：落在文件夹行上放进那个文件夹，落在文件行上放进它所在的文件夹，
  // 落在列表空白处放进项目根。只复制，不移动原文件
  useEffect(() => {
    let unlisten: Promise<() => void>;
    try {
      unlisten = getCurrentWebviewWindow().onDragDropEvent(onDrop);
    } catch {
      return; // 没有窗口（测试环境）：不接拖放
    }
    return () => {
      void unlisten.then((fn) => fn());
    };
    function onDrop(event: { payload: DragDropEvent }) {
      const p = event.payload;
      if (p.type === "leave") {
        setDropDir(null);
        return;
      }
      if (p.type !== "over" && p.type !== "drop") return;
      if (!canHandleDragDrop(p.position)) {
        setDropDir(null);
        return;
      }
      const hit = dropTargetAt(p.position.x, p.position.y, "[data-drop-dir], [data-files-drop-zone]");
      const dir = hit ? (hit.getAttribute("data-drop-dir") ?? projectPath) : null;
      if (p.type === "over") {
        setDropDir(dir);
        return;
      }
      setDropDir(null);
      if (!dir || !p.paths.length) return;
      // 拖到文件树默认进入「复制进项目」预览弹窗（允许切换为引用原位置或重名策略）；失败回落快速复制辅助
      if (p.paths.length > 0) {
        setImportModalState({ dir, seedPaths: p.paths });
        return;
      }
      void importDropped(p.paths, dir, projectPath)
        .then(() => refresh())
        .catch((reason) => onError(`放进项目失败：${String(reason)}`));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath]);

  useEffect(() => {
    setPreviewMoreMenu(null);
  }, [preview?.path]);

  useEffect(() => {
    if (!preview) return;
    const node = listRef.current?.querySelector(
      `[data-file-path="${CSS.escape(preview.path)}"]`,
    );
    node?.scrollIntoView({ block: "nearest" });
  }, [preview]);

  useEffect(() => {
    if (!preview) return;
    function onKey(event: KeyboardEvent) {
      if (event.isComposing) return;
      const target = event.target as HTMLElement | null;
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        // 打字焦点（Monaco/输入框）与组合键不接管（会话列表「仅非打字焦点」同口径）；
        // 右键菜单、全局确认框开着时不换文件。别的 Modal（问 AI 等）打开时让位，
        // 但窗口预览是自己的 Modal——大窗里 ↑/↓ 步进正是它的用法，放行
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (inTypingContext(target) || menu || previewMoreMenu || confirmDialogOpen()) return;
        if (!windowed && document.querySelector(".ccode-modal-backdrop")) return;
        const next = neighborFile(
          visibleFilesRef.current,
          previewPathRef.current,
          event.key === "ArrowUp" ? -1 : 1,
        );
        if (!next) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        void (async () => {
          if (!(await confirmLoseDirty())) return;
          applyPreview(asFileEntry(next), true);
          const active = document.activeElement;
          if (
            active instanceof HTMLElement &&
            active.closest("[data-file-path]")
          ) {
            active.blur();
          }
        })();
      } else if (event.key === "Escape") {
        // 打字控件（搜索框/新建文件夹输入/Monaco）各自处理自己的 Esc；
        // 预览内、窗口态、右键菜单、全局确认框与任何 Modal 打开时都不接管
        if (
          pickedRef.current.size > 0 ||
          inTypingContext(target) ||
          windowed ||
          menu ||
          previewMoreMenu ||
          confirmDialogOpen() ||
          document.querySelector(".ccode-modal-backdrop") ||
          target?.closest("[data-project-file-preview]")
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        void closePreview();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [preview, menu, previewMoreMenu, windowed]);

  function goalMarkFor(absPath: string) {
    return markForProjectFile(relativeProjectPath(projectPath, absPath), goalMarks);
  }

  function renderEntries(root: string, depth: number): ReactNode {
    const entries = cache[root] ?? [];
    return entries.map((entry) => {
      const open = expanded.has(entry.path);
      const selected = !entry.isDir && preview?.path === entry.path;
      const isPicked = !entry.isDir && picked.has(entry.path);
      return (
        <li key={entry.path}>
          <div
            className={`group relative flex min-h-9 items-center gap-2 rounded-md px-2 transition-colors ${
              isPicked
                ? "bg-seg-sel text-l1"
                : selected
                  ? "bg-seg-sel/80 font-medium text-l1 before:absolute before:left-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-cta"
                  : "hover:bg-hover"
            } ${entry.isDir && dropDir === entry.path ? "ring-1 ring-cta-bd" : ""}`}
            style={{ paddingLeft: 8 + depth * 16 }}
            data-drop-dir={entry.isDir ? entry.path : (parentDir(entry.path) ?? projectPath)}
            onPointerEnter={entry.isDir ? undefined : () => probeNotePair(entry.path)}
            onFocus={entry.isDir ? undefined : () => probeNotePair(entry.path)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({
                x: e.clientX,
                y: e.clientY,
                path: entry.path,
                isDir: entry.isDir,
              });
            }}
          >
            {depth > 0 &&
              Array.from({ length: depth }, (_, i) => (
                <span
                  key={i}
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 bottom-0 w-px bg-hairline/70"
                  style={{ left: 14 + i * 16 }}
                />
              ))}
            {entry.isDir ? (
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-l2"
                onClick={() => void toggle(entry.path)}
                aria-expanded={open}
              >
                <ChevronRight
                  size={13}
                  className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
                  aria-hidden="true"
                />
                {open ? (
                  <FolderOpen size={14} className="shrink-0 text-folder" />
                ) : (
                  <Folder size={14} className="shrink-0 text-folder" />
                )}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {!open && <FolderCount count={entry.childCount} />}
              </button>
            ) : (
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-l2 outline-none focus:outline-none focus-visible:outline-none"
                data-file-path={entry.path}
                aria-pressed={isPicked || undefined}
                onClick={(event) => clickFile(event, entry)}
                title={entry.path}
              >
                <span className="w-[13px] shrink-0" />
                <FileTypeMark path={entry.path} />
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {goalMarkFor(entry.path) && (
                  <span className="shrink-0 text-micro text-warn-text">{pendingMark}</span>
                )}
                <LitPill state={litStateOf(entry.path)} />
                <FileModified iso={entry.modified} />
              </button>
            )}
            <span className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex">
              <button
                type="button"
                className={iconActionClass}
                title={entry.isDir ? "打开终端" : "问 AI：带着这份文件开一段对话，问内容、让它改（问进度和出错找工作台的项目助手）"}
                aria-label={entry.isDir ? "打开终端" : "问 AI"}
                onClick={() => {
                  if (entry.isDir) {
                    openShellAt(entry.path);
                  } else {
                    askAi(entry);
                  }
                }}
              >
                {entry.isDir ? (
                  <SquareTerminal size={13} strokeWidth={1.8} />
                ) : (
                  <MessageSquare size={13} strokeWidth={1.8} />
                )}
              </button>
              {!entry.isDir && rowHasReader(entry.path, entry.name) && (
                <button
                  type="button"
                  className={iconActionClass}
                  title={/\.pdf$/i.test(entry.name) ? "沉浸阅读" : "沉浸阅读（笔记对照本篇 PDF）"}
                  aria-label="沉浸阅读"
                  onClick={() => openImmersive(entry)}
                >
                  <BookOpen size={13} strokeWidth={1.8} />
                </button>
              )}
              <button
                type="button"
                className={iconActionClass}
                title="显示"
                aria-label="显示"
                onClick={() =>
                  void revealItemInDir(entry.path).catch((reason) =>
                    onError(`无法定位文件：${String(reason)}`),
                  )
                }
              >
                <FolderOpen size={13} strokeWidth={1.8} />
              </button>
            </span>
          </div>
          {entry.isDir &&
            open &&
            pathWithin(entry.path, projectPath, IS_WINDOWS) && (
              <ul className="mt-0.5 space-y-0.5">{renderEntries(entry.path, depth + 1)}</ul>
            )}
        </li>
      );
    });
  }

  function renderExternalGroup() {
    if (externalFiles.length === 0) return null;
    const label = externalGroupLabel(externalFiles);
    return (
      <li key="__external-linked-files__" className="mt-1">
        <div
          className="group relative flex min-h-9 items-center gap-2 rounded-md px-2 transition-colors hover:bg-hover"
          style={{ paddingLeft: 8 }}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-l2"
            onClick={() => setExternalOpen((v) => !v)}
            aria-expanded={externalOpen}
            title="只读引用：PDF 本体仍留在原目录（如 Zotero 库），不复制到项目文件夹，也不随项目删除"
          >
            <ChevronRight
              size={13}
              className={`shrink-0 transition-transform ${externalOpen ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
            <FolderSymlink size={14} className="shrink-0 text-folder" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <span className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4">
              只读
            </span>
            {!externalOpen && <FolderCount count={externalFiles.length} />}
          </button>
        </div>
        {externalOpen && (
          <ul className="mt-0.5 space-y-0.5">
            {externalFiles.map((file) => {
              const entry = asFileEntry(file);
              const selected = preview?.path === file.path;
              const isPicked = picked.has(file.path);
              return (
                <li key={file.path}>
                  <div
                    className={`group relative flex min-h-9 items-center gap-2 rounded-md px-2 transition-colors ${
                      isPicked
                        ? "bg-seg-sel text-l1"
                        : selected
                          ? "bg-seg-sel/80 font-medium text-l1 before:absolute before:left-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-cta"
                          : "hover:bg-hover"
                    }`}
                    style={{ paddingLeft: 24 }}
                    data-drop-dir={projectPath}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({
                        x: e.clientX,
                        y: e.clientY,
                        path: file.path,
                        isDir: false,
                      });
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-0 bottom-0 w-px bg-hairline/70"
                      style={{ left: 14 }}
                    />
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-l2 outline-none focus:outline-none focus-visible:outline-none"
                      data-file-path={file.path}
                      aria-pressed={isPicked || undefined}
                      onClick={(event) => clickFile(event, entry)}
                      title={`${file.title}\n${file.path}`}
                    >
                      <span className="w-[13px] shrink-0" />
                      <FileTypeMark path={file.path} />
                      <span className="min-w-0 flex-1 truncate">{file.name}</span>
                      {file.exists === false ? (
                        <span className="shrink-0 rounded bg-warn-bg/40 px-1.5 py-px text-micro text-warn-text">
                          外链断开
                        </span>
                      ) : (
                        <span className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4">
                          引用
                        </span>
                      )}
                      <LitPill state={litStateOf(file.path)} />
                    </button>
                    <span className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex">
                      <button
                        type="button"
                        className={iconActionClass}
                        title="问 AI：带着这份文件开一段对话，问内容、让它改（问进度和出错找工作台的项目助手）"
                        aria-label="问 AI"
                        onClick={() => askAi(entry)}
                      >
                        <MessageSquare size={13} strokeWidth={1.8} />
                      </button>
                      {rowHasReader(file.path, file.name) && (
                        <button
                          type="button"
                          className={iconActionClass}
                          title="沉浸阅读"
                          aria-label="沉浸阅读"
                          onClick={() => openImmersive(entry)}
                        >
                          <BookOpen size={13} strokeWidth={1.8} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={iconActionClass}
                        title="显示"
                        aria-label="显示"
                        onClick={() =>
                          void revealItemInDir(file.path).catch((reason) =>
                            onError(`无法定位文件：${String(reason)}`),
                          )
                        }
                      >
                        <FolderOpen size={13} strokeWidth={1.8} />
                      </button>
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  }

  function renderFlat(
    files: { path: string; name: string; rel?: string; modified?: string | null }[],
  ) {
    if (files.length === 0) {
      return <p className="px-2 py-3 text-xs text-l4">{query.trim() ? "没有匹配" : "没有这类文件"}</p>;
    }
    return (
      <ul className="space-y-0.5">
        {files.map((file) => (
          <li key={file.path}>
            <div
              className={`group relative flex min-h-9 items-center gap-2 rounded-md px-2 transition-colors ${
                picked.has(file.path)
                  ? "bg-seg-sel text-l1"
                  : preview?.path === file.path
                    ? "bg-seg-sel/80 font-medium text-l1 before:absolute before:left-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-cta"
                    : "hover:bg-hover"
              }`}
              data-drop-dir={parentDir(file.path) ?? projectPath}
              onPointerEnter={() => probeNotePair(file.path)}
              onFocus={() => probeNotePair(file.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({
                  x: e.clientX,
                  y: e.clientY,
                  path: file.path,
                  isDir: false,
                });
              }}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-l2 outline-none focus:outline-none focus-visible:outline-none"
                data-file-path={file.path}
                aria-pressed={picked.has(file.path) || undefined}
                onClick={(event) => clickFile(event, asFileEntry(file))}
                title={file.path}
              >
                <FileTypeMark path={file.path} />
                <span className="min-w-0 flex-1 truncate">{file.name}</span>
                {goalMarkFor(file.path) && (
                  <span className="shrink-0 text-micro text-warn-text">{pendingMark}</span>
                )}
                <LitPill state={litStateOf(file.path)} />
                {file.rel && file.rel !== file.name && (
                  <span className="max-w-[40%] truncate font-mono text-micro text-l4">
                    {file.rel}
                  </span>
                )}
                <FileModified iso={file.modified} />
              </button>
              <span className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex">
                <button
                  type="button"
                  className={iconActionClass}
                  title="问 AI：带着这份文件开一段对话，问内容、让它改（问进度和出错找工作台的项目助手）"
                  aria-label="问 AI"
                  onClick={() => askAi(asFileEntry(file))}
                >
                  <MessageSquare size={13} strokeWidth={1.8} />
                </button>
                {rowHasReader(file.path, file.name) && (
                  <button
                    type="button"
                    className={iconActionClass}
                    title="沉浸阅读"
                    aria-label="沉浸阅读"
                    onClick={() => openImmersive(asFileEntry(file))}
                  >
                    <BookOpen size={13} strokeWidth={1.8} />
                  </button>
                )}
                <button
                  type="button"
                  className={iconActionClass}
                  title="显示"
                  aria-label="显示"
                  onClick={() =>
                    void revealItemInDir(file.path).catch((reason) =>
                      onError(`无法定位文件：${String(reason)}`),
                    )
                  }
                >
                  <FolderOpen size={13} strokeWidth={1.8} />
                </button>
              </span>
            </div>
          </li>
        ))}
      </ul>
    );
  }

  const windowKind = preview ? projectFilePreviewKind(preview.path) : "text";
  const windowXl = windowKind === "xlsx" || windowKind === "pdf";

  /** PDF 选段「整理为笔记」（与运行页同一套，pdf-organize.ts）：精读步在跑时预填终端并跳到运行页 */
  function organizeFor(pdfPath: string) {
    return (text: string, page: number, fileName: string) =>
      organizePdfExcerpt({ pdfPath, text, page, fileName, onLaunch: () => setPage("terminal") });
  }

  /** 把文件拆进独立新窗口（带上当前可见文件队列，窗口内也能 ↑/↓ 翻篇；正在看的预览带走未保存草稿） */
  function popOutEntryToWindow(entry: { path: string; name: string }, closeInline: boolean) {
    const list = visibleFilesRef.current.map((f) => ({
      path: f.path,
      name: f.name,
      root: fileRootFor(f.path),
    }));
    const entryRoot = fileRootFor(entry.path);
    if (closeInline) {
      const dirty =
        preview !== null && samePath(preview.path, entry.path, IS_WINDOWS) && dirtyRef.current;
      if (dirty) dirtyRef.current = false;
      void popOutFileToWindow({
        path: entry.path,
        name: entry.name,
        root: entryRoot,
        projectRoot: projectPath,
        list,
        dirty,
        onBeforeOpen: () => {
          setPreview(null);
          setWindowed(false);
        },
      });
      return;
    }
    void openFileInWindow({
      path: entry.path,
      name: entry.name,
      root: entryRoot,
      projectRoot: projectPath,
      list,
    });
  }

  /** 对照栏：左边钉住的那份（只在宽屏侧栏与窗口预览里出现） */
  function comparePane(extraClass = "") {
    if (!compare) return null;
    return (
      <section
        data-project-file-preview=""
        className={`flex h-full min-h-0 min-w-0 flex-1 flex-col ${extraClass}`}
      >
        <div className="mb-2 flex shrink-0 items-center gap-2">
          <FileTypeMark path={compare.path} />
          <span className="min-w-0 flex-1 truncate text-sm text-l1" title={compare.path}>
            {compare.name}
          </span>
          <span className="shrink-0 text-micro text-l4">对照</span>
          <button
            type="button"
            className={ghostActionClass}
            onClick={() => void closeCompare()}
            aria-label="关掉对照"
            title="关掉对照"
          >
            ×
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden overscroll-none">
          <ProjectFilePreview
            key={`cmp:${compare.path}`}
            path={compare.path}
            root={fileRootFor(compare.path)}
            hideFileName
            readOnly={externalReadOnlyNote(compare.path)}
            hideVersions={isExternalPath(compare.path)}
            onOrganize={organizeFor(compare.path)}
            onDirtyChange={(d) => {
              compareDirtyRef.current = d;
            }}
          />
        </div>
      </section>
    );
  }

  function previewChrome() {
    if (!preview) return null;
    const rel = relativeProjectPath(projectPath, preview.path);
    const parentRel =
      rel && rel !== preview.name
        ? rel.slice(0, Math.max(0, rel.length - preview.name.length - 1))
        : (externalByPath.get(preview.path)?.rel ?? (isExternalPath(preview.path) ? "外链 · 只读" : ""));
    return (
      <div className="mb-2 flex shrink-0 items-center gap-2">
        <FileTypeMark path={preview.path} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm font-medium text-l1" title={preview.path}>
              {preview.name}
            </span>
            {parentRel && (
              <span className="min-w-0 truncate font-mono text-micro text-l4" title={rel}>
                {parentRel}
              </span>
            )}
          </div>
        </div>
        <div className="hidden shrink-0 items-center gap-0.5 rounded-lg bg-inset/65 p-0.5 sm:flex">
          {supportsImmersiveReader(preview.name) && (
            <button
              type="button"
              className={`${rowActionClass} gap-1`}
              onClick={() => openImmersive(preview)}
              title="进入专注沉浸阅读"
            >
              <BookOpen size={12} strokeWidth={1.8} aria-hidden="true" />
              沉浸阅读
            </button>
          )}
          {(wide || windowed) && !compare && (
            <button
              type="button"
              className={`${rowActionClass} gap-1`}
              onClick={() => setCompare(preview)}
              title="选另一份文件并排对照"
            >
              <Columns2 size={12} strokeWidth={1.8} aria-hidden="true" />
              对照
            </button>
          )}
          <button
            type="button"
            className={`${rowActionClass} gap-1`}
            onClick={() => askAi(preview)}
            title="围绕当前文件向 AI 提问"
          >
            <MessageSquare size={12} strokeWidth={1.8} aria-hidden="true" />
            问 AI
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 rounded-lg bg-inset/65 p-0.5">
          <button
            type="button"
            className={rowActionClass}
            onClick={() => void stepPreview(-1)}
            disabled={!prevFile}
            title="上一个文件（↑）"
          >
            ↑
          </button>
          <button
            type="button"
            className={rowActionClass}
            onClick={() => void stepPreview(1)}
            disabled={!nextFile}
            title="下一个文件（↓）"
          >
            ↓
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 rounded-lg bg-inset/65 p-0.5">
          <button
            type="button"
            className={`${rowActionClass} gap-1`}
            onClick={() => {
              // 开窗重挂编辑器（侧栏实例卸载、Modal 挂新实例）：没保存的修改寄存过去接着改（file-draft-handoff）
              moveHost(true);
            }}
          >
            <Maximize2 size={12} aria-hidden="true" />
            窗口预览
          </button>
          <button
            type="button"
            className={iconActionClass}
            title="在新窗口打开"
            aria-label="在新窗口打开"
            onClick={() => popOutEntryToWindow(preview, true)}
          >
            <AppWindow size={13} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className={iconActionClass}
            title="更多文件操作"
            aria-label="更多文件操作"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setPreviewMoreMenu((cur) =>
                cur ? null : { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) },
              );
            }}
          >
            <MoreHorizontal size={14} strokeWidth={1.8} />
          </button>
        </div>
        <button
          type="button"
          className={ghostActionClass}
          onClick={() => void closePreview()}
          aria-label="关闭预览"
        >
          ×
        </button>
        {previewMoreMenu && (
          <ContextMenu
            x={previewMoreMenu.x}
            y={previewMoreMenu.y}
            onClose={() => setPreviewMoreMenu(null)}
            items={[
              {
                label: "问 AI",
                icon: MessageSquare,
                onSelect: () => askAi(preview),
              },
              {
                label: "在新窗口打开",
                icon: AppWindow,
                onSelect: () => popOutEntryToWindow(preview, true),
              },
              {
                label: "另存为…",
                icon: Save,
                onSelect: () =>
                  setSaveAsModalSeed({
                    srcPath: preview.path,
                    suggestedName: preview.name,
                    defaultDir: isExternalPath(preview.path)
                      ? projectPath
                      : (parentDir(preview.path) ?? projectPath),
                    textOverride: null,
                  }),
              },
              ...((wide || windowed) && !compare
                ? [
                    {
                      label: "两份并排对照",
                      icon: Columns2,
                      onSelect: () => setCompare(preview),
                    },
                  ]
                : []),
              ...(filtering
                ? [
                    {
                      label: "在目录树中定位",
                      icon: Locate,
                      onSelect: () => void locateInTree(preview.path),
                    },
                  ]
                : []),
              ...(supportsImmersiveReader(preview.name)
                ? [
                    {
                      label: "沉浸阅读",
                      icon: BookOpen,
                      onSelect: () => openImmersive(preview),
                    },
                  ]
                : []),
              { separator: true },
              {
                label: "用系统默认应用打开",
                icon: ExternalLink,
                onSelect: () => {
                  void openPathWithSystem(preview.path).catch((e) => onError(String(e)));
                },
              },
              {
                label: revealFolderLabel(IS_MAC, IS_WINDOWS),
                icon: FolderOpen,
                onSelect: () => {
                  void revealItemInDir(preview.path).catch((e) => onError(String(e)));
                },
              },
              {
                label: "复制路径",
                icon: Copy,
                onSelect: () => {
                  void navigator.clipboard
                    .writeText(preview.path)
                    .catch(() => onError("复制路径失败"));
                },
              },
            ]}
          />
        )}
      </div>
    );
  }

  // 只有宽屏开着预览才分栏；没选文件时文件树铺满整行（2026-11-20 用户：想宽屏看所有文件）
  const split = Boolean(preview) && !windowed && wide;

  return (
    <>
      <div ref={hostRef} className="flex h-full min-h-0 overflow-hidden">
        <section
          className={`relative flex h-full min-h-0 shrink-0 flex-col ${split ? "pr-5" : "w-full"}`}
          style={
            split
              ? {
                  width: treeWidth,
                  minWidth: `${FILE_TREE_MIN_REM}rem`,
                  maxWidth: `calc(100% - ${FILE_TREE_PREVIEW_MIN_REM}rem)`,
                }
              : undefined
          }
        >
          {split && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动改文件列表宽度，双击回默认"
              title="拖动改文件列表宽度，双击回默认"
              onPointerDown={startTreeResize}
              onDoubleClick={resetTreeWidth}
              className="group absolute inset-y-0 right-1 z-10 flex w-3 cursor-col-resize justify-center"
            >
              <span className="h-full w-px transition-colors group-hover:bg-hairline" />
            </div>
          )}
          <div className="mb-2 flex shrink-0 flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setQuery("");
                }}
                placeholder="搜索文件名或后缀（pdf / .docx）"
                className={`${searchFieldClass} min-w-0 flex-1`}
                aria-label="搜索文件"
              />
              <div className="flex shrink-0 items-center gap-0.5 rounded-lg bg-inset/65 p-0.5">
                <button
                  type="button"
                  className={iconActionClass}
                  title="新建文件或文件夹"
                  aria-label="新建"
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setCreateMenu((cur) =>
                      cur ? null : { x: Math.round(rect.right), y: Math.round(rect.bottom + 4) },
                    );
                  }}
                >
                  <Plus size={14} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className={iconActionClass}
                  title="导入资料（复制进项目 / 引用原位置 / Zotero）"
                  aria-label="导入"
                  onClick={() => setImportModalState({ dir: projectPath })}
                >
                  <Upload size={13} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className={iconActionClass}
                  title="刷新"
                  aria-label="刷新"
                  onClick={() => refresh()}
                >
                  <RefreshCw size={13} strokeWidth={1.8} />
                </button>
              </div>
              {createMenu && (
                <ContextMenu
                  x={createMenu.x}
                  y={createMenu.y}
                  alignRight
                  onClose={() => setCreateMenu(null)}
                  items={[
                    {
                      label: "新建文件或模板…",
                      icon: FilePlus,
                      onSelect: () => setCreateModalDir(projectPath),
                    },
                    {
                      label: "导入资料…",
                      icon: Upload,
                      onSelect: () => setImportModalState({ dir: projectPath }),
                    },
                    {
                      label: "快速新建文件夹",
                      icon: FolderPlus,
                      onSelect: () => startNameDraft({ kind: "folder", dir: projectPath, value: "" }),
                    },
                    { separator: true },
                    {
                      label: "在此打开新终端",
                      icon: SquareTerminal,
                      onSelect: () => openShellAt(projectPath),
                    },
                  ]}
                />
              )}
            </div>
            <FileKindFilters
              filter={filter}
              counts={kindCounts}
              onChange={setFilter}
              recent={filter === "recent"}
              onToggleRecent={() =>
                setFilter(filter === "recent" ? "all" : "recent")
              }
            />
            {picked.size > 0 && (
              <div
                className="flex flex-wrap items-center gap-1 rounded-md bg-seg-sel py-0.5 pl-2.5 pr-1"
                role="toolbar"
                aria-label="批量操作"
              >
                <span className="mr-auto text-xs text-l1">
                  已选 {picked.size} 个文件
                  <span className="ml-2 text-micro text-l4">
                    {IS_MAC ? "⌘" : "Ctrl"} 点加选，Shift 点连选
                  </span>
                </span>
                <button type="button" className={`${inlineActionClass} gap-1`} onClick={askAiPicked}>
                  <MessageSquare size={12} strokeWidth={1.8} aria-hidden="true" />
                  问 AI
                </button>
                {pickedPdfs.length > 0 && (
                  <button
                    type="button"
                    className={`${inlineActionClass} gap-1`}
                    onClick={() => void accumulatePicked()}
                  >
                    <BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
                    加入积累
                  </button>
                )}
                {!pickedHasExternal && (
                  <>
                    <button
                      type="button"
                      className={`${inlineActionClass} gap-1`}
                      onClick={() => void movePicked()}
                    >
                      <FolderInput size={12} strokeWidth={1.8} aria-hidden="true" />
                      移动到…
                    </button>
                    <button
                      type="button"
                      className={`${inlineActionClass} gap-1 hover:text-err-text`}
                      onClick={() => void deletePicked()}
                    >
                      <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
                      删除
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className={iconActionClass}
                  aria-label="取消选择"
                  onClick={clearPicked}
                >
                  <X size={13} strokeWidth={1.8} />
                </button>
              </div>
            )}
            {nameDraft && (
              <div className="flex items-center gap-2 rounded-lg bg-inset px-2.5 py-1.5">
                <span className="max-w-[45%] shrink-0 truncate text-xs font-medium text-l3">
                  {nameDraftPrompt(nameDraft).label}
                </span>
                <input
                  ref={nameInputRef}
                  value={nameDraft.value}
                  onChange={(event) =>
                    setNameDraft((d) => (d ? { ...d, value: event.target.value } : d))
                  }
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Enter") void submitNameDraft();
                    if (event.key === "Escape") setNameDraft(null);
                  }}
                  onBlur={() => void submitNameDraft()}
                  placeholder={nameDraftPrompt(nameDraft).placeholder}
                  className="min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 py-0.5 text-xs text-l1 outline-none focus:border-cta-bd"
                />
              </div>
            )}
            <PathMoveFollowupBanner
              receipt={pathMove.moveReceipt}
              root={projectPath}
              onLocateFile={(absPath) => {
                void locateInTree(absPath);
                void openPath(absPath);
              }}
              onDismiss={() => pathMove.setMoveReceipt(null)}
            />
            {truncDir && (
              <p
                className="truncate px-1 text-micro text-warn-text"
                title={truncDir}
              >
                这个目录有 2000 项展示上限，部分文件没列出；用搜索查找，或进入更小的子目录。
              </p>
            )}
            {filtering && !searchHits && officeDocs.length >= 400 && (
              <p className="px-1 text-micro text-l4">
                文件较多，只列出最新 400 个。
              </p>
            )}
          </div>
          <div
            ref={listRef}
            className={`ccode-file-list min-h-0 flex-1 overflow-y-auto rounded-md outline-none ${
              dropDir && samePath(dropDir, projectPath, IS_WINDOWS) ? "ring-1 ring-cta-bd" : ""
            }`}
            aria-label="项目文件列表"
            data-files-drop-zone=""
            onContextMenu={(e) => {
              // 列表空白处右键 = 对项目根操作（新建文件 / 文件夹、打开终端）；行上的右键各自处理
              if ((e.target as HTMLElement).closest("[data-drop-dir]")) return;
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, path: projectPath, isDir: true });
            }}
          >
            {loading ? (
              <p className="px-2 py-3 text-xs text-l4">读取文件…</p>
            ) : filtering ? (
              renderFlat(filteredFiles)
            ) : cache[projectPath]?.length || externalFiles.length > 0 ? (
              <ul className="space-y-0.5">
                {renderEntries(projectPath, 0)}
                {renderExternalGroup()}
              </ul>
            ) : (
              <p className="px-2 py-3 text-xs text-l4">项目目录为空</p>
            )}
          </div>
        </section>
        {preview && !windowed && wide && compare && comparePane(`mr-3 ${projectWellClass}`)}
        {preview && !windowed && wide && (
          <section
            data-project-file-preview=""
            className={`ml-0 hidden h-full min-h-0 min-w-0 flex-1 flex-col lg:flex ${projectWellClass}`}
          >
            {previewChrome()}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden overscroll-none">
              <ProjectFilePreview
                key={preview.path}
                path={preview.path}
                root={fileRootFor(preview.path)}
                hideFileName
                readOnly={externalReadOnlyNote(preview.path)}
                hideVersions={isExternalPath(preview.path)}
                onOpenFile={(p) => void openPath(p)}
                onOpenReader={
                  supportsImmersiveReader(preview.name)
                    ? () => openImmersive(preview)
                    : undefined
                }
                onOrganize={organizeFor(preview.path)}
                onDirtyChange={(d) => {
                  dirtyRef.current = d;
                }}
              />
            </div>
          </section>
        )}
      </div>
      {preview && !windowed && !wide && (
        <section
          data-project-file-preview=""
          className={`mt-4 lg:hidden ${projectWellClass}`}
        >
          {previewChrome()}
          <div className="flex h-[70vh] min-h-0 flex-col overflow-hidden overscroll-none">
            <ProjectFilePreview
              key={preview.path}
              path={preview.path}
              root={fileRootFor(preview.path)}
              hideFileName
              readOnly={externalReadOnlyNote(preview.path)}
              hideVersions={isExternalPath(preview.path)}
              onOpenFile={(p) => void openPath(p)}
              onOpenReader={
                supportsImmersiveReader(preview.name)
                  ? () => openImmersive(preview)
                  : undefined
              }
              onOrganize={organizeFor(preview.path)}
              onDirtyChange={(d) => {
                dirtyRef.current = d;
              }}
            />
          </div>
        </section>
      )}
      {preview && windowed && (
        <Modal
          open
          title={preview.name}
          onClose={() => {
            // 关窗退回侧栏预览（重挂载）：没保存的修改一起带回来
            moveHost(false);
          }}
          overflow="hidden"
          size={windowXl || compare ? "xl" : "lg"}
          panelClassName={
            windowXl || compare
              ? "h-[min(88vh,920px)] max-w-[min(96vw,1280px)]"
              : "h-[80vh] max-w-4xl"
          }
          contentClassName="flex min-h-0 flex-1 flex-row gap-3 overflow-hidden overscroll-none"
        >
          {compare && comparePane()}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="mb-2 flex shrink-0 items-center gap-1">
            {!compare && (
              <button
                type="button"
                className={`${rowActionClass} gap-1`}
                onClick={() => setCompare(preview)}
                title="把这份钉在左边，再按 ↑ / ↓ 或点列表换另一份，两份并排对照"
              >
                <Columns2 size={12} aria-hidden="true" />
                对照
              </button>
            )}
            <button
              type="button"
              className={`${rowActionClass} gap-1`}
              onClick={() => popOutEntryToWindow(preview, true)}
              title="拆成独立新窗口打开"
            >
              <AppWindow size={12} aria-hidden="true" />
              在新窗口打开
            </button>
            <button
              type="button"
              className={`${rowActionClass} ml-auto`}
              onClick={() => void stepPreview(-1)}
              disabled={!prevFile}
              title="上一个文件（↑）"
            >
              ↑
            </button>
            <button
              type="button"
              className={rowActionClass}
              onClick={() => void stepPreview(1)}
              disabled={!nextFile}
              title="下一个文件（↓）"
            >
              ↓
            </button>
          </div>
          <ProjectFilePreview
            key={preview.path}
            path={preview.path}
            root={fileRootFor(preview.path)}
            hideFileName
            readOnly={externalReadOnlyNote(preview.path)}
            hideVersions={isExternalPath(preview.path)}
            onOpenFile={(p) => void openPath(p)}
            onOpenReader={
              supportsImmersiveReader(preview.name)
                ? () => openImmersive(preview)
                : undefined
            }
            onOrganize={organizeFor(preview.path)}
            onDirtyChange={(d) => {
              dirtyRef.current = d;
            }}
          />
          </div>
        </Modal>
      )}
      {menu && !menu.isDir && picked.has(menu.path) && picked.size > 1 && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            {
              label: `问 AI（${picked.size} 个文件）`,
              icon: MessageSquare,
              onSelect: askAiPicked,
            },
            ...(pickedPdfs.length
              ? [
                  {
                    label: `加入积累（${pickedPdfs.length} 篇 PDF）`,
                    icon: BookmarkPlus,
                    onSelect: () => void accumulatePicked(),
                  },
                ]
              : []),
            ...(!pickedHasExternal
              ? [{ label: "移动到…", icon: FolderInput, onSelect: () => void movePicked() }]
              : []),
            { label: "取消选择", icon: X, onSelect: clearPicked },
            ...(!pickedHasExternal
              ? [
                  { separator: true as const },
                  {
                    icon: Trash2,
                    label: `删除 ${picked.size} 个文件`,
                    danger: true,
                    onSelect: () => void deletePicked(),
                  },
                ]
              : []),
          ]}
        />
      )}
      {menu && !(!menu.isDir && picked.has(menu.path) && picked.size > 1) && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            ...(menu.isDir
              ? [
                  {
                    label: "在此打开新终端",
                    icon: SquareTerminal,
                    onSelect: () => openShellAt(menu.path),
                  },
                  {
                    label: "新建文件",
                    icon: FilePlus,
                    onSelect: () => startNameDraft({ kind: "file", dir: menu.path, value: "" }),
                  },
                  {
                    label: "新建文件夹",
                    icon: FolderPlus,
                    onSelect: () => startNameDraft({ kind: "folder", dir: menu.path, value: "" }),
                  },
                  { separator: true as const },
                ]
              : [
                  {
                    label: "在新窗口打开",
                    icon: AppWindow,
                    onSelect: () =>
                      popOutEntryToWindow({ path: menu.path, name: baseName(menu.path) }, false),
                  },
                  ...(isExternalPath(menu.path)
                    ? [
                        ...(externalByPath.get(menu.path)?.exists === false
                          ? [
                              {
                                label: "重新定位原文件…",
                                icon: LocateFixed,
                                onSelect: () => {
                                  void (async () => {
                                    try {
                                      const picked = await invoke<string[]>("pick_attachment_files", {
                                        defaultDir: projectPath,
                                      });
                                      if (!Array.isArray(picked) || picked.length === 0) return;
                                      await invoke("project_relocate_resource", {
                                        projectRoot: projectPath,
                                        oldPath: menu.path,
                                        newPath: picked[0],
                                      });
                                      reloadExternal(projectPath);
                                    } catch (e) {
                                      onError(`重新定位外链失败：${String(e)}`);
                                    }
                                  })();
                                },
                              },
                            ]
                          : [
                              {
                                label: "问 AI",
                                icon: MessageSquare,
                                onSelect: () => askAi(asFileEntry({ path: menu.path, name: baseName(menu.path) })),
                              },
                              {
                                label: "复制进项目…",
                                icon: Upload,
                                onSelect: () =>
                                  setSaveAsModalSeed({
                                    srcPath: menu.path,
                                    suggestedName: baseName(menu.path),
                                    defaultDir: projectPath,
                                    textOverride: null,
                                  }),
                              },
                              ...(supportsImmersiveReader(baseName(menu.path))
                                ? [
                                    {
                                      label: "沉浸阅读",
                                      icon: BookOpen,
                                      onSelect: () =>
                                        openImmersive(asFileEntry({ path: menu.path, name: baseName(menu.path) })),
                                    },
                                  ]
                                : []),
                            ]),
                        {
                          label: "解除引用（保留原文件）",
                          icon: Link2Off,
                          onSelect: () => {
                            void invoke("project_unlink_resource", {
                              projectRoot: projectPath,
                              resourcePath: menu.path,
                            })
                              .then(() => reloadExternal(projectPath))
                              .catch((e) => onError(`解除引用失败：${String(e)}`));
                          },
                        },
                      ]
                    : [
                        {
                          label: "另存为…",
                          icon: Save,
                          onSelect: () =>
                            setSaveAsModalSeed({
                              srcPath: menu.path,
                              suggestedName: baseName(menu.path),
                              defaultDir: parentDir(menu.path) ?? projectPath,
                              textOverride: null,
                            }),
                        },
                      ]),
                  { separator: true as const },
                ]),
            ...(samePath(menu.path, projectPath, IS_WINDOWS) || isExternalPath(menu.path)
              ? !menu.isDir && isExternalPath(menu.path)
                ? [
                    {
                      label: `选择（${IS_MAC ? "⌘" : "Ctrl"} 点加选）`,
                      icon: SquareCheck,
                      onSelect: () => addToPicked(menu.path),
                    },
                    { separator: true as const },
                  ]
                : []
              : [
                  {
                    label: "重命名",
                    icon: Pencil,
                    onSelect: () => {
                      menuIsDirRef.current = menu.isDir;
                      startNameDraft({ kind: "rename", path: menu.path, value: baseName(menu.path) });
                    },
                  },
                  {
                    label: "复制一份",
                    icon: CopyPlus,
                    onSelect: () => void duplicateMenuTarget(menu),
                  },
                  {
                    label: "移动到…",
                    icon: FolderInput,
                    onSelect: () => void moveMenuTarget(menu),
                  },
                  ...(menu.isDir
                    ? []
                    : [
                        {
                          label: `选择（${IS_MAC ? "⌘" : "Ctrl"} 点加选）`,
                          icon: SquareCheck,
                          onSelect: () => addToPicked(menu.path),
                        },
                      ]),
                  { separator: true as const },
                ]),
            {
              label: revealFolderLabel(IS_MAC, IS_WINDOWS),
              icon: FolderOpen,
              onSelect: () => {
                void revealItemInDir(menu.path).catch((e) =>
                  onError(String(e)),
                );
              },
            },
            {
              label: "复制路径",
              icon: Copy,
              onSelect: () => {
                void navigator.clipboard
                  .writeText(menu.path)
                  .catch(() => onError("复制路径失败"));
              },
            },
            ...(samePath(menu.path, projectPath, IS_WINDOWS) || isExternalPath(menu.path)
              ? []
              : [
                  {
                    icon: Trash2,
                    label: menu.isDir ? "删除文件夹" : "删除文件",
                    danger: true,
                    onSelect: () => void deleteMenuTarget(menu),
                  },
                ]),
          ]}
        />
      )}
      <PathMoveImpactModal
        pending={pathMove.pendingMove}
        root={projectPath}
        onClose={() => pathMove.setPendingMove(null)}
        onCompleted={pathMove.completeConfirmedMove}
      />
      <CreateOrSaveAsFileModal
        open={createModalDir !== null || saveAsModalSeed !== null}
        mode={saveAsModalSeed ? "save_as" : "create"}
        root={projectPath}
        defaultDir={saveAsModalSeed?.defaultDir ?? createModalDir ?? projectPath}
        saveAsSeed={saveAsModalSeed}
        onClose={() => {
          setCreateModalDir(null);
          setSaveAsModalSeed(null);
        }}
        onCreated={(createdPath, isDir) => {
          const parent = parentDir(createdPath);
          if (parent && pathWithin(parent, projectPath, IS_WINDOWS)) {
            setExpanded((prev) => new Set(prev).add(parent));
          }
          refresh();
          if (!isDir) {
            applyPreview(asFileEntry({ path: createdPath, name: baseName(createdPath) }));
          }
        }}
      />
      <ImportMaterialModal
        open={importModalState !== null}
        root={projectPath}
        defaultDir={importModalState?.dir ?? projectPath}
        seedPaths={importModalState?.seedPaths}
        onImported={(firstPath) => {
          if (importModalState?.dir) {
            setExpanded((prev) => new Set(prev).add(importModalState.dir));
          }
          refresh();
          if (firstPath && pathWithin(firstPath, projectPath, IS_WINDOWS)) {
            applyPreview(asFileEntry({ path: firstPath, name: baseName(firstPath) }));
          }
        }}
        onClose={() => setImportModalState(null)}
      />
    </>
  );
}
