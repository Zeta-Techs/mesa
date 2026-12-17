import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey, pathWithin, samePath } from "./path-utils";
import { researchToolsFromSettings, withResearchTools } from "./research-tools";
import { useSkillProvides, type SkillProvides } from "./skill-slots";
import { isTaskMdStub } from "./step-decisions";
import { useAppStore } from "./store";
import { upsertLitSourceSection, upsertPendingSettingsSection } from "./task-md-sections";
import type {
  DiscoveredResourceDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectResourceDto,
  ZoteroLibraryDto,
} from "./types";

/** 首次写回遇 CONFIG_VERSION_CONFLICT 时的最大重读合并重试次数 */
export const MAX_CONFIG_SYNC_RETRIES = 3;

export const CONFIG_SYNC_CONFLICT_MESSAGE = "导入已完成，步骤工具同步未完成，可重试";

export type LitSourceValue = "search" | "zotero" | "endnote" | "folder";

export interface ZoteroImportDto {
  bibRel: string;
  itemCount: number;
  pdfCount: number;
  missingPdf: number;
  config: ProjectConfigDto;
  manifestRel?: string;
  alreadyImported?: boolean;
  missingTitles?: string[];
}

export interface TaskDraftSyncFailure {
  stepName: string;
  error: string;
}

export interface ZoteroCompletedSummary {
  kind: "zotero" | "local-dir" | "local-files";
  bibRel?: string;
  itemCount: number;
  pdfCount: number;
  missingPdf: number;
  alreadyImported: boolean;
  missingTitles: string[];
  detailLine: string;
}

function baseNameOf(p: string): string {
  const clean = p.replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function joinDirAndRel(dir: string, rel: string): string {
  const cleanDir = dir.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "").replace(/\\/g, "/");
  const sep = cleanDir.includes("\\") && !cleanDir.includes("/") ? "\\" : "/";
  return `${cleanDir}${sep}${sep === "\\" ? cleanRel.replace(/\//g, "\\") : cleanRel}`;
}

function toProjectRelativeIfWithin(fullPath: string, projectRoot: string): string {
  if (!pathWithin(fullPath, projectRoot, IS_WINDOWS)) {
    return fullPath;
  }
  const normFull = fullPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const normRoot = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (IS_WINDOWS) {
    if (normFull.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
      return normFull.slice(normRoot.length + 1);
    }
  } else if (normFull.startsWith(`${normRoot}/`)) {
    return normFull.slice(normRoot.length + 1);
  }
  return fullPath;
}

/**
 * 导入后基于磁盘最新配置与版本号做步骤工具适配并 CAS 写回（A15）：
 * - 严禁把导入调用返回时的旧 `out.config` 写回，确保导入期间其他窗口修改的 `settings` / `protectedPaths` / `topic` 等全部保留；
 * - 若遇 `CONFIG_VERSION_CONFLICT`，自动重新读取最新配置与版本并重新计算合并，最多重试 `MAX_CONFIG_SYNC_RETRIES`（3）次。
 */
export async function syncProjectStepsAndResourcesCas(params: {
  projectRoot: string;
  targetLitSource: LitSourceValue;
  skillProvides?: SkillProvides;
  extraResources?: readonly ProjectResourceDto[];
  maxRetries?: number;
}): Promise<
  | { ok: true; config: ProjectConfigDto; version: string | null }
  | { ok: false; conflictExhausted: boolean; error: string }
> {
  const {
    projectRoot,
    targetLitSource,
    skillProvides,
    extraResources = [],
    maxRetries = MAX_CONFIG_SYNC_RETRIES,
  } = params;

  for (let retry = 0; retry <= maxRetries; retry += 1) {
    let latest: ProjectConfigReadDto;
    try {
      latest = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: projectRoot,
      });
    } catch (reason) {
      return { ok: false, conflictExhausted: false, error: String(reason) };
    }

    const baseCfg = latest.config;
    const knownPaths = new Set(
      (baseCfg.resources ?? []).map((r) => pathKey(r.path, IS_WINDOWS)),
    );
    const mergedResources = [...(baseCfg.resources ?? [])];
    for (const res of extraResources) {
      const key = pathKey(res.path, IS_WINDOWS);
      if (!knownPaths.has(key)) {
        knownPaths.add(key);
        mergedResources.push(res);
      }
    }

    const tools = researchToolsFromSettings(baseCfg.settings ?? []);
    const steps = (baseCfg.steps ?? []).map((s) =>
      withResearchTools(s, tools, baseCfg.artifactDir, targetLitSource, skillProvides),
    );
    const nextConfig: ProjectConfigDto = {
      ...baseCfg,
      litSource: targetLitSource,
      resources: mergedResources,
      steps,
    };

    try {
      const nextVersion = await invoke<string | undefined>("write_project_config", {
        path: projectRoot,
        config: nextConfig,
        expectedVersion: latest.version ?? null,
      });
      return {
        ok: true,
        config: nextConfig,
        version:
          typeof nextVersion === "string" && nextVersion
            ? nextVersion
            : (latest.version ?? null),
      };
    } catch (reason) {
      const msg = String(reason);
      if (msg.includes("CONFIG_VERSION_CONFLICT")) {
        if (retry < maxRetries) continue;
        return {
          ok: false,
          conflictExhausted: true,
          error: CONFIG_SYNC_CONFLICT_MESSAGE,
        };
      }
      return { ok: false, conflictExhausted: false, error: msg };
    }
  }

  return {
    ok: false,
    conflictExhausted: true,
    error: CONFIG_SYNC_CONFLICT_MESSAGE,
  };
}

/**
 * 将「文献来源」与「待确认的全局设定」就地同步进各步骤已有正文的 TASK.md 草稿（A15）：
 * - 始终读取最新项目配置（或传入刚通过 CAS 写回的最新配置），绝不使用闭包旧快照；
 * - 逐步记录成功与失败，单步失败不吞错；传入 `onlyStepNames` 时仅重试指定失败步骤，不碰已成功步骤。
 */
export async function syncLitSourceToTaskDrafts(params: {
  projectRoot: string;
  targetLitSource: string;
  config?: ProjectConfigDto | null;
  onlyStepNames?: readonly string[];
}): Promise<{
  syncedSteps: string[];
  failedSteps: TaskDraftSyncFailure[];
  config: ProjectConfigDto;
}> {
  const { projectRoot, targetLitSource, onlyStepNames } = params;
  const liveConfig =
    params.config ??
    (
      await invoke<ProjectConfigReadDto>("read_project_config", {
        path: projectRoot,
      })
    ).config;

  const onlySet = onlyStepNames ? new Set(onlyStepNames) : null;
  const targetSteps = (liveConfig.steps ?? []).filter((s) =>
    onlySet ? onlySet.has(s.name) : true,
  );
  const syncedSteps: string[] = [];
  const failedSteps: TaskDraftSyncFailure[] = [];

  for (const step of targetSteps) {
    try {
      const cur = await invoke<{
        relPath: string;
        text: string | null;
        revision: string | null;
      }>("read_task_draft", {
        projectRoot,
        stepName: step.name,
      });
      const raw = cur?.text?.trim() ?? "";
      if (!raw || isTaskMdStub(raw)) {
        syncedSteps.push(step.name);
        continue;
      }
      const nextText = upsertPendingSettingsSection(
        upsertLitSourceSection(cur?.text ?? "", targetLitSource, step.workspaceName),
        liveConfig.settings ?? [],
      );
      if (nextText !== cur?.text) {
        await invoke("write_task_draft", {
          projectRoot,
          stepName: step.name,
          content: nextText,
          expectedRevision: cur?.revision ?? null,
        });
      }
      syncedSteps.push(step.name);
    } catch (reason) {
      failedSteps.push({ stepName: step.name, error: String(reason) });
    }
  }

  return { syncedSteps, failedSteps, config: liveConfig };
}

/**
 * 从本地文件导入题录/检索结果至项目根 `papers/imports/`（共用函数，原文件保持只读不动、不删不移）。
 */
export async function importDeliverableFilesToImports(params: {
  projectRoot: string;
  title?: string;
  filterName?: string;
  extensions?: string[];
}): Promise<{
  pickedCount: number;
  importedCount: number;
  errors: string[];
}> {
  const {
    projectRoot,
    title = "选择导出的检索结果文件",
    filterName = "检索结果（RIS / BibTeX / CSV / TXT）",
    extensions = ["ris", "bib", "csv", "txt"],
  } = params;

  const rawSelected: unknown = await open({
    multiple: true,
    directory: false,
    title,
    filters: [{ name: filterName, extensions }],
  });
  const paths = Array.isArray(rawSelected)
    ? rawSelected.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : typeof rawSelected === "string" && rawSelected.trim()
      ? [rawSelected]
      : [];
  if (paths.length === 0) {
    return { pickedCount: 0, importedCount: 0, errors: [] };
  }

  let importedCount = 0;
  const errors: string[] = [];
  for (const p of paths) {
    try {
      await invoke("import_human_deliverable", {
        projectRoot,
        step: null,
        title: null,
        sourcePath: p,
        targetOverride: "papers/imports/",
      });
      importedCount += 1;
    } catch (reason) {
      errors.push(String(reason));
    }
  }
  return { pickedCount: paths.length, importedCount, errors };
}

export interface UseZoteroImportOptions {
  projectPath: string | null;
  onConfigSynced?: (config: ProjectConfigDto, version: string | null) => void;
  onTaskDraftsSynced?: () => void;
  onImported?: (summary: ZoteroCompletedSummary) => void | Promise<void>;
  onError?: (message: string) => void;
}

export interface ZoteroImportController {
  projectPath: string | null;
  busy: boolean;
  syncBusy: boolean;
  library: ZoteroLibraryDto | null;
  modalOpen: boolean;
  zoteroDir: string | null;
  attachmentBase: string | null;
  confirmingAll: boolean;
  missingLibrary: boolean;
  zoteroMsg: string | null;
  importMsg: string | null;
  localError: string | null;
  completedSummary: ZoteroCompletedSummary | null;
  configSyncError: string | null;
  failedTaskSteps: TaskDraftSyncFailure[];
  openZotero: (
    dataDir?: string,
    opts?: { autoPickOnMissing?: boolean; requestWholeLibraryConfirm?: boolean },
  ) => Promise<ZoteroLibraryDto | null>;
  closeLibraryModal: () => void;
  pickZoteroDir: (opts?: { requestWholeLibraryConfirm?: boolean }) => Promise<void>;
  pickAttachmentBase: () => Promise<void>;
  requestWholeLibrary: () => Promise<void>;
  cancelWholeLibraryConfirm: () => void;
  importZotero: (collectionId: number | null) => Promise<boolean>;
  importSearchResults: (opts?: {
    updateLitSourceToFolder?: boolean;
    title?: string;
    filterName?: string;
    extensions?: string[];
  }) => Promise<boolean>;
  importLocalDirectory: () => Promise<boolean>;
  syncLitSourceOnly: (targetLitSource: LitSourceValue) => Promise<void>;
  retrySync: () => Promise<boolean>;
  dismissZoteroMsg: () => void;
  dismissImportMsg: () => void;
  clearLocalError: () => void;
}

export function useZoteroImport({
  projectPath,
  onConfigSynced,
  onTaskDraftsSynced,
  onImported,
  onError,
}: UseZoteroImportOptions): ZoteroImportController {
  const skillProvides = useSkillProvides();
  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [library, setLibrary] = useState<ZoteroLibraryDto | null>(null);
  const [zoteroDir, setZoteroDir] = useState<string | null>(null);
  const [attachmentBase, setAttachmentBase] = useState<string | null>(null);
  const [confirmingAll, setConfirmingAll] = useState(false);
  const [missingLibrary, setMissingLibrary] = useState(false);
  const [zoteroMsg, setZoteroMsg] = useState<string | null>(null);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [completedSummary, setCompletedSummary] = useState<ZoteroCompletedSummary | null>(
    null,
  );
  const [configSyncError, setConfigSyncError] = useState<string | null>(null);
  const [failedTaskSteps, setFailedTaskSteps] = useState<TaskDraftSyncFailure[]>([]);

  const pendingSyncTargetRef = useRef<{
    litSource: LitSourceValue;
    extraResources: ProjectResourceDto[];
  } | null>(null);
  const projectSeqRef = useRef(0);
  const currentProjectRef = useRef<string | null>(projectPath);
  currentProjectRef.current = projectPath;

  const prevProjectRef = useRef<string | null>(projectPath);
  useEffect(() => {
    const prev = prevProjectRef.current;
    const changed =
      prev === null || projectPath === null
        ? prev !== projectPath
        : !samePath(prev, projectPath, IS_WINDOWS);
    prevProjectRef.current = projectPath;
    if (!changed) return;
    projectSeqRef.current += 1;
    setBusy(false);
    setSyncBusy(false);
    setLibrary(null);
    setZoteroDir(null);
    setAttachmentBase(null);
    setConfirmingAll(false);
    setMissingLibrary(false);
    setZoteroMsg(null);
    setImportMsg(null);
    setLocalError(null);
    setCompletedSummary(null);
    setConfigSyncError(null);
    setFailedTaskSteps([]);
    pendingSyncTargetRef.current = null;
  }, [projectPath]);

  const isSameProject = useCallback((expectedPath: string | null, seq: number) => {
    if (seq !== projectSeqRef.current) return false;
    const cur = currentProjectRef.current;
    if (!expectedPath || !cur) return cur === expectedPath;
    return samePath(cur, expectedPath, IS_WINDOWS);
  }, []);

  const runPostImportSync = useCallback(
    async (
      targetPath: string,
      seq: number,
      litSource: LitSourceValue,
      extraResources: ProjectResourceDto[] = [],
    ): Promise<boolean> => {
      pendingSyncTargetRef.current = { litSource, extraResources };
      const casRes = await syncProjectStepsAndResourcesCas({
        projectRoot: targetPath,
        targetLitSource: litSource,
        skillProvides,
        extraResources,
      });
      if (!isSameProject(targetPath, seq)) return false;
      if (!casRes.ok) {
        setConfigSyncError(casRes.error);
        return false;
      }
      setConfigSyncError(null);
      pendingSyncTargetRef.current = { litSource, extraResources: [] };
      onConfigSynced?.(casRes.config, casRes.version);

      const draftRes = await syncLitSourceToTaskDrafts({
        projectRoot: targetPath,
        targetLitSource: litSource,
        config: casRes.config,
      });
      if (!isSameProject(targetPath, seq)) return false;
      setFailedTaskSteps(draftRes.failedSteps);
      onTaskDraftsSynced?.();
      return draftRes.failedSteps.length === 0;
    },
    [isSameProject, onConfigSynced, onTaskDraftsSynced, skillProvides],
  );

  const pickZoteroDirRef = useRef<
    (opts?: { requestWholeLibraryConfirm?: boolean }) => Promise<void>
  >(async () => {});

  const openZotero = useCallback(
    async (
      dataDir?: string,
      opts?: { autoPickOnMissing?: boolean; requestWholeLibraryConfirm?: boolean },
    ): Promise<ZoteroLibraryDto | null> => {
      const targetPath = currentProjectRef.current;
      const seq = projectSeqRef.current;
      setBusy(true);
      setZoteroMsg(null);
      setLocalError(null);
      try {
        const lib = await invoke<ZoteroLibraryDto | null>("zotero_inspect", {
          dataDir: dataDir ?? zoteroDir ?? null,
        });
        if (!isSameProject(targetPath, seq)) return null;
        if (!lib || !Array.isArray(lib.collections) || typeof lib.total !== "number") {
          setLibrary(null);
          setConfirmingAll(false);
          return null;
        }
        if (dataDir) setZoteroDir(dataDir);
        setMissingLibrary(false);
        setLibrary(lib);
        setConfirmingAll(Boolean(opts?.requestWholeLibraryConfirm));
        return lib;
      } catch (reason) {
        if (!isSameProject(targetPath, seq)) return null;
        const message = String(reason);
        const notFound = message.includes("没找到");
        setLibrary(null);
        setConfirmingAll(false);
        setMissingLibrary(notFound);
        setZoteroMsg(message);
        if (opts?.autoPickOnMissing && !dataDir && notFound) {
          void pickZoteroDirRef.current({
            requestWholeLibraryConfirm: opts.requestWholeLibraryConfirm,
          });
        }
        return null;
      } finally {
        if (isSameProject(targetPath, seq)) {
          setBusy(false);
        }
      }
    },
    [isSameProject, zoteroDir],
  );

  const pickZoteroDir = useCallback(
    async (opts?: { requestWholeLibraryConfirm?: boolean }) => {
      const picked = await open({
        directory: true,
        multiple: false,
        title: "选 Zotero 数据目录：里面要有 zotero.sqlite。不要选 storage 里的那些短码文件夹",
      });
      if (typeof picked === "string" && picked.trim()) {
        await openZotero(picked, {
          requestWholeLibraryConfirm: opts?.requestWholeLibraryConfirm,
        });
      }
    },
    [openZotero],
  );
  pickZoteroDirRef.current = pickZoteroDir;

  const pickAttachmentBase = useCallback(async () => {
    const picked = await open({
      directory: true,
      multiple: false,
      title: "选择 Zotero 链接附件基目录（可选）",
    });
    if (typeof picked === "string" && picked.trim()) {
      setAttachmentBase(picked);
    }
  }, []);

  const closeLibraryModal = useCallback(() => {
    setLibrary(null);
    setConfirmingAll(false);
  }, []);

  const requestWholeLibrary = useCallback(async () => {
    if (library) {
      setConfirmingAll(true);
      return;
    }
    await openZotero(undefined, { requestWholeLibraryConfirm: true });
  }, [library, openZotero]);

  const cancelWholeLibraryConfirm = useCallback(() => {
    setConfirmingAll(false);
  }, []);

  const importZotero = useCallback(
    async (collectionId: number | null): Promise<boolean> => {
      if (!projectPath) return false;
      const targetPath = projectPath;
      const seq = projectSeqRef.current;
      setBusy(true);
      setZoteroMsg(null);
      setLocalError(null);
      try {
        const out = await invoke<ZoteroImportDto>("zotero_import", {
          projectRoot: targetPath,
          dataDir: zoteroDir ?? null,
          collectionId,
          linkedAttachmentBase: attachmentBase,
        });
        if (!isSameProject(targetPath, seq)) return false;

        const alreadyImported = Boolean(out.alreadyImported);
        const missingTitles = Array.isArray(out.missingTitles) ? out.missingTitles : [];
        const detailLine = alreadyImported
          ? `这批已导入过，没有重复添加（共 ${out.itemCount} 条 → ${out.bibRel}，${out.pdfCount} 篇已有全文${out.missingPdf > 0 ? `，${out.missingPdf} 条缺全文` : ""}）`
          : `已导入 ${out.itemCount} 条 → ${out.bibRel}` +
            (out.pdfCount > 0 ? `，${out.pdfCount} 篇 PDF 已登记为项目资源` : "") +
            (out.missingPdf > 0
              ? `；${out.missingPdf} 条没有正文 PDF（只有补充材料或文件没下完的也算在内，agent 会列进待获取）`
              : "");

        const summary: ZoteroCompletedSummary = {
          kind: "zotero",
          bibRel: out.bibRel,
          itemCount: out.itemCount,
          pdfCount: out.pdfCount,
          missingPdf: out.missingPdf,
          alreadyImported,
          missingTitles,
          detailLine,
        };

        setLibrary(null);
        setConfirmingAll(false);
        setMissingLibrary(false);
        setCompletedSummary(summary);
        setZoteroMsg(detailLine);

        await runPostImportSync(targetPath, seq, "zotero");
        if (!isSameProject(targetPath, seq)) return false;
        useAppStore.getState().bumpProjectsVersion();
        await onImported?.(summary);
        return true;
      } catch (reason) {
        if (isSameProject(targetPath, seq)) {
          setCompletedSummary(null);
          setZoteroMsg(String(reason));
        }
        return false;
      } finally {
        if (isSameProject(targetPath, seq)) {
          setBusy(false);
        }
      }
    },
    [attachmentBase, isSameProject, onImported, projectPath, runPostImportSync, zoteroDir],
  );

  const importSearchResults = useCallback(
    async (opts?: {
      updateLitSourceToFolder?: boolean;
      title?: string;
      filterName?: string;
      extensions?: string[];
    }): Promise<boolean> => {
      if (!projectPath) return false;
      const targetPath = projectPath;
      const seq = projectSeqRef.current;
      setBusy(true);
      setLocalError(null);
      try {
        const res = await importDeliverableFilesToImports({
          projectRoot: targetPath,
          title: opts?.title,
          filterName: opts?.filterName,
          extensions: opts?.extensions,
        });
        if (!isSameProject(targetPath, seq)) return false;
        for (const err of res.errors) {
          onError?.(err);
        }
        if (res.pickedCount === 0) {
          return false;
        }
        if (res.importedCount === 0) {
          setCompletedSummary(null);
          setLocalError(res.errors[0] ?? "没有可导入的文件，未生成导入记录。");
          return false;
        }
        const msg = `已放入 papers/imports/（${res.importedCount} 个文件），agent 开工时会自动解析、去重并合并进筛选清单`;
        setImportMsg(msg);
        if (opts?.updateLitSourceToFolder) {
          const summary: ZoteroCompletedSummary = {
            kind: "local-files",
            itemCount: res.importedCount,
            pdfCount: 0,
            missingPdf: 0,
            alreadyImported: false,
            missingTitles: [],
            detailLine: msg,
          };
          setCompletedSummary(summary);
          await runPostImportSync(targetPath, seq, "folder");
          if (!isSameProject(targetPath, seq)) return false;
          useAppStore.getState().bumpProjectsVersion();
          await onImported?.(summary);
        }
        return true;
      } catch (reason) {
        if (isSameProject(targetPath, seq)) {
          const msg = String(reason);
          setLocalError(msg);
          onError?.(msg);
        }
        return false;
      } finally {
        if (isSameProject(targetPath, seq)) {
          setBusy(false);
        }
      }
    },
    [isSameProject, onError, onImported, projectPath, runPostImportSync],
  );

  const importLocalDirectory = useCallback(async (): Promise<boolean> => {
    if (!projectPath) return false;
    const targetPath = projectPath;
    const seq = projectSeqRef.current;
    setLocalError(null);
    const picked = await open({
      directory: true,
      multiple: false,
      title: "选择已有 PDF 或题录所在目录（只读登记原路径，不复制、不移动、不删除原文件）",
    });
    if (typeof picked !== "string" || !picked.trim()) {
      return false;
    }
    setBusy(true);
    try {
      const discovered = await invoke<DiscoveredResourceDto[] | null>(
        "discover_resources",
        { path: picked },
      );
      if (!isSameProject(targetPath, seq)) return false;
      const items = Array.isArray(discovered) ? discovered : [];
      if (items.length === 0) {
        setCompletedSummary(null);
        setLocalError(
          "所选目录下未找到可登记的 PDF 或题录文件（支持 PDF / BibTeX / RIS / CSV 等），未生成导入记录。",
        );
        return false;
      }

      const additions: ProjectResourceDto[] = items.map((d) => {
        const full = joinDirAndRel(picked, d.path);
        const pathInConfig = toProjectRelativeIfWithin(full, targetPath);
        return {
          name: baseNameOf(d.path),
          path: pathInConfig,
          type: d.type,
          readonly: true,
          note: "本地资料只读引用",
        };
      });

      const pdfCount = items.filter((d) => d.type === "paper").length;
      const refCount = items.filter((d) => d.type === "reference").length;
      const parts: string[] = [];
      if (pdfCount > 0) parts.push(`${pdfCount} 篇 PDF`);
      if (refCount > 0) parts.push(`${refCount} 份题录`);
      const otherCount = items.length - pdfCount - refCount;
      if (otherCount > 0) parts.push(`${otherCount} 份数据文件`);
      const detailLine = `已只读登记 ${items.length} 项本地资料（${parts.join("、")}，保留原路径不复制、不移动）`;

      const summary: ZoteroCompletedSummary = {
        kind: "local-dir",
        itemCount: items.length,
        pdfCount,
        missingPdf: 0,
        alreadyImported: false,
        missingTitles: [],
        detailLine,
      };
      setCompletedSummary(summary);

      await runPostImportSync(targetPath, seq, "folder", additions);
      if (!isSameProject(targetPath, seq)) return false;
      useAppStore.getState().bumpProjectsVersion();
      await onImported?.(summary);
      return true;
    } catch (reason) {
      if (isSameProject(targetPath, seq)) {
        const msg = String(reason);
        setCompletedSummary(null);
        setLocalError(msg);
        onError?.(msg);
      }
      return false;
    } finally {
      if (isSameProject(targetPath, seq)) {
        setBusy(false);
      }
    }
  }, [isSameProject, onError, onImported, projectPath, runPostImportSync]);

  const syncLitSourceOnly = useCallback(
    async (targetLitSource: LitSourceValue) => {
      if (!projectPath) return;
      const targetPath = projectPath;
      const seq = projectSeqRef.current;
      pendingSyncTargetRef.current = { litSource: targetLitSource, extraResources: [] };
      const res = await syncLitSourceToTaskDrafts({
        projectRoot: targetPath,
        targetLitSource,
      });
      if (!isSameProject(targetPath, seq)) return;
      setFailedTaskSteps(res.failedSteps);
      onTaskDraftsSynced?.();
    },
    [isSameProject, onTaskDraftsSynced, projectPath],
  );

  const retrySync = useCallback(async (): Promise<boolean> => {
    if (!projectPath || syncBusy) return false;
    const pending = pendingSyncTargetRef.current;
    if (!pending) return false;
    const targetPath = projectPath;
    const seq = projectSeqRef.current;
    setSyncBusy(true);
    try {
      let latestCfg: ProjectConfigDto | null = null;
      if (configSyncError) {
        const casRes = await syncProjectStepsAndResourcesCas({
          projectRoot: targetPath,
          targetLitSource: pending.litSource,
          skillProvides,
          extraResources: pending.extraResources,
        });
        if (!isSameProject(targetPath, seq)) return false;
        if (!casRes.ok) {
          setConfigSyncError(casRes.error);
          return false;
        }
        setConfigSyncError(null);
        pendingSyncTargetRef.current = {
          litSource: pending.litSource,
          extraResources: [],
        };
        latestCfg = casRes.config;
        onConfigSynced?.(casRes.config, casRes.version);
      }

      const onlyStepNames =
        failedTaskSteps.length > 0
          ? failedTaskSteps.map((f) => f.stepName)
          : undefined;
      const draftRes = await syncLitSourceToTaskDrafts({
        projectRoot: targetPath,
        targetLitSource: pending.litSource,
        config: latestCfg,
        onlyStepNames,
      });
      if (!isSameProject(targetPath, seq)) return false;
      setFailedTaskSteps(draftRes.failedSteps);
      onTaskDraftsSynced?.();
      return draftRes.failedSteps.length === 0;
    } finally {
      if (isSameProject(targetPath, seq)) {
        setSyncBusy(false);
      }
    }
  }, [
    configSyncError,
    failedTaskSteps,
    isSameProject,
    onConfigSynced,
    onTaskDraftsSynced,
    projectPath,
    skillProvides,
    syncBusy,
  ]);

  return {
    projectPath,
    busy,
    syncBusy,
    library,
    modalOpen: Boolean(library),
    zoteroDir,
    attachmentBase,
    confirmingAll,
    missingLibrary,
    zoteroMsg,
    importMsg,
    localError,
    completedSummary,
    configSyncError,
    failedTaskSteps,
    openZotero,
    closeLibraryModal,
    pickZoteroDir,
    pickAttachmentBase,
    requestWholeLibrary,
    cancelWholeLibraryConfirm,
    importZotero,
    importSearchResults,
    importLocalDirectory,
    syncLitSourceOnly,
    retrySync,
    dismissZoteroMsg: () => setZoteroMsg(null),
    dismissImportMsg: () => setImportMsg(null),
    clearLocalError: () => setLocalError(null),
  };
}
