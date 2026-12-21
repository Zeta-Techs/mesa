import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  AppWindow,
  ClipboardCheck,
  Clock3,
  Columns2,
  FileDiff,
  FolderTree,
  Globe,
  LayoutList,
  Maximize2,
  MessagesSquare,
  Minimize2,
  PanelRightClose,
  Plus,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import type { RightPaneActive, RightPaneModule } from "../right-pane";
import { FileTypeGlyph } from "./FileTypeMark";

export interface RightPanePromotedFile {
  path: string;
  name: string;
  root?: string | null;
}

export interface RightPaneLiveSummary {
  isGitRepo: boolean;
  gitFileCount: number;
  gitAdd: number;
  gitDel: number;
  touchedFileCount: number;
  openFileName: string | null;
  openFileCount: number;
  openFileDirty: boolean;
  previewPort: number | null;
  asideCount: number;
  asideBusy: boolean;
  compareCount?: number;
  bgRunCount: number;
  bgPortCount: number;
  subagentCount?: number;
  activeSubagentCount?: number;
  sessionBgTaskCount?: number;
  activeSessionBgTaskCount?: number;
  scheduleCount?: number;
  activeScheduleCount?: number;
  scheduleNextLabel?: string | null;
}

const MODULE_META: Record<
  RightPaneModule,
  { label: string; icon: typeof FolderTree; hintMac: string; hintOther: string }
> = {
  overview: { label: "概览", icon: LayoutList, hintMac: "", hintOther: "" },
  git: { label: "改动", icon: FileDiff, hintMac: "⇧⌘G", hintOther: "Ctrl+Shift+G" },
  preview: { label: "本地预览", icon: Globe, hintMac: "⇧⌘B", hintOther: "Ctrl+Shift+B" },
  files: { label: "文件", icon: FolderTree, hintMac: "⇧⌘E", hintOther: "Ctrl+Shift+E" },
  terminal: { label: "终端", icon: TerminalIcon, hintMac: "⌃`", hintOther: "Ctrl+`" },
  aside: { label: "侧边对话", icon: MessagesSquare, hintMac: "⌘;", hintOther: "Ctrl+;" },
  compare: { label: "对照", icon: Columns2, hintMac: "", hintOther: "" },
  tasks: { label: "后台任务", icon: Activity, hintMac: "", hintOther: "" },
  schedules: { label: "定时任务", icon: Clock3, hintMac: "", hintOther: "" },
  research: { label: "科研签字", icon: ClipboardCheck, hintMac: "", hintOther: "" },
};

const PLUS_MENU_WIDTH = 256;

/**
 * 右栏顶条（Scheme D · 按需动态标签 + 视口贴边 `+` 分组菜单 + 恒定固定「铺满 / 收起」）：
 * - 顶栏一律展示精炼模块名（文件名留给下方专属文件条，不再撑爆顶栏挤裁相邻标签）；
 * - 激活标签走细边微抬并显示轻量 `×`；非激活标签紧凑排布、悬停就地浮现 `×`，绝不白占 20px 空洞；
 * - `+` 浮层经 portal 挂到 body 并按视口右缘钳制，永不溢出窗口或折行截字；
 * - 右侧「铺满 / 收起」始终 `shrink-0` 钉死右缘。
 */
export default function RightPaneTabBar({
  tabs,
  active,
  expanded,
  summary,
  onSelectTab,
  onCloseTab,
  onAddModule,
  onToggleExpand,
  onClosePane,
  integrated = false,
  widthPx,
  promotedFiles,
  activeFilePath,
  dirtyFilePath,
  onSelectFile,
  onCloseFile,
  onPopOutFile,
}: {
  tabs: readonly RightPaneModule[];
  active: RightPaneActive;
  expanded: boolean;
  summary: RightPaneLiveSummary;
  onSelectTab: (id: RightPaneModule) => void;
  onCloseTab: (id: RightPaneModule) => void;
  onAddModule: (id: RightPaneModule) => void;
  onToggleExpand: () => void;
  onClosePane: () => void;
  /** 是否融入 42px 窗口顶栏右侧（与下方右栏左缘 1px 竖线齐平） */
  integrated?: boolean;
  /** 融入顶栏时的精确宽度（px） */
  widthPx?: number;
  /** 仅打开「文件」模块且有已打开文件时，直接把文件标签升进这一层，省掉重复模块壳 */
  promotedFiles?: readonly RightPanePromotedFile[];
  activeFilePath?: string | null;
  dirtyFilePath?: string | null;
  onSelectFile?: (item: RightPanePromotedFile) => void;
  onCloseFile?: (path: string) => void;
  onPopOutFile?: () => void;
}) {
  const [plusAnchor, setPlusAnchor] = useState<{ right: number; bottom: number } | null>(null);
  const plusOpen = plusAnchor !== null;
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const showPromotedFiles = Boolean(
    tabs.length === 1 &&
      tabs[0] === "files" &&
      active === "files" &&
      promotedFiles &&
      promotedFiles.length > 0 &&
      onSelectFile &&
      onCloseFile,
  );

  // 切换激活标签时确保完整滚入可视区，不出现半个字被截断
  useEffect(() => {
    const key = showPromotedFiles ? (activeFilePath ?? "") : active === "empty" ? "" : active;
    if (!key) return;
    const node = tabNodeRefs.current.get(key);
    node?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [active, activeFilePath, showPromotedFiles, tabs.length, promotedFiles?.length]);

  useEffect(() => {
    if (!plusOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || plusBtnRef.current?.contains(target)) return;
      setPlusAnchor(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPlusAnchor(null);
      }
    };
    const onResize = () => setPlusAnchor(null);
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [plusOpen]);

  const bgActive =
    summary.bgRunCount +
    summary.bgPortCount +
    (summary.activeSubagentCount ?? 0) +
    (summary.activeSessionBgTaskCount ?? 0);
  const sessionWorkTotal = (summary.subagentCount ?? 0) + (summary.sessionBgTaskCount ?? 0);

  const renderMenuRow = (id: RightPaneModule, inlineExtra?: React.ReactNode) => {
    const meta = MODULE_META[id];
    const Icon = meta.icon;
    const hint = IS_MAC ? meta.hintMac : meta.hintOther;
    const alreadyOpen = tabs.includes(id);
    return (
      <button
        key={id}
        type="button"
        role="menuitem"
        onClick={() => {
          setPlusAnchor(null);
          onAddModule(id);
        }}
        className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-xs text-l1 transition-colors hover:bg-hover"
      >
        <Icon size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <span className="shrink-0 whitespace-nowrap">{meta.label}</span>
        {inlineExtra}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap font-mono text-micro text-l4">
          {alreadyOpen && <span className="size-1.5 rounded-full bg-l4/70" title="已打开" />}
          {hint && <span>{hint}</span>}
        </span>
      </button>
    );
  };

  const plusPortalTarget =
    typeof document !== "undefined"
      ? (document.querySelector(".ccode-app-shell") ?? document.body)
      : null;

  const menuPortal =
    plusAnchor && plusPortalTarget
      ? createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="添加工作面板"
            style={{
              top: plusAnchor.bottom + 6,
              left: Math.max(
                8,
                Math.min(
                  plusAnchor.right - PLUS_MENU_WIDTH,
                  window.innerWidth - PLUS_MENU_WIDTH - 8,
                ),
              ),
              maxHeight: Math.max(180, window.innerHeight - plusAnchor.bottom - 18),
              width: PLUS_MENU_WIDTH,
            }}
            className="ccode-float-surface ccode-menu-surface fixed z-40 overflow-y-auto rounded-xl border border-field p-1.5"
          >
            {renderMenuRow("overview")}
            {renderMenuRow(
              "git",
              summary.isGitRepo && (summary.gitAdd > 0 || summary.gitDel > 0) ? (
                <span className="flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-micro tabular-nums">
                  <span className="text-add">+{summary.gitAdd}</span>
                  <span className="text-del">−{summary.gitDel}</span>
                </span>
              ) : !summary.isGitRepo && summary.touchedFileCount > 0 ? (
                <span className="shrink-0 whitespace-nowrap text-micro text-l4">
                  {summary.touchedFileCount} 文件
                </span>
              ) : null,
            )}
            {renderMenuRow(
              "preview",
              summary.previewPort != null ? (
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-micro text-ok-text">
                  <span className="size-1.5 rounded-full bg-ok-text" aria-hidden="true" />
                  :{summary.previewPort}
                </span>
              ) : null,
            )}
            {renderMenuRow("files")}
            {renderMenuRow("terminal")}
            <div className="my-1.5 h-px bg-hairline" />
            {renderMenuRow(
              "aside",
              summary.asideCount > 0 ? (
                <span className="shrink-0 whitespace-nowrap text-micro text-l4">
                  {summary.asideCount} 条
                </span>
              ) : null,
            )}
            {renderMenuRow(
              "compare",
              (summary.compareCount ?? 0) > 0 ? (
                <span className="shrink-0 whitespace-nowrap text-micro tabular-nums text-l4">
                  {summary.compareCount} 轮
                </span>
              ) : null,
            )}
            {renderMenuRow("research")}
            {renderMenuRow(
              "schedules",
              (summary.activeScheduleCount ?? 0) > 0 ? (
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-micro text-ok-text">
                  <span className="size-1.5 rounded-full bg-ok-text" aria-hidden="true" />
                  {summary.activeScheduleCount} 已开启
                </span>
              ) : (summary.scheduleCount ?? 0) > 0 ? (
                <span className="shrink-0 whitespace-nowrap text-micro tabular-nums text-l4">
                  {summary.scheduleCount} 条
                </span>
              ) : null,
            )}
            {renderMenuRow(
              "tasks",
              bgActive > 0 ? (
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-micro text-ok-text">
                  <span className="size-1.5 rounded-full bg-ok-text" aria-hidden="true" />
                  {bgActive} 运行中
                </span>
              ) : sessionWorkTotal > 0 ? (
                <span className="shrink-0 whitespace-nowrap text-micro tabular-nums text-l4">
                  {sessionWorkTotal} 条
                </span>
              ) : (
                <span className="shrink-0 whitespace-nowrap text-micro text-l4">空闲</span>
              ),
            )}
          </div>,
          plusPortalTarget,
        )
      : null;

  return (
    <div
      data-tauri-drag-region={integrated && (IS_MAC || IS_WINDOWS) ? true : undefined}
      style={integrated && widthPx != null ? { width: widthPx } : undefined}
      className={
        integrated
          ? "relative flex h-full shrink-0 items-center gap-1 border-l border-hairline bg-strip/60 px-2"
          : "relative flex h-9 shrink-0 items-center gap-1 border-b border-hairline bg-strip px-2"
      }
    >
      {tabs.length === 0 ? (
        <span
          data-tauri-drag-region={integrated && (IS_MAC || IS_WINDOWS) ? true : undefined}
          className="min-w-0 flex-1 truncate pl-1 text-xs text-l4"
        >
          新建工作视图
        </span>
      ) : (
        <div
          data-tauri-drag-region={integrated && (IS_MAC || IS_WINDOWS) ? true : undefined}
          className="flex min-w-0 flex-1 items-center gap-1"
        >
          <div
            ref={tabListRef}
            role="tablist"
            aria-label={showPromotedFiles ? "已打开的文件" : "右侧工作栏标签"}
            data-tauri-drag-region={integrated && (IS_MAC || IS_WINDOWS) ? true : undefined}
            onWheel={(e) => {
              const el = tabListRef.current;
              if (!el || el.scrollWidth <= el.clientWidth) return;
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                el.scrollLeft += e.deltaY;
              }
            }}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {showPromotedFiles
              ? promotedFiles!.map((item) => {
                  const isActiveFile = Boolean(
                    activeFilePath && samePath(item.path, activeFilePath, IS_WINDOWS),
                  );
                  const isDirty = Boolean(
                    dirtyFilePath && samePath(item.path, dirtyFilePath, IS_WINDOWS),
                  );
                  return (
                    <div
                      key={item.path}
                      ref={(el) => {
                        if (el) tabNodeRefs.current.set(item.path, el);
                        else tabNodeRefs.current.delete(item.path);
                      }}
                      role="tab"
                      aria-selected={isActiveFile}
                      className={`group/rtab relative flex h-7 max-w-[11rem] shrink-0 items-center rounded-md border text-xs transition-colors ${
                        isActiveFile
                          ? "gap-0.5 border-field bg-canvas pl-2 pr-0.5 font-medium text-l1"
                          : "border-transparent px-2 text-l3 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectFile!(item)}
                        onDoubleClick={isActiveFile ? onToggleExpand : undefined}
                        title={
                          isActiveFile
                            ? `${item.path}（双击${expanded ? "退出铺满" : "右栏铺满"}）`
                            : item.path
                        }
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        <span
                          aria-hidden="true"
                          className="flex size-3.5 shrink-0 items-center justify-center"
                        >
                          <FileTypeGlyph path={item.path} size={13} />
                        </span>
                        <span className="min-w-0 truncate">{item.name}</span>
                        {isDirty && (
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-warn-text"
                            title="有未保存的修改"
                            aria-label="有未保存的修改"
                          />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseFile!(item.path);
                        }}
                        aria-label={`关闭 ${item.name}`}
                        title={`关闭 ${item.name}`}
                        className={
                          isActiveFile
                            ? "flex size-6 shrink-0 items-center justify-center rounded-sm text-l3 transition-colors hover:bg-hover hover:text-l1"
                            : "absolute right-0.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm bg-strip text-l3 opacity-0 transition-opacity hover:bg-raised hover:text-l1 group-hover/rtab:opacity-100 focus-visible:opacity-100"
                        }
                      >
                        <X size={12} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              : tabs.map((id) => {
                  const meta = MODULE_META[id];
                  const Icon = meta.icon;
                  const isActive = active === id;
                  const label = meta.label;
                  const tooltip =
                    id === "files" && summary.openFileName
                      ? `${label} · ${summary.openFileName}${isActive ? `（双击${expanded ? "退出铺满" : "右栏铺满"}）` : ""}`
                      : isActive
                        ? `${label}（双击${expanded ? "退出铺满" : "右栏铺满"}）`
                        : label;
                  return (
                    <div
                      key={id}
                      ref={(el) => {
                        if (el) tabNodeRefs.current.set(id, el);
                        else tabNodeRefs.current.delete(id);
                      }}
                      role="tab"
                      aria-selected={isActive}
                      className={`group/rtab relative flex h-7 shrink-0 items-center rounded-md border text-xs transition-colors ${
                        isActive
                          ? "gap-0.5 border-field bg-inset pl-2 pr-0.5 font-medium text-l1"
                          : "border-transparent px-2 text-l3 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectTab(id)}
                        onDoubleClick={isActive ? onToggleExpand : undefined}
                        title={tooltip}
                        className="flex items-center gap-1.5 whitespace-nowrap text-left"
                      >
                        <Icon
                          size={13}
                          strokeWidth={1.8}
                          className={`shrink-0 ${isActive ? "text-l1" : "text-l3"}`}
                          aria-hidden="true"
                        />
                        <span>{label}</span>
                        {id === "files" && summary.openFileDirty && (
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-warn-text"
                            title="有未保存的修改"
                            aria-label="有未保存的修改"
                          />
                        )}
                        {id === "aside" && summary.asideBusy && !isActive && (
                          <span
                            className="size-1.5 shrink-0 animate-pulse rounded-full bg-cta"
                            aria-label="思考中"
                          />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseTab(id);
                        }}
                        aria-label={`关闭「${label}」`}
                        title={`关闭「${label}」`}
                        className={
                          isActive
                            ? "flex size-6 shrink-0 items-center justify-center rounded-sm text-l3 transition-colors hover:bg-raised hover:text-l1"
                            : "absolute right-0.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm bg-strip text-l3 opacity-0 shadow-[-8px_0_6px_var(--color-strip)] transition-opacity hover:bg-raised hover:text-l1 group-hover/rtab:opacity-100 focus-visible:opacity-100"
                        }
                      >
                        <X size={12} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
          </div>
          <button
            ref={plusBtnRef}
            type="button"
            onClick={(e) => {
              if (plusOpen) {
                setPlusAnchor(null);
                return;
              }
              const r = e.currentTarget.getBoundingClientRect();
              setPlusAnchor({ right: r.right, bottom: r.bottom });
            }}
            aria-haspopup="menu"
            aria-expanded={plusOpen}
            aria-label="添加右侧面板"
            title="按需添加工作面板（概览 / 改动 / 本地预览 / 文件 / 终端 / 侧边对话 / 对照 / 定时任务 / 后台任务）"
            className={`flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
              plusOpen ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
            }`}
          >
            <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      )}

      {menuPortal}

      <span className="ml-auto flex shrink-0 items-center gap-0.5 pl-1">
        {showPromotedFiles && onPopOutFile && (
          <button
            type="button"
            onClick={onPopOutFile}
            title="在新窗口打开：拆成独立系统窗口对照查看（未保存修改自动带过去）"
            aria-label="在新窗口打开"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1"
          >
            <AppWindow size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={onToggleExpand}
          title={expanded ? "退出铺满（Esc）" : "右栏铺满（Esc 退出）"}
          aria-label={expanded ? "退出右栏铺满" : "右栏铺满"}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1"
        >
          {expanded ? (
            <Minimize2 size={14} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          onClick={onClosePane}
          title="收起右栏"
          aria-label="收起右栏"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1"
        >
          <PanelRightClose size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
