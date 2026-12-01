import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ChevronRight,
  FileDiff,
  FolderTree,
  Globe,
  MessagesSquare,
  Terminal as TerminalIcon,
} from "lucide-react";
import { IS_MAC } from "../hotkeys";
import type { RightPaneModule } from "../right-pane";
import type { RightPaneLiveSummary } from "./RightPaneTabBar";

/**
 * 主对话顶栏「工作概览」浮层（Scheme D · 替代容易引起焦虑的彩色圆点）：
 * 不展开右栏也能一眼扫清改动增删行、已开文件、自动发现的本地端口、侧边提问与后台运行数；
 * 点任意一行一步展开右栏并落到对应标签。
 */
export default function RightPaneOverview({
  open,
  anchorRect,
  cwdLabel,
  summary,
  onSelect,
  onClose,
}: {
  open: boolean;
  anchorRect: { right: number; bottom: number } | null;
  cwdLabel: string;
  summary: RightPaneLiveSummary;
  onSelect: (id: RightPaneModule) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onClose]);

  if (!open || !anchorRect || typeof document === "undefined") return null;

  const bgTotal = summary.bgRunCount + summary.bgPortCount;
  const MENU_W = 264;
  const left = Math.max(
    8,
    Math.min(anchorRect.right - MENU_W, window.innerWidth - MENU_W - 8),
  );

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label="工作栏概览"
      style={{ top: anchorRect.bottom + 6, left, width: MENU_W }}
      className="ccode-float-surface fixed z-50 rounded-xl border border-field p-2"
    >
      <div className="flex items-center justify-between px-2 pb-1.5 pt-0.5 text-micro text-l3">
        <span className="font-medium">工作栏概览</span>
        <span className="max-w-[9rem] truncate text-l4" title={cwdLabel}>
          {cwdLabel}
        </span>
      </div>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onSelect("git");
        }}
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
      >
        <FileDiff size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <span>改动</span>
        <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-micro tabular-nums text-l4">
          {summary.isGitRepo ? (
            summary.gitAdd > 0 || summary.gitDel > 0 ? (
              <>
                <span className="text-add">+{summary.gitAdd}</span>
                <span className="text-del">−{summary.gitDel}</span>
              </>
            ) : summary.gitFileCount > 0 ? (
              <span>{summary.gitFileCount} 文件</span>
            ) : (
              <span>干净</span>
            )
          ) : summary.touchedFileCount > 0 ? (
            <span>本轮 {summary.touchedFileCount} 文件</span>
          ) : (
            <span>非 Git</span>
          )}
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onSelect("files");
        }}
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
      >
        <FolderTree size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <span>文件</span>
        <span className="ml-auto shrink-0 text-micro text-l4">
          {summary.openFileCount > 0 ? `已开 ${summary.openFileCount} 个` : "浏览目录"}
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onSelect("terminal");
        }}
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
      >
        <TerminalIcon size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <span>终端</span>
        <span className="ml-auto shrink-0 font-mono text-micro text-l4">
          {IS_MAC ? "⌃`" : "Ctrl+`"}
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onSelect("preview");
        }}
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
      >
        <Globe size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <span>本地预览</span>
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-micro text-l4">
          {summary.previewPort != null ? (
            <>
              <span className="size-1.5 rounded-full bg-ok-text" aria-hidden="true" />
              <span className="font-mono text-ok-text">:{summary.previewPort}</span>
            </>
          ) : (
            <span>本地 HTML</span>
          )}
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onSelect("aside");
        }}
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
      >
        <MessagesSquare size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <span>侧边对话</span>
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-micro text-l4">
          {summary.asideBusy && (
            <span className="size-1.5 animate-pulse rounded-full bg-mesa-amber" aria-hidden="true" />
          )}
          {summary.asideCount > 0 ? (
            <span>{summary.asideCount} 条</span>
          ) : (
            <span className="font-mono">{IS_MAC ? "⌘;" : "Ctrl+;"}</span>
          )}
        </span>
      </button>

      {bgTotal > 0 && (
        <>
          <div className="my-1.5 h-px bg-hairline" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              onSelect("tasks");
            }}
            className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
          >
            <Activity size={14} strokeWidth={1.8} className="shrink-0 text-ok-text" aria-hidden="true" />
            <span>后台任务与端口</span>
            <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-micro text-ok-text">
              <span>{bgTotal} 运行中</span>
              <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />
            </span>
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
