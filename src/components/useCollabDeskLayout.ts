import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import { useAppStore } from "../store";
import type { DeskMode, DeskPaneConfig } from "../collab-desk";
import {
  normalizePaneWeights,
  savePersistedDeskLayout,
  type PersistedDeskLayout,
} from "../collab-desk-layout";
import {
  computeExitDeskOutcome,
  createInitialDeskMembership,
  deriveDeskLayoutProjection,
  joinMemberToDesk,
  planSplitPair,
  launchDeskMembership,
  pruneClosedTabsFromDesk,
  removeMemberFromDesk,
  resolveScopeKeyForTab,
  revealHiddenDeskMember,
  setDeskViewMode,
  swapDeskPaneOrder,
  toggleDeskViewMode,
  type CollabDeskMembershipState,
  type DeskLayoutProjection,
} from "../collab-desk-membership";
import { subscribeSplitWithSubsession } from "../main-chat-subsessions";
import type { SpaceViewMode } from "../space-layout";
import type { CodingOverviewDto, WorkspaceDto } from "../types";

interface LayoutTabLite {
  id: string;
  initialCwd?: string | null;
  reuseKey?: string | null;
}

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * 协作桌成员名单与窗口自适应布局同步子 Hook（自 `useCollabDesk.tsx` 拆出，守住单文件 ≤ 1200 行红线）：
 * - 彻底移除「可见即入桌」，`memberPaneIds` 仅由显式动作或标签永久关闭更新；
 * - 接入 `computeSpaceLayout` 按窗口宽度、右栏开合与 `SpaceViewMode` 派生可见栏数与「另有 N 位」隐藏成员；
 * - 切到其他项目时自动收起旧项目协作栏、不污染成员，切回原项目时按原成员与视图恢复；
 * - 「结束协作」独立收口：只清成员并回单栏，不调 `toggleSplit`、不开启动器、不停任何会话。
 */
export function useCollabDeskLayout({
  activeId,
  focusedId,
  visiblePaneIds,
  tabs,
  statuses,
  codingOverviews = [],
  rightPaneOpen,
  rightPaneWidth,
  initialPersistedLayout,
  mode,
  allowAllCommand,
  maxRounds,
  budgetUsd,
  paneWeights,
  paneMeta,
  setActiveId,
  setExtraPaneIds,
  setFocusedPaneId,
  onExitDesk,
  toast,
}: {
  activeId: string;
  focusedId: string;
  visiblePaneIds: readonly string[];
  tabs: readonly LayoutTabLite[];
  statuses: Record<string, { cwd?: string | null }>;
  codingOverviews?: readonly CodingOverviewDto[];
  rightPaneOpen: boolean;
  rightPaneWidth?: number;
  initialPersistedLayout?: PersistedDeskLayout | null;
  mode: DeskMode;
  allowAllCommand: boolean;
  maxRounds: number;
  budgetUsd: number | null;
  paneWeights: readonly number[];
  paneMeta: Record<string, Omit<DeskPaneConfig, "tabId">>;
  setActiveId: (id: string) => void;
  setExtraPaneIds: (ids: string[]) => void;
  setFocusedPaneId: (id: string | null) => void;
  onExitDesk: () => void;
  toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
}) {
  const projectPaths = useAppStore((s) => s.projectPaths);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);

  const scopeForTabId = useCallback(
    (tabId: string): string => {
      const tab = tabs.find((t) => t.id === tabId);
      const cwd = statuses[tabId]?.cwd ?? tab?.initialCwd ?? "";
      return resolveScopeKeyForTab({
        cwd,
        reuseKey: tab?.reuseKey ?? null,
        projectPaths,
        workspaces,
        codingOverviews,
        isWindows: IS_WINDOWS,
      });
    },
    [tabs, statuses, projectPaths, workspaces, codingOverviews],
  );

  const scopeForCwd = useCallback(
    (cwd: string | null | undefined): string =>
      resolveScopeKeyForTab({
        cwd,
        projectPaths,
        workspaces,
        codingOverviews,
        isWindows: IS_WINDOWS,
      }),
    [projectPaths, workspaces, codingOverviews],
  );

  const [deskState, setDeskState] = useState<CollabDeskMembershipState>(() => {
    const firstId = initialPersistedLayout?.paneIds?.[0];
    const firstTab = firstId ? tabs.find((t) => t.id === firstId) : undefined;
    const fallbackScope = firstTab
      ? resolveScopeKeyForTab({
          cwd: statuses[firstTab.id]?.cwd ?? firstTab.initialCwd ?? "",
          reuseKey: firstTab.reuseKey ?? null,
          projectPaths: useAppStore.getState().projectPaths,
          workspaces: [],
          codingOverviews,
          isWindows: IS_WINDOWS,
        })
      : null;
    return createInitialDeskMembership(initialPersistedLayout, fallbackScope);
  });

  useEffect(() => {
    if (deskState.memberPaneIds.length < 2) return;
    let alive = true;
    void invoke<WorkspaceDto[]>("list_workspaces")
      .then((rows) => {
        if (alive && Array.isArray(rows)) setWorkspaces(rows);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [deskState.memberPaneIds.length]);

  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1470,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => {
      if (window.innerWidth > 0) setViewportWidth(window.innerWidth);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 仅清理被永久关闭的标签，绝不因可见栏变化而自动把非成员拉入协作桌
  useEffect(() => {
    const openIds = new Set(tabs.map((t) => t.id));
    setDeskState((prev) => pruneClosedTabsFromDesk(prev, openIds));
  }, [tabs]);

  // 兼容旧版持久化数据未记录 ownerScopeKey 的情况，按首位成员归属项目补齐一次
  useEffect(() => {
    if (deskState.memberPaneIds.length < 2 || deskState.ownerScopeKey) return;
    const firstId = deskState.memberPaneIds[0];
    if (!firstId || !tabs.some((t) => t.id === firstId)) return;
    const inferred = scopeForTabId(firstId);
    setDeskState((prev) =>
      prev.memberPaneIds.length >= 2 && !prev.ownerScopeKey
        ? { ...prev, ownerScopeKey: inferred }
        : prev,
    );
  }, [deskState.memberPaneIds, deskState.ownerScopeKey, tabs, scopeForTabId]);

  const activeScopeKey = useMemo(
    () => (activeId ? scopeForTabId(activeId) : "scope:scratch"),
    [activeId, scopeForTabId],
  );

  // 归属不同的两段对话只并排看：不进成员名单，协作栏、广播与共享材料都不包含它们
  const [plainSplit, setPlainSplit] = useState<readonly [string, string] | null>(null);
  const plainSplitActive = plainSplit !== null && plainSplit[0] === activeId;

  const projection: DeskLayoutProjection = useMemo(() => {
    const derived = deriveDeskLayoutProjection({
      state: deskState,
      activeTabId: activeId,
      activeTabScopeKey: activeScopeKey,
      viewportWidth,
      rightPaneOpen,
      rightPaneWidth,
    });
    return plainSplitActive
      ? { ...derived, inCurrentScope: false, visibleMemberIds: [], hiddenMemberIds: derived.orderedMemberIds }
      : derived;
  }, [deskState, activeId, activeScopeKey, viewportWidth, rightPaneOpen, rightPaneWidth, plainSplitActive]);

  const prevActiveIdRef = useRef(activeId);
  const prevInScopeRef = useRef(projection.inCurrentScope);

  // 将派生出的可见栏布局同步到 TerminalPage 的 activeId / extraPaneIds
  useLayoutEffect(() => {
    const activeChanged = prevActiveIdRef.current !== activeId;
    const scopeRestored = !prevInScopeRef.current && projection.inCurrentScope;
    prevActiveIdRef.current = activeId;
    prevInScopeRef.current = projection.inCurrentScope;

    if (plainSplit) {
      if (plainSplitActive && visiblePaneIds.includes(plainSplit[1])) return;
      // 切到别的对话或其中一段已关闭：收起并排，下一轮再按协作组正常排布（当成刚从左栏那段切走）
      prevActiveIdRef.current = plainSplit[0];
      prevInScopeRef.current = true;
      setPlainSplit(null);
      setExtraPaneIds([]);
      setFocusedPaneId(null);
      return;
    }

    if (!projection.deskExists) return;

    if (!projection.inCurrentScope) {
      if (visiblePaneIds.length > 1) {
        setExtraPaneIds([]);
        setFocusedPaneId(null);
      }
      return;
    }

    if (!projection.space.listMode) {
      if (activeChanged && !scopeRestored) {
        if (!deskState.memberPaneIds.includes(activeId)) {
          // 在同一项目内点开了非协作桌成员的会话：自动切为列表视图展示该会话，不改成员名单
          setDeskState((prev) => setDeskViewMode(prev, "list"));
          if (visiblePaneIds.length > 1) setExtraPaneIds([]);
          setFocusedPaneId(null);
          return;
        }
        if (!projection.visibleMemberIds.includes(activeId)) {
          // 在窄窗多栏下从侧栏点中了隐藏成员：将其切入可见栏，不改成员名单
          setDeskState((prev) =>
            revealHiddenDeskMember(prev, activeId, projection.space.visibleCount),
          );
          setFocusedPaneId(activeId);
          return;
        }
      }

      const targetVisible = projection.visibleMemberIds;
      if (targetVisible.length >= 2 && !sameIdList(visiblePaneIds, targetVisible)) {
        const keepFocus =
          activeChanged && targetVisible.includes(activeId)
            ? activeId
            : targetVisible.includes(focusedId)
              ? focusedId
              : targetVisible[0]!;
        if (activeId !== targetVisible[0]) {
          setActiveId(targetVisible[0]!);
        }
        setExtraPaneIds(targetVisible.slice(1));
        setFocusedPaneId(keepFocus);
      }
      return;
    }

    // 列表模式（用户主动切列表或窗口宽度仅够 1 栏）：只收起额外分屏栏，保持成员后台运行
    if (visiblePaneIds.length > 1) {
      setExtraPaneIds([]);
      setFocusedPaneId(null);
    }
  }, [
    activeId,
    focusedId,
    deskState.memberPaneIds,
    projection,
    plainSplit,
    plainSplitActive,
    visiblePaneIds,
    setActiveId,
    setExtraPaneIds,
    setFocusedPaneId,
  ]);

  // 持久化真实成员名单与视图状态（不因窄窗或切列表而覆盖丢掉隐藏成员）
  const hadPersistedRef = useRef(Boolean(initialPersistedLayout));
  useEffect(() => {
    if (!projection.deskExists) {
      if (hadPersistedRef.current) {
        hadPersistedRef.current = false;
        savePersistedDeskLayout(null);
      }
      return;
    }
    hadPersistedRef.current = true;
    const keptMeta: Record<string, Omit<DeskPaneConfig, "tabId">> = {};
    for (const tid of deskState.memberPaneIds) {
      if (paneMeta[tid]) keptMeta[tid] = paneMeta[tid];
    }
    savePersistedDeskLayout({
      paneIds: [...deskState.memberPaneIds],
      paneOrder: [...deskState.paneOrder],
      viewMode: deskState.viewMode,
      ownerScopeKey: deskState.ownerScopeKey,
      mode,
      allowAllCommand,
      maxRounds,
      budgetUsd,
      paneWeights: normalizePaneWeights(
        paneWeights,
        Math.max(2, projection.visibleMemberIds.length || deskState.memberPaneIds.length),
      ),
      paneMeta: keptMeta,
    });
  }, [
    projection.deskExists,
    projection.visibleMemberIds.length,
    deskState,
    mode,
    allowAllCommand,
    maxRounds,
    budgetUsd,
    paneWeights,
    paneMeta,
  ]);

  const launchDesk = useCallback(
    (paneIds: readonly string[], cwdHint?: string | null) => {
      const ownerScopeKey =
        cwdHint && cwdHint.trim() && cwdHint.trim() !== "~"
          ? scopeForCwd(cwdHint)
          : paneIds[0]
            ? scopeForTabId(paneIds[0])
            : activeScopeKey;
      const next = launchDeskMembership({
        paneIds,
        ownerScopeKey,
        viewMode: "auto",
      });
      setPlainSplit(null);
      setDeskState(next);
      const proj = deriveDeskLayoutProjection({
        state: next,
        activeTabId: next.memberPaneIds[0] ?? activeId,
        activeTabScopeKey: ownerScopeKey,
        viewportWidth,
        rightPaneOpen,
        rightPaneWidth,
      });
      if (proj.visibleMemberIds.length >= 2) {
        setActiveId(proj.visibleMemberIds[0]!);
        setExtraPaneIds(proj.visibleMemberIds.slice(1));
        setFocusedPaneId(proj.visibleMemberIds[0]!);
      } else if (next.memberPaneIds[0]) {
        setActiveId(next.memberPaneIds[0]);
        setExtraPaneIds([]);
        setFocusedPaneId(null);
      }
    },
    [
      activeId,
      activeScopeKey,
      rightPaneOpen,
      rightPaneWidth,
      scopeForCwd,
      scopeForTabId,
      setActiveId,
      setExtraPaneIds,
      setFocusedPaneId,
      viewportWidth,
    ],
  );

  const joinMember = useCallback(
    (tabId: string, cwdHint?: string | null) => {
      const ownerScopeKey =
        deskState.ownerScopeKey ??
        (cwdHint ? scopeForCwd(cwdHint) : activeScopeKey);
      setPlainSplit(null);
      setDeskState((prev) =>
        joinMemberToDesk(prev, tabId, {
          visibleCount: projection.space.visibleCount,
          ownerScopeKey,
        }),
      );
      setFocusedPaneId(tabId);
    },
    [
      activeScopeKey,
      deskState.ownerScopeKey,
      projection.space.visibleCount,
      scopeForCwd,
      setFocusedPaneId,
    ],
  );

  const maxVisiblePanes = projection.space.maxVisiblePanes;
  const latestRef = useRef({ tabs, statuses, codingOverviews, workspaces, deskState, maxVisiblePanes });
  latestRef.current = { tabs, statuses, codingOverviews, workspaces, deskState, maxVisiblePanes };
  const joinSplitTabs = useCallback(
    async (leftTabId: string, rightTabId: string) => {
      // 先读到最新工作副本再判断归属：副本目录在项目外，认不出会把同项目误当成两个项目
      const rows = await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null);
      if (Array.isArray(rows)) setWorkspaces(rows);
      const now = latestRef.current;
      const scopeOf = (tabId: string) => {
        const tab = now.tabs.find((t) => t.id === tabId);
        return resolveScopeKeyForTab({
          cwd: now.statuses[tabId]?.cwd ?? tab?.initialCwd ?? "",
          reuseKey: tab?.reuseKey ?? null,
          projectPaths: useAppStore.getState().projectPaths,
          workspaces: Array.isArray(rows) ? rows : now.workspaces,
          codingOverviews: now.codingOverviews,
          isWindows: IS_WINDOWS,
        });
      };
      const ownerScopeKey = scopeOf(leftTabId);
      if (leftTabId === rightTabId) return;
      const showPlain = (note: string) => {
        setPlainSplit([leftTabId, rightTabId]);
        setActiveId(leftTabId);
        setExtraPaneIds([rightTabId]);
        toast(note, "info");
      };
      if (scopeOf(rightTabId) !== ownerScopeKey) {
        showPlain("这两段对话属于不同项目，只并排查看，不共享材料，也不加入同一协作组");
      } else {
        const plan = planSplitPair(now.deskState, leftTabId, rightTabId, ownerScopeKey, now.maxVisiblePanes);
        if (plan.kind === "desk") {
          setPlainSplit(null);
          setDeskState(plan.state);
        } else {
          showPlain(
            plan.reason === "desk_full"
              ? "协作桌已满，这两段只并排查看，协作成员不变"
              : "窗口放不下整张协作桌，先只并排这两段，协作成员不变",
          );
        }
      }
      setFocusedPaneId(rightTabId);
    },
    [setActiveId, setExtraPaneIds, setFocusedPaneId, toast],
  );

  const removeMember = useCallback(
    (tabId: string) => {
      if (plainSplit && plainSplitActive) {
        setPlainSplit(null);
        setExtraPaneIds([]);
        setFocusedPaneId(null);
        setActiveId(plainSplit[0] === tabId ? plainSplit[1] : plainSplit[0]);
        return;
      }
      const next = removeMemberFromDesk(deskState, tabId);
      setDeskState(next);
      if (next.memberPaneIds.length < 2) {
        const keepActive =
          activeId === tabId
            ? (deskState.memberPaneIds.find((id) => id !== tabId) ?? activeId)
            : activeId;
        setActiveId(keepActive);
        onExitDesk();
        toast("已从协作桌移出，剩余不足 2 位，已结束协作（所有对话保留在侧栏）", "info");
        return;
      }
      toast("已从协作桌移出该对话（会话仍在侧栏继续运行）", "info");
    },
    [activeId, deskState, onExitDesk, plainSplit, plainSplitActive, setActiveId, setExtraPaneIds, setFocusedPaneId, toast],
  );

  const exitDeskHard = useCallback(() => {
    const outcome = computeExitDeskOutcome({
      state: deskState,
      activeTabId: activeId,
      focusedTabId: focusedId,
    });
    setDeskState(outcome.nextState);
    if (outcome.nextActiveId && outcome.nextActiveId !== activeId) {
      setActiveId(outcome.nextActiveId);
    }
    savePersistedDeskLayout(null);
    hadPersistedRef.current = false;
    onExitDesk();
  }, [activeId, deskState, focusedId, onExitDesk, setActiveId]);

  const handleChangeViewMode = useCallback(
    (nextMode: SpaceViewMode) => {
      if (!projection.deskExists) return;
      const focusMember =
        focusedId && deskState.memberPaneIds.includes(focusedId)
          ? focusedId
          : (projection.visibleMemberIds[0] ?? deskState.memberPaneIds[0] ?? activeId);
      const nextState = setDeskViewMode(deskState, nextMode);
      setDeskState(nextState);
      const nextProj = deriveDeskLayoutProjection({
        state: nextState,
        activeTabId: focusMember,
        activeTabScopeKey: deskState.ownerScopeKey ?? activeScopeKey,
        viewportWidth,
        rightPaneOpen,
        rightPaneWidth,
      });
      if (nextProj.space.listMode) {
        if (focusMember && focusMember !== activeId) setActiveId(focusMember);
        setExtraPaneIds([]);
        setFocusedPaneId(null);
        toast(
          `已切为列表视图（${deskState.memberPaneIds.length} 位成员继续运行，在途消息与审批保持不变）`,
          "info",
        );
      } else {
        if (nextProj.visibleMemberIds[0]) {
          setActiveId(nextProj.visibleMemberIds[0]);
        }
        setExtraPaneIds(nextProj.visibleMemberIds.slice(1));
        setFocusedPaneId(focusMember);
        toast(`已切回多栏视图（${deskState.memberPaneIds.length} 位成员）`, "info");
      }
    },
    [
      activeId,
      activeScopeKey,
      deskState,
      focusedId,
      projection.deskExists,
      projection.visibleMemberIds,
      rightPaneOpen,
      rightPaneWidth,
      setActiveId,
      setExtraPaneIds,
      setFocusedPaneId,
      toast,
      viewportWidth,
    ],
  );

  const handleToggleViewMode = useCallback(() => {
    const next = toggleDeskViewMode(deskState, projection.space.listMode);
    handleChangeViewMode(next.viewMode);
  }, [deskState, projection.space.listMode, handleChangeViewMode]);

  const handleSwapPanes = useCallback(
    (tabIdA: string, tabIdB: string) => {
      setDeskState((prev) => swapDeskPaneOrder(prev, tabIdA, tabIdB));
      setFocusedPaneId(tabIdA);
    },
    [setFocusedPaneId],
  );

  const handleRevealHiddenMember = useCallback(
    (hiddenTabId: string) => {
      if (!deskState.memberPaneIds.includes(hiddenTabId)) return;
      if (projection.space.listMode) {
        setActiveId(hiddenTabId);
        setFocusedPaneId(null);
        return;
      }
      const replaceTarget =
        focusedId &&
        projection.visibleMemberIds.includes(focusedId) &&
        focusedId !== projection.visibleMemberIds[0]
          ? focusedId
          : null;
      setDeskState((prev) =>
        revealHiddenDeskMember(prev, hiddenTabId, projection.space.visibleCount, replaceTarget),
      );
      setFocusedPaneId(hiddenTabId);
    },
    [
      deskState.memberPaneIds,
      focusedId,
      projection.space.listMode,
      projection.space.visibleCount,
      projection.visibleMemberIds,
      setActiveId,
      setFocusedPaneId,
    ],
  );

  useEffect(
    () =>
      subscribeSplitWithSubsession(({ anchorTabId, targetTabId }) => {
        void joinSplitTabs(anchorTabId, targetTabId);
      }),
    [joinSplitTabs],
  );

  const sameScopePeerTabIds = useMemo(() => {
    const anchor = focusedId || activeId;
    if (!activeScopeKey || !anchor) return [];
    const seen = new Set<string>([anchor]);
    const peers: string[] = [];
    for (const t of tabs) {
      if (seen.has(t.id)) continue;
      if (scopeForTabId(t.id) === activeScopeKey) {
        seen.add(t.id);
        peers.push(t.id);
      }
    }
    return peers;
  }, [activeId, activeScopeKey, focusedId, scopeForTabId, tabs]);

  const quickSplitPeers = useCallback(() => {
    const anchor = focusedId || activeId;
    if (!anchor || sameScopePeerTabIds.length === 0) return;
    launchDesk([anchor, ...sameScopePeerTabIds.slice(0, 2)]);
  }, [activeId, focusedId, launchDesk, sameScopePeerTabIds]);

  return {
    deskState,
    projection,
    activeScopeKey,
    scopeForCwd,
    scopeForTabId,
    launchDesk,
    joinMember,
    joinSplitTabs,
    removeMember,
    exitDeskHard,
    handleToggleViewMode,
    handleChangeViewMode,
    handleSwapPanes,
    handleRevealHiddenMember,
    sameScopePeerCount: sameScopePeerTabIds.length,
    quickSplitPeers,
    plainSplitActive,
  };
}
