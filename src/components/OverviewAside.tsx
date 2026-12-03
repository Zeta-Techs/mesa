import type { ReactNode } from "react";
import { FolderTree, LayoutList, PanelRightClose, X } from "lucide-react";
import ProjectFilePreview from "./ProjectFilePreview";
import { iconActionClass } from "./PageFrame";

export type OverviewRightTab = "overview" | "file";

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
 * 顶条 `概况 [要你角标]` + 按需打开的 `文件 [×]` + 固定右缘收起钮；概况正文由宿主给（children）。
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
  return (
    <aside
      aria-label={ariaLabel}
      className="flex h-full w-[268px] shrink-0 flex-col border-l border-hairline bg-canvas xl:w-[310px]"
    >
      {/* 方案 D 同款顶条：精炼模块名 + 激活细边微抬 + 固定右缘收起钮 */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline px-2">
        <div role="tablist" aria-label="右栏视图" className="flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "overview"}
            onClick={() => onSelectTab("overview")}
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

        <button
          type="button"
          onClick={onCollapse}
          aria-label="收起右栏"
          title="收起右栏"
          className={`${iconActionClass} shrink-0`}
        >
          <PanelRightClose size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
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
