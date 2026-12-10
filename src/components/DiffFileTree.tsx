import { ChevronDown, ChevronRight, FileText, Search, X } from "lucide-react";
import type { GitFileDto } from "../types";
import type { DiffTreeNode } from "../git-diff-views";
import { statusBadgeTitle } from "../git-status-groups";
import { FileTypeGlyph } from "./FileTypeMark";
import { Checkbox } from "./PageFrame";

/** 改动文件状态色（绿=新增、蓝=修改、红=删除、灰=重命名），与行尾语义状态点一致 */
export const DIFF_STATUS_TEXT: Record<string, string> = {
  M: "text-link",
  A: "text-ok-text",
  "??": "text-ok-text",
  D: "text-err-text line-through opacity-85",
  R: "text-l2",
};

/** 文件行尾无框 5px 语义状态圆点（绿=新增 / 蓝=修改 / 红=删除 / 灰=重命名，与 Mesa 全站状态点语言统一；实心点严格走 -text/link 语义色） */
export function DiffStatusGlyph({ status }: { status: string }) {
  const title = statusBadgeTitle(status);
  const dotCls =
    status === "A" || status === "??"
      ? "bg-ok-text"
      : status === "D"
        ? "bg-err-text"
        : status === "R"
          ? "bg-l3"
          : "bg-link";
  return (
    <span
      title={title}
      aria-label={title}
      data-diff-status-dot={status}
      className="inline-flex h-3 w-3 shrink-0 items-center justify-center"
    >
      <span aria-hidden="true" className={`h-[5px] w-[5px] rounded-full ${dotCls}`} />
    </span>
  );
}

/** 改动文件树单行（紧凑目录栏与窄栏树共用，纯 28px 单行不塞重卡片） */
export function DiffTreeCompactRow({
  file,
  active,
  expanded,
  selectable,
  selected,
  onToggleSelect,
  onSelect,
}: {
  file: GitFileDto;
  active: boolean;
  expanded: boolean;
  selectable: boolean;
  selected: boolean;
  onToggleSelect: (path: string, checked: boolean) => void;
  onSelect: (file: GitFileDto) => void;
}) {
  const baseName = file.path.split(/[\\/]/).pop() ?? file.path;
  const hasAdd = file.additions !== null && file.additions > 0;
  const hasDel = file.deletions !== null && file.deletions > 0;
  return (
    <div className="my-px flex items-center gap-1">
      {selectable && (
        <Checkbox
          checked={selected}
          onChange={(checked) => onToggleSelect(file.path, checked)}
          label={<span className="sr-only">选择 {file.path}</span>}
        />
      )}
      <button
        type="button"
        onClick={() => onSelect(file)}
        title={`${expanded ? "收起" : "展开"} ${file.path} 的差异`}
        className={`flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left transition-colors ${
          active
            ? "bg-seg-sel/80 text-l1"
            : expanded
              ? "bg-inset/45 text-l1 hover:bg-hover"
              : "hover:bg-hover"
        }`}
      >
        <span aria-hidden="true" className="flex h-4 w-4 shrink-0 items-center justify-center">
          <FileTypeGlyph path={file.path} size={15} />
        </span>
        <span
          className={`min-w-0 flex-1 truncate font-sans text-[12.5px] font-medium ${DIFF_STATUS_TEXT[file.status] ?? "text-l2"}`}
        >
          {baseName}
        </span>
        {(hasAdd || hasDel) && (
          <span className="flex shrink-0 items-center gap-1 font-mono text-micro tabular-nums">
            {hasAdd && <span className="text-add">+{file.additions}</span>}
            {hasDel && <span className="text-del">-{file.deletions}</span>}
          </span>
        )}
        <DiffStatusGlyph status={file.status} />
      </button>
    </div>
  );
}

/**
 * 改动面板层级目录树（极简零重复标题：顶部唯一胶囊筛选框 + 垂直缩进引导线 + 28px 纯文件行）：
 * 不再重复叠加「所有更改 / 已更改的文件」外壳标题，也不把差异卡片硬塞进缩进树枝内。
 */
export default function DiffFileTree({
  nodes,
  collapsedDirs,
  onToggleDir,
  activeDiffPath,
  expandedPaths,
  selectable,
  selectedPaths,
  onToggleSelect,
  onSelectFile,
  emptyLabel = "无匹配文件",
  searchQuery,
  onSearchChange,
  showSearch = false,
}: {
  nodes: readonly DiffTreeNode<GitFileDto>[];
  collapsedDirs: ReadonlySet<string>;
  onToggleDir: (dirPath: string) => void;
  activeDiffPath: string | null;
  expandedPaths: ReadonlySet<string>;
  selectable: boolean;
  selectedPaths: ReadonlySet<string>;
  onToggleSelect: (path: string, checked: boolean) => void;
  onSelectFile: (file: GitFileDto) => void;
  emptyLabel?: string;
  searchQuery?: string;
  onSearchChange?: (q: string) => void;
  showSearch?: boolean;
}) {
  function renderNodes(list: readonly DiffTreeNode<GitFileDto>[]) {
    return list.map((node) => {
      if (node.kind === "file") {
        return (
          <div key={`tf:${node.path}`}>
            <DiffTreeCompactRow
              file={node.file}
              active={activeDiffPath === node.file.path}
              expanded={expandedPaths.has(node.file.path)}
              selectable={selectable}
              selected={selectedPaths.has(node.file.path)}
              onToggleSelect={onToggleSelect}
              onSelect={onSelectFile}
            />
          </div>
        );
      }
      const collapsed = collapsedDirs.has(node.path);
      return (
        <div key={`td:${node.path}`}>
          <button
            type="button"
            onClick={() => onToggleDir(node.path)}
            aria-expanded={!collapsed}
            title={node.path}
            className="flex h-7 w-full items-center gap-1.5 rounded-md px-1 text-left transition-colors hover:bg-hover"
          >
            {collapsed ? (
              <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
            ) : (
              <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
            )}
            <span className="min-w-0 flex-1 truncate font-sans text-xs text-l2 hover:text-l1">
              {node.name}
            </span>
          </button>
          {!collapsed && (
            <div
              data-tree-guide="1"
              className="ml-[9px] border-l border-hairline/80 pl-[10px]"
            >
              {renderNodes(node.children)}
            </div>
          )}
        </div>
      );
    });
  }

  return (
    <div data-diff-file-tree="1" className="flex flex-col">
      {showSearch && onSearchChange && (
        <div className="mb-1.5 px-0.5">
          <div className="relative flex items-center">
            <Search
              size={12.5}
              strokeWidth={1.8}
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 text-l3"
            />
            <input
              value={searchQuery ?? ""}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="筛选文件…"
              aria-label="筛选改动文件"
              className="h-7 w-full rounded-full border border-hairline/90 bg-inset/60 pl-7 pr-6 text-xs text-l2 outline-none transition-colors placeholder:text-l3 focus:border-field focus:bg-raised"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchChange("")}
                aria-label="清空筛选"
                className="absolute right-1.5 flex size-4 items-center justify-center rounded-full text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                <X size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {nodes.length === 0 ? (
        <p className="px-2 py-3 text-micro text-l3">{emptyLabel}</p>
      ) : (
        <div>{renderNodes(nodes)}</div>
      )}
    </div>
  );
}

/** 窄栏上下主从模式下的全宽单文件差异顶条：图标 + 路径 + 增删数 + 打开原文件 + 收起 */
export function DiffActiveFileBar({
  file,
  onOpenFile,
  onClose,
}: {
  file: GitFileDto;
  onOpenFile: (path: string) => void;
  onClose: () => void;
}) {
  const idx = Math.max(file.path.lastIndexOf("/"), file.path.lastIndexOf("\\"));
  const dir = idx >= 0 ? file.path.slice(0, idx + 1) : "";
  const base = idx >= 0 ? file.path.slice(idx + 1) : file.path;
  return (
    <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-hairline/70 bg-strip/60 px-2.5 text-xs">
      <span aria-hidden="true" className="flex h-4 w-4 shrink-0 items-center justify-center">
        <FileTypeGlyph path={file.path} size={15} />
      </span>
      <span className="min-w-0 flex-1 truncate font-sans text-[12.5px]" title={file.path}>
        {dir && <span className="text-l3">{dir}</span>}
        <span className={`font-medium ${DIFF_STATUS_TEXT[file.status] ?? "text-l1"}`}>{base}</span>
      </span>
      {file.additions !== null && file.additions > 0 && (
        <span className="shrink-0 font-mono text-micro tabular-nums text-add">+{file.additions}</span>
      )}
      {file.deletions !== null && file.deletions > 0 && (
        <span className="shrink-0 font-mono text-micro tabular-nums text-del">-{file.deletions}</span>
      )}
      {file.status !== "D" && (
        <button
          type="button"
          onClick={() => onOpenFile(file.path)}
          title="在文件面板打开查看 / 编辑"
          aria-label={`打开 ${file.path}`}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          <FileText size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        onClick={onClose}
        title="收起差异详情"
        aria-label="收起差异详情"
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
      >
        <X size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}
