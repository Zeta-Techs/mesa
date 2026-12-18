import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { backgroundTasksPollIntervalMs, usePolling } from "../polling";
import { filterPortsForRepo } from "../project-status";
import { sortPreviewPorts } from "../right-pane";
import { useAppStore } from "../store";
import type { PortInfoDto, RunDto } from "../types";
import {
  applyBackgroundTasksRefreshResult,
  beginBackgroundTasksRefresh,
  createBackgroundTasksSnapshot,
  filterRunsForScope,
  normalizeBackgroundScopeKey,
  summarizeBackgroundTasksError,
  syncBackgroundTasksScope,
  type BackgroundTasksSnapshot,
  type SourceOutcome,
} from "../background-tasks-state";

/**
 * 工作台后台任务与本地端口分源轮询 Hook（自 `TerminalPage.tsx` 拆出，R04 / M08）：
 * - 分开维护 `runs` 与 `ports` 的最后成功快照、成功时间与错误，单路失败绝不清零另一路；
 * - 切换项目（`scopeKey` 变化）立即隔离旧项目缓存，按 `scopeKey + reqSeq` 丢弃迟到乱序响应。
 */
export function useScopedBackgroundTasks({
  visible,
  panelOpen,
  activeCwd,
  gitPanelCwd,
  candidateRoots,
  splitActive,
  anyTabRunning,
}: {
  visible: boolean;
  panelOpen: boolean;
  activeCwd: string | null | undefined;
  gitPanelCwd: string | null | undefined;
  candidateRoots: readonly (string | null | undefined)[];
  splitActive: boolean;
  anyTabRunning: boolean;
}) {
  const projectPaths = useAppStore((s) => s.projectPaths);
  const portRoots = useMemo(() => {
    const roots: string[] = [];
    for (const p of candidateRoots) {
      if (!p || p === "~") continue;
      if (!roots.some((r) => samePath(r, p, IS_WINDOWS))) roots.push(p);
    }
    return roots;
  }, [candidateRoots]);

  const scopeKey = useMemo(
    () => normalizeBackgroundScopeKey([gitPanelCwd, activeCwd], projectPaths, IS_WINDOWS),
    [gitPanelCwd, activeCwd, projectPaths],
  );

  const [bgSnap, setBgSnap] = useState<BackgroundTasksSnapshot<RunDto, PortInfoDto>>(() =>
    createBackgroundTasksSnapshot<RunDto, PortInfoDto>(scopeKey),
  );
  const snapRef = useRef(bgSnap);
  snapRef.current = bgSnap;
  const rootsRef = useRef(portRoots);
  rootsRef.current = portRoots;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const [bgTasksLoading, setBgTasksLoading] = useState(false);

  useEffect(() => {
    setBgSnap((prev) => {
      const next = syncBackgroundTasksScope(prev, scopeKey);
      snapRef.current = next;
      return next;
    });
  }, [scopeKey]);

  const refreshBackgroundTasks = useCallback(async (opts?: { showSpinner?: boolean }) => {
    const curScope = scopeRef.current;
    const rootsSnapshot = [...rootsRef.current];
    const begun = beginBackgroundTasksRefresh(snapRef.current, curScope);
    snapRef.current = begun.next;
    setBgSnap(begun.next);
    if (opts?.showSpinner) setBgTasksLoading(true);
    try {
      const [runsOutcome, portsOutcome] = await Promise.all([
        invoke<RunDto[]>("active_background_runs").then(
          (rows): SourceOutcome<RunDto> => ({
            ok: true,
            items: filterRunsForScope(Array.isArray(rows) ? rows : [], rootsSnapshot, IS_WINDOWS),
          }),
          (err): SourceOutcome<RunDto> => ({ ok: false, error: String(err) }),
        ),
        invoke<PortInfoDto[]>("list_listening_ports").then(
          (rows): SourceOutcome<PortInfoDto> => {
            const safe = Array.isArray(rows) ? rows : [];
            const items =
              rootsSnapshot.length > 0
                ? filterPortsForRepo(safe, rootsSnapshot, IS_WINDOWS)
                : safe.filter((p) => p.ownerKind !== "other");
            return { ok: true, items };
          },
          (err): SourceOutcome<PortInfoDto> => ({ ok: false, error: String(err) }),
        ),
      ]);
      setBgSnap((prev) => {
        const next = applyBackgroundTasksRefreshResult(prev, {
          scopeKey: begun.scopeKey,
          reqSeq: begun.reqSeq,
          now: Date.now(),
          runsResult: runsOutcome,
          portsResult: portsOutcome,
        });
        snapRef.current = next;
        return next;
      });
    } finally {
      if (opts?.showSpinner) setBgTasksLoading(false);
    }
  }, []);

  const bgRuns = bgSnap.runs.items;
  const bgPorts = bgSnap.ports.items;
  const bgTasksError = summarizeBackgroundTasksError(bgSnap.runs, bgSnap.ports, "all");
  const sortedBgPorts = useMemo(() => sortPreviewPorts(bgPorts), [bgPorts]);

  const bgPollInterval = backgroundTasksPollIntervalMs({
    visible,
    panelOpen,
    hasActiveWork: splitActive || anyTabRunning || bgRuns.length > 0 || bgPorts.length > 0,
  });
  usePolling(() => refreshBackgroundTasks(), bgPollInterval);

  useEffect(() => {
    if (visible) void refreshBackgroundTasks();
  }, [visible, scopeKey, panelOpen, refreshBackgroundTasks]);

  return {
    bgRuns,
    bgPorts,
    sortedBgPorts,
    bgTasksLoading,
    bgTasksError,
    bgRunsState: bgSnap.runs,
    bgPortsState: bgSnap.ports,
    refreshBackgroundTasks,
  };
}
