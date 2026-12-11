import type { ReactNode } from "react";
import {
  AppWindow,
  ExternalLink,
  FolderTree,
  MoreHorizontal,
  PanelRight,
  PenLine,
  WandSparkles,
  X,
} from "lucide-react";
import { imageStageActions, type ImageStageMode } from "../chat-image";
import { IS_WINDOWS } from "../hotkeys";
import { normSep, pathWithin, samePath } from "../path-utils";
import { isScratchCwd } from "../quick-chat";
import { FileTypeGlyph } from "./FileTypeMark";
import type { RightPanePromotedFile } from "./RightPaneTabBar";

export interface BreadcrumbParts {
  prefix: string | null;
  name: string;
}

/** 将绝对路径整理为预览条里的「目录 / 文件名」短面包屑（随手聊目录显「随手聊」） */
export function formatPreviewBreadcrumb(
  path: string,
  root: string | null | undefined,
  isWindows = false,
): BreadcrumbParts {
  const normP = normSep(path).replace(/\/+$/, "");
  const name = normP.split("/").pop() || path;
  if (!root) return { prefix: null, name };
  const normR = normSep(root).replace(/\/+$/, "");
  const rootName = isScratchCwd(root) ? "随手聊" : normR.split("/").pop() || normR;
  if (pathWithin(path, root, isWindows)) {
    const rel = normP.slice(normR.length).replace(/^\/+/, "");
    const parts = rel.split("/").filter(Boolean);
    if (parts.length <= 1) {
      return { prefix: rootName, name };
    }
    const dirParts = parts.slice(0, -1);
    const dirLabel =
      dirParts.length <= 2 ? dirParts.join(" / ") : `… / ${dirParts[dirParts.length - 1]}`;
    return { prefix: `${rootName} / ${dirLabel}`, name: parts[parts.length - 1] };
  }
  const segs = normP.split("/").filter(Boolean);
  const parent = segs.length >= 2 ? segs[segs.length - 2] : null;
  return { prefix: parent, name };
}

/** 面包屑路径胶囊：左侧展示「目录 / 文件名」，窄宽自动截断、悬停显示完整路径 */
export function PreviewBreadcrumbPill({
  path,
  root,
  dirty = false,
  onClick,
  title,
}: {
  path: string;
  root: string | null | undefined;
  dirty?: boolean;
  onClick?: () => void;
  title?: string;
}) {
  const { prefix, name } = formatPreviewBreadcrumb(path, root, IS_WINDOWS);
  const content = (
    <>
      {prefix && (
        <>
          <span className="max-w-[42%] shrink-0 truncate text-l4">{prefix}</span>
          <span className="shrink-0 text-l4/70" aria-hidden="true">
            /
          </span>
        </>
      )}
      <span className="min-w-0 truncate font-medium text-l1">{name}</span>
      {dirty && (
        <span
          className="size-1.5 shrink-0 rounded-full bg-warn-text"
          title="有未保存的修改"
          aria-label="有未保存的修改"
        />
      )}
    </>
  );
  const cls =
    "inline-flex h-6 max-w-full min-w-0 items-center gap-1 rounded-md bg-inset/80 px-1.5 text-xs transition-colors";
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title ?? path}
        className={`${cls} hover:bg-hover`}
      >
        {content}
      </button>
    );
  }
  return (
    <span title={title ?? path} className={cls}>
      {content}
    </span>
  );
}

/** 右栏打开多个模块且文件模块打开多份文件时的紧凑文件切换条（单文件模块已升进顶栏时不渲染） */
export function RightPaneSecondaryFileTabs({
  files,
  activePath,
  dirty,
  onSelect,
  onClose,
  onPopOut,
}: {
  files: readonly RightPanePromotedFile[];
  activePath: string;
  dirty: boolean;
  onSelect: (item: RightPanePromotedFile) => void;
  onClose: (path: string) => void;
  onPopOut: () => void;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 border-b border-hairline bg-strip px-2">
      <div
        role="tablist"
        aria-label="已打开的文件"
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {files.map((item) => {
          const isActiveFile = samePath(item.path, activePath, IS_WINDOWS);
          return (
            <div
              key={item.path}
              role="tab"
              aria-selected={isActiveFile}
              className={`group/ftab flex h-6 max-w-[11rem] shrink-0 items-center gap-1 rounded-md pl-2 pr-1 text-xs transition-colors ${
                isActiveFile
                  ? "border border-field bg-canvas text-l1"
                  : "text-l3 hover:bg-hover hover:text-l1"
              }`}
            >
              <button
                type="button"
                onClick={() => onSelect(item)}
                title={item.path}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center">
                  <FileTypeGlyph path={item.path} size={12} />
                </span>
                <span className={`min-w-0 truncate ${isActiveFile ? "font-medium" : ""}`}>
                  {item.name}
                </span>
                {isActiveFile && dirty && (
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
                  onClose(item.path);
                }}
                title={`关闭 ${item.name}`}
                aria-label={`关闭 ${item.name}`}
                className={`flex size-4 shrink-0 items-center justify-center rounded-sm text-l4 transition-opacity hover:bg-hover hover:text-l1 ${
                  isActiveFile
                    ? "opacity-75 hover:opacity-100"
                    : "opacity-0 group-hover/ftab:opacity-100 focus-visible:opacity-100"
                }`}
              >
                <X size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onPopOut}
        title="在新窗口打开：拆成独立系统窗口对照查看（未保存修改自动带过去）"
        aria-label="在新窗口打开"
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
      >
        <AppWindow size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}

/** 预览区右侧通用尾部按钮组（打开、更多菜单、右侧文件树开关）：供图片/二进制条与文本编辑器工具条共用 */
export function PreviewTrailingControls({
  onOpenExternal,
  moreOpen,
  onToggleMore,
  treeVisible,
  onToggleTree,
  showExternalLabel = false,
}: {
  onOpenExternal: () => void;
  moreOpen: boolean;
  onToggleMore: (anchor: { x: number; y: number }) => void;
  treeVisible: boolean;
  onToggleTree: () => void;
  showExternalLabel?: boolean;
}) {
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        onClick={onOpenExternal}
        title="用系统默认应用打开"
        aria-label="用系统默认应用打开"
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
      >
        <ExternalLink size={13} strokeWidth={1.8} aria-hidden="true" />
        {showExternalLabel && (
          <span className="hidden @[440px]/preview-bar:inline">打开</span>
        )}
      </button>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={moreOpen}
        aria-label="更多文件操作"
        title="更多操作（文件版本、新窗口打开、访达定位、复制路径…）"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onToggleMore({ x: r.right, y: r.bottom + 4 });
        }}
        className={`flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover ${
          moreOpen ? "bg-hover text-l1" : "text-l3 hover:text-l1"
        }`}
      >
        <MoreHorizontal size={14} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onToggleTree}
        aria-pressed={treeVisible}
        title={treeVisible ? "收起右侧文件树" : "展开右侧文件树"}
        aria-label={treeVisible ? "收起文件树" : "展开文件树"}
        className={`flex size-6 shrink-0 items-center justify-center rounded-md transition-colors ${
          treeVisible
            ? "bg-cta/15 text-cta hover:bg-cta/20"
            : "text-l3 hover:bg-hover hover:text-l1"
        }`}
      >
        {treeVisible ? (
          <PanelRight size={14} strokeWidth={1.9} aria-hidden="true" />
        ) : (
          <FolderTree size={13} strokeWidth={1.8} aria-hidden="true" />
        )}
      </button>
    </span>
  );
}

/**
 * 统一第 2 层文件上下文条（h-9，与最右侧文件树单行搜索栏齐平）：
 * - 左侧：目录 / 文件名面包屑胶囊；
 * - 右侧：图片/文档快捷操作 + 外部打开 + 更多 + 文件树开关；
 * - 启用 @container/preview-bar 响应式降级：窄宽度时次要文字标签平滑折叠为图标，绝不裁切溢出。
 */
export default function RightPaneFileBar({
  path,
  root,
  dirty = false,
  isImage = false,
  inlineAnnotating = false,
  onEditImageInChat,
  extraActions,
  onOpenExternal,
  moreOpen,
  onToggleMore,
  treeVisible,
  onToggleTree,
  onBreadcrumbClick,
}: {
  path: string;
  root: string | null | undefined;
  dirty?: boolean;
  isImage?: boolean;
  inlineAnnotating?: boolean;
  onEditImageInChat?: (mode?: ImageStageMode) => void;
  extraActions?: ReactNode;
  onOpenExternal: () => void;
  moreOpen: boolean;
  onToggleMore: (anchor: { x: number; y: number }) => void;
  treeVisible: boolean;
  onToggleTree: () => void;
  onBreadcrumbClick?: () => void;
}) {
  return (
    <div className="@container/preview-bar flex h-9 shrink-0 items-center gap-2 border-b border-hairline bg-canvas px-2.5 text-xs">
      <div className="flex min-w-0 flex-1 items-center">
        <PreviewBreadcrumbPill
          path={path}
          root={root}
          dirty={dirty}
          onClick={onBreadcrumbClick}
        />
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {isImage && onEditImageInChat && (
          <>
            {imageStageActions(path).map((action) => {
              const fullLabel =
                inlineAnnotating && action.mode === "annotate" ? "画笔 / 裁剪" : action.label;
              const shortLabel =
                action.mode === "annotate" ? "标注" : action.label === "出图改图" ? "改图" : "标注";
              const title =
                inlineAnnotating && action.mode === "annotate"
                  ? "打开完整标注台（画笔、箭头、打码、裁剪）；直接拖动图片即可框选批注"
                  : action.title;
              return (
                <button
                  key={action.mode}
                  type="button"
                  onClick={() => onEditImageInChat(action.mode)}
                  title={title}
                  aria-label={fullLabel}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-field bg-strip/70 px-1.5 text-xs text-l1 transition-colors hover:bg-hover"
                >
                  {action.mode === "annotate" ? (
                    <PenLine size={12} strokeWidth={1.8} aria-hidden="true" />
                  ) : action.label === "出图改图" ? (
                    <WandSparkles size={12} strokeWidth={1.8} aria-hidden="true" />
                  ) : (
                    <PenLine size={12} strokeWidth={1.8} aria-hidden="true" />
                  )}
                  <span className="hidden @[380px]/preview-bar:inline">{fullLabel}</span>
                  <span className="hidden @[300px]/preview-bar:inline @[380px]/preview-bar:hidden">
                    {shortLabel}
                  </span>
                </button>
              );
            })}
          </>
        )}
        {extraActions}
        <PreviewTrailingControls
          onOpenExternal={onOpenExternal}
          moreOpen={moreOpen}
          onToggleMore={onToggleMore}
          treeVisible={treeVisible}
          onToggleTree={onToggleTree}
          showExternalLabel
        />
      </div>
    </div>
  );
}
