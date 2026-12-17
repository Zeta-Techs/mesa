import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  FilePlus,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  RefreshCw,
  Search,
  Upload,
  X,
} from "lucide-react";
import ContextMenu from "./ContextMenu";
import { FileTypeGlyph } from "./FileTypeMark";
import { openFileInWindow } from "../file-window-open";
import { FoldMark, iconActionClass, LoadingRows } from "./PageFrame";
import { isScratchCwd } from "../quick-chat";
import {
  hasChangedInside,
  normSep,
  normalizeStatusKeys,
  parentDir,
  pathWithin,
  samePath,
} from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import { shouldHideTreeNoise } from "../right-pane";
import { directoryErrorMessage } from "../terminal-cwd";
import { useNotePaired } from "../note-pdf-pair";
import {
  nameDraftPrompt,
  stemSelection,
  submitNameDraft as submitNameDraftCmd,
  type NameDraft,
} from "../file-ops";
import {
  subscribeRightPaneCreateFile,
  type ExternalLinkStatusDto,
  type RightPaneCreateFileSeed,
} from "../file-material-ops";
import {
  CreateOrSaveAsFileModal,
  ImportMaterialModal,
  type SaveAsTargetSeed,
} from "./FileMaterialModal";
import {
  buildCompactFileTreeMenuItems,
  buildFileTreeContextMenuItems,
  ExternalLinksTreeSection,
  loadProjectExternalLinks,
} from "./ExternalLinksTreeSection";
import {
  PathMoveFollowupBanner,
  PathMoveImpactModal,
  usePathMoveController,
} from "./PathMoveImpactModal";

export interface SearchResultDto {
  path: string;
  name: string;
  isDir: boolean;
  /** 相对搜索根的路径（后端算好，直接展示） */
  rel: string;
  /** 最近修改时间（ISO） */
  modified?: string | null;
}

export interface DirEntryDto {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified: string | null;
  /** 家目录直下的系统目录（macOS Library 等）：置灰降噪，交互不受影响 */
  isSystem?: boolean;
  /** 文件夹里直接有几项（list_dir 带 withCounts 时才有，项目文件页的文件夹行用） */
  childCount?: number;
}

/** git 状态字母配色（M 蓝改 / A·?? 绿增 / D 红删 / R 灰改名，与改动文件树统一） */
const STATUS_COLOR: Record<string, string> = {
  M: "text-link",
  A: "text-ok-text",
  "??": "text-ok-text",
  D: "text-err-text",
  R: "text-l3",
};

/** git 状态字母的悬停白话说明（双层呈现：字母徽标供程序员扫读，悬浮给不懂 git 的用户） */
const STATUS_WORD: Record<string, string> = {
  M: "有未保存的改动",
  A: "新文件（待提交）",
  "??": "新文件",
  D: "已删除",
  R: "已重命名",
  U: "未合并（冲突）",
};

function basenameOf(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 搜索结果是否落在隐藏目录/文件上（`.ccode` 本来就显示，不算） */
function relNeedsHidden(rel: string): boolean {
  return rel.split(/[\\/]/).some((seg) => seg.startsWith(".") && seg !== "." && seg !== ".." && seg !== ".ccode");
}

export type PathMutationEvent = {
  kind: "rename" | "move" | "delete";
  oldPath: string;
  newPath?: string;
  isDir: boolean;
};

/** FileTreeNode 的下传上下文：父组件需保证这些回调/引用稳定，memo 才有效 */
interface TreeNodeCtx {
  root: string;
  expanded: Set<string>;
  cache: Record<string, DirEntryDto[]>;
  /** 键已 normalizeStatusKeys 归一（/ 分隔） */
  gitMap: Record<string, string>;
  highlight: string | null;
  /** 当前右侧正在预览的文件绝对路径（常驻选中态） */
  activePath?: string | null;
  load: (path: string) => Promise<void>;
  toggle: (path: string) => void;
  visibleFiles: DirEntryDto[];
  onOpenFile: (path: string, name: string, root: string, files: DirEntryDto[]) => void;
  onOpenTerminal: (path: string) => void;
  onMenu: (menu: { x: number; y: number; path: string; isDir: boolean; isRoot?: boolean }) => void;
  selectionOnly?: boolean;
}

/**
 * 树节点（模块级 + memo）：定义在 FileTree 外的稳定组件类型，
 * 父组件因搜索框输入等无关状态重渲染时不会整树 remount / 重渲染。
 */
const FileTreeNode = memo(function FileTreeNode({
  entry,
  depth,
  ctx,
}: {
  entry: DirEntryDto;
  depth: number;
  ctx: TreeNodeCtx;
}) {
  const { expanded, cache, gitMap, highlight, activePath, root, load, toggle } = ctx;
  const rowRef = useRef<HTMLDivElement>(null);
  // 搜索定位到这一项：滚进可视区（树已逐级展开）
  useEffect(() => {
    if (highlight === entry.path) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [highlight, entry.path]);
  const isOpen = expanded.has(entry.path);
  const children = cache[entry.path];
  const gitStatus = entry.isDir ? undefined : gitMap[normSep(entry.path)];
  const dirtyDir = entry.isDir && hasChangedInside(gitMap, entry.path);
  const isActive =
    !entry.isDir &&
    Boolean(activePath) &&
    samePath(entry.path, activePath!, IS_WINDOWS);
  // 展开才读取子目录（懒加载）
  useEffect(() => {
    if (entry.isDir && isOpen && !children) void load(entry.path);
  }, [isOpen, entry.isDir, entry.path, children, load]);
  return (
    <>
      <div
        ref={rowRef}
        role="treeitem"
        tabIndex={0}
        aria-label={ctx.selectionOnly ? entry.name : undefined}
        aria-level={depth + 1}
        aria-expanded={entry.isDir ? isOpen : undefined}
        aria-selected={!entry.isDir ? (ctx.selectionOnly ? highlight === entry.path : isActive) : undefined}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "ArrowRight" && entry.isDir && !isOpen) {
            event.preventDefault();
            event.stopPropagation();
            toggle(entry.path);
            return;
          }
          if (event.key === "ArrowLeft" && entry.isDir && isOpen) {
            event.preventDefault();
            event.stopPropagation();
            toggle(entry.path);
            return;
          }
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            const items = Array.from(
              event.currentTarget.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [],
            );
            const index = items.indexOf(event.currentTarget);
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : index + (event.key === "ArrowDown" ? 1 : -1);
            event.preventDefault();
            event.stopPropagation();
            items[next]?.focus();
            return;
          }
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          if (entry.isDir) toggle(entry.path);
          else ctx.onOpenFile(entry.path, entry.name, root, ctx.visibleFiles);
        }}
        onClick={() =>
          entry.isDir
            ? toggle(entry.path)
            : ctx.onOpenFile(entry.path, entry.name, root, ctx.visibleFiles)
        }
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          ctx.onMenu({ x: e.clientX, y: e.clientY, path: entry.path, isDir: entry.isDir });
        }}
        title={ctx.selectionOnly ? entry.path : `${entry.isDir ? `${entry.path}\n单击展开或收起；右键可在这里打开终端、新建文件夹` : `${entry.path}\n单击在右边预览；右键看更多操作`}${entry.isSystem ? "\n系统目录" : ""}`}
        className={`group mx-1.5 flex h-7 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-xs outline-none transition-colors focus-visible:bg-hover ${
          highlight === entry.path
            ? "bg-white/10 text-l1"
            : isActive
              ? "bg-seg-sel text-l1"
              : "hover:bg-hover"
        } ${entry.isSystem ? "opacity-50" : ""}`}
        style={{ paddingLeft: 4 + depth * 14 }}
      >
        <span className="inline-flex size-5 shrink-0 items-center justify-center">
          {entry.isDir ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={isOpen ? `收起 ${entry.name}` : `展开 ${entry.name}`}
              onClick={(e) => {
                e.stopPropagation();
                toggle(entry.path);
              }}
              className="inline-flex size-5 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <FoldMark open={isOpen} />
            </button>
          ) : null}
        </span>
        {entry.isDir ? (
          isOpen ? (
            <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-folder" />
          ) : (
            <FolderClosed aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-folder" />
          )
        ) : (
          <span aria-hidden="true" className="flex h-4 w-4 shrink-0 items-center justify-center">
            <FileTypeGlyph path={entry.path} size={15} />
          </span>
        )}
        <span
          className={`truncate ${
            isActive
              ? "font-medium text-l1"
              : gitStatus && STATUS_COLOR[gitStatus]
                ? `font-medium ${STATUS_COLOR[gitStatus]}`
                : "text-l2"
          }`}
        >
          {entry.name}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {gitStatus && (
            <span
              className={`font-mono text-micro font-medium opacity-80 ${STATUS_COLOR[gitStatus] ?? "text-l3"}`}
              title={STATUS_WORD[gitStatus] ?? gitStatus}
            >
              {gitStatus === "??" ? "?" : gitStatus}
            </span>
          )}
          {dirtyDir && (
            <span
              className="size-1.5 rounded-full bg-warn-text/80"
              title="里面有未保存的改动"
              aria-label="里面有未保存的改动"
            />
          )}
        </span>
      </div>
      {entry.isDir && isOpen && (
        <div className="relative">
          {/* 展开目录左侧垂直缩进引导线，精准对齐父目录折叠箭头中心 */}
          <span
            aria-hidden="true"
            data-tree-guide="1"
            className="pointer-events-none absolute bottom-1 top-0 w-px bg-hairline/75"
            style={{ left: 20 + depth * 14 }}
          />
          {!children ? (
            <div
              className="mx-1.5 flex h-7 items-center"
              style={{ paddingLeft: 26 + (depth + 1) * 14 }}
            >
              <span className="block h-1.5 w-16 animate-pulse rounded-full bg-inset" />
            </div>
          ) : (
            children.map((c) => (
              <FileTreeNode key={c.path} entry={c} depth={depth + 1} ctx={ctx} />
            ))
          )}
        </div>
      )}
    </>
  );
});

export function FileSelectionTree({
  paths,
  selected,
  onSelect,
  label = "版本文件树",
  expandAll = false,
}: {
  paths: readonly string[];
  selected: string;
  onSelect: (path: string) => void;
  label?: string;
  expandAll?: boolean;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    if (!expandAll) return new Set();
    const initial = new Set<string>();
    for (const file of paths) {
      const parts = file.replace(/\\/g, "/").split("/");
      for (let depth = 1; depth < parts.length; depth++) initial.add(parts.slice(0, depth).join("/"));
    }
    return initial;
  });
  const cache = useMemo(() => {
    const directories: Record<string, DirEntryDto[]> = { "": [] };
    for (const file of paths) {
      const parts = file.replace(/\\/g, "/").split("/");
      let parent = "";
      parts.forEach((name, index) => {
        const path = parent ? `${parent}/${name}` : name;
        const isDir = index < parts.length - 1;
        directories[parent] ??= [];
        if (!directories[parent].some((entry) => entry.path === path)) {
          directories[parent].push({ name, path, isDir, size: 0, modified: null });
        }
        if (isDir) directories[path] ??= [];
        parent = path;
      });
    }
    for (const entries of Object.values(directories)) entries.sort((before, after) => Number(after.isDir) - Number(before.isDir) || before.name.localeCompare(after.name));
    return directories;
  }, [paths]);
  useEffect(() => {
    if (!expandAll) return;
    setExpanded((current) => {
      const next = new Set(current);
      for (const file of paths) {
        const parts = file.replace(/\\/g, "/").split("/");
        for (let depth = 1; depth < parts.length; depth++) next.add(parts.slice(0, depth).join("/"));
      }
      return next;
    });
  }, [paths, expandAll]);
  useEffect(() => {
    const parts = selected.replace(/\\/g, "/").split("/");
    setExpanded((current) => {
      const next = new Set(current);
      for (let depth = 1; depth < parts.length; depth++) next.add(parts.slice(0, depth).join("/"));
      return next;
    });
  }, [selected]);
  const ctx: TreeNodeCtx = {
    root: "", expanded, cache, gitMap: {}, highlight: selected, selectionOnly: true,
    load: async () => {},
    toggle: (path) => setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    }),
    visibleFiles: [], onOpenFile: onSelect, onOpenTerminal: () => {}, onMenu: () => {},
  };
  return <div role="tree" aria-label={label} className="min-h-0 flex-1 overflow-auto">
    {cache[""].map((entry) => <FileTreeNode key={entry.path} entry={entry} depth={0} ctx={ctx} />)}
  </div>;
}

/** 路径归属（workspaces::path_context）：根目录落在主仓库还是工作区分支 */
interface PathContext {
  kind: "worktree" | "main" | "other";
  workspaceName: string | null;
  branch: string | null;
}

/** 栏头写的目录名：随手聊目录写「随手聊」，主目录写「主目录」，其余写文件夹名 */
function rootLabel(root: string): string {
  const p = root.trim();
  if (!p || p === "~") return "主目录";
  if (isScratchCwd(p, IS_WINDOWS)) return "随手聊";
  return basenameOf(p);
}

/** 右栏文件树：根跟随当前活动对话目录，懒加载子目录，统一承载新建、另存、资料导入与外部只读引用分组。 */
function FileTree({
  cwd, showHidden, refreshKey, activePath, watchActive = true,
  onOpenFile, onOpenTerminal, onOpenReader, onFsEvent, onRootChange, onRootNavigated,
  onRecoverDirectory, onShowHidden, onPathMutated, onAttachToChat,
  saveAsRequest, onClearSaveAsRequest, actions, compactHeader = false, onRefresh,
}: {
  cwd: string;
  showHidden: boolean;
  onShowHidden?: (show: boolean) => void;
  refreshKey: number;
  activePath?: string | null;
  watchActive?: boolean;
  onOpenFile: (path: string, name: string, root: string, files: DirEntryDto[]) => void;
  onOpenTerminal: (path: string) => void;
  onOpenReader?: (path: string, name: string, root: string) => void;
  onFsEvent?: () => void;
  onRootChange?: (path: string) => boolean | Promise<boolean>;
  onRootNavigated?: (path: string) => void;
  onRecoverDirectory?: () => void;
  onPathMutated?: (event: PathMutationEvent) => void;
  onAttachToChat?: ((paths: string[]) => void) | null;
  saveAsRequest?: SaveAsTargetSeed | null;
  onClearSaveAsRequest?: () => void;
  actions?: ReactNode;
  compactHeader?: boolean;
  onRefresh?: () => void;
}) {
  // 根跟着正看着的那段对话的目录；切到别的对话时换根（未保存的预览可以拦下）
  const [root, setRoot] = useState(cwd);
  const rootRef = useRef(root);
  rootRef.current = root;
  const onRootChangeRef = useRef(onRootChange);
  onRootChangeRef.current = onRootChange;
  const onRootNavigatedRef = useRef(onRootNavigated);
  onRootNavigatedRef.current = onRootNavigated;
  const [cache, setCache] = useState<Record<string, DirEntryDto[]>>({});
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const [error, setError] = useState<string | null>(null);
  const [errorPath, setErrorPath] = useState<string | null>(null);
  const errorPathRef = useRef<string | null>(null);
  errorPathRef.current = errorPath;
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    path: string;
    isDir: boolean;
    isRoot?: boolean;
  } | null>(null);
  const [compactMenu, setCompactMenu] = useState<{ x: number; y: number } | null>(null);
  // 右键「沉浸阅读」：PDF 永远有；md 笔记配得上本篇 PDF 才有（note-pdf-pair.ts，菜单打开时去问，问到了这一项再出现）
  const menuNotePaired = useNotePaired(menu && !menu.isDir ? menu.path : null, Boolean(onOpenReader));
  const [gitMap, setGitMap] = useState<Record<string, string>>({});
  // 当前根的路径归属（主仓库/工作区分支）；other 或查询失败不显示徽标
  const [ctx, setCtx] = useState<PathContext | null>(null);
  useEffect(() => {
    let cancelled = false;
    invoke<PathContext>("path_context", { path: root })
      .then((c) => {
        if (!cancelled) setCtx(c.kind === "other" ? null : c);
      })
      .catch(() => {
        if (!cancelled) setCtx(null);
      });
    return () => {
      cancelled = true;
    };
  }, [root]);

  // 切换对话（cwd 变化）时换根；用户取消则同步保留旧根，避免改动面板与文件树脱节
  useEffect(() => {
    if (cwd === rootRef.current) return;
    let cancelled = false;
    void (async () => {
      if ((await onRootChangeRef.current?.(cwd)) === false) {
        if (!cancelled) onRootNavigatedRef.current?.(rootRef.current);
        return;
      }
      if (cancelled) return;
      setRoot(cwd);
      onRootNavigatedRef.current?.(cwd);
    })();
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const load = useCallback(
    async (path: string, showHiddenOverride?: boolean) => {
      const treeRootAtStart = rootRef.current;
      try {
        const effectiveShowHidden = showHiddenOverride ?? showHidden;
        const rawEntries = await invoke<DirEntryDto[]>("list_dir", {
          path,
          showHidden: effectiveShowHidden,
        });
        const entries = rawEntries.filter(
          (entry) => !shouldHideTreeNoise(entry.name, entry.isDir, effectiveShowHidden),
        );
        setCache((prev) => ({ ...prev, [path]: entries }));
        if (rawEntries.length >= 2000 && treeRootAtStart === rootRef.current) {
          setError("此目录达到 2000 项展示上限，部分文件未列出。请用搜索查找。");
          setErrorPath(path);
          return;
        }
        if (
          treeRootAtStart === rootRef.current &&
          (path === treeRootAtStart || errorPathRef.current === path)
        ) {
          setError(null);
          setErrorPath(null);
        }
      } catch (e) {
        // 根目录切换后，旧树请求的迟到错误不能污染当前目录；
        // 当前树的根/子目录都显示同一套可恢复的人话。
        if (treeRootAtStart !== rootRef.current) return;
        setError(directoryErrorMessage(e, path));
        setErrorPath(path);
      }
    },
    [showHidden],
  );

  // git 装饰：变更文件状态表（非仓库 → 空）
  // Windows 下后端键是混合分隔符的 join 路径，归一成 / 后与 entry.path 同口径匹配
  const loadGitMap = useCallback(async () => {
    try {
      setGitMap(
        normalizeStatusKeys(
          await invoke<Record<string, string>>("git_status_map", { cwd: root }),
        ),
      );
    } catch {
      setGitMap({});
    }
  }, [root]);
  useEffect(() => {
    void loadGitMap();
  }, [loadGitMap, refreshKey]);

  // 文件监听（P4）：根目录变化时重挂 watcher；不可见时暂停，切回时静默刷新一次
  useEffect(() => {
    if (!watchActive) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let watchId: string | null = null;
    void (async () => {
      try {
        watchId = await invoke<string>("watch_dir", { path: root });
        if (cancelled) {
          invoke("unwatch_dir", { id: watchId }).catch(() => {});
          return;
        }
        const fn = await listen(`fs-changed-${watchId}`, () => {
          if (cancelled) return;
          // 就地重载根与已展开目录（不清缓存，旧内容保持显示直到新数据到达，避免闪烁）
          for (const p of [root, ...expandedRef.current]) void load(p);
          void loadGitMap();
          onFsEvent?.();
        });
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
      } catch {
        // 监听失败（目录不可读等）退回手动刷新
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
      if (watchId) invoke("unwatch_dir", { id: watchId }).catch(() => {});
    };
  }, [root, watchActive, load, loadGitMap, onFsEvent]);

  const prevWatchActiveRef = useRef(watchActive);
  useEffect(() => {
    const was = prevWatchActiveRef.current;
    prevWatchActiveRef.current = watchActive;
    if (watchActive && !was) {
      for (const p of [root, ...expandedRef.current]) void load(p);
      void loadGitMap();
    }
  }, [watchActive, root, load, loadGitMap]);

  // 换根：清空缓存与展开状态
  useEffect(() => {
    setCache({});
    setExpanded(new Set());
    setError(null);
    setErrorPath(null);
  }, [root]);

  // 显隐切换只清缓存：已展开的目录保持打开并按新口径重载
  useEffect(() => {
    setCache({});
  }, [showHidden]);

  // 手动刷新：只清缓存，展开状态保留（展开的节点会自动重载）
  useEffect(() => {
    if (refreshKey > 0) setCache({});
  }, [refreshKey]);

  // 根目录缓存缺失时加载
  useEffect(() => {
    if (!cache[root]) void load(root);
  }, [cache, root, load]);

  const toggle = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResultDto[] | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 卸载时清掉高亮定时器，避免组件销毁后 setState
  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );
  /** 栏头下的名字输入行：新建文件 / 新建文件夹 / 重命名（file-ops.ts） */
  const [nameDraft, setNameDraft] = useState<(NameDraft & { isDir?: boolean }) | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [externalLinks, setExternalLinks] = useState<ExternalLinkStatusDto[]>([]);
  const [hasToFetchList, setHasToFetchList] = useState(false);
  const [createModalDir, setCreateModalDir] = useState<string | null>(null);
  const [createSeed, setCreateSeed] = useState<RightPaneCreateFileSeed | null>(null);
  const [saveAsModalSeed, setSaveAsModalSeed] = useState<SaveAsTargetSeed | null>(null);
  const [importModalDir, setImportModalDir] = useState<string | null>(null);

  const reloadExternal = useCallback((targetRoot: string) => {
    void loadProjectExternalLinks(targetRoot).then(setExternalLinks);
    void invoke<string[]>("existing_files", {
      root: targetRoot,
      paths: ["papers/to-fetch.md"],
    })
      .then((found) => setHasToFetchList(Array.isArray(found) && found.length > 0))
      .catch(() => setHasToFetchList(false));
  }, []);

  useEffect(() => {
    reloadExternal(root);
  }, [root, refreshKey, reloadExternal]);

  useEffect(() => {
    if (!saveAsRequest) return;
    setSaveAsModalSeed(saveAsRequest);
    onClearSaveAsRequest?.();
  }, [saveAsRequest, onClearSaveAsRequest]);

  useEffect(() => {
    if (!watchActive) return;
    return subscribeRightPaneCreateFile((seed) => {
      setCreateSeed(seed);
      setCreateModalDir(seed.targetDir || rootRef.current);
    });
  }, [watchActive]);

  const reloadAll = () => {
    for (const p of [root, ...expandedRef.current]) void load(p);
    reloadExternal(root);
  };

  const pathMove = usePathMoveController({
    root,
    isWindows: IS_WINDOWS,
    onApplied: ({ opKind, oldPath, newPath, isDir }) => {
      onPathMutated?.({ kind: opKind, oldPath, newPath, isDir });
      reloadAll();
    },
  });

  async function submitNameDraft() {
    const d = nameDraft;
    setNameDraft(null);
    if (!d || !d.value.trim()) return;
    try {
      if (d.kind === "rename") {
        await pathMove.requestRename(d.path, d.value.trim(), Boolean(d.isDir));
        return;
      }
      const made = await submitNameDraftCmd(d, root);
      setExpanded((prev) => new Set(prev).add(d.dir));
      if (!cacheRef.current[d.dir]) void load(d.dir);
      reloadAll();
      // 新建的文件直接在右边打开
      if (d.kind === "file") onOpenFile(made, basenameOf(made), root, []);
    } catch (e) {
      setError(String(e));
    }
  }

  function startNameDraft(d: NameDraft, isDir = false) {
    setNameDraft({ ...d, isDir });
    requestAnimationFrame(() => {
      const input = nameInputRef.current;
      if (!input) return;
      input.focus();
      if (d.kind === "rename") input.setSelectionRange(...stemSelection(d.value, isDir));
    });
  }

  /** 搜索结果定位：在树里从根逐级展开到那一项所在的文件夹并高亮；若是文件则同时在右侧打开预览 */
  async function locate(r: SearchResultDto) {
    const revealHidden = relNeedsHidden(r.rel) && !showHidden;
    const target = r.isDir ? r.path : parentDir(r.path);
    const chain: string[] = [];
    for (let p = target, i = 0; p && i < 64; p = parentDir(p), i++) {
      if (!pathWithin(p, root, IS_WINDOWS) || normSep(p) === normSep(root)) break;
      chain.unshift(p);
    }
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const dir of chain) next.add(dir);
      return next;
    });
    if (revealHidden) {
      // showHidden 切 true 后会统一清缓存并由已展开节点按新口径自动重载，不在此处抢加载避免竞态
      onShowHidden?.(true);
    } else {
      for (const dir of chain) if (!cacheRef.current[dir]) await load(dir);
    }
    setResults(null);
    setQuery("");
    setHighlight(r.path);
    if (!r.isDir) {
      onOpenFile(r.path, r.name, root, []);
    }
    // 连续定位先清旧定时器，避免旧计时提前熄灭新高亮
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlight(null), 2000);
  }

  // 搜索防抖：300ms 后在这段对话的目录内按文件名查找
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults(null);
      return;
    }
    const t = setTimeout(() => {
      invoke<SearchResultDto[]>("search_files", { root, query: q, showHidden })
        .then(setResults)
        .catch(() => setResults([]));
    }, 300);
    return () => clearTimeout(t);
  }, [query, root, showHidden]);
  const children = cache[root];
  const visibleFiles = useMemo(() => {
    const result: DirEntryDto[] = [];
    const walk = (entries: DirEntryDto[] | undefined) => {
      for (const entry of entries ?? []) {
        if (entry.isDir) {
          if (expanded.has(entry.path)) walk(cache[entry.path]);
        } else result.push(entry);
      }
    };
    walk(children);
    return result;
  }, [cache, children, expanded]);
  // 树节点上下文：useMemo 保持身份稳定，搜索输入等无关状态变化时令 memo 节点跳过重渲染
  const nodeCtx = useMemo<TreeNodeCtx>(
    () => ({
      root,
      expanded,
      cache,
      gitMap,
      highlight,
      activePath,
      load,
      toggle,
      visibleFiles,
      onOpenFile,
      onOpenTerminal,
      onMenu: setMenu,
    }),
    [root, expanded, cache, gitMap, highlight, activePath, load, toggle, visibleFiles, onOpenFile, onOpenTerminal],
  );

  const searchInput = (
    <div className="relative flex min-w-0 flex-1 items-center">
      <Search
        size={compactHeader ? 12 : 13}
        strokeWidth={1.8}
        aria-hidden="true"
        className={`pointer-events-none absolute text-l4 ${compactHeader ? "left-2" : "left-2.5"}`}
      />
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setQuery("");
          }
        }}
        placeholder={compactHeader ? "筛选文件" : "搜文件名或后缀（pdf / .docx）"}
        aria-label="搜这个目录里的文件"
        className={`w-full rounded-md bg-inset text-xs text-l2 outline-none transition-colors placeholder:text-l3 focus:bg-raised ${
          compactHeader ? (query ? "h-7 pl-6 pr-6" : "h-7 pl-6 pr-2") : "h-8 pl-7 pr-7"
        }`}
      />
      {query && (
        <button
          type="button"
          onClick={() => setQuery("")}
          aria-label="清空搜索"
          title="清空搜索（Esc）"
          className={`absolute flex size-5 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 ${
            compactHeader ? "right-1" : "right-1.5"
          }`}
        >
          <X size={compactHeader ? 11 : 12} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {compactHeader ? (
        <div
          className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline bg-canvas px-2"
          title={root}
        >
          {searchInput}
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              title="刷新文件树"
              aria-label="刷新文件树"
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <RefreshCw size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={compactMenu !== null}
            aria-label="文件树更多操作"
            title="新建文件、新建文件夹或显示隐藏文件"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setCompactMenu((cur) => (cur ? null : { x: r.right, y: r.bottom + 4 }));
            }}
            className={`flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover ${
              compactMenu ? "bg-hover text-l1" : "text-l3 hover:text-l1"
            }`}
          >
            <MoreHorizontal size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
          {compactMenu && (
            <ContextMenu
              x={compactMenu.x}
              y={compactMenu.y}
              alignRight
              onClose={() => setCompactMenu(null)}
              items={buildCompactFileTreeMenuItems({
                root,
                showHidden,
                onShowHidden,
                onOpenCreateModal: () => {
                  setCreateSeed(null);
                  setCreateModalDir(root);
                },
                onOpenImportModal: () => setImportModalDir(root),
                onStartFolderDraft: () => startNameDraft({ kind: "folder", dir: root, value: "" }),
              })}
            />
          )}
        </div>
      ) : (
        <>
          {/* 栏头：这段对话的目录（在工作区分支里时标「分支」；主仓库是常态，不标——没事不画点）+ 根目录新建/导入 + 行尾动作 */}
          <div className="flex h-9 shrink-0 items-center gap-1.5 pl-3 pr-1.5" title={root}>
            <span className="min-w-0 truncate text-xs font-medium text-l1">{rootLabel(root)}</span>
            {ctx?.kind === "worktree" && (
              <span
                className="flex shrink-0 items-center gap-1 rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3"
                title={`工作区「${ctx.workspaceName}」的工作树，改动属于分支 ${ctx.branch}`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-ok-text" />
                分支
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => {
                  setCreateSeed(null);
                  setCreateModalDir(root);
                }}
                title="新建 Markdown、CSV、文本或文件夹"
                aria-label="新建文件"
                className={iconActionClass}
              >
                <FilePlus size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setImportModalDir(root)}
                title="导入资料（复制进项目 / 引用原位置 / 只用于本次提问 / Zotero）"
                aria-label="导入资料"
                className={iconActionClass}
              >
                <Upload size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => startNameDraft({ kind: "folder", dir: root, value: "" })}
                title="在当前目录快速新建文件夹"
                aria-label="新建文件夹"
                className={iconActionClass}
              >
                <FolderPlus size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              {actions}
            </span>
          </div>
          {/* 文件名搜索（对齐全站 searchFieldClass：左侧图标 + 一键清空） */}
          <div className="shrink-0 px-2 pb-2">{searchInput}</div>
        </>
      )}
      {nameDraft && (
        <div className="mx-2 mb-1.5 flex shrink-0 items-center gap-1 rounded-md border border-field bg-canvas px-2 py-1">
          <span className="max-w-[38%] shrink-0 truncate text-micro text-l4">
            {nameDraftPrompt(nameDraft).label}
          </span>
          <input
            ref={nameInputRef}
            value={nameDraft.value}
            onChange={(e) => setNameDraft((d) => (d ? { ...d, value: e.target.value } : d))}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                void submitNameDraft();
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setNameDraft(null);
              }
            }}
            placeholder={nameDraftPrompt(nameDraft).placeholder}
            className="min-w-0 flex-1 bg-transparent px-1 py-0.5 text-xs text-l1 outline-none placeholder:text-l4"
          />
          <button
            type="button"
            onClick={() => void submitNameDraft()}
            title="确认（Enter）"
            aria-label="确认"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-cta transition-colors hover:bg-hover"
          >
            <Check size={13} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setNameDraft(null)}
            title="取消（Esc）"
            aria-label="取消"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            <X size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      )}
      <PathMoveFollowupBanner
        receipt={pathMove.moveReceipt}
        root={root}
        onLocateFile={(absPath) => onOpenFile(absPath, basenameOf(absPath), root, [])}
        onDismiss={() => pathMove.setMoveReceipt(null)}
      />
      {error && (
        <div className="mx-2 my-1 shrink-0 rounded-lg border border-field ccode-well px-2.5 py-2 text-xs">
          <p className="text-warn-text">{error}</p>
          {errorPath === root && onRecoverDirectory && (
            <button
              type="button"
              onClick={onRecoverDirectory}
              className="mt-1.5 rounded-md border border-field bg-inset px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover"
            >
              选择新目录
            </button>
          )}
        </div>
      )}

      <div
        role="tree"
        aria-label="项目文件树"
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, path: root, isDir: true, isRoot: true });
        }}
        className="min-h-0 flex-1 overflow-auto pb-2"
      >
        {results !== null ? (
          results.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-l4">无匹配文件</p>
          ) : (
            results.map((r) => (
              <div
                key={r.path}
                onClick={() => void locate(r)}
                title={
                  r.isDir
                    ? `${r.path}\n点一下在树里找到它`
                    : `${r.path}\n点一下在树里找到它并打开预览`
                }
                className="mx-1.5 flex h-7 cursor-pointer items-center gap-1.5 truncate rounded-md px-2 text-xs text-l2 transition-colors hover:bg-hover"
              >
                {r.isDir ? (
                  <FolderClosed
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-folder"
                  />
                ) : (
                  <span aria-hidden="true" className="flex h-4 w-4 shrink-0 items-center justify-center">
                    <FileTypeGlyph path={r.path} size={15} />
                  </span>
                )}
                <span className="truncate">{r.rel}</span>
              </div>
            ))
          )
        ) : !children ? (
          <div className="px-3 py-1">
            <LoadingRows compact />
          </div>
        ) : (
          <>
            {children.length === 0 && externalLinks.length === 0 ? (
              <p className="px-3 py-6 text-center text-xs text-l4">空目录</p>
            ) : (
              children.map((c) => <FileTreeNode key={c.path} entry={c} depth={0} ctx={nodeCtx} />)
            )}
            <ExternalLinksTreeSection
              projectRoot={root}
              links={externalLinks}
              activePath={activePath}
              onOpenFile={(link) =>
                onOpenFile(link.path, link.name, parentDir(link.path) ?? root, [])
              }
              onOpenInWindow={(link) => {
                void openFileInWindow({
                  projectRoot: root,
                  root: parentDir(link.path) ?? root,
                  path: link.path,
                  name: link.name,
                }).catch((e) => setError(String(e)));
              }}
              onOpenReader={
                onOpenReader
                  ? (link) => onOpenReader(link.path, link.name, parentDir(link.path) ?? root)
                  : null
              }
              onAttachToChat={onAttachToChat ? (p) => onAttachToChat([p]) : null}
              onSaveCopyIntoProject={(link) =>
                setSaveAsModalSeed({
                  srcPath: link.path,
                  suggestedName: link.name,
                  defaultDir: root,
                  textOverride: null,
                })
              }
              onReload={() => reloadExternal(root)}
              onError={setError}
            />
          </>
        )}
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={buildFileTreeContextMenuItems({
            menu,
            root,
            visibleFiles,
            menuNotePaired,
            onOpenTerminal,
            onStartNameDraft: startNameDraft,
            onOpenCreateModal: (dir) => {
              setCreateSeed(null);
              setCreateModalDir(dir);
            },
            onOpenImportModal: (dir) => setImportModalDir(dir),
            onOpenSaveAsModal: (srcPath) =>
              setSaveAsModalSeed({
                srcPath,
                suggestedName: basenameOf(srcPath),
                defaultDir: parentDir(srcPath) ?? root,
                textOverride: null,
              }),
            onAttachToChat,
            onOpenReader,
            onPathMutated,
            onRequestMove: (p, isDir) => {
              void pathMove.requestPickAndMove(p, isDir).catch((e) => setError(String(e)));
            },
            onReloadAll: reloadAll,
            onError: setError,
          })}
        />
      )}

      <PathMoveImpactModal
        pending={pathMove.pendingMove}
        root={root}
        onClose={() => pathMove.setPendingMove(null)}
        onCompleted={pathMove.completeConfirmedMove}
      />

      <CreateOrSaveAsFileModal
        open={createModalDir !== null || saveAsModalSeed !== null}
        mode={saveAsModalSeed ? "save_as" : "create"}
        root={root}
        defaultDir={saveAsModalSeed?.defaultDir ?? createModalDir ?? root}
        createSeed={createSeed}
        saveAsSeed={saveAsModalSeed}
        onClose={() => {
          setCreateModalDir(null);
          setCreateSeed(null);
          setSaveAsModalSeed(null);
        }}
        onCreated={(createdPath, isDir) => {
          const parent = parentDir(createdPath);
          if (parent && pathWithin(parent, root, IS_WINDOWS)) {
            setExpanded((prev) => new Set(prev).add(parent));
          }
          reloadAll();
          if (!isDir) {
            onOpenFile(createdPath, basenameOf(createdPath), root, []);
          }
        }}
      />

      <ImportMaterialModal
        open={importModalDir !== null}
        root={root}
        defaultDir={importModalDir ?? root}
        hasToFetchList={hasToFetchList}
        onAttachOnce={onAttachToChat}
        onOpenToFetch={() => {
          const toFetch = `${root.replace(/[\\/]+$/, "")}/papers/to-fetch.md`;
          onOpenFile(toFetch, "to-fetch.md", root, []);
        }}
        onImported={(firstPath) => {
          reloadAll();
          if (firstPath && pathWithin(firstPath, root, IS_WINDOWS)) {
            onOpenFile(firstPath, basenameOf(firstPath), root, []);
          }
        }}
        onClose={() => setImportModalDir(null)}
      />
    </div>
  );
}

/** memo：父级重渲染（启动栏状态变化等）不级联到文件树 */
export default memo(FileTree);
