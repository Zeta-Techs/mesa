import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { FolderTree, LayoutList, Maximize2, Minimize2, PanelRightClose, X } from "lucide-react";
import ProjectFilePreview from "./ProjectFilePreview";
import { iconActionClass } from "./PageFrame";

export type OverviewRightTab = "overview" | "file";

const DEFAULT_WIDTH_PX = 310;
const FILE_DEFAULT_WIDTH_PX = 480;
const MIN_WIDTH_PX = 260;
const CHAT_MIN_PX = 360;
const MAX_STORED_PX = 1100;

function readStoredWidth(key: string, fallback: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= MIN_WIDTH_PX && raw <= MAX_STORED_PX) {
      return Math.round(raw);
    }
  } catch {
    // 忽略本地存储不可用
  }
  return fallback;
}

function writeStoredWidth(key: string, value: number | null) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(Math.round(value)));
  } catch {
    // 忽略本地存储不可用
  }
}

/**
 * 项目群「概况」与负责人「工位」右栏共用的可拖拽调宽 + 一键铺满状态（对齐主聊天层右栏体验）：
 * - 概况/工位态与文件预览态分别记宽度（默认 310px / 480px），点开文件预览自动舒展不挤窄；
 * - 实际宽度随父容器现算、绝不把左侧对话压窄于 360px，且不覆盖用户存下的宽度偏好；
 * - 左边缘按住拖动调宽、双击复原，顶条带一键「铺满 / 还原」（约占容器六成，同样给对话留底线）。
 */
export function useResizableTeamAside({
  storageKey,
  isFileTab,
  asideRef,
}: {
  storageKey: string;
  isFileTab: boolean;
  asideRef: RefObject<HTMLElement | null>;
}) {
  const fileKey = `${storageKey}.file`;
  const [normalWidth, setNormalWidth] = useState(() => readStoredWidth(storageKey, DEFAULT_WIDTH_PX));
  const [fileWidth, setFileWidth] = useState(() => readStoredWidth(fileKey, FILE_DEFAULT_WIDTH_PX));
  const [expanded, setExpanded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [parentWidth, setParentWidth] = useState(0);

  useEffect(() => {
    const parent = asideRef.current?.parentElement;
    if (!parent) return;
    const measure = () => setParentWidth(parent.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [asideRef]);

  const maxAllowed =
    parentWidth > 0 ? Math.max(MIN_WIDTH_PX, parentWidth - CHAT_MIN_PX) : MAX_STORED_PX;
  const activePref = isFileTab ? Math.max(normalWidth, fileWidth) : normalWidth;
  const targetWidth = expanded
    ? parentWidth > 0
      ? Math.max(FILE_DEFAULT_WIDTH_PX, Math.round(parentWidth * 0.6))
      : 680
    : activePref;
  const widthPx = Math.round(Math.min(maxAllowed, Math.max(MIN_WIDTH_PX, targetWidth)));

  function commitWidth(nextRaw: number) {
    const clamped = Math.round(Math.min(maxAllowed, Math.max(MIN_WIDTH_PX, nextRaw)));
    if (isFileTab) {
      setFileWidth(clamped);
      writeStoredWidth(fileKey, clamped);
    } else {
      setNormalWidth(clamped);
      writeStoredWidth(storageKey, clamped);
    }
  }

  function resetWidth() {
    setExpanded(false);
    if (isFileTab) {
      setFileWidth(FILE_DEFAULT_WIDTH_PX);
      writeStoredWidth(fileKey, null);
    } else {
      setNormalWidth(DEFAULT_WIDTH_PX);
      writeStoredWidth(storageKey, null);
    }
  }

  function onHandleMouseDown(e: ReactMouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = widthPx;
    const fileMode = isFileTab;
    setExpanded(false);
    setDragging(true);
    let latest = startW;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: MouseEvent) => {
      const parentW = asideRef.current?.parentElement?.clientWidth ?? parentWidth;
      const cap = parentW > 0 ? Math.max(MIN_WIDTH_PX, parentW - CHAT_MIN_PX) : MAX_STORED_PX;
      latest = Math.round(Math.min(cap, Math.max(MIN_WIDTH_PX, startW + (startX - ev.clientX))));
      if (fileMode) setFileWidth(latest);
      else setNormalWidth(latest);
    };
    const onUp = () => {
      setDragging(false);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      writeStoredWidth(fileMode ? fileKey : storageKey, latest);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function onHandleKeyDown(e: ReactKeyboardEvent) {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setExpanded(false);
      commitWidth(widthPx + 24);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setExpanded(false);
      commitWidth(widthPx - 24);
    } else if (e.key === "Home" || e.key === "Enter") {
      e.preventDefault();
      resetWidth();
    }
  }

  return {
    widthPx,
    minWidth: MIN_WIDTH_PX,
    maxWidth: maxAllowed,
    expanded,
    dragging,
    toggleExpanded: () => setExpanded((v) => !v),
    resetWidth,
    onHandleMouseDown,
    onHandleKeyDown,
  };
}

function absUnderRoot(root: string, relOrAbs: string): string {
  const trimmed = relOrAbs.trim();
  if (/^([a-zA-Z]:[\\/]|\/)/.test(trimmed)) return trimmed;
  const cleanRoot = root.replace(/[\\/]+$/, "");
  const cleanRel = trimmed.replace(/^\.\/+/, "").replace(/^\/+/, "");
  const sep = cleanRoot.includes("\\") && !cleanRoot.includes("/") ? "\\" : "/";
  return `${cleanRoot}${sep}${cleanRel}`;
}

/**
 * 团项目页右栏外壳（方案 D 统一右侧栏语法，拍板第 67 条；三种团共用，docs/design-team-project-shell.md §4.3）：
 * 顶条 `概况 [要你角标]` + 按需打开的 `文件 [×]` + 固定右缘「铺满 / 收起」钮；左边缘支持拖拽调宽与双击复原。
 */
export default function OverviewAside({
  ariaLabel,
  projectRoot,
  todoCount,
  activeTab,
  previewRelPath = null,
  onSelectTab,
  onCloseFileTab,
  onCollapse,
  children,
}: {
  ariaLabel: string;
  projectRoot: string;
  /** 「要你」条数，> 0 时挂在「概况」旁 */
  todoCount: number;
  activeTab: OverviewRightTab;
  previewRelPath?: string | null;
  onSelectTab: (tab: OverviewRightTab) => void;
  onCloseFileTab?: () => void;
  onCollapse: () => void;
  children: ReactNode;
}) {
  const asideRef = useRef<HTMLElement>(null);
  const pane = useResizableTeamAside({
    storageKey: "ccode.teamRightPaneWidth",
    isFileTab: activeTab === "file" && Boolean(previewRelPath),
    asideRef,
  });

  return (
    <aside
      ref={asideRef}
      aria-label={ariaLabel}
      style={{ width: pane.widthPx }}
      className="relative flex h-full shrink-0 flex-col border-l border-hairline bg-canvas"
    >
      {/* 左边缘拖拽调宽手柄：双击恢复默认宽，与主聊天层右栏同一手感 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整右栏宽度，双击恢复默认"
        aria-valuemin={pane.minWidth}
        aria-valuemax={pane.maxWidth}
        aria-valuenow={pane.widthPx}
        tabIndex={0}
        title="拖动调整宽度，双击恢复默认"
        onMouseDown={pane.onHandleMouseDown}
        onDoubleClick={pane.resetWidth}
        onKeyDown={pane.onHandleKeyDown}
        className={`absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize transition-colors focus-visible:bg-cta/45 focus-visible:outline-none ${
          pane.dragging ? "bg-cta/50" : "hover:bg-cta/30"
        }`}
      />
      {/* 方案 D 同款顶条：精炼模块名 + 激活细边微抬 + 固定右缘「铺满 / 收起」 */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline px-2">
        <div role="tablist" aria-label="右栏视图" className="flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "overview"}
            onClick={() => onSelectTab("overview")}
            onDoubleClick={pane.toggleExpanded}
            title={activeTab === "overview" ? `双击${pane.expanded ? "退出铺满" : "铺满右栏"}` : undefined}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors ${
              activeTab === "overview"
                ? "border border-hairline bg-raised font-medium text-l1"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <LayoutList size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>概况</span>
            {todoCount > 0 && (
              <span className="rounded-full bg-warn-bg px-1.5 py-0 text-micro font-medium tabular-nums text-warn-text">
                {todoCount}
              </span>
            )}
          </button>

          {previewRelPath && (
            <div
              className={`group/ftab inline-flex h-7 max-w-[140px] items-center rounded-md text-xs transition-colors ${
                activeTab === "file"
                  ? "border border-hairline bg-raised font-medium text-l1"
                  : "text-l3 hover:bg-hover hover:text-l1"
              }`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "file"}
                onClick={() => onSelectTab("file")}
                onDoubleClick={pane.toggleExpanded}
                className="inline-flex h-full min-w-0 items-center gap-1.5 pl-2 pr-1"
                title={previewRelPath}
              >
                <FolderTree size={13} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                <span className="truncate">文件</span>
              </button>
              <button
                type="button"
                aria-label="关闭文件预览"
                onClick={onCloseFileTab}
                className="mr-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-l4 hover:bg-hover hover:text-l1"
              >
                <X size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        <span className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={pane.toggleExpanded}
            aria-label={pane.expanded ? "退出右栏铺满" : "右栏铺满"}
            aria-pressed={pane.expanded}
            title={pane.expanded ? "退出铺满" : "右栏铺满"}
            className={`${iconActionClass} shrink-0`}
          >
            {pane.expanded ? (
              <Minimize2 size={14} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={onCollapse}
            aria-label="收起右栏"
            title="收起右栏"
            className={`${iconActionClass} shrink-0`}
          >
            <PanelRightClose size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </span>
      </div>

      {activeTab === "file" && previewRelPath ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center gap-2 border-b border-hairline bg-inset/50 px-3 py-1.5">
            <span className="min-w-0 flex-1 truncate font-mono text-micro text-l2" title={previewRelPath}>
              {previewRelPath}
            </span>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ProjectFilePreview
              key={previewRelPath}
              path={absUnderRoot(projectRoot, previewRelPath)}
              root={projectRoot}
              hideFileName
            />
          </div>
        </div>
      ) : (
        <div className="ccode-rail-scroll min-h-0 flex-1 space-y-4 overflow-auto px-3 py-3">{children}</div>
      )}
    </aside>
  );
}
