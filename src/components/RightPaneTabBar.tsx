import { useEffect, useRef, useState } from "react";
import {
  Activity,
  FileDiff,
  FolderTree,
  Globe,
  Maximize2,
  MessagesSquare,
  Minimize2,
  PanelRightClose,
  Plus,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { IS_MAC } from "../hotkeys";
import type { RightPaneActive, RightPaneModule } from "../right-pane";
import { iconActionClass } from "./PageFrame";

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
  bgRunCount: number;
  bgPortCount: number;
}

const MODULE_META: Record<
  RightPaneModule,
  { label: string; icon: typeof FolderTree; hintMac: string; hintOther: string }
> = {
  git: { label: "改动", icon: FileDiff, hintMac: "⇧⌘G", hintOther: "Ctrl+Shift+G" },
  preview: { label: "本地预览", icon: Globe, hintMac: "⇧⌘B", hintOther: "Ctrl+Shift+B" },
  files: { label: "文件", icon: FolderTree, hintMac: "⇧⌘E", hintOther: "Ctrl+Shift+E" },
  terminal: { label: "终端", icon: TerminalIcon, hintMac: "⌃`", hintOther: "Ctrl+`" },
  aside: { label: "侧边对话", icon: MessagesSquare, hintMac: "⌘;", hintOther: "Ctrl+;" },
  tasks: { label: "后台任务", icon: Activity, hintMac: "", hintOther: "" },
};

/**
 * 右栏顶条（Scheme D · 按需动态标签 + 就地 `+` 分组菜单 + 恒定固定「铺满 / 收起」）：
 * - 非激活标签无边框，悬停平滑显 `×`；激活标签走细边微抬；
 * - 全部关完后顶栏安静显示「新建工作视图」，主体落回空态启动页；
 * - 右侧「铺满 / 收起」始终 `shrink-0` 钉死右缘，绝不因文件名长而被截断。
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
}) {
  const [plusOpen, setPlusOpen] = useState(false);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!plusOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || plusBtnRef.current?.contains(target)) return;
      setPlusOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPlusOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [plusOpen]);

  const bgTotal = summary.bgRunCount + summary.bgPortCount;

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
          setPlusOpen(false);
          onAddModule(id);
        }}
        className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-xs text-l1 transition-colors hover:bg-hover"
      >
        <Icon size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <span className="truncate">{meta.label}</span>
        {inlineExtra}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-micro text-l4">
          {alreadyOpen && <span className="size-1.5 rounded-full bg-l4/70" title="已打开" />}
          {hint && <span>{hint}</span>}
        </span>
      </button>
    );
  };

  return (
    <div className="relative flex h-9 shrink-0 items-center gap-1 border-b border-hairline bg-strip px-2">
      {tabs.length === 0 ? (
        <span className="min-w-0 flex-1 truncate pl-1 text-xs text-l4">新建工作视图</span>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <div
            role="tablist"
            aria-label="右侧工作栏标签"
            className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabs.map((id) => {
              const meta = MODULE_META[id];
              const Icon = meta.icon;
              const isActive = active === id;
              const label =
                id === "files" && summary.openFileName ? summary.openFileName : meta.label;
              return (
                <div
                  key={id}
                  role="tab"
                  aria-selected={isActive}
                  className={`group/rtab flex h-7 max-w-[10.5rem] shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
                    isActive
                      ? "border-field bg-inset font-medium text-l1"
                      : "border-transparent text-l3 hover:bg-hover hover:text-l1"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectTab(id)}
                    onDoubleClick={isActive ? onToggleExpand : undefined}
                    title={
                      isActive
                        ? `${label}（双击${expanded ? "退出铺满" : "右栏铺满"}）`
                        : label
                    }
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <Icon
                      size={13}
                      strokeWidth={1.8}
                      className={`shrink-0 ${isActive ? "text-l1" : "text-l3"}`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 truncate">{label}</span>
                    {id === "files" && summary.openFileDirty && (
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-warn-text"
                        title="有未保存的修改"
                        aria-label="有未保存的修改"
                      />
                    )}
                    {id === "aside" && summary.asideBusy && !isActive && (
                      <span
                        className="size-1.5 shrink-0 animate-pulse rounded-full bg-mesa-amber"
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
                    className="-mr-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm text-l4 opacity-0 transition-opacity hover:bg-raised hover:text-l1 group-hover/rtab:opacity-100 focus-visible:opacity-100"
                  >
                    <X size={11} strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
          <div className="relative shrink-0">
            <button
              ref={plusBtnRef}
              type="button"
              onClick={() => setPlusOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={plusOpen}
              aria-label="添加右侧面板"
              title="按需添加工作面板（改动 / 本地预览 / 文件 / 终端 / 侧边对话 / 后台任务）"
              className={`flex size-7 items-center justify-center rounded-md transition-colors ${
                plusOpen ? "bg-seg-sel text-l1" : "text-l3 hover:bg-hover hover:text-l1"
              }`}
            >
              <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
            </button>
            {plusOpen && (
              <div
                ref={menuRef}
                role="menu"
                aria-label="添加工作面板"
                className="ccode-float-surface absolute left-0 top-full z-50 mt-1.5 w-60 rounded-xl border border-field p-1.5"
              >
                {renderMenuRow(
                  "git",
                  summary.isGitRepo && (summary.gitAdd > 0 || summary.gitDel > 0) ? (
                    <span className="flex items-center gap-1 font-mono text-micro tabular-nums">
                      <span className="text-add">+{summary.gitAdd}</span>
                      <span className="text-del">−{summary.gitDel}</span>
                    </span>
                  ) : !summary.isGitRepo && summary.touchedFileCount > 0 ? (
                    <span className="text-micro text-l4">{summary.touchedFileCount} 文件</span>
                  ) : null,
                )}
                {renderMenuRow(
                  "preview",
                  summary.previewPort != null ? (
                    <span className="inline-flex items-center gap-1 font-mono text-micro text-ok-text">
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
                    <span className="text-micro text-l4">{summary.asideCount} 条</span>
                  ) : null,
                )}
                {renderMenuRow(
                  "tasks",
                  bgTotal > 0 ? (
                    <span className="inline-flex items-center gap-1 text-micro text-ok-text">
                      <span className="size-1.5 rounded-full bg-ok-text" aria-hidden="true" />
                      {bgTotal} 运行中
                    </span>
                  ) : (
                    <span className="text-micro text-l4">空闲</span>
                  ),
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <span className="ml-auto flex shrink-0 items-center gap-0.5 pl-1">
        <button
          type="button"
          onClick={onToggleExpand}
          title={expanded ? "退出铺满（Esc）" : "右栏铺满（Esc 退出）"}
          aria-label={expanded ? "退出右栏铺满" : "右栏铺满"}
          className={iconActionClass}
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
          className={iconActionClass}
        >
          <PanelRightClose size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
