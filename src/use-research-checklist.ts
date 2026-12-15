/**
 * 科研项目主对话「清单」同源加载与订阅 Hook（T03）：
 * - 顶栏「清单 n」按钮与右栏「科研签字 → 任务与清单」共享同一份按项目缓存的 `ResearchChecklistSnapshot`；
 * - 按 `pathKey` 合并同项目在途加载并带代次防串，重复展开/收起不重复统计；
 * - 提供 `requestResearchPaneTab` 让顶栏「清单 n」一击直达「任务与清单」子页签。
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey, samePath } from "./path-utils";
import {
  createErrorChecklistSnapshot,
  createLoadingChecklistSnapshot,
  deriveResearchChecklist,
  findLiteratureSearchStep,
  isBenignMissingLedgerError,
  resolveSearchStepReadRoots,
  type ResearchChecklistSnapshot,
} from "./research-checklist";
import { parseToFetchItems, readToFetchSkipped } from "./step-flow";
import { useAppStore } from "./store";
import type { ProjectConfigReadDto, WorkspaceDto, WorkspaceHealthDto } from "./types";

interface LedgerReadPreview {
  text: string;
  truncated: boolean;
  revision: string | null;
  readOnlyReason?: string | null;
}

const snapshotStore = new Map<string, ResearchChecklistSnapshot>();
const snapshotRevisionStore = new Map<string, string>();
const inFlightStore = new Map<string, Promise<ResearchChecklistSnapshot>>();
const generationStore = new Map<string, number>();
const snapshotListeners = new Set<() => void>();

function currentChecklistRevision(): string {
  const s = useAppStore.getState();
  return `${s.projectsVersion}:${s.humanTasksTick}`;
}

export type ResearchPaneInnerTab = "tasks" | "signoff";
type TabRequestListener = (tab: ResearchPaneInnerTab) => void;
const tabRequestListeners = new Set<TabRequestListener>();

export function requestResearchPaneTab(tab: ResearchPaneInnerTab): void {
  for (const fn of tabRequestListeners) fn(tab);
}

export function subscribeResearchPaneTab(listener: TabRequestListener): () => void {
  tabRequestListeners.add(listener);
  return () => {
    tabRequestListeners.delete(listener);
  };
}

function notifySnapshotListeners(): void {
  for (const fn of snapshotListeners) fn();
}

function formatReadReason(reason: unknown): string {
  if (reason instanceof Error) return reason.message.trim() || "读取失败";
  return String(reason ?? "").trim() || "读取失败";
}

async function readLedgerFromRoots(
  roots: readonly string[],
  relPath: string,
  requiredWhenSearchFinished: boolean,
): Promise<string | null> {
  for (const root of roots) {
    const cleanRoot = root.replace(/[\\/]+$/, "");
    try {
      const res = await invoke<LedgerReadPreview>("read_research_ledger", {
        root,
        path: `${cleanRoot}/${relPath}`,
      });
      if (res.truncated) {
        throw new Error(res.readOnlyReason || `台账文件超过大小上限: ${relPath}`);
      }
      return res.text;
    } catch (err) {
      if (!isBenignMissingLedgerError(err)) {
        throw err;
      }
    }
  }
  if (requiredWhenSearchFinished) {
    throw new Error(`缺少检索台账文件: ${relPath}`);
  }
  return null;
}

async function fetchChecklistForProject(projectRoot: string): Promise<ResearchChecklistSnapshot> {
  const [cfgRead, rawWorkspaces] = await Promise.all([
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectRoot }),
    invoke<WorkspaceDto[] | null>("list_workspaces"),
  ]);
  const allWorkspaces = Array.isArray(rawWorkspaces) ? rawWorkspaces : [];
  const projectWorkspaces = allWorkspaces.filter((w) =>
    samePath(w.repoPath, projectRoot, IS_WINDOWS),
  );

  const activeUnmerged = projectWorkspaces.filter((w) => w.status === "active" && !w.mergedAt);
  const healthPairs = await Promise.all(
    activeUnmerged.map(async (ws) => {
      const h = await invoke<WorkspaceHealthDto | null>("workspace_health", { id: ws.id });
      return [ws.id, h ?? undefined] as const;
    }),
  );
  const healthByWsId = Object.fromEntries(healthPairs);

  const steps = cfgRead?.config?.steps ?? [];
  const searchMatch = findLiteratureSearchStep(steps);

  let includedJsonText: string | null = null;
  let toFetchText: string | null = null;
  let matchedPaperFiles: (string | null)[] = [];

  if (searchMatch) {
    const { searchWorkspace, readRoots } = resolveSearchStepReadRoots({
      projectRoot,
      step: searchMatch.step,
      workspaces: projectWorkspaces,
      isWindows: IS_WINDOWS,
    });
    const searchFinished = Boolean(
      searchWorkspace &&
        (searchWorkspace.mergedAt || healthByWsId[searchWorkspace.id]?.readyToMerge),
    );
    const [inc, fetchMd] = await Promise.all([
      searchMatch.hasPendingTask
        ? readLedgerFromRoots(readRoots, "papers/included.json", searchFinished)
        : Promise.resolve(null),
      searchMatch.hasPaywallTask
        ? readLedgerFromRoots(readRoots, "papers/to-fetch.md", searchFinished)
        : Promise.resolve(null),
    ]);
    includedJsonText = inc;
    toFetchText = fetchMd;

    if (toFetchText != null) {
      const unchecked = parseToFetchItems(toFetchText).filter((it) => !it.done);
      if (unchecked.length > 0) {
        const probed = await invoke<(string | null)[] | null>("to_fetch_progress_readonly", {
          projectRoot,
          items: unchecked.map((it) => ({ title: it.title, url: it.url })),
        });
        matchedPaperFiles = Array.isArray(probed) ? probed : [];
      }
    }
  }

  return deriveResearchChecklist({
    projectRoot,
    steps,
    workspaces: projectWorkspaces,
    healthByWsId,
    includedJsonText,
    toFetchText,
    matchedPaperFiles,
    skippedKeys: readToFetchSkipped(projectRoot),
    isWindows: IS_WINDOWS,
  });
}

export function loadResearchChecklist(
  projectRoot: string,
  opts?: { force?: boolean },
): Promise<ResearchChecklistSnapshot> {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) {
    return Promise.resolve(createLoadingChecklistSnapshot(projectRoot));
  }
  const revTag = currentChecklistRevision();
  if (!opts?.force) {
    const existing = inFlightStore.get(key);
    if (existing) return existing;
    const cached = snapshotStore.get(key);
    if (cached?.status === "ready" && snapshotRevisionStore.get(key) === revTag) {
      return Promise.resolve(cached);
    }
  }

  const nextGen = (generationStore.get(key) ?? 0) + 1;
  generationStore.set(key, nextGen);
  if (!snapshotStore.has(key)) {
    snapshotStore.set(key, createLoadingChecklistSnapshot(projectRoot));
    notifySnapshotListeners();
  }

  let task: Promise<ResearchChecklistSnapshot>;
  task = fetchChecklistForProject(projectRoot)
    .catch((err) => createErrorChecklistSnapshot(projectRoot, formatReadReason(err)))
    .then((snap) => {
      if (generationStore.get(key) === nextGen) {
        snapshotStore.set(key, snap);
        if (snap.status === "ready") {
          snapshotRevisionStore.set(key, revTag);
        } else {
          snapshotRevisionStore.delete(key);
        }
        notifySnapshotListeners();
      }
      return snapshotStore.get(key) ?? snap;
    })
    .finally(() => {
      if (inFlightStore.get(key) === task) {
        inFlightStore.delete(key);
      }
    });

  inFlightStore.set(key, task);
  return task;
}

export function useResearchChecklist(
  projectRoot: string | null | undefined,
  opts?: { enabled?: boolean },
): {
  snapshot: ResearchChecklistSnapshot;
  refresh: () => Promise<ResearchChecklistSnapshot>;
} {
  const enabled = opts?.enabled ?? true;
  const root = projectRoot?.trim() ?? "";
  const key = root ? pathKey(root, IS_WINDOWS) : "";
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const humanTasksTick = useAppStore((s) => s.humanTasksTick);

  const [, bump] = useState(0);
  useEffect(() => {
    const listener = () => bump((n) => n + 1);
    snapshotListeners.add(listener);
    return () => {
      snapshotListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!enabled || !root) return;
    void loadResearchChecklist(root);
  }, [enabled, root, key, projectsVersion, humanTasksTick]);

  const refresh = useCallback(() => {
    if (!root) return Promise.resolve(createLoadingChecklistSnapshot(""));
    return loadResearchChecklist(root, { force: true });
  }, [root]);

  const snapshot =
    (key ? snapshotStore.get(key) : undefined) ?? createLoadingChecklistSnapshot(root);

  return { snapshot, refresh };
}
