import { useCallback, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  AppWindow,
  BookOpen,
  ChevronRight,
  Copy,
  CopyPlus,
  Eye,
  EyeOff,
  FilePlus,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSymlink,
  Link2Off,
  LocateFixed,
  MessageSquarePlus,
  Pencil,
  Save,
  SquareTerminal,
  Trash2,
  Upload,
} from "lucide-react";
import ContextMenu, { type ContextMenuItem } from "./ContextMenu";
import { confirmDialog } from "./ConfirmDialog";
import { openFileInWindow } from "../file-window-open";
import { duplicatePath, pickAndMove, type NameDraft } from "../file-ops";
import { FileTypeGlyph } from "./FileTypeMark";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { revealFolderLabel, samePath } from "../path-utils";
import {
  externalGroupLabel,
  extractExternalLinkedFiles,
  supportsImmersiveReader,
} from "../project-files";
import {
  summarizeMaterialSources,
  type ExternalLinkStatusDto,
} from "../file-material-ops";

function baseNameOf(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/**
 * 主对话右栏 `FileTree` 与项目文件视图共用的外部只读引用分组：
 * - 统一标出 `引用` 与 `外链断开` 状态；
 * - 右键支持重新定位、另存为项目副本、加入本次对话与安全解除引用（不提供删除或重命名原文件）。
 */
export function ExternalLinksTreeSection({
  projectRoot,
  links,
  activePath,
  onOpenFile,
  onOpenInWindow,
  onOpenReader,
  onAttachToChat,
  onSaveCopyIntoProject,
  onReload,
  onError,
}: {
  projectRoot: string;
  links: readonly ExternalLinkStatusDto[];
  activePath?: string | null;
  onOpenFile: (link: ExternalLinkStatusDto) => void;
  onOpenInWindow?: ((link: ExternalLinkStatusDto) => void) | null;
  onOpenReader?: ((link: ExternalLinkStatusDto) => void) | null;
  onAttachToChat?: ((path: string) => void) | null;
  onSaveCopyIntoProject?: ((link: ExternalLinkStatusDto) => void) | null;
  onReload: () => void;
  onError: (msg: string) => void;
}) {
  const [openGroup, setOpenGroup] = useState(false);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    link: ExternalLinkStatusDto;
  } | null>(null);

  const summary = useMemo(
    () => summarizeMaterialSources(0, links),
    [links],
  );
  const label = useMemo(
    () =>
      externalGroupLabel(
        links.map((l) => ({
          path: l.path,
          name: l.name,
          title: l.title,
          isZotero: l.isZotero,
          rel: l.isZotero ? "Zotero · 只读" : "外链 · 只读",
        })),
      ),
    [links],
  );

  const handleRelocate = useCallback(
    async (link: ExternalLinkStatusDto) => {
      try {
        const picked = await invoke<string[]>("pick_attachment_files", {
          defaultDir: projectRoot,
        });
        if (!Array.isArray(picked) || picked.length === 0) return;
        await invoke("project_relocate_resource", {
          projectRoot,
          oldPath: link.path,
          newPath: picked[0],
        });
        onReload();
      } catch (e) {
        onError(`重新定位外链失败：${String(e)}`);
      }
    },
    [projectRoot, onReload, onError],
  );

  const handleUnlink = useCallback(
    async (link: ExternalLinkStatusDto) => {
      try {
        await invoke("project_unlink_resource", {
          projectRoot,
          resourcePath: link.path,
        });
        onReload();
      } catch (e) {
        onError(`解除引用失败：${String(e)}`);
      }
    },
    [projectRoot, onReload, onError],
  );

  if (summary.linkedCount === 0) return null;

  return (
    <div className="mt-1 border-t border-hairline/60 pt-1" data-external-links-section="1">
      <button
        type="button"
        aria-expanded={openGroup}
        onClick={() => setOpenGroup((v) => !v)}
        title="只读引用：文件本体仍留在原目录（如 Zotero 库），不复制到项目文件夹，解除引用也不会改动原文件"
        className="mx-1.5 flex h-7 w-[calc(100%-0.75rem)] items-center gap-1.5 rounded-md px-2 text-left text-xs text-l2 transition-colors hover:bg-hover"
      >
        <ChevronRight
          size={12}
          className={`shrink-0 text-l3 transition-transform ${openGroup ? "rotate-90" : ""}`}
          aria-hidden="true"
        />
        <FolderSymlink size={13} className="shrink-0 text-folder" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
        {summary.brokenLinkedCount > 0 && (
          <span className="shrink-0 rounded bg-warn-bg/40 px-1.5 py-px text-micro text-warn-text">
            {summary.brokenLinkedCount} 断开
          </span>
        )}
        <span className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4">
          引用 {summary.linkedCount}
        </span>
      </button>

      {openGroup && (
        <div className="mt-0.5 space-y-0.5">
          {links.map((link) => {
            const isSelected = Boolean(activePath && samePath(activePath, link.path, IS_WINDOWS));
            return (
              <div
                key={link.path}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setMenu({ x: e.clientX, y: e.clientY, link });
                }}
                className={`group mx-1.5 flex min-h-7 items-center gap-1.5 rounded-md pl-6 pr-2 text-xs transition-colors ${
                  isSelected ? "bg-seg-sel font-medium text-l1" : "hover:bg-hover"
                }`}
              >
                <button
                  type="button"
                  data-file-path={link.path}
                  onClick={() => {
                    if (link.exists) onOpenFile(link);
                    else void handleRelocate(link);
                  }}
                  title={
                    link.exists
                      ? `${link.title}\n${link.path}\n（只读外部引用，右键可另存副本或解除引用）`
                      : `${link.title}\n${link.path}\n${link.brokenReason ?? "外链已断开"}（点击重新定位原文件）`
                  }
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
                >
                  <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
                    {link.exists ? (
                      <FileTypeGlyph path={link.path} size={14} />
                    ) : (
                      <AlertTriangle size={13} className="text-warn-text" />
                    )}
                  </span>
                  <span className={`min-w-0 flex-1 truncate ${link.exists ? "text-l2" : "text-warn-text"}`}>
                    {link.name}
                  </span>
                  {link.exists ? (
                    <span className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4">
                      引用
                    </span>
                  ) : (
                    <span className="shrink-0 rounded bg-warn-bg/40 px-1.5 py-px text-micro text-warn-text">
                      外链断开
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            ...(menu.link.exists
              ? [
                  ...(onOpenInWindow
                    ? [
                        {
                          label: "在新窗口打开",
                          icon: Folder,
                          onSelect: () => onOpenInWindow(menu.link),
                        },
                      ]
                    : []),
                  ...(onAttachToChat
                    ? [
                        {
                          label: "加入本次对话",
                          icon: MessageSquarePlus,
                          onSelect: () => onAttachToChat(menu.link.path),
                        },
                      ]
                    : []),
                  ...(onSaveCopyIntoProject
                    ? [
                        {
                          label: "复制进项目…",
                          icon: Upload,
                          onSelect: () => onSaveCopyIntoProject(menu.link),
                        },
                      ]
                    : []),
                  ...(supportsImmersiveReader(menu.link.name) && onOpenReader
                    ? [
                        {
                          label: "沉浸阅读",
                          icon: BookOpen,
                          onSelect: () => onOpenReader(menu.link),
                        },
                      ]
                    : []),
                  { separator: true as const },
                  {
                    label: revealFolderLabel(IS_MAC, IS_WINDOWS),
                    icon: FolderOpen,
                    onSelect: () => {
                      void invoke("reveal_in_folder", { path: menu.link.path }).catch((e) =>
                        onError(String(e)),
                      );
                    },
                  },
                ]
              : [
                  {
                    label: "重新定位原文件…",
                    icon: LocateFixed,
                    onSelect: () => void handleRelocate(menu.link),
                  },
                ]),
            {
              label: "复制路径",
              icon: Copy,
              onSelect: () => {
                void navigator.clipboard
                  .writeText(menu.link.path)
                  .catch(() => onError("复制路径失败"));
              },
            },
            { separator: true as const },
            {
              label: "解除引用（保留原文件）",
              icon: Link2Off,
              onSelect: () => void handleUnlink(menu.link),
            },
          ]}
        />
      )}
    </div>
  );
}

/** 加载项目外部只读引用列表；当测试桩未注册 `fs_inspect_external_links`（返回 null）时平滑回退 `read_project_config` */
export async function loadProjectExternalLinks(
  projectRoot: string,
): Promise<ExternalLinkStatusDto[]> {
  if (!projectRoot.trim()) return [];
  try {
    const inspected = await invoke<ExternalLinkStatusDto[] | null>("fs_inspect_external_links", {
      projectRoot,
    });
    if (Array.isArray(inspected)) return inspected;
  } catch {
    // 回退到只读配置解析
  }
  try {
    const cfgRes = await invoke<{
      config?: {
        resources?: {
          name?: string | null;
          path: string;
          type?: string | null;
          note?: string | null;
        }[];
      };
    } | null>("read_project_config", { path: projectRoot });
    return extractExternalLinkedFiles(
      cfgRes?.config?.resources ?? [],
      projectRoot,
      IS_WINDOWS,
    ).map((item) => ({
      path: item.path,
      name: item.name,
      title: item.title,
      kind: "other",
      isZotero: item.isZotero,
      exists: true,
      size: 0,
      modified: null,
      brokenReason: null,
    }));
  } catch {
    return [];
  }
}

export function buildFileTreeContextMenuItems(opts: {
  menu: { path: string; isDir: boolean; isRoot?: boolean };
  root: string;
  visibleFiles: readonly { path: string; name: string }[];
  menuNotePaired: boolean;
  onOpenTerminal: (path: string) => void;
  onStartNameDraft: (d: NameDraft, isDir?: boolean) => void;
  onOpenCreateModal: (dir: string) => void;
  onOpenImportModal: (dir: string) => void;
  onOpenSaveAsModal: (path: string) => void;
  onAttachToChat?: ((paths: string[]) => void) | null;
  onOpenReader?: (path: string, name: string, root: string) => void;
  onPathMutated?: (ev: {
    kind: "rename" | "move" | "delete";
    oldPath: string;
    newPath?: string;
    isDir: boolean;
  }) => void;
  onRequestMove?: (path: string, isDir: boolean) => void;
  onReloadAll: () => void;
  onError: (msg: string) => void;
}): ContextMenuItem[] {
  const {
    menu,
    root,
    visibleFiles,
    menuNotePaired,
    onOpenTerminal,
    onStartNameDraft,
    onOpenCreateModal,
    onOpenImportModal,
    onOpenSaveAsModal,
    onAttachToChat,
    onOpenReader,
    onPathMutated,
    onRequestMove,
    onReloadAll,
    onError,
  } = opts;
  return [
    ...(menu.isDir
      ? [
          {
            label: "新建文件或模板…",
            icon: FilePlus,
            onSelect: () => onOpenCreateModal(menu.path),
          },
          {
            label: "快速新建文件夹",
            icon: FolderPlus,
            onSelect: () => onStartNameDraft({ kind: "folder", dir: menu.path, value: "" }),
          },
          {
            label: "导入资料到此目录…",
            icon: Upload,
            onSelect: () => onOpenImportModal(menu.path),
          },
          {
            label: "在此打开新终端",
            icon: SquareTerminal,
            onSelect: () => onOpenTerminal(menu.path),
          },
          { separator: true as const },
        ]
      : [
          {
            label: "在新窗口打开",
            icon: AppWindow,
            onSelect: () => {
              const list = visibleFiles.map((entry) => ({
                path: entry.path,
                name: entry.name,
                root,
              }));
              void openFileInWindow({
                projectRoot: root,
                root,
                path: menu.path,
                name: baseNameOf(menu.path),
                list: list.length > 1 ? list : undefined,
              }).catch((e) => onError(String(e)));
            },
          },
          ...(onAttachToChat
            ? [
                {
                  label: "加入本次对话",
                  icon: MessageSquarePlus,
                  onSelect: () => onAttachToChat([menu.path]),
                },
              ]
            : []),
          {
            label: "另存为…",
            icon: Save,
            onSelect: () => onOpenSaveAsModal(menu.path),
          },
          { separator: true as const },
        ]),
    ...(!menu.isRoot
      ? [
          {
            label: "重命名",
            icon: Pencil,
            onSelect: () =>
              onStartNameDraft(
                { kind: "rename", path: menu.path, value: baseNameOf(menu.path) },
                menu.isDir,
              ),
          },
          {
            label: "复制一份",
            icon: CopyPlus,
            onSelect: () => {
              void duplicatePath(menu.path, root).then(onReloadAll, (e) => onError(String(e)));
            },
          },
          {
            label: "移动到…",
            icon: FolderInput,
            onSelect: () => {
              if (onRequestMove) {
                onRequestMove(menu.path, menu.isDir);
                return;
              }
              void pickAndMove(menu.path, root, IS_WINDOWS).then(
                (to) => {
                  if (!to) return;
                  onPathMutated?.({
                    kind: "move",
                    oldPath: menu.path,
                    newPath: to,
                    isDir: menu.isDir,
                  });
                  onReloadAll();
                },
                (e) => onError(String(e)),
              );
            },
          },
        ]
      : []),
    ...(!menu.isDir && (/\.pdf$/i.test(menu.path) || menuNotePaired) && onOpenReader
      ? [
          {
            label: "沉浸阅读",
            icon: BookOpen,
            onSelect: () => onOpenReader(menu.path, baseNameOf(menu.path), root),
          },
        ]
      : []),
    ...(!menu.isRoot ? [{ separator: true as const }] : []),
    {
      label: revealFolderLabel(IS_MAC, IS_WINDOWS),
      icon: FolderOpen,
      onSelect: () => {
        void invoke("reveal_in_folder", { path: menu.path }).catch((e) => onError(String(e)));
      },
    },
    {
      label: "复制路径",
      icon: Copy,
      onSelect: () => {
        void navigator.clipboard.writeText(menu.path).catch(() => onError("复制路径失败"));
      },
    },
    ...(!menu.isRoot
      ? [
          {
            icon: Trash2,
            danger: true,
            label: menu.isDir ? "删除目录" : "删除文件",
            onSelect: async () => {
              if (
                !(await confirmDialog(
                  `删除「${menu.path}」${menu.isDir ? "（含全部内容）" : ""}？将移入系统回收站。`,
                  { danger: true },
                ))
              )
                return;
              try {
                await invoke("fs_delete_path", { path: menu.path, root });
                onPathMutated?.({
                  kind: "delete",
                  oldPath: menu.path,
                  isDir: menu.isDir,
                });
                onReloadAll();
              } catch (e) {
                onError(String(e));
              }
            },
          },
        ]
      : []),
  ];
}

export function buildCompactFileTreeMenuItems(opts: {
  root: string;
  showHidden: boolean;
  onShowHidden?: (next: boolean) => void;
  onOpenCreateModal: () => void;
  onOpenImportModal: () => void;
  onStartFolderDraft: () => void;
}): ContextMenuItem[] {
  const { root: _root, showHidden, onShowHidden, onOpenCreateModal, onOpenImportModal, onStartFolderDraft } = opts;
  return [
    {
      label: "新建文件或文件夹…",
      icon: FilePlus,
      onSelect: onOpenCreateModal,
    },
    {
      label: "导入资料…",
      icon: Upload,
      onSelect: onOpenImportModal,
    },
    {
      label: "快速新建文件夹",
      icon: FolderPlus,
      onSelect: onStartFolderDraft,
    },
    ...(onShowHidden
      ? [
          { separator: true as const },
          {
            label: showHidden ? "隐藏系统与缓存目录" : "显示隐藏文件",
            icon: showHidden ? EyeOff : Eye,
            onSelect: () => onShowHidden(!showHidden),
          },
        ]
      : []),
  ];
}
