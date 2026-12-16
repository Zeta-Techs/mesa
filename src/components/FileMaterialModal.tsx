import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  BookOpen,
  FilePlus,
  FileSpreadsheet,
  FileText,
  FolderPlus,
  Link2,
  MessageSquarePlus,
  RefreshCw,
  Upload,
} from "lucide-react";
import { Modal } from "./Modal";
import {
  NoticeBar,
  fieldClass,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";
import { ResearchMaterialsImportModal } from "./ZoteroImportPanel";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, samePath } from "../path-utils";
import {
  ensureFormatExtension,
  failedSourcePathsForRetry,
  formatMaterialBytes,
  markdownTableToCsv,
  type FileCreateConflictPolicy,
  type FileCreateFormat,
  type MaterialConflictPolicy,
  type MaterialImportBatchResultDto,
  type MaterialImportMode,
  type MaterialImportPreviewItemDto,
  type RightPaneCreateFileSeed,
  validateCreatableTextFilename,
  validateSaveAsFilename,
} from "../file-material-ops";

function baseNameOf(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

function relativeDirLabel(dir: string, root: string): string {
  if (!dir || samePath(dir, root, IS_WINDOWS)) return "项目根目录（.）";
  if (pathWithin(dir, root, IS_WINDOWS)) {
    const trimmed = dir
      .slice(root.replace(/[\\/]+$/, "").length)
      .replace(/^[\\/]+/, "");
    return trimmed || "项目根目录（.）";
  }
  return dir;
}

export interface SaveAsTargetSeed {
  srcPath: string;
  suggestedName: string;
  defaultDir: string;
  /** 若提供，则将当前编辑器文本（含未保存草稿）写入新文件；不提供则按磁盘原文件字节另存 */
  textOverride?: string | null;
}

export function CreateOrSaveAsFileModal({
  open: isOpen,
  mode,
  root,
  defaultDir,
  createSeed,
  saveAsSeed,
  onClose,
  onCreated,
}: {
  open: boolean;
  mode: "create" | "save_as";
  root: string;
  defaultDir: string;
  createSeed?: RightPaneCreateFileSeed | null;
  saveAsSeed?: SaveAsTargetSeed | null;
  onClose: () => void;
  onCreated: (createdPath: string, isDir: boolean) => void;
}) {
  const [format, setFormat] = useState<FileCreateFormat>("md");
  const [targetDir, setTargetDir] = useState(defaultDir || root);
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [conflictPolicy, setConflictPolicy] = useState<FileCreateConflictPolicy>("reject");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setBusy(false);
    setConflictPolicy("reject");
    if (mode === "save_as" && saveAsSeed) {
      setTargetDir(saveAsSeed.defaultDir || defaultDir || root);
      setName(saveAsSeed.suggestedName);
      setContent(saveAsSeed.textOverride ?? "");
      return;
    }
    if (createSeed) {
      setFormat(createSeed.format);
      setTargetDir(createSeed.targetDir || defaultDir || root);
      setName(createSeed.suggestedName);
      setContent(createSeed.initialContent);
      return;
    }
    setFormat("md");
    setTargetDir(defaultDir || root);
    setName("notes.md");
    setContent("");
  }, [isOpen, mode, root, defaultDir, createSeed, saveAsSeed]);

  function switchFormat(next: FileCreateFormat) {
    setFormat(next);
    setError(null);
    if (next === "folder") {
      if (/\.(md|csv|txt)$/i.test(name)) setName("新建文件夹");
      return;
    }
    const stem = name.trim().replace(/\.(md|markdown|csv|txt)$/i, "") || (next === "csv" ? "table" : "notes");
    setName(`${stem}.${next}`);
    if (next === "csv" && content.includes("|")) {
      const converted = markdownTableToCsv(content);
      if (converted) setContent(converted);
    }
  }

  const effectiveName = useMemo(() => {
    if (mode === "save_as") return name.trim();
    return ensureFormatExtension(name, format);
  }, [mode, name, format]);

  const inlineValidationError = useMemo(() => {
    if (!name.trim()) return null;
    if (mode === "save_as" && saveAsSeed) {
      return validateSaveAsFilename(
        saveAsSeed.srcPath,
        effectiveName,
        saveAsSeed.textOverride != null,
      );
    }
    if (format === "folder") {
      if (name.includes(".") || /[\\/:*?"<>|]/.test(name)) {
        return "文件夹名称不能含点号（.）或路径特殊字符";
      }
      return null;
    }
    return validateCreatableTextFilename(effectiveName);
  }, [mode, saveAsSeed, format, name, effectiveName]);

  async function pickSubfolder() {
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: targetDir || root,
        title: "选择项目内的目标文件夹",
      });
      if (typeof picked !== "string") return;
      if (!pathWithin(picked, root, IS_WINDOWS)) {
        setError("只能选择当前项目目录内的文件夹");
        return;
      }
      setTargetDir(picked);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleSubmit() {
    const trimmed = effectiveName.trim();
    if (!trimmed) {
      setError(format === "folder" && mode === "create" ? "请输入文件夹名称" : "请输入文件名");
      return;
    }
    if (inlineValidationError) {
      setError(inlineValidationError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (mode === "save_as" && saveAsSeed) {
        const saved = await invoke<string>("fs_save_as_file", {
          srcPath: saveAsSeed.srcPath,
          destDir: targetDir || root,
          newName: trimmed,
          root,
          textOverride: saveAsSeed.textOverride != null ? content : null,
          conflictPolicy,
        });
        onCreated(saved, false);
        onClose();
        return;
      }
      if (format === "folder") {
        const createdDir = await invoke<string>("fs_create_dir", {
          root: targetDir || root,
          name: trimmed,
        });
        onCreated(createdDir, true);
        onClose();
        return;
      }
      const createdFile = await invoke<string>("fs_create_file_with_content", {
        root,
        destDir: targetDir || root,
        name: trimmed,
        content,
        conflictPolicy,
      });
      onCreated(createdFile, false);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!isOpen) return null;

  return (
    <Modal
      open
      size="md"
      title={
        mode === "save_as"
          ? "另存为项目文件"
          : createSeed?.sourceLabel
            ? `从${createSeed.sourceLabel}创建文件`
            : "新建文件或文件夹"
      }
      onClose={busy ? () => {} : onClose}
    >
      <div className="space-y-3 text-xs">
        {mode === "create" && (
          <div role="radiogroup" aria-label="新建类型" className="flex flex-wrap gap-1.5">
            {(
              [
                { key: "md", label: "Markdown (.md)", icon: FileText },
                { key: "csv", label: "CSV 表格 (.csv)", icon: FileSpreadsheet },
                { key: "txt", label: "纯文本 (.txt)", icon: FilePlus },
                { key: "folder", label: "文件夹", icon: FolderPlus },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = format === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => switchFormat(item.key)}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                    active
                      ? "border-cta-bd bg-seg-sel font-medium text-l1"
                      : "border-field bg-canvas text-l2 hover:bg-hover"
                  }`}
                >
                  <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
                  {item.label}
                </button>
              );
            })}
          </div>
        )}

        {mode === "save_as" && saveAsSeed && (
          <div className="rounded-md bg-inset px-2.5 py-1.5 text-micro text-l3">
            源文件：<span className="font-mono text-l2">{saveAsSeed.srcPath}</span>
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
          <div>
            <label className="mb-1 block text-micro text-l3">目标位置（仅限当前项目内）</label>
            <div className=" truncate rounded-md border border-field bg-inset/60 px-2.5 py-1.5 font-mono text-xs text-l2" title={targetDir}>
              {relativeDirLabel(targetDir, root)}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void pickSubfolder()}
            className={secondaryActionClass}
          >
            选择子文件夹…
          </button>
        </div>

        <div>
          <label htmlFor="r07-material-name-input" className="mb-1 block text-micro text-l3">
            {mode === "create" && format === "folder" ? "文件夹名称" : "文件名"}
          </label>
          <input
            id="r07-material-name-input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && (format === "folder" || (!createSeed && mode === "save_as" && saveAsSeed?.textOverride == null))) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              format === "folder"
                ? "例如 figures 或 notes"
                : format === "csv"
                  ? "例如 table-2.csv"
                  : "例如 notes.md"
            }
            className={`${fieldClass} w-full`}
            autoFocus
          />
          {mode === "create" && format !== "folder" && (
            <p className="mt-1 text-micro text-l4">
              支持直接新建 Markdown、CSV、文本、BibTeX 等纯文本格式；Word（.docx）、Excel（.xlsx）、PDF 等二进制文件须由模板另存或生成器产出，不会创建空白伪文件。
            </p>
          )}
        </div>

        {(mode === "create" ? format !== "folder" : saveAsSeed?.textOverride != null) && (
          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor="r07-material-content-input" className="text-micro text-l3">
                初始内容预览（落盘前可编辑，留空即创建空白文本文件）
              </label>
              {mode === "create" && format === "csv" && !content.trim() && (
                <button
                  type="button"
                  onClick={() => setContent("column_1,column_2,notes\n")}
                  className="text-micro text-cta hover:underline"
                >
                  填入示例表头
                </button>
              )}
            </div>
            <textarea
              id="r07-material-content-input"
              rows={6}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={
                format === "csv"
                  ? "paper,condition,metric\n..."
                  : "# 标题\n\n在此输入或确认从对话提取的内容…"
              }
              className={`${fieldClass} w-full font-mono text-xs leading-5`}
            />
          </div>
        )}

        {(mode === "save_as" || format !== "folder") && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-micro text-l3">遇到同名文件时：</span>
            {(
              [
                { key: "reject", label: "提示我改名（不覆盖）" },
                { key: "keep_both", label: "保留两份（自动编号）" },
                { key: "overwrite", label: "覆盖同名文件" },
              ] as const
            ).map((opt) => (
              <label key={opt.key} className="inline-flex cursor-pointer items-center gap-1 text-xs text-l2">
                <input
                  type="radio"
                  name="r07-create-conflict"
                  checked={conflictPolicy === opt.key}
                  onChange={() => setConflictPolicy(opt.key)}
                />
                {opt.label}
              </label>
            ))}
          </div>
        )}

        {(inlineValidationError || error) && (
          <NoticeBar tone="err" onDismiss={() => setError(null)}>
            {error ?? inlineValidationError}
          </NoticeBar>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={quietActionClass}
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy || Boolean(inlineValidationError)}
            onClick={() => void handleSubmit()}
            className={primaryActionClass}
          >
            {busy
              ? "处理中…"
              : mode === "save_as"
                ? "确认另存"
                : format === "folder"
                  ? "创建文件夹"
                  : "创建并打开"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function ImportMaterialModal({
  open: isOpen,
  root,
  defaultDir,
  seedPaths,
  hasToFetchList = false,
  onAttachOnce,
  onOpenToFetch,
  onImported,
  onClose,
}: {
  open: boolean;
  root: string;
  defaultDir: string;
  seedPaths?: readonly string[] | null;
  hasToFetchList?: boolean;
  /** 当前主对话或活动会话输入框的单次附带回调；不提供则置灰说明 */
  onAttachOnce?: ((paths: string[]) => void) | null;
  onOpenToFetch?: (() => void) | null;
  onImported: (firstTargetPath?: string | null) => void;
  onClose: () => void;
}) {
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [mode, setMode] = useState<MaterialImportMode>("copy");
  const [destDir, setDestDir] = useState(defaultDir || root);
  const [conflictPolicy, setConflictPolicy] = useState<MaterialConflictPolicy>("keep_both");
  const [previews, setPreviews] = useState<MaterialImportPreviewItemDto[]>([]);
  const [inspecting, setInspecting] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [receipt, setReceipt] = useState<MaterialImportBatchResultDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoteroOpen, setZoteroOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const init = seedPaths ? [...seedPaths] : [];
    setSelectedPaths(init);
    setMode("copy");
    setDestDir(defaultDir || root);
    setConflictPolicy("keep_both");
    setReceipt(null);
    setError(null);
    setZoteroOpen(false);
  }, [isOpen, seedPaths, defaultDir, root]);

  useEffect(() => {
    if (!isOpen) return;
    if (selectedPaths.length === 0) {
      setPreviews([]);
      return;
    }
    let cancelled = false;
    setInspecting(true);
    invoke<MaterialImportPreviewItemDto[]>("fs_inspect_import_sources", {
      paths: selectedPaths,
      destDir: destDir || root,
      root,
    })
      .then((res) => {
        if (!cancelled) setPreviews(Array.isArray(res) ? res : []);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setInspecting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedPaths, destDir, root]);

  async function pickFiles() {
    try {
      const picked = await invoke<string[]>("pick_attachment_files", {
        defaultDir: destDir || root,
      });
      if (!Array.isArray(picked) || picked.length === 0) return;
      setSelectedPaths((prev) => {
        const merged = [...prev];
        for (const p of picked) {
          if (!merged.some((x) => samePath(x, p, IS_WINDOWS))) merged.push(p);
        }
        return merged;
      });
      setReceipt(null);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  async function pickDestSubfolder() {
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: destDir || root,
        title: "选择复制进项目的目标文件夹",
      });
      if (typeof picked !== "string") return;
      if (!pathWithin(picked, root, IS_WINDOWS)) {
        setError("目标文件夹必须位于当前项目内");
        return;
      }
      setDestDir(picked);
      setReceipt(null);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  async function runImport(pathsToRun: string[]) {
    if (pathsToRun.length === 0) {
      setError("请先选择要导入的文件");
      return;
    }
    setError(null);
    if (mode === "attach_once") {
      if (!onAttachOnce) {
        setError("当前没有活动的对话输入框，请切换到主对话后再使用「只用于本次提问」");
        return;
      }
      onAttachOnce(pathsToRun);
      onClose();
      return;
    }
    setExecuting(true);
    try {
      const res = await invoke<MaterialImportBatchResultDto>("fs_execute_material_import", {
        paths: pathsToRun,
        mode,
        destDir: destDir || root,
        root,
        conflictPolicy,
      });
      setReceipt(res);
      if (res && res.succeededCount > 0) {
        const firstHit = res.items.find(
          (i) => (i.status === "copied" || i.status === "linked") && i.targetPath,
        );
        onImported(firstHit?.targetPath ?? null);
      } else {
        onImported(null);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setExecuting(false);
    }
  }

  const retryPaths = useMemo(() => failedSourcePathsForRetry(receipt), [receipt]);

  if (!isOpen) return null;

  if (zoteroOpen) {
    return (
      <ResearchMaterialsImportModal
        open
        projectPath={root}
        initialMode="zotero"
        onClose={() => setZoteroOpen(false)}
        onImported={() => {
          onImported(null);
          setZoteroOpen(false);
          onClose();
        }}
      />
    );
  }

  return (
    <Modal
      open
      size="lg"
      title="导入资料与文件"
      onClose={executing ? () => {} : onClose}
    >
      <div className="space-y-3 text-xs">
        <div role="radiogroup" aria-label="导入方式" className="grid gap-2 sm:grid-cols-3">
          {(
            [
              {
                key: "copy",
                title: "复制进项目",
                desc: "在项目文件夹保存独立副本，随项目归档与导出",
                icon: Upload,
                disabled: false,
              },
              {
                key: "link",
                title: "引用原位置",
                desc: "不复制也不改动原文件，只读登记进项目资料清单",
                icon: Link2,
                disabled: false,
              },
              {
                key: "attach_once",
                title: "只用于本次提问",
                desc: onAttachOnce
                  ? "仅挂入当前对话输入框草稿，不写项目磁盘也不登记配置"
                  : "需在活动对话中使用",
                icon: MessageSquarePlus,
                disabled: !onAttachOnce,
              },
            ] as const
          ).map((opt) => {
            const Icon = opt.icon;
            const active = mode === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={opt.disabled}
                onClick={() => {
                  setMode(opt.key);
                  setReceipt(null);
                  setError(null);
                }}
                className={`flex flex-col items-start gap-1 rounded-lg border p-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  active
                    ? "border-cta-bd bg-seg-sel text-l1"
                    : "border-field bg-canvas text-l2 hover:bg-hover"
                }`}
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-l1">
                  <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
                  {opt.title}
                </span>
                <span className="text-micro leading-4 text-l3">{opt.desc}</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-field bg-inset/45 px-3 py-2">
          <div className="min-w-0 flex-1">
            <span className="text-l2">
              已选 <strong>{selectedPaths.length}</strong> 项
            </span>
            {mode === "copy" && (
              <span className="ml-2 font-mono text-micro text-l3" title={destDir}>
                目标：{relativeDirLabel(destDir, root)}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" onClick={() => void pickFiles()} className={secondaryActionClass}>
              选择文件…
            </button>
            {mode === "copy" && (
              <button type="button" onClick={() => void pickDestSubfolder()} className={secondaryActionClass}>
                改目标目录…
              </button>
            )}
            {selectedPaths.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSelectedPaths([]);
                  setPreviews([]);
                  setReceipt(null);
                }}
                className={quietActionClass}
              >
                清空列表
              </button>
            )}
          </div>
        </div>

        {mode === "copy" && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-micro text-l3">同名文件处理：</span>
            {(
              [
                { key: "keep_both", label: "保留两份（自动编号）" },
                { key: "skip", label: "跳过同名项" },
                { key: "overwrite", label: "覆盖同名文件" },
              ] as const
            ).map((opt) => (
              <label key={opt.key} className="inline-flex cursor-pointer items-center gap-1 text-xs text-l2">
                <input
                  type="radio"
                  name="r07-import-conflict"
                  checked={conflictPolicy === opt.key}
                  onChange={() => {
                    setConflictPolicy(opt.key);
                    setReceipt(null);
                  }}
                />
                {opt.label}
              </label>
            ))}
          </div>
        )}

        {selectedPaths.length > 0 && !receipt && (
          <div className="max-h-52 overflow-y-auto rounded-lg border border-field bg-canvas">
            <div className="border-b border-hairline bg-inset/50 px-3 py-1.5 text-micro font-medium text-l3">
              {inspecting ? "正在核对来源、大小与同名冲突…" : "导入前预检清单（取消不会改动任何原文件）"}
            </div>
            <ul className="divide-y divide-hairline">
              {(previews.length > 0
                ? previews
                : selectedPaths.map((p) => ({
                    sourcePath: p,
                    name: baseNameOf(p),
                    exists: true,
                    isDir: false,
                    size: 0,
                    destPath: "",
                    conflictKind: "none" as const,
                    alreadyLinked: false,
                    suggestedResourceKind: "other",
                    error: null,
                  }))
              ).map((item) => (
                <li key={item.sourcePath} className="flex items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-l1">{item.name}</span>
                      {!item.isDir && item.exists && (
                        <span className="shrink-0 text-micro text-l4">
                          {formatMaterialBytes(item.size)}
                        </span>
                      )}
                    </div>
                    <div className="truncate font-mono text-micro text-l4" title={item.sourcePath}>
                      来源：{item.sourcePath}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.error ? (
                      <span className="rounded bg-err-bg/40 px-1.5 py-0.5 text-micro text-err-text" title={item.error}>
                        不可读
                      </span>
                    ) : mode === "copy" && item.conflictKind === "same_content" ? (
                      <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                        已有相同内容
                      </span>
                    ) : mode === "copy" && item.conflictKind === "different_content" ? (
                      <span className="rounded bg-warn-bg/40 px-1.5 py-0.5 text-micro text-warn-text">
                        同名不同内容
                      </span>
                    ) : mode === "link" && item.alreadyLinked ? (
                      <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                        已在引用中
                      </span>
                    ) : (
                      <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                        就绪
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedPaths((prev) => prev.filter((p) => p !== item.sourcePath))
                      }
                      aria-label={`移除 ${item.name}`}
                      className="rounded px-1.5 py-0.5 text-micro text-l4 hover:bg-hover hover:text-l1"
                    >
                      移除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {receipt && (
          <div
            data-material-import-receipt="1"
            className="max-h-56 overflow-y-auto rounded-lg border border-field bg-canvas"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-inset/50 px-3 py-1.5 text-micro">
              <span className="font-medium text-l2">
                批量执行回执：成功 {receipt.succeededCount} 项 · 跳过 {receipt.skippedCount} 项 · 失败{" "}
                {receipt.failedCount} 项
              </span>
              {retryPaths.length > 0 && (
                <button
                  type="button"
                  disabled={executing}
                  onClick={() => void runImport(retryPaths)}
                  className="inline-flex items-center gap-1 rounded border border-warn-border bg-canvas px-2 py-0.5 text-micro font-medium text-l1 hover:bg-hover disabled:opacity-50"
                >
                  <RefreshCw size={11} strokeWidth={1.8} aria-hidden="true" />
                  仅重试失败项（{retryPaths.length}）
                </button>
              )}
            </div>
            <ul className="divide-y divide-hairline">
              {receipt.items.map((item) => (
                <li key={item.sourcePath} className="flex items-start justify-between gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-l1">{item.name}</div>
                    <div className="text-micro text-l3">{item.message}</div>
                    {item.targetPath && (
                      <div className="truncate font-mono text-micro text-l4">{item.targetPath}</div>
                    )}
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-micro ${
                      item.status === "copied" || item.status === "linked"
                        ? "bg-ok-bg/40 text-ok-text"
                        : item.status === "failed"
                          ? "bg-err-bg/40 text-err-text"
                          : "bg-inset text-l3"
                    }`}
                  >
                    {item.status === "copied"
                      ? "已复制"
                      : item.status === "linked"
                        ? "已引用"
                        : item.status === "skipped_identical"
                          ? "相同已跳过"
                          : item.status === "skipped_conflict"
                            ? "同名已跳过"
                            : "失败"}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setZoteroOpen(true)}
              className={secondaryActionClass}
            >
              <BookOpen size={13} strokeWidth={1.8} aria-hidden="true" />
              从 Zotero / 题录导入文献
            </button>
            {hasToFetchList && onOpenToFetch && (
              <button
                type="button"
                onClick={() => {
                  onOpenToFetch();
                  onClose();
                }}
                className={secondaryActionClass}
              >
                待获取全文清单
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={executing}
              onClick={onClose}
              className={quietActionClass}
            >
              {receipt && receipt.failedCount === 0 ? "完成" : "取消"}
            </button>
            {(!receipt || receipt.failedCount > 0) && (
              <button
                type="button"
                disabled={executing || selectedPaths.length === 0}
                onClick={() => void runImport(retryPaths.length > 0 ? retryPaths : selectedPaths)}
                className={primaryActionClass}
              >
                {executing
                  ? "处理中…"
                  : retryPaths.length > 0
                    ? `仅重试失败项（${retryPaths.length}）`
                    : mode === "copy"
                      ? "确认复制进项目"
                      : mode === "link"
                        ? "确认登记只读引用"
                        : "加入本次提问草稿"}
              </button>
            )}
          </div>
        </div>

        {error && (
          <NoticeBar tone="err" onDismiss={() => setError(null)}>
            {error}
          </NoticeBar>
        )}
      </div>
    </Modal>
  );
}
