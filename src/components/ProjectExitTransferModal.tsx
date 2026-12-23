import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle, Archive, ArchiveRestore, CheckCircle2, CopyPlus, Download,
  FolderInput, PackageOpen, ShieldAlert, Trash2,
} from "lucide-react";
import { Modal } from "./Modal";
import {
  canExecuteProjectMove, canExecuteProjectTrash, DEFAULT_PROJECT_COPY_EXCLUSIONS,
  DEFAULT_TRANSFER_EXPORT_OPTIONS, detectSyncFolderKind, formatTransferBytes, PROJECT_COPY_SCOPES,
  type ProjectArchiveReceiptDto, type ProjectCopyReceiptDto, type ProjectCopyScope,
  type ProjectExitInspectionDto, type ProjectExitModalMode, type ProjectMoveReceiptDto,
  type ProjectTransferExportOptionsDto, type ProjectTransferExportPreviewDto,
  type ProjectTransferExportReceiptDto, type ProjectTransferImportPreviewDto,
  type ProjectTransferImportReceiptDto,
} from "../project-exit-transfer";
import type { ProjectDto } from "../types";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, relativeUnder } from "../path-utils";
import { moveProjectMainComposerDraft, readComposerDraft, readComposerStash } from "../composer-drafts";
import { findIdleProjectMainTab, projectMainReuseKey } from "../quick-chat";
import { useAppStore } from "../store";

const EXPORT_REASONS: Record<string, string> = {
  config_and_record: "可移交的档案字段",
  deliverable: "已采纳成果",
  selected_file: "手动选中",
  raw_material: "已授权的原始资料",
  research_memory: "已授权的研究记忆",
  chat_excerpt: "已授权的对话摘录",
};

const BTN_QUIET =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-field bg-canvas px-3 text-xs text-l2 transition-colors hover:bg-hover disabled:opacity-45";
const BTN_PRIMARY =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-cta px-3.5 text-xs font-medium text-cta-text transition-[filter,opacity] hover:brightness-110 disabled:opacity-45";
const BTN_DANGER =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-err-text/30 bg-err/35 px-3.5 text-xs font-medium text-err-text transition-colors hover:bg-err/60 disabled:opacity-45";
const INPUT_CLS =
  "h-8 w-full rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta-bd";

export function ProjectExitTransferModal({
  mode,
  projectPath,
  projectName,
  onClose,
  onProjectMutated,
}: {
  mode: ProjectExitModalMode | null;
  projectPath: string;
  projectName: string;
  onClose: () => void;
  onProjectMutated?: (opts?: {
    closedProject?: boolean;
    activeProject?: ProjectDto;
    notice?: string;
  }) => void;
}) {
  const [inspection, setInspection] = useState<ProjectExitInspectionDto | null>(null);
  const [loadingInspect, setLoadingInspect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successNote, setSuccessNote] = useState<string | null>(null);

  // 归档选项
  const [pauseSchedules, setPauseSchedules] = useState(true);

  // 复制项目选项
  const [copyScope, setCopyScope] = useState<ProjectCopyScope>("with_materials");
  const [copyName, setCopyName] = useState("");
  const [copyDestDir, setCopyDestDir] = useState("");

  // 移动项目选项
  const [moveParentDir, setMoveParentDir] = useState("");
  const [moveFolderName, setMoveFolderName] = useState("");

  // 跨机导出选项
  const [exportOpts, setExportOpts] = useState<ProjectTransferExportOptionsDto>(
    DEFAULT_TRANSFER_EXPORT_OPTIONS,
  );
  const [exportPreview, setExportPreview] =
    useState<ProjectTransferExportPreviewDto | null>(null);
  const [loadingExportPreview, setLoadingExportPreview] = useState(false);

  // 跨机导入（先试读）选项
  const [importZipPath, setImportZipPath] = useState("");
  const [importPreviewState, setImportPreviewState] = useState<{ path: string; preview: ProjectTransferImportPreviewDto } | null>(null);
  const importPreviewSeqRef = useRef(0);
  const importPreview = importPreviewState && importPreviewState.path === importZipPath.trim() ? importPreviewState.preview : null;
  const [loadingImportPreview, setLoadingImportPreview] = useState(false);
  const [importTargetParent, setImportTargetParent] = useState("");
  const [importFolderName, setImportFolderName] = useState("");
  const [importProjectName, setImportProjectName] = useState("");

  // 危险区回收站确认输入
  const [trashConfirmAck, setTrashConfirmAck] = useState(false);

  useEffect(() => {
    if (!mode) return;
    setError(null);
    setSuccessNote(null);
    setBusy(false);
    setPauseSchedules(true);
    setCopyScope("with_materials");
    setCopyName(`${projectName} 副本`);
    setCopyDestDir("");
    setMoveParentDir("");
    const base = projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? projectName;
    setMoveFolderName(base);
    setExportOpts(DEFAULT_TRANSFER_EXPORT_OPTIONS);
    setExportPreview(null);
    setImportZipPath("");
    importPreviewSeqRef.current += 1;
    setImportPreviewState(null);
    setImportTargetParent("");
    setImportFolderName("");
    setImportProjectName("");
    setTrashConfirmAck(false);

    if (mode !== "import" && projectPath.trim()) {
      setLoadingInspect(true);
      invoke<ProjectExitInspectionDto>("inspect_project_exit_status", {
        path: projectPath,
      })
        .then((res) => setInspection(res))
        .catch((e) => setError(String(e)))
        .finally(() => setLoadingInspect(false));
    } else {
      setInspection(null);
    }
  }, [mode, projectPath, projectName]);

  useEffect(() => {
    if (mode !== "export" || !projectPath.trim()) return;
    let stale = false;
    setExportPreview(null);
    setLoadingExportPreview(true);
    invoke<ProjectTransferExportPreviewDto>("preview_project_transfer_export", {
      path: projectPath,
      options: exportOpts,
    })
      .then((res) => {
        if (!stale) setExportPreview(res);
      })
      .catch((e) => {
        if (!stale) setError(String(e));
      })
      .finally(() => {
        if (!stale) setLoadingExportPreview(false);
      });
    return () => {
      stale = true;
    };
  }, [mode, projectPath, exportOpts]);

  if (!mode) return null;

  async function pickFolder(setter: (dir: string) => void) {
    const picked = await openDialog({ directory: true, multiple: false });
    if (typeof picked === "string" && picked.trim()) {
      setter(picked.trim());
    }
  }

  async function pickImportZip() {
    const picked = await openDialog({
      directory: false,
      multiple: false,
      filters: [{ name: "Mesa 项目移交包", extensions: ["zip"] }],
    });
    if (typeof picked === "string" && picked.trim()) {
      await runImportDryRun(picked.trim());
    }
  }

  async function runImportDryRun(zipPath: string) {
    const clean = zipPath.trim();
    const seq = ++importPreviewSeqRef.current;
    setImportZipPath(clean);
    setImportPreviewState(null);
    setError(null);
    if (!clean) return;
    setLoadingImportPreview(true);
    try {
      const preview = await invoke<ProjectTransferImportPreviewDto>("inspect_project_transfer_import", { zipPath: clean });
      if (seq !== importPreviewSeqRef.current) return;
      setImportPreviewState({ path: clean, preview });
      const baseSlug = preview.sourceProjectName.trim().replace(/[<>:"/\\|?*]+/g, "-").slice(0, 48) || "restored-project";
      setImportFolderName(`${baseSlug}-restored`);
      setImportProjectName(preview.sourceProjectName);
    } catch (e) {
      if (seq === importPreviewSeqRef.current) setError(String(e));
    } finally {
      if (seq === importPreviewSeqRef.current) setLoadingImportPreview(false);
    }
  }

  async function handleArchiveToggle() {
    setBusy(true);
    setError(null);
    try {
      const targetArchived = !(inspection?.isArchived ?? false);
      const receipt = await invoke<ProjectArchiveReceiptDto>("set_project_archived", {
        path: projectPath,
        archived: targetArchived,
        pauseSchedules: targetArchived ? pauseSchedules : false,
      });
      const note = targetArchived
        ? receipt.pausedScheduleNames.length > 0
          ? `已归档项目，并暂停定时计划：${receipt.pausedScheduleNames.join("、")}`
          : "已归档项目（仍可在搜索与已归档分组中只读查看）"
        : (receipt.scheduleResumeNote ?? "已恢复为活跃项目");
      onProjectMutated?.({ activeProject: receipt.project, notice: note });
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyProject() {
    if (!copyDestDir.trim()) {
      setError("请先选择或填写副本存放的新文件夹路径");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const receipt = await invoke<ProjectCopyReceiptDto>("copy_project_to_dir", {
        srcPath: projectPath,
        destPath: copyDestDir.trim(),
        name: copyName.trim() || null,
        copyScope,
      });
      onProjectMutated?.({
        activeProject: receipt.project,
        notice: `已创建独立项目副本「${receipt.project.name}」（复制 ${receipt.copiedFiles} 个文件，${formatTransferBytes(receipt.copiedBytes)}）`,
      });
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleMoveProject() {
    const parent = moveParentDir.trim().replace(/[\\/]+$/, "");
    const leaf = moveFolderName.trim().replace(/^[\\/]+|[\\/]+$/g, "");
    if (!parent || !leaf) {
      setError("请选择目标上级文件夹并确认移动后的目录名称");
      return;
    }
    const sep = parent.includes("\\") ? "\\" : "/";
    const newPath = `${parent}${sep}${leaf}`;
    setBusy(true);
    setError(null);
    try {
      const receipt = await invoke<ProjectMoveReceiptDto>("move_project_dir", {
        oldPath: projectPath,
        newPath,
      });
      const note = receipt.sourceCleanupWarning
        ? `项目已校验并迁至 ${receipt.project.path}（${receipt.sourceCleanupWarning}）`
        : `项目已安全移动至 ${receipt.project.path}（校验 ${receipt.verifiedFiles} 个文件）`;
      const draftCollision = moveProjectMainComposerDraft(projectPath, receipt.project.path, IS_WINDOWS);
      const notice = draftCollision ? `${note}。新位置已有主对话草稿，冲突的草稿仍存于原位置。` : note;
      const oldKey = projectMainReuseKey(projectPath, IS_WINDOWS);
      const state = useAppStore.getState();
      const oldMain = findIdleProjectMainTab(state.terminalRunInputs, projectPath, IS_WINDOWS);
      const oldTabKey = oldMain ? `tab:${oldMain.tabId}` : null;
      if (oldMain && !readComposerDraft(oldKey) && !readComposerStash(oldKey) &&
          !readComposerDraft(oldTabKey) && !readComposerStash(oldTabKey)) {
        state.requestCloseTab(oldMain.tabId);
      }
      onProjectMutated?.({ activeProject: receipt.project, notice: receipt.scheduleMigrationError ?? notice });
      if (receipt.scheduleMigrationError) {
        setError(receipt.scheduleMigrationError);
      } else {
        onClose();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleExportBundle() {
    if (!exportPreview || loadingExportPreview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const suggested = `${projectName.trim() || "project"}.ccode-project.zip`;
      const dest = await invoke<string | null>("plugin:dialog|save", {
        options: {
          defaultPath: suggested,
          filters: [{ name: "Mesa 项目移交包", extensions: ["zip"] }],
        },
      });
      if (typeof dest !== "string" || !dest.trim()) return;
      const receipt = await invoke<ProjectTransferExportReceiptDto>(
        "export_project_transfer_bundle",
        {
          path: projectPath,
          destZipPath: dest.trim(),
          options: exportOpts,
          expectedPlanDigest: exportPreview.planDigest,
        },
      );
      setSuccessNote(
        `已导出项目移交包：${receipt.zipPath}（共 ${receipt.exportedFiles} 个文件，${formatTransferBytes(receipt.exportedBytes)}，保留 ${receipt.externalReferenceCount} 条外部引用来源清单）`,
      );
    } catch (e) {
      setError(String(e));
      setExportPreview(null);
    } finally {
      setBusy(false);
    }
  }

  async function pickExportFiles() {
    try {
      const picked = await openDialog({ defaultPath: projectPath, directory: false, multiple: true });
      if (!picked?.length) return;
      const files = Array.isArray(picked) ? picked : [picked];
      if (files.some((path) => !pathWithin(path, projectPath, IS_WINDOWS))) {
        setError("请选择项目目录内的文件");
        return;
      }
      setError(null);
      const relative = files.map((path) => relativeUnder(path, projectPath, IS_WINDOWS));
      setExportOpts((opts) => ({ ...opts, selectedFiles: [...new Set([...opts.selectedFiles, ...relative])] }));
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleApplyImport() {
    if (!importPreview || !importPreview.canImport || !importPreviewState) return;
    const parent = importTargetParent.trim().replace(/[\\/]+$/, "");
    const leaf = importFolderName.trim().replace(/^[\\/]+|[\\/]+$/g, "");
    if (!parent || !leaf) {
      setError("请选择恢复副本存放的上级目录并填写新文件夹名");
      return;
    }
    const targetDir = `${parent}${parent.includes("\\") ? "\\" : "/"}${leaf}`;
    setBusy(true);
    setError(null);
    try {
      const receipt = await invoke<ProjectTransferImportReceiptDto>("apply_project_transfer_import", {
        zipPath: importPreviewState.path,
        targetDir,
        newName: importProjectName.trim() || null,
        expectedBundleDigest: importPreview.bundleDigest ?? "",
      });
      onProjectMutated?.({
        activeProject: receipt.project,
        notice: `已在新目录恢复项目「${receipt.project.name}」（${receipt.restoredFiles} 个文件，随包定时计划保持暂停）`,
      });
      onClose();
    } catch (e) {
      setError(String(e));
      setImportPreviewState(null);
    } finally {
      setBusy(false);
    }
  }

  async function handleTrashProject() {
    setBusy(true);
    setError(null);
    try {
      const summary = await invoke<string>("delete_project_dir", { path: projectPath });
      onProjectMutated?.({ closedProject: true, notice: summary });
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const moveGate = canExecuteProjectMove(inspection);
  const trashGate = canExecuteProjectTrash(inspection);

  const titles: Record<ProjectExitModalMode, string> = {
    archive: inspection?.isArchived ? "恢复已归档项目" : "归档项目",
    copy: "复制项目为新副本",
    move: "移动项目文件夹",
    export: "跨机移交 · 导出项目包预览",
    import: "跨机移交 · 导入项目包（先试读）",
    trash: "危险操作 · 将项目移到回收站",
  };

  return (
    <Modal open size="lg" title={titles[mode]} onClose={busy ? () => {} : onClose}>
      <div className="space-y-3 text-xs">
        {loadingInspect && (
          <div className="rounded-lg border border-field bg-inset/40 px-3 py-2 text-l3">
            正在检查项目目录、活动任务、定时计划与关联引用…
          </div>
        )}

        {mode === "archive" && inspection && (
          <div className="space-y-2.5">
            <p className="leading-5 text-l2">
              {inspection.isArchived
                ? "将该课题恢复回左侧常用项目列表。为防止意外计费或外网访问，原已暂停的定时计划将保持暂停状态，不会自动重启。"
                : "从左侧常用项目列表收起至底部「已归档项目」折叠区，全站搜索与只读浏览照常可用，磁盘文件零删除。"}
            </p>
            {inspection.activeRuns.length > 0 && (
              <div className="rounded-lg border border-warn-text/30 bg-warn/30 px-3 py-2 text-warn-text">
                <div className="font-medium">仍在运行的任务（归档不会静默强杀活动运行）：</div>
                <ul className="mt-1 list-disc pl-4 text-micro">
                  {inspection.activeRuns.map((r, idx) => (
                    <li key={idx}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
            {!inspection.isArchived && inspection.enabledSchedules.length > 0 && (
              <div className="rounded-lg border border-field bg-inset/40 px-3 py-2">
                <label className="flex cursor-pointer items-start gap-2 text-l1">
                  <input
                    type="checkbox"
                    checked={pauseSchedules}
                    onChange={(e) => setPauseSchedules(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    <span className="font-medium">
                      归档时同时暂停本项目已启用的定时计划（{inspection.enabledSchedules.length} 项）
                    </span>
                    <span className="mt-0.5 block text-micro text-l3">
                      {inspection.enabledSchedules.join("、")}（恢复项目时不会自行重启付费计划）
                    </span>
                  </span>
                </label>
              </div>
            )}
            {inspection.isArchived && inspection.pausedSchedules.length > 0 && (
              <div className="rounded-lg border border-field bg-inset/40 px-3 py-2 text-micro text-l2">
                当前保持暂停的计划：{inspection.pausedSchedules.join("、")}（恢复后继续保持暂停，可按需前往定时任务手动开启）。
              </div>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={busy} onClick={onClose} className={BTN_QUIET}>
                取消
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleArchiveToggle()}
                className={BTN_PRIMARY}
              >
                {busy
                  ? "处理中…"
                  : inspection.isArchived
                    ? "确认恢复为活跃项目"
                    : "确认归档项目"}
              </button>
            </div>
          </div>
        )}

        {mode === "copy" && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="font-medium text-l1">选择复制范围（新副本将获得独立项目身份）</div>
              <div className="grid gap-1.5">
                {PROJECT_COPY_SCOPES.map((item) => (
                  <label
                    key={item.id}
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 ${
                      copyScope === item.id
                        ? "border-cta-bd bg-seg-sel/60"
                        : "border-field bg-canvas hover:bg-hover"
                    }`}
                  >
                    <input
                      type="radio"
                      name="mesa-project-copy-scope"
                      checked={copyScope === item.id}
                      onChange={() => setCopyScope(item.id)}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="font-medium text-l1">{item.title}</div>
                      <div className="text-micro text-l3">{item.description}</div>
                    </div>
                  </label>
                ))}
              </div>
            </div>

            {inspection && (
              <div className="rounded-lg border border-field bg-inset/40 px-3 py-2 text-micro text-l2">
                <div>
                  源项目本地规模：约 {inspection.estimatedFileCount} 个文件（
                  {formatTransferBytes(inspection.estimatedBytes)}）
                </div>
                <div className="mt-1 font-medium text-l1">默认排除项（不随副本带入）：</div>
                <ul className="mt-0.5 list-disc pl-4 text-l3">
                  {DEFAULT_PROJECT_COPY_EXCLUSIONS.map((ex) => (
                    <li key={ex}>{ex}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="grid gap-2 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-micro text-l3">新副本显示名称</span>
                <input
                  aria-label="新副本显示名称"
                  value={copyName}
                  onChange={(e) => setCopyName(e.target.value)}
                  className={INPUT_CLS}
                />
              </label>
              <div className="space-y-1">
                <span className="text-micro text-l3">副本目标空目录路径</span>
                <div className="flex gap-1.5">
                  <input
                    aria-label="副本目标目录路径"
                    value={copyDestDir}
                    onChange={(e) => setCopyDestDir(e.target.value)}
                    placeholder="选择或输入全新目录路径"
                    className={INPUT_CLS}
                  />
                  <button
                    type="button"
                    onClick={() => void pickFolder(setCopyDestDir)}
                    className={`${BTN_QUIET} shrink-0`}
                  >
                    浏览…
                  </button>
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={busy} onClick={onClose} className={BTN_QUIET}>
                取消
              </button>
              <button
                type="button"
                disabled={busy || !copyDestDir.trim()}
                onClick={() => void handleCopyProject()}
                className={BTN_PRIMARY}
              >
                {busy ? "复制中…" : "确认创建项目副本"}
              </button>
            </div>
          </div>
        )}

        {mode === "move" && inspection && (
          <div className="space-y-2.5">
            <div className="rounded-lg border border-field bg-inset/40 px-3 py-2 text-micro text-l2">
              <div>
                <span className="text-l3">当前规范路径：</span>
                <span className="font-mono text-l1">{inspection.canonicalPath}</span>
              </div>
              <div className="mt-1 text-l3">
                跨盘搬迁会先复制，再核对两处的文件清单、大小与 SHA-256。校验通过后切换项目登记，保留旧目录供你核对最新文件与批注；若需自行搬迁，请在完成后使用「重新定位…」。
              </div>
            </div>

            {inspection.externalLinks.length > 0 && (
              <div className="rounded-lg border border-field bg-canvas px-3 py-2 text-micro text-l2">
                外部只读引用：{inspection.externalLinks.length} 项（外部文件留在原处不动，项目登记随新路径保留）。
              </div>
            )}
            {inspection.enabledSchedules.length > 0 && (
              <div className="rounded-lg border border-field bg-canvas px-3 py-2 text-micro text-l2">
                关联启用计划：{inspection.enabledSchedules.join("、")}（搬迁校验通过后同步切换到新路径）。
              </div>
            )}
            {!moveGate.allowed && moveGate.blockerReason && (
              <div className="flex items-start gap-2 rounded-lg border border-warn-text/30 bg-warn/35 px-3 py-2 text-warn-text">
                <ShieldAlert size={14} className="mt-0.5 shrink-0" />
                <span>{moveGate.blockerReason}</span>
              </div>
            )}

            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <span className="text-micro text-l3">目标上级目录</span>
                <div className="flex gap-1.5">
                  <input
                    aria-label="目标上级目录"
                    value={moveParentDir}
                    onChange={(e) => setMoveParentDir(e.target.value)}
                    placeholder="选择移动到的父文件夹"
                    className={INPUT_CLS}
                  />
                  <button
                    type="button"
                    onClick={() => void pickFolder(setMoveParentDir)}
                    className={`${BTN_QUIET} shrink-0`}
                  >
                    浏览…
                  </button>
                </div>
              </div>
              <label className="space-y-1">
                <span className="text-micro text-l3">移动后的文件夹名</span>
                <input
                  aria-label="移动后的文件夹名"
                  value={moveFolderName}
                  onChange={(e) => setMoveFolderName(e.target.value)}
                  className={INPUT_CLS}
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={busy} onClick={onClose} className={BTN_QUIET}>
                取消
              </button>
              <button
                type="button"
                disabled={
                  busy || !moveGate.allowed || !moveParentDir.trim() || !moveFolderName.trim()
                }
                onClick={() => void handleMoveProject()}
                className={BTN_PRIMARY}
              >
                {busy ? "复制校验并切换中…" : "确认安全移动项目"}
              </button>
            </div>
          </div>
        )}

        {mode === "export" && (
          <div className="space-y-2.5">
            <fieldset disabled={busy} className="rounded-lg border border-field bg-canvas p-2.5 space-y-1.5">
              <div className="font-medium text-l1">选择移交范围</div>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={exportOpts.includeDeliverables}
                  onChange={(e) =>
                    setExportOpts((o) => ({ ...o, includeDeliverables: e.target.checked }))
                  }
                />
                <span>已采纳成果与可移交的档案字段（默认包含）</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={exportOpts.includeRawMaterials}
                  onChange={(e) =>
                    setExportOpts((o) => ({ ...o, includeRawMaterials: e.target.checked }))
                  }
                />
                <span>本地原始资料（如项目中的论文全文与数据目录）</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={exportOpts.includeResearchMemory}
                  onChange={(e) =>
                    setExportOpts((o) => ({ ...o, includeResearchMemory: e.target.checked }))
                  }
                />
                <span>已确认的项目研究记忆与规则（出站自动脱敏）</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={exportOpts.includeChatExcerpts}
                  onChange={(e) =>
                    setExportOpts((o) => ({ ...o, includeChatExcerpts: e.target.checked }))
                  }
                />
                <span>项目助手与研讨只读脱敏摘录</span>
              </label>
              <button type="button" onClick={() => void pickExportFiles()} className={BTN_QUIET}>
                另选项目文件…
              </button>
              {exportOpts.selectedFiles.map((path) => (
                <div key={path} className="flex items-center justify-between gap-2 break-all pl-2 text-micro">
                  <span>{path}</span>
                  <button type="button" className="shrink-0 text-l3 hover:text-l1"
                    aria-label={`从移交包移除 ${path}`}
                    onClick={() => setExportOpts((opts) => ({ ...opts, selectedFiles: opts.selectedFiles.filter((file) => file !== path) }))}>
                    移除
                  </button>
                </div>
              ))}
            </fieldset>

            {loadingExportPreview ? (
              <div className="text-micro text-l3">正在汇总导出清单、校验哈希与工具依赖…</div>
            ) : (
              exportPreview && (
                <div className="space-y-2 rounded-lg border border-field bg-inset/40 p-2.5 text-micro">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-l1">
                    <span>
                      预计打包：{exportPreview.totalFiles} 个文件（
                      {formatTransferBytes(exportPreview.totalBytes)}）
                    </span>
                    <span>外部只读引用清单：{exportPreview.externalReferences.length} 项</span>
                  </div>
                  <ul className="max-h-32 space-y-1 overflow-y-auto">
                    {exportPreview.includedFiles.map((file) => (
                      <li key={file.relPath} className="flex items-baseline justify-between gap-2">
                        <span className="break-all font-mono text-l2">{file.relPath}</span>
                        <span className="shrink-0 text-l3">{EXPORT_REASONS[file.category] ?? "已授权"}</span>
                      </li>
                    ))}
                  </ul>
                  {exportPreview.externalReferences.length > 0 && (
                    <ul className="max-h-24 space-y-1 overflow-y-auto text-l3">
                      {exportPreview.externalReferences.map((ref, index) => (
                        <li key={`${ref.path}-${index}`} className="break-all">{ref.path}（仅来源记录）</li>
                      ))}
                    </ul>
                  )}
                  {exportPreview.toolDependencies.length > 0 && (
                    <div className="text-l2">
                      <span className="font-medium text-l1">目标机工具依赖：</span>
                      {exportPreview.toolDependencies.join("、")}
                    </div>
                  )}
                  <div>
                    <div className="font-medium text-l1">本次明确排除项：</div>
                    <ul className="mt-0.5 list-disc pl-4 text-l3">
                      {exportPreview.excludedObjects.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                  {exportPreview.nonPortableItems.length > 0 && (
                    <div>
                      <div className="font-medium text-warn-text">
                        不可直接原生续聊项（{exportPreview.nonPortableItems.length} 项，导入时将单独标出）：
                      </div>
                      <ul className="mt-0.5 max-h-24 space-y-0.5 overflow-y-auto pl-4 text-l3">
                        {exportPreview.nonPortableItems.map((np, idx) => (
                          <li key={idx}>
                            <span className="font-medium text-l2">{np.label}</span> — {np.reason}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )
            )}

            <div className="flex justify-end gap-2 pt-1">
              {!exportPreview && !loadingExportPreview && (
                <button type="button" disabled={busy} className={`${BTN_QUIET} mr-auto`} onClick={() => {
                  setError(null);
                  setExportOpts((opts) => ({ ...opts }));
                }}>
                  重新预览
                </button>
              )}
              <button type="button" disabled={busy} onClick={onClose} className={BTN_QUIET}>
                关闭
              </button>
              <button
                type="button"
                disabled={busy || loadingExportPreview || !exportPreview}
                onClick={() => void handleExportBundle()}
                className={BTN_PRIMARY}
              >
                <Download size={13} />
                {busy ? "打包并计算 SHA-256 中…" : "导出项目移交包…"}
              </button>
            </div>
          </div>
        )}

        {mode === "import" && (
          <div className="space-y-2.5">
            <div className="space-y-1">
              <span className="text-micro text-l3">
                第 1 步：选择移交包（`.ccode-project.zip`）先执行只读试读与 SHA-256 完整性核对（零磁盘写入）
              </span>
              <div className="flex gap-1.5">
                <input
                  aria-label="移交包路径"
                  value={importZipPath}
                  onChange={(e) => {
                    importPreviewSeqRef.current += 1;
                    setImportZipPath(e.target.value);
                    setImportPreviewState(null);
                    setImportFolderName("");
                    setImportProjectName("");
                    setError(null);
                  }}
                  placeholder="选择 .ccode-project.zip 文件"
                  className={INPUT_CLS}
                />
                <button
                  type="button"
                  disabled={loadingImportPreview || busy}
                  onClick={() => void runImportDryRun(importZipPath.trim())}
                  className={`${BTN_QUIET} shrink-0`}
                >
                  试读校验
                </button>
                <button
                  type="button"
                  disabled={loadingImportPreview || busy}
                  onClick={() => void pickImportZip()}
                  className={`${BTN_QUIET} shrink-0`}
                >
                  选择文件…
                </button>
              </div>
            </div>

            {loadingImportPreview && (
              <div className="text-micro text-l3">正在逐文件校验 SHA-256 与外部依赖（未写盘）…</div>
            )}

            {importPreview && (
              <div
                data-transfer-import-preview="1"
                className="space-y-2 rounded-lg border border-field bg-inset/45 p-2.5 text-micro"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-l1">
                    来源项目：{importPreview.sourceProjectName}（{importPreview.totalFiles} 个文件，
                    {formatTransferBytes(importPreview.totalBytes)}）
                  </span>
                  {importPreview.integrityOk ? (
                    <span className="inline-flex items-center gap-1 rounded bg-ok/40 px-2 py-0.5 font-medium text-ok-text">
                      <CheckCircle2 size={12} /> SHA-256 完整性校验通过
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded bg-err/40 px-2 py-0.5 font-medium text-err-text">
                      <ShieldAlert size={12} /> 校验未通过（已阻断导入）
                    </span>
                  )}
                </div>

                {!importPreview.integrityOk && (
                  <ul className="list-disc pl-4 text-err-text">
                    {importPreview.checksumMismatches.map((m, idx) => (
                      <li key={idx}>{m}</li>
                    ))}
                  </ul>
                )}

                {importPreview.nonResumableSessions.length > 0 && (
                  <div className="rounded border border-warn-text/30 bg-warn/20 px-2.5 py-1.5">
                    <div className="font-medium text-warn-text">
                      不可直接续聊项（{importPreview.nonResumableSessions.length} 项，仅恢复只读记录）：
                    </div>
                    <ul className="mt-0.5 space-y-0.5 pl-4 list-disc text-l2">
                      {importPreview.nonResumableSessions.map((s, idx) => (
                        <li key={idx}>
                          <span className="font-medium">{s.label}</span>
                          {s.agent ? `（${s.agent}）` : ""} — {s.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {importPreview.externalReferences.length > 0 && (
                  <div>
                    <div className="font-medium text-l1">
                      外部引用来源清单（{importPreview.externalReferences.length} 项，本机缺失{" "}
                      {importPreview.missingExternalCount} 项）：
                    </div>
                    <ul className="mt-0.5 max-h-20 space-y-0.5 overflow-y-auto pl-4 list-disc text-l3">
                      {importPreview.externalReferences.map((ext, idx) => (
                        <li key={idx}>
                          <span className="text-l2">{ext.title}</span>：
                          <span className={ext.existsOnHost ? "text-ok-text" : "text-warn-text"}>
                            {ext.note}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {importPreview.pausedScheduleNames.length > 0 && (
                  <div className="text-l2">
                    <span className="font-medium text-l1">随包定时计划（保持暂停）：</span>
                    {importPreview.pausedScheduleNames.join("、")} — 导入后不会自行重启。
                  </div>
                )}

                {importPreview.missingCredentials.length > 0 && (
                  <div className="text-warn-text">
                    <span className="font-medium">本机连接提示：</span>
                    {importPreview.missingCredentials.join("；")}
                  </div>
                )}

                {importPreview.toolDependencies.length > 0 && (
                  <div className="text-l3">
                    工具依赖：{importPreview.toolDependencies.join("、")}
                  </div>
                )}

                <div className="text-l3">{importPreview.safetyNote}</div>

                {importPreview.canImport && (
                  <div className="grid gap-2 border-t border-hairline pt-2 sm:grid-cols-3">
                    <div className="space-y-1 sm:col-span-2">
                      <span className="text-l3">第 2 步：选择恢复到的新上级文件夹</span>
                      <div className="flex gap-1.5">
                        <input
                          aria-label="导入目标上级目录"
                          value={importTargetParent}
                          onChange={(e) => setImportTargetParent(e.target.value)}
                          placeholder="选择存放恢复副本的父目录"
                          className={INPUT_CLS}
                        />
                        <button
                          type="button"
                          onClick={() => void pickFolder(setImportTargetParent)}
                          className={`${BTN_QUIET} shrink-0`}
                        >
                          浏览…
                        </button>
                      </div>
                    </div>
                    <label className="space-y-1">
                      <span className="text-l3">新目录名</span>
                      <input
                        aria-label="导入新目录名"
                        value={importFolderName}
                        onChange={(e) => setImportFolderName(e.target.value)}
                        className={INPUT_CLS}
                      />
                    </label>
                    <label className="space-y-1 sm:col-span-3">
                      <span className="text-l3">在本机登记的项目名称</span>
                      <input
                        aria-label="导入项目名称"
                        value={importProjectName}
                        onChange={(e) => setImportProjectName(e.target.value)}
                        className={INPUT_CLS}
                      />
                    </label>
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={busy} onClick={onClose} className={BTN_QUIET}>
                取消
              </button>
              <button
                type="button"
                disabled={
                  busy ||
                  !importPreview?.canImport ||
                  !importTargetParent.trim() ||
                  !importFolderName.trim()
                }
                onClick={() => void handleApplyImport()}
                className={BTN_PRIMARY}
              >
                {busy ? "恢复中…" : "确认恢复到新目录"}
              </button>
            </div>
          </div>
        )}

        {mode === "trash" && inspection && (
          <div className="space-y-2.5">
            <div className="rounded-lg border border-err-text/30 bg-err/20 p-3 space-y-1.5">
              <div className="flex items-center gap-1.5 font-medium text-err-text">
                <AlertTriangle size={14} />
                <span>将整个项目文件夹移入系统回收站（如果只希望从左侧列表摘除，请使用「从 Mesa 移除」）</span>
              </div>
              <div className="text-micro text-l2">
                <div>
                  <span className="text-l3">规范化真实路径：</span>
                  <span className="font-mono text-l1">{inspection.canonicalPath}</span>
                </div>
                <div>
                  <span className="text-l3">影响范围：</span>约 {inspection.estimatedFileCount}{" "}
                  个项目内文件（{formatTransferBytes(inspection.estimatedBytes)}）；系统回收站不可用时将中止操作并原样保留全部文件，绝不转为永久删除。
                </div>
                {(inspection.syncFolderKind ?? detectSyncFolderKind(inspection.canonicalPath)) && (
                  <div className="mt-1 font-medium text-warn-text">
                    云同步提醒：该路径位于{" "}
                    {inspection.syncFolderKind ?? detectSyncFolderKind(inspection.canonicalPath)}
                    ，移入本机回收站可能同步影响云端与其他设备。
                  </div>
                )}
                {inspection.externalLinks.length > 0 && (
                  <div className="mt-1 text-ok-text">
                    外部只读引用保护：已登记的 {inspection.externalLinks.length}{" "}
                    个项目外文件（如 Zotero 文献）仅解除引用，原位置文件不受任何影响。
                  </div>
                )}
                {inspection.undeliveredWorkspaces.length > 0 && (
                  <div className="mt-1 font-medium text-warn-text">
                    未合并工作区提醒：包含 {inspection.undeliveredWorkspaces.length}{" "}
                    个尚未合入主分支的工作区（{inspection.undeliveredWorkspaces.join("、")}），工作树 Git 元数据将被一并清理。
                  </div>
                )}
              </div>
            </div>

            {!trashGate.allowed && trashGate.blockerReason ? (
              <div className="rounded-lg border border-warn-text/30 bg-warn/35 px-3 py-2 text-warn-text">
                {trashGate.blockerReason}
              </div>
            ) : (
              <label className="flex cursor-pointer items-center gap-2 text-l1">
                <input
                  type="checkbox"
                  checked={trashConfirmAck}
                  onChange={(e) => setTrashConfirmAck(e.target.checked)}
                />
                <span>我已核对上方规范路径与未交付内容，确认将该目录移入系统回收站</span>
              </label>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={busy} onClick={onClose} className={BTN_QUIET}>
                取消
              </button>
              <button
                type="button"
                disabled={busy || !trashGate.allowed || !trashConfirmAck}
                onClick={() => void handleTrashProject()}
                className={BTN_DANGER}
              >
                <Trash2 size={13} />
                {busy ? "移入回收站中…" : "确认移到回收站"}
              </button>
            </div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-err-text/30 bg-err/30 px-3 py-2 text-xs text-err-text"
          >
            {error}
          </div>
        )}
        {successNote && (
          <div
            role="status"
            className="rounded-lg border border-ok-text/30 bg-ok/30 px-3 py-2 text-xs text-ok-text"
          >
            {successNote}
          </div>
        )}
      </div>
    </Modal>
  );
}

/**
 * 嵌入在 `ProjectSettingsDrawer`「记录与管理」分区的分层动作块（挂载时零额外 IPC，点按钮才按需预检）。
 */
export function ProjectExitManageActions({
  projectPath,
  projectName,
  isArchived = false,
  actionBtnClass,
  dangerBtnClass,
  onOpenMode,
}: {
  projectPath: string;
  projectName: string;
  isArchived?: boolean;
  actionBtnClass: string;
  dangerBtnClass: string;
  onOpenMode: (mode: ProjectExitModalMode) => void;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-3 py-3">
        <div className="min-w-0 flex-1">
          <span className="text-sm font-medium text-l1">
            {isArchived ? "恢复已归档项目" : "归档项目"}
          </span>
          <p className="mt-0.5 leading-5 text-l3">
            {isArchived
              ? `将「${projectName}」放回常用列表，原已暂停的定时计划保持暂停不自动重启`
              : "从常用项目收起，保留搜索与只读查看，可选择一并暂停定时计划"}
          </p>
        </div>
        <button
          type="button"
          className={`${actionBtnClass} shrink-0`}
          onClick={() => onOpenMode("archive")}
        >
          {isArchived ? (
            <ArchiveRestore size={12.5} aria-hidden="true" />
          ) : (
            <Archive size={12.5} aria-hidden="true" />
          )}
          {isArchived ? "恢复项目…" : "归档项目…"}
        </button>
      </div>

      <div className="flex items-center justify-between gap-3 py-3">
        <div className="min-w-0 flex-1">
          <span className="text-sm font-medium text-l1">复制或安全移动项目</span>
          <p className="mt-0.5 leading-5 text-l3">
            复制生成独立新身份并排除私密记录；跨盘移动先复制并逐项校验 SHA-256 后再切换登记
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            className={`${actionBtnClass} shrink-0`}
            onClick={() => onOpenMode("copy")}
          >
            <CopyPlus size={12.5} aria-hidden="true" />
            复制项目…
          </button>
          <button
            type="button"
            className={`${actionBtnClass} shrink-0`}
            onClick={() => onOpenMode("move")}
          >
            <FolderInput size={12.5} aria-hidden="true" />
            移动项目…
          </button>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 py-3">
        <div className="min-w-0 flex-1">
          <span className="text-sm font-medium text-l1">跨机移交与换机恢复</span>
          <p className="mt-0.5 leading-5 text-l3">
            导出带校验清单与依赖说明的移交包；在新电脑先只读试读并标出不可续聊项后再恢复
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            className={`${actionBtnClass} shrink-0`}
            onClick={() => onOpenMode("export")}
          >
            <Download size={12.5} aria-hidden="true" />
            导出移交包…
          </button>
          <button
            type="button"
            className={`${actionBtnClass} shrink-0`}
            onClick={() => onOpenMode("import")}
          >
            <PackageOpen size={12.5} aria-hidden="true" />
            导入移交包…
          </button>
        </div>
      </div>

      <div
        data-project-danger-zone={projectPath}
        className="flex items-center justify-between gap-3 py-3"
      >
        <div className="min-w-0 flex-1">
          <span className="text-sm font-medium text-err-text">危险区 · 移到回收站</span>
          <p className="mt-0.5 leading-5 text-l3">
            预检真实路径、嵌套子项目、云同步目录与未交付内容；外部引用只解绑不碰原件，回收失败绝不永久删除
          </p>
        </div>
        <button
          type="button"
          className={dangerBtnClass}
          onClick={() => onOpenMode("trash")}
        >
          <Trash2 size={12.5} aria-hidden="true" />
          移到回收站…
        </button>
      </div>
    </>
  );
}
