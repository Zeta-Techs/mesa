/**
 * 科研项目主对话「清单」同源加载与订阅 Hook（T03 / T05）：
 * - 顶栏「清单 n」按钮与右栏「科研签字 → 任务与清单」（含底部内联待获取清单）共享同一份按项目缓存的 `ResearchChecklistSnapshot`；
 * - 按 `pathKey` 合并同项目在途加载（含同帧并发强制刷新）并带代次防串，迟到旧响应一律丢弃；
 * - 在大窗/清单写入成功、`inst-papers-changed` / `inst-pdf-relayed`、对话回合或运行结束、工作区归档、定时运行完成及右栏切回「任务与清单」时及时重算（零轮询、零模型调用）；
 * - 提供 `requestResearchPaneTab` 让顶栏「清单 n」一击直达「任务与清单」子页签。
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { searchPdfProbes } from "./notes-progress";
import { pathKey, pathWithin, samePath } from "./path-utils";
import {
  createErrorChecklistSnapshot,
  createLoadingChecklistSnapshot,
  deriveResearchChecklist,
  findLiteratureSearchStep,
  isBenignMissingLedgerError,
  resolveSearchStepReadRoots,
  validateIncludedJsonSyntax,
  type ResearchChecklistSnapshot,
} from "./research-checklist";
import { fetchResearchVersionDiff, type ResearchVersionDiffDto } from "./research-impact";
import type { RunOverviewInput } from "./run-overview";
import { safeListen } from "./safe-listen";
import { parseToFetchItems, readToFetchSkipped, toFetchItemKey } from "./step-flow";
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
const invalidationStore = new Map<string, number>();
const inFlightStore = new Map<string, Promise<ResearchChecklistSnapshot>>();
const inFlightRevStore = new Map<string, string>();
const inFlightFreshStore = new Set<string>();
const generationStore = new Map<string, number>();
const snapshotListeners = new Set<() => void>();

function currentChecklistRevision(key: string): string {
  const s = useAppStore.getState();
  const inv = invalidationStore.get(key) ?? 0;
  return `${s.projectsVersion}:${s.humanTasksTick}:${inv}`;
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
      if (res.readOnlyReason) {
        throw new Error(res.readOnlyReason);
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

  const activeWorkspaces = projectWorkspaces.filter((w) => w.status === "active");
  const healthPairs = await Promise.all(
    activeWorkspaces.map(async (ws) => {
      const h = await invoke<WorkspaceHealthDto | null>("workspace_health", { id: ws.id });
      return [ws.id, h ?? undefined] as const;
    }),
  );
  const healthByWsId = Object.fromEntries(healthPairs);

  const steps = cfgRead?.config?.steps ?? [];
  const searchMatch = findLiteratureSearchStep(steps);

  let includedJsonText: string | null = null;
  let formalIncludedJsonText: string | null = null;
  let versionDiff: ResearchVersionDiffDto | null = null;
  let toFetchText: string | null = null;
  let matchedPaperFiles: (string | null)[] = [];
  const foundIncludedIds = new Set<string>();
  const formalFoundIncludedIds = new Set<string>();

  if (searchMatch) {
    const { searchWorkspace, readRoots } = resolveSearchStepReadRoots({
      projectRoot,
      step: searchMatch.step,
      workspaces: projectWorkspaces,
      isWindows: IS_WINDOWS,
    });
    const searchWsHealth = searchWorkspace ? healthByWsId[searchWorkspace.id] : undefined;
    const isReopenedUnmergedCandidate = Boolean(
      searchWorkspace &&
        searchWorkspace.status === "active" &&
        searchWorkspace.mergedAt &&
        ((searchWsHealth?.ahead ?? 0) > 0 || Boolean(searchWsHealth?.uncommitted)),
    );
    const effectiveReadRoots =
      isReopenedUnmergedCandidate && searchWorkspace
        ? [searchWorkspace.worktreePath, projectRoot]
        : readRoots;
    const hasActiveCandidateWs = Boolean(
      searchWorkspace &&
        searchWorkspace.status === "active" &&
        !samePath(searchWorkspace.worktreePath, projectRoot, IS_WINDOWS) &&
        (!searchWorkspace.mergedAt || isReopenedUnmergedCandidate),
    );
    const searchFinished = Boolean(
      searchWorkspace &&
        (searchWorkspace.mergedAt || searchWsHealth?.readyToMerge),
    );
    const [inc, fetchMd, formalInc, backendDiff] = await Promise.all([
      searchMatch.hasPendingTask || searchMatch.hasPaywallTask
        ? readLedgerFromRoots(
            effectiveReadRoots,
            "papers/included.json",
            searchMatch.hasPendingTask && searchFinished,
          )
        : Promise.resolve(null),
      searchMatch.hasPaywallTask
        ? readLedgerFromRoots(effectiveReadRoots, "papers/to-fetch.md", searchFinished)
        : Promise.resolve(null),
      hasActiveCandidateWs
        ? readLedgerFromRoots([projectRoot], "papers/included.json", false)
        : Promise.resolve(null),
      hasActiveCandidateWs && searchWorkspace
        ? fetchResearchVersionDiff(projectRoot, {
            stepName: searchMatch.step.name,
            candidateWorktreePath: searchWorkspace.worktreePath,
          }).catch(() => null)
        : Promise.resolve(null),
    ]);
    includedJsonText = inc;
    formalIncludedJsonText = formalInc;
    versionDiff = backendDiff;
    toFetchText = fetchMd;

    if (includedJsonText != null) {
      const syntaxErr = validateIncludedJsonSyntax(includedJsonText);
      if (syntaxErr) throw new Error(syntaxErr);
    }
    if (formalIncludedJsonText != null) {
      const formalSyntaxErr = validateIncludedJsonSyntax(formalIncludedJsonText);
      if (formalSyntaxErr) throw new Error(formalSyntaxErr);
    }

    const unchecked = toFetchText != null ? parseToFetchItems(toFetchText).filter((it) => !it.done) : [];
    const incProbes = includedJsonText != null ? searchPdfProbes(includedJsonText) : [];
    const formalProbes =
      formalIncludedJsonText != null ? searchPdfProbes(formalIncludedJsonText) : [];
    const probeItems: { title: string; url: string }[] = [];
    const keyToIdx = new Map<string, number>();
    const registerProbe = (item: { title: string; url: string }): number => {
      const k = toFetchItemKey(item) || `raw:${item.title}\0${item.url}`;
      const hit = keyToIdx.get(k);
      if (hit !== undefined) return hit;
      const idx = probeItems.length;
      keyToIdx.set(k, idx);
      probeItems.push({ title: item.title, url: item.url });
      return idx;
    };

    const uncheckedIdx = unchecked.map(registerProbe);
    const incProbeIdx = incProbes.map(registerProbe);
    const formalProbeIdx = formalProbes.map(registerProbe);

    if (probeItems.length > 0) {
      const probed = await invoke<(string | null)[] | null>("to_fetch_progress_readonly", {
        projectRoot,
        items: probeItems,
      });
      const safeProbed = Array.isArray(probed) ? probed : [];
      matchedPaperFiles = uncheckedIdx.map((idx) => safeProbed[idx] ?? null);
      incProbes.forEach((p, i) => {
        if (safeProbed[incProbeIdx[i]!]) foundIncludedIds.add(p.id);
      });
      formalProbes.forEach((p, i) => {
        if (safeProbed[formalProbeIdx[i]!]) formalFoundIncludedIds.add(p.id);
      });
    }
  }

  return deriveResearchChecklist({
    projectRoot,
    steps,
    workspaces: projectWorkspaces,
    healthByWsId,
    includedJsonText,
    formalIncludedJsonText,
    versionDiff,
    toFetchText,
    matchedPaperFiles,
    foundIncludedIds,
    formalFoundIncludedIds,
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
  if (opts?.force) {
    // 同一事件帧内的并发强制刷新共用同一个新请求，同时作废此前早已在途的旧请求
    if (inFlightFreshStore.has(key)) {
      const freshTask = inFlightStore.get(key);
      if (freshTask) return freshTask;
    }
    invalidationStore.set(key, (invalidationStore.get(key) ?? 0) + 1);
  }

  const revTag = currentChecklistRevision(key);
  if (!opts?.force) {
    const existing = inFlightStore.get(key);
    if (existing && inFlightRevStore.get(key) === revTag) return existing;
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

  inFlightFreshStore.add(key);
  void Promise.resolve().then(() => {
    inFlightFreshStore.delete(key);
  });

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
        inFlightRevStore.delete(key);
      }
    });

  inFlightStore.set(key, task);
  inFlightRevStore.set(key, revTag);
  return task;
}

// ===== 集中式事件与对话运行完成刷新监听（按挂载引用计数自动启停，零轮询、零模型调用） =====

const activeSubscribers = new Map<string, { root: string; count: number }>();
const prevBusyTokensByKey = new Map<string, Set<string>>();
let globalWatchCleanup: (() => void) | null = null;

function collectBusyRunTokens(
  inputs: readonly RunOverviewInput[],
  projectRoot: string,
  projectKey: string,
  searchWorktreePath: string | null,
): Set<string> {
  const tokens = new Set<string>();
  const mainPrefix = `project-main:${projectKey}`;
  for (const r of inputs) {
    if (!r.running || r.shell) continue;
    const belongs =
      Boolean(r.reuseKey && r.reuseKey.startsWith(mainPrefix)) ||
      Boolean(r.cwd && pathWithin(r.cwd, projectRoot, IS_WINDOWS)) ||
      Boolean(searchWorktreePath && r.cwd && pathWithin(r.cwd, searchWorktreePath, IS_WINDOWS));
    if (!belongs) continue;
    tokens.add(`proc:${r.tabId}`);
    if (r.attention === "working") {
      tokens.add(`turn:${r.tabId}`);
    }
  }
  return tokens;
}

/**
 * 通知某科研项目的文献台账或 `papers/` 全文已变更：
 * - 若当前有聊天顶栏/右栏正在订阅该项目，立即合并重算；
 * - 若该项目暂未在当前视图激活，仅递增失效版本，下次挂载即读新值。
 */
export function notifyProjectChecklistChanged(projectRoot: string): void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const sub = activeSubscribers.get(key);
  if (sub && sub.count > 0) {
    void loadResearchChecklist(sub.root, { force: true });
    return;
  }
  invalidationStore.set(key, (invalidationStore.get(key) ?? 0) + 1);
  snapshotRevisionStore.delete(key);
}

function ensureGlobalWatchers(): void {
  if (globalWatchCleanup || activeSubscribers.size === 0) return;
  const refreshMatchingRoot = (candidateRoot: string | undefined | null) => {
    if (!candidateRoot) return;
    for (const [, sub] of activeSubscribers) {
      if (samePath(sub.root, candidateRoot, IS_WINDOWS)) {
        void loadResearchChecklist(sub.root, { force: true });
      }
    }
  };

  const offInstPapers = safeListen<{ projectRoot?: string }>("inst-papers-changed", (e) => {
    refreshMatchingRoot(e.payload?.projectRoot);
  });
  const offInstRelay = safeListen<{ projectRoot?: string }>("inst-pdf-relayed", (e) => {
    refreshMatchingRoot(e.payload?.projectRoot);
  });
  const offWsArchived = safeListen<{ repoPath?: string }>("ws-archived", (e) => {
    refreshMatchingRoot(e.payload?.repoPath);
  });
  const offSchedDone = safeListen<{ projectRoot?: string }>("scheduler-run-done", (e) => {
    refreshMatchingRoot(e.payload?.projectRoot);
  });

  const initialInputs = useAppStore.getState().terminalRunInputs;
  for (const [k, sub] of activeSubscribers) {
    prevBusyTokensByKey.set(
      k,
      collectBusyRunTokens(
        initialInputs,
        sub.root,
        k,
        snapshotStore.get(k)?.searchWorktreePath ?? null,
      ),
    );
  }

  const unsubStore = useAppStore.subscribe((state, prevState) => {
    if (state.terminalRunInputs === prevState.terminalRunInputs) return;
    for (const [k, sub] of activeSubscribers) {
      const prev = prevBusyTokensByKey.get(k);
      const next = collectBusyRunTokens(
        state.terminalRunInputs,
        sub.root,
        k,
        snapshotStore.get(k)?.searchWorktreePath ?? null,
      );
      prevBusyTokensByKey.set(k, next);
      if (prev && [...prev].some((tok) => !next.has(tok))) {
        void loadResearchChecklist(sub.root, { force: true });
      }
    }
  });

  globalWatchCleanup = () => {
    offInstPapers();
    offInstRelay();
    offWsArchived();
    offSchedDone();
    unsubStore();
    prevBusyTokensByKey.clear();
  };
}

function retainProjectSubscriber(key: string, root: string): () => void {
  const cur = activeSubscribers.get(key);
  if (cur) {
    cur.count += 1;
    cur.root = root;
  } else {
    activeSubscribers.set(key, { root, count: 1 });
    prevBusyTokensByKey.set(
      key,
      collectBusyRunTokens(
        useAppStore.getState().terminalRunInputs,
        root,
        key,
        snapshotStore.get(key)?.searchWorktreePath ?? null,
      ),
    );
  }
  ensureGlobalWatchers();
  return () => {
    const hit = activeSubscribers.get(key);
    if (!hit) return;
    hit.count -= 1;
    if (hit.count <= 0) {
      activeSubscribers.delete(key);
      prevBusyTokensByKey.delete(key);
    }
    if (activeSubscribers.size === 0 && globalWatchCleanup) {
      const cleanup = globalWatchCleanup;
      globalWatchCleanup = null;
      cleanup();
    }
  };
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
    if (!enabled || !root || !key) return;
    return retainProjectSubscriber(key, root);
  }, [enabled, root, key]);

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
