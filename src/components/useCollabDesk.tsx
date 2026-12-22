import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { CostAccountingSummaryDto } from "../cost-accounting";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, samePath } from "../path-utils";
import { useAppStore } from "../store";
import {
  buildDeskPaneSnapshots,
  isDeliveryTargetSessionMatch,
  type DeskSavedGrant,
} from "../collab-desk-membership";
import {
  checkIndependentReviewForwardAllowed,
  reviewStageLabel,
  type UnifiedMessageRecordDto,
} from "../independent-review";
import { classifyCacheImpact, requestDeskTierChange } from "../space-layout";
import CollabDeskBar, { pendingForTab, questionForTab } from "./CollabDeskBar";
import CollabDeskPaneHead, { CollabDeskSlimStrip } from "./CollabDeskPaneHead";
import { executeDeskLaunch } from "./CollabDeskLauncher";
import { CollabDeskModalsHost } from "./CollabMenuButton";
import { UndeliveredMessagesBanner } from "./IndependentReviewPanel";
import { useCollabDeskGrid } from "./useCollabDeskGrid";
import { useCollabDeskLayout } from "./useCollabDeskLayout";
import PlainSplitPaneHead from "./PlainSplitPaneHead";
import {
  useCollabDeskBrokerSync,
  useCollabDeskMessaging,
} from "./useCollabDeskMessaging";
import { useCollabDeskWatchdog } from "./useCollabDeskWatchdog";
import { useIndependentReview } from "./useIndependentReview";
import type { NativePermissionMode, SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  buildDeskBriefingPrompt,
  buildDeskSummaryMarkdown,
  buildManualForwardText,
  buildPaneRoleBriefing,
  dedupeDeskAlias,
  DEFAULT_DESK_MAX_ROUNDS,
  defaultPaneAlias,
  formatDeskQuestionForCommander,
  MAX_DESK_PANES,
  type DeskActiveDelivery,
  type DeskHistoryEntry,
  type DeskMode,
  type DeskPaneConfig,
  type DeskPaneSnapshot,
  type DeskPendingDelivery,
  type DeskPendingQuestion,
  type PersistedDeskDeliveryDto,
  type SavedDeskPreset,
} from "../collab-desk";
import {
  equalPaneWeights,
  findPaneListeningPort,
  normalizePaneWeights,
  type DeskPaneGitStat,
  type PersistedDeskLayout,
} from "../collab-desk-layout";
import type { CodingOverviewDto, PortInfoDto } from "../types";

const EMPTY_USED_TABS: ReadonlySet<string> = new Set();

interface TabLite {
  id: string;
  initialAgentId?: string | null;
  initialTitle?: string | null;
  initialCwd?: string | null;
  initialModel?: string | null;
  effort?: string | null;
  permission?: "discuss" | "write_tree";
  readonly?: boolean;
  permissionMode?: NativePermissionMode | null;
  nativeMode?: boolean;
  reviewLifecycle?: string | null;
  runId?: string | null;
  reuseKey?: string | null;
}

type DeskPaneMetaEntry = Omit<DeskPaneConfig, "tabId"> & { blindReviewId?: string | null };
type AddDeskTabFn = (init: {
  cwd?: string;
  agentId?: string;
  profileId?: string;
  model?: string;
  effort?: string | null;
  title?: string;
  permission?: "discuss" | "write_tree";
  readonly?: boolean;
  permissionMode?: NativePermissionMode | null;
  nativeMode?: boolean;
}) => string;

/** 多栏协作桌控制器 Hook（挂在 TerminalPage，同步全桌快照、跨栏投递、独立会审与统一送达）。 */
export function useCollabDesk({
  activeId,
  focusedId,
  visiblePaneIds,
  tabs,
  statuses,
  sessionByTab,
  activeCwd,
  codingOverviews = [],
  rightPaneOpen = false,
  rightPaneWidth,
  initialPersistedLayout,
  launcherOpen,
  presetRequest,
  onOpenLauncher,
  onCloseLauncher,
  onExitDesk,
  onInspectPaneBranch,
  bgPorts = [],
  fsChangeTick = 0,
  onOpenPort,
  onInterruptPane,
  onRelaunchPaneModel,
  getPaneModels,
  addTab,
  setActiveId,
  setExtraPaneIds,
  setFocusedPaneId,
  setChatSurfaceForTabs,
  sendRawToTab,
  prefillToTab,
  toast,
}: {
  activeId: string;
  focusedId: string;
  visiblePaneIds: readonly string[];
  tabs: readonly TabLite[];
  statuses: Record<string, TabStatus>;
  sessionByTab: Record<string, SessionLinkState>;
  activeCwd: string;
  codingOverviews?: readonly CodingOverviewDto[];
  rightPaneOpen?: boolean;
  rightPaneWidth?: number;
  initialPersistedLayout?: PersistedDeskLayout | null;
  launcherOpen: boolean;
  presetRequest?: { preset: SavedDeskPreset; cwd: string } | null;
  onOpenLauncher: () => void;
  onCloseLauncher: () => void;
  onExitDesk: () => void;
  onInspectPaneBranch: (tabId: string) => void;
  bgPorts?: readonly PortInfoDto[];
  /** 文件监听/提交后递增，静置协作桌据此顺手刷新 `+增 -删` 徽章而无需定时空跑 */
  fsChangeTick?: number;
  onOpenPort?: (url: string) => void;
  onInterruptPane?: (tabId: string) => void;
  onRelaunchPaneModel?: (tabId: string, nextModel: string) => void;
  getPaneModels?: (tabId: string) => readonly string[];
  addTab: AddDeskTabFn;
  setActiveId: (id: string) => void;
  setExtraPaneIds: (ids: string[]) => void;
  setFocusedPaneId: (id: string | null) => void;
  setChatSurfaceForTabs: (ids: string[]) => void;
  sendRawToTab: (tabId: string, text: string) => Promise<string | null>;
  prefillToTab: (tabId: string, text: string) => void;
  toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
}) {
  const syncRevisionRef = useRef(0);
  const [grants, setGrants] = useState<Record<string, DeskSavedGrant>>({});
  const [deskId, setDeskId] = useState(() => `desk-${Date.now()}`);
  const [mode, setMode] = useState<DeskMode>(() => initialPersistedLayout?.mode ?? "confirm");
  const [allowAllCommand, setAllowAllCommand] = useState(
    () => initialPersistedLayout?.allowAllCommand ?? false,
  );
  const [paused, setPaused] = useState(false);
  const [roundCount, setRoundCount] = useState(0);
  const [maxRounds, setMaxRounds] = useState(
    () => initialPersistedLayout?.maxRounds ?? DEFAULT_DESK_MAX_ROUNDS,
  );
  const [budgetUsd, setBudgetUsd] = useState<number | null>(
    () => initialPersistedLayout?.budgetUsd ?? null,
  );
  const [deskCostUsd, setDeskCostUsd] = useState<number | null>(null);
  const [deskCostSummary, setDeskCostSummary] = useState<CostAccountingSummaryDto | null>(null);
  const [paneMeta, setPaneMeta] = useState<Record<string, DeskPaneMetaEntry>>(
    () => initialPersistedLayout?.paneMeta ?? {},
  );
  const [paneWeights, setPaneWeights] = useState<number[]>(() =>
    normalizePaneWeights(initialPersistedLayout?.paneWeights, Math.max(2, visiblePaneIds.length)),
  );
  const projectPaths = useAppStore((s) => s.projectPaths);
  const effectiveProjectRoot = useMemo(() => {
    if (!activeCwd || activeCwd === "~") return null;
    let best: string | null = null;
    for (const p of projectPaths) {
      if (samePath(activeCwd, p, IS_WINDOWS) || pathWithin(activeCwd, p, IS_WINDOWS)) {
        if (!best || p.length > best.length) best = p;
      }
    }
    return best ?? activeCwd;
  }, [activeCwd, projectPaths]);

  const {
    deskState,
    projection,
    launchDesk,
    joinMember,
    joinSplitTabs,
    removeMember,
    exitDeskHard,
    handleToggleViewMode,
    handleChangeViewMode,
    handleSwapPanes,
    handleRevealHiddenMember,
    sameScopePeerCount,
    quickSplitPeers, plainSplitActive,
  } = useCollabDeskLayout({
    activeId,
    focusedId,
    visiblePaneIds,
    tabs,
    statuses,
    codingOverviews,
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
  });

  const effectiveMembers = deskState.memberPaneIds;
  const deskActive = projection.deskExists;
  const inCurrentScope = projection.inCurrentScope;
  const listMode = deskActive && projection.space.listMode;
  const [zoomedTabId, setZoomedTabId] = useState<string | null>(null);
  const [autoBranches, setAutoBranches] = useState<Record<string, string>>({});
  const [paneStats, setPaneStats] = useState<Record<string, DeskPaneGitStat>>({});
  const [statRefreshSeq, setStatRefreshSeq] = useState(0);
  const [pendingDeliveries, setPendingDeliveries] = useState<DeskPendingDelivery[]>([]);
  const [openQuestions, setOpenQuestions] = useState<DeskPendingQuestion[]>([]);
  const [interruptedDeliveries, setInterruptedDeliveries] = useState<PersistedDeskDeliveryDto[]>([]);
  const [activeDeliveries, setActiveDeliveries] = useState<DeskActiveDelivery[]>([]);
  const [history, setHistory] = useState<DeskHistoryEntry[]>([]);
  const [summaryModal, setSummaryModal] = useState<{ open: boolean; exitMode: boolean }>({
    open: false,
    exitMode: false,
  });
  const [savingSummary, setSavingSummary] = useState(false);

  // 已经附带过协作桌环境说明的栏位（栏位列表变化时清空，保证指挥栏拿到最新同伴名单）
  const briefedKeyRef = useRef<Set<string>>(new Set());
  const roleBriefedRef = useRef<Set<string>>(new Set());
  const completedIdsRef = useRef<Set<string>>(new Set());
  const deskIdRef = useRef(deskId);
  deskIdRef.current = deskId;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const memberPaneIdsRef = useRef(effectiveMembers);
  memberPaneIdsRef.current = effectiveMembers;
  const pendingDeliveriesRef = useRef(pendingDeliveries);
  pendingDeliveriesRef.current = pendingDeliveries;
  const activeDeliveriesRef = useRef(activeDeliveries);
  activeDeliveriesRef.current = activeDeliveries;
  const paneSnapshotsRef = useRef<DeskPaneSnapshot[]>([]);
  const paneMetaRef = useRef(paneMeta);
  paneMetaRef.current = paneMeta;
  const sessionByTabRef = useRef(sessionByTab);
  sessionByTabRef.current = sessionByTab;
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  const sendRawRef = useRef(sendRawToTab);
  sendRawRef.current = sendRawToTab;
  const deliveryOutcomeRef = useRef<((rec: UnifiedMessageRecordDto) => void) | null>(null);

  const { clearReplyBuffers, resetDeliveredReplies } = useCollabDeskMessaging({
    deskActive,
    deskIdRef,
    pausedRef,
    memberPaneIdsRef,
    paneSnapshotsRef,
    paneMetaRef,
    roleBriefedRef,
    completedIdsRef,
    statuses,
    statusesRef,
    sessionByTab,
    sessionByTabRef,
    sendRawRef,
    activeDeliveries,
    setActiveDeliveries,
    setPendingDeliveries,
    setOpenQuestions,
    setHistory,
    setRoundCount,
    setStatRefreshSeq,
    onDeliveryOutcome: (rec) => deliveryOutcomeRef.current?.(rec),
    toast,
  });

  // 新进入协作桌时重置轮次与暂停态，并给每个栏位补全默认昵称和主指挥身份（第 1 栏默认为主指挥）
  const prevActiveRef = useRef(deskActive && Boolean(initialPersistedLayout));
  useEffect(() => {
    if (deskActive && !prevActiveRef.current) {
      setBlindRevealed(false);
      setDeskId(`desk-${Date.now()}`);
      setPaused(false);
      setRoundCount(0);
      setMaxRounds(DEFAULT_DESK_MAX_ROUNDS);
      setPendingDeliveries([]);
      setOpenQuestions([]);
      setActiveDeliveries([]);
      setDeskCostUsd(null);
      setDeskCostSummary(null);
      setHistory([]);
      setAutoBranches({});
      setZoomedTabId(null);
      briefedKeyRef.current.clear();
      completedIdsRef.current.clear();
      resetDeliveredReplies();
    } else if (!deskActive && prevActiveRef.current) {
      setPendingDeliveries([]);
      setOpenQuestions([]);
      setActiveDeliveries([]);
      setDeskCostUsd(null);
      setDeskCostSummary(null);
      setHistory([]);
      setAutoBranches({});
      setZoomedTabId(null);
      briefedKeyRef.current.clear();
      clearReplyBuffers();
    }
    prevActiveRef.current = deskActive;
  }, [deskActive, clearReplyBuffers, resetDeliveredReplies]);

  useEffect(() => {
    if (!deskActive) {
      setInterruptedDeliveries([]);
      return;
    }
    void invoke<PersistedDeskDeliveryDto[]>("desk_list_interrupted_deliveries")
      .then((items) => {
        if (Array.isArray(items)) setInterruptedDeliveries(items);
      })
      .catch(() => {});
  }, [deskActive]);

  const resumeInterruptedDeliveries = useCallback(async () => {
    const items = [...interruptedDeliveries];
    let okCount = 0;
    const remaining: PersistedDeskDeliveryDto[] = [];
    for (const item of items) {
      try {
        await invoke<string>("desk_requeue_interrupted_delivery", { id: item.id });
        okCount += 1;
      } catch (e) {
        remaining.push(item);
        toast(`恢复「${item.fromAlias} → ${item.targetAlias}」失败：${String(e)}`, "warning");
      }
    }
    setInterruptedDeliveries(remaining);
    if (okCount > 0) {
      toast(`已重新派发 ${okCount} 张未完跨栏派活单`, "info");
    }
  }, [interruptedDeliveries, toast]);

  const dismissInterruptedDeliveries = useCallback(() => {
    setInterruptedDeliveries([]);
    void invoke("desk_clear_interrupted_deliveries", { ids: null }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!deskActive || !inCurrentScope || listMode || visiblePaneIds.length < 2) return;
    setPaneWeights((prev) =>
      prev.length === visiblePaneIds.length ? prev : equalPaneWeights(visiblePaneIds.length),
    );
    setZoomedTabId((cur) => (cur && visiblePaneIds.includes(cur) ? cur : null));
  }, [deskActive, inCurrentScope, listMode, visiblePaneIds]);

  // 栏位集合变化时，为新入桌的栏位补默认昵称与指挥权（左栏默认主指挥），并清掉已离桌目标栏的陈旧派发
  const paneIdsKey = effectiveMembers.join(",");
  useEffect(() => {
    if (!deskActive) return;
    briefedKeyRef.current.clear();
    const keepSet = new Set(effectiveMembers);
    setPendingDeliveries((prev) =>
      prev.some((d) => !keepSet.has(d.targetTabId))
        ? prev.filter((d) => keepSet.has(d.targetTabId))
        : prev,
    );
    setActiveDeliveries((prev) =>
      prev.some((d) => !keepSet.has(d.targetTabId))
        ? prev.filter((d) => keepSet.has(d.targetTabId))
        : prev,
    );
    setOpenQuestions((prev) =>
      prev.some((q) => !keepSet.has(q.fromTabId) || !keepSet.has(q.targetTabId))
        ? prev.filter((q) => keepSet.has(q.fromTabId) && keepSet.has(q.targetTabId))
        : prev,
    );
    setPaneMeta((prev) => {
      let changed = false;
      const next = { ...prev };
      const usedAliases = Object.entries(prev)
        .filter(([id]) => effectiveMembers.includes(id))
        .map(([, m]) => m.alias);
      effectiveMembers.forEach((tid, idx) => {
        if (!next[tid]) {
          const tab = tabs.find((x) => x.id === tid);
          const st = statusesRef.current[tid];
          const sess = sessionByTabRef.current[tid];
          const agentId = sess?.agentId ?? st?.agentId ?? tab?.initialAgentId;
          const title = st?.title ?? tab?.initialTitle;
          const alias = defaultPaneAlias(agentId, title, usedAliases);
          usedAliases.push(alias);
          next[tid] = { alias, canCommand: idx === 0, branch: null };
          changed = true;
        }
      });
      // 确保至少第 1 栏有指挥权（避免关闭旧左栏后全桌无人可指挥）
      const anyCommander = effectiveMembers.some((tid) => next[tid]?.canCommand && !next[tid]?.blind);
      const fallback = effectiveMembers.find((tid) => next[tid] && !next[tid].blind);
      if (!anyCommander && fallback) {
        next[fallback] = { ...next[fallback], canCommand: true };
        changed = true;
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deskActive, paneIdsKey]);

  const [blindRevealed, setBlindRevealed] = useState(false);
  const [submittedReviewerTabs, setSubmittedReviewerTabs] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const paneSnapshots: DeskPaneSnapshot[] = useMemo(
    () =>
      buildDeskPaneSnapshots({
        deskActive,
        inCurrentScope,
        deskId,
        blindRevealed,
        memberPaneIds: effectiveMembers,
        visiblePaneIds,
        tabs,
        statuses,
        sessionByTab,
        paneMeta,
        autoBranches,
        grants,
        submittedReviewerTabIds: submittedReviewerTabs,
      }),
    [
      deskActive,
      inCurrentScope,
      deskId,
      blindRevealed,
      effectiveMembers,
      visiblePaneIds,
      tabs,
      statuses,
      sessionByTab,
      paneMeta,
      autoBranches,
      grants,
      submittedReviewerTabs,
    ],
  );

  paneSnapshotsRef.current = paneSnapshots;
  useCollabDeskBrokerSync({
    deskActive,
    deskId,
    mode,
    allowAllCommand,
    paused,
    roundCount,
    maxRounds,
    budgetUsd,
    statRefreshSeq,
    fsChangeTick,
    paneSnapshots,
    paneSnapshotsRef,
    syncRevisionRef,
    setDeskCostUsd,
    setDeskCostSummary,
    setAutoBranches,
    setPaneStats,
  });

  const {
    resetWatchdog,
    handleInterruptPane,
    handleSwitchModelRetry,
    getPaneWatchdog,
  } = useCollabDeskWatchdog({
    deskActive,
    visiblePaneIds: effectiveMembers,
    paneSnapshots,
    statuses,
    sessionByTab,
    activeDeliveriesRef,
    completedIdsRef,
    setActiveDeliveries,
    sendRawRef,
    prefillToTab,
    onInterruptPane,
    onRelaunchPaneModel,
    toast,
  });

  useEffect(() => {
    if (!deskActive) resetWatchdog();
  }, [deskActive, resetWatchdog]);

  // 指挥栏在协作桌中发出首句时，自动附带 5 行协作桌环境简报（一次），让它立刻认得同伴昵称与命令；
  // 带有专家团岗位说明的非指挥栏，首次收到用户消息时也附带 1 行岗位职责。
  const wrapOutgoingPrompt = useCallback(
    (tabId: string, rawText: string): string => {
      if (!deskActive || !inCurrentScope) return rawText;
      const snaps = paneSnapshotsRef.current;
      const meSnap = snaps.find((p) => p.tabId === tabId);
      if (!meSnap) return rawText;
      const meta = paneMetaRef.current[tabId];
      if (!allowAllCommand && !meSnap.canCommand) {
        if (meta?.roleInstruction && !roleBriefedRef.current.has(tabId)) {
          roleBriefedRef.current.add(tabId);
          return `${buildPaneRoleBriefing(meSnap.alias, meta.roleInstruction)}${rawText}`;
        }
        return rawText;
      }
      const key = `${deskId}:${tabId}`;
      if (briefedKeyRef.current.has(key)) return rawText;
      const brief = buildDeskBriefingPrompt(
        {
          tabId: meSnap.tabId,
          alias: meSnap.alias,
          canCommand: meSnap.canCommand,
          branch: meSnap.branch,
          roleInstruction: meta?.roleInstruction ?? null,
        },
        snaps,
        mode,
        allowAllCommand,
        IS_WINDOWS,
      );
      if (!brief) return rawText;
      briefedKeyRef.current.add(key);
      if (meta?.roleInstruction) roleBriefedRef.current.add(tabId);
      return `${brief}${rawText}`;
    },
    [deskActive, inCurrentScope, deskId, mode, allowAllCommand],
  );

  const applyPaneMetaBatch = useCallback(
    (
      entries: Array<{
        tabId: string;
        alias: string;
        canCommand: boolean;
        blind?: boolean;
        blindReviewId?: string | null;
        branch?: string | null;
        roleInstruction?: string | null;
      }>,
      nextMode: DeskMode,
      nextAllowAll: boolean,
      cwdHint?: string | null,
      explicitDeskId?: string | null,
    ) => {
      prevActiveRef.current = true;
      setBlindRevealed(false);
      setDeskId(explicitDeskId || `desk-${Date.now()}`);
      setMode(nextMode);
      setAllowAllCommand(nextAllowAll);
      setPaused(false);
      setRoundCount(0);
      setMaxRounds(DEFAULT_DESK_MAX_ROUNDS);
      setPendingDeliveries([]);
      setOpenQuestions([]);
      setActiveDeliveries([]);
      setDeskCostUsd(null);
      setDeskCostSummary(null);
      setHistory([]);
      setAutoBranches({});
      briefedKeyRef.current.clear();
      roleBriefedRef.current.clear();
      completedIdsRef.current.clear();
      resetDeliveredReplies();
      setPaneMeta((prev) => {
        const next = { ...prev };
        for (const e of entries) {
          next[e.tabId] = {
            alias: e.alias,
            canCommand: !e.blind && e.canCommand,
            blind: e.blind,
            blindReviewId: e.blindReviewId ?? null,
            branch: e.branch ?? null,
            roleInstruction: e.roleInstruction ?? null,
          };
        }
        return next;
      });
      launchDesk(entries.map((e) => e.tabId), cwdHint ?? activeCwd);
    },
    [activeCwd, launchDesk, resetDeliveredReplies],
  );

  const renamePane = useCallback(
    (tabId: string, nextAlias: string) => {
      const clean = nextAlias.trim();
      if (!clean) return;
      const otherAliases = paneSnapshotsRef.current
        .filter((p) => p.tabId !== tabId)
        .map((p) => p.alias);
      const unique = dedupeDeskAlias(clean, otherAliases);
      if (unique !== clean) {
        toast(`昵称「${clean}」与同桌其他栏位重名，已自动改为「${unique}」`, "info");
      }
      briefedKeyRef.current.clear();
      setPaneMeta((prev) => {
        const cur = prev[tabId] ?? { alias: unique, canCommand: false, branch: null };
        return { ...prev, [tabId]: { ...cur, alias: unique, customAlias: true } };
      });
    },
    [toast],
  );

  const togglePaneCommand = useCallback((tabId: string) => {
    briefedKeyRef.current.clear();
    setAllowAllCommand(false);
    setPaneMeta((prev) => {
      const cur = prev[tabId] ?? { alias: "对话", canCommand: false, branch: null };
      return cur.blind ? prev : { ...prev, [tabId]: { ...cur, canCommand: !cur.canCommand } };
    });
  }, []);

  const changeMaxRounds = useCallback((nextCap: number) => {
    setMaxRounds(nextCap);
    setPaused(false);
  }, []);

  const changeBudgetUsd = useCallback((nextUsd: number | null) => {
    setBudgetUsd(nextUsd && nextUsd > 0 ? nextUsd : null);
    setPaused(false);
  }, []);

  // 真在当前协作桌显式新增一位成员对话（保留现有各栏与成员完全不动）
  const addOnePane = useCallback(() => {
    if (effectiveMembers.length >= MAX_DESK_PANES) return;
    const newId = addTab({
      cwd: activeCwd || "~",
      nativeMode: true,
    });
    setChatSurfaceForTabs([newId]);
    joinMember(newId, activeCwd);
  }, [activeCwd, addTab, effectiveMembers.length, joinMember, setChatSurfaceForTabs]);

  const handleJoinCurrentTab = useCallback(() => {
    if (!activeId || effectiveMembers.includes(activeId) || effectiveMembers.length >= MAX_DESK_PANES) {
      return;
    }
    joinMember(activeId, activeCwd);
    toast("已将当前对话加入协作桌", "success");
  }, [activeCwd, activeId, effectiveMembers, joinMember, toast]);

  const togglePause = useCallback(() => {
    const next = !pausedRef.current;
    setPaused(next);
    if (next) {
      setPendingDeliveries([]);
      setOpenQuestions([]);
      setActiveDeliveries([]);
      setDeskCostUsd(null);
      setDeskCostSummary(null);
      clearReplyBuffers();
      void invoke("desk_stop_all", { reason: "用户点击了协作桌总暂停" }).catch(() => {});
    }
  }, [clearReplyBuffers]);

  const rejectDelivery = useCallback((deliveryId: string) => {
    setPendingDeliveries((prev) => prev.filter((d) => d.deliveryId !== deliveryId));
    setRoundCount((c) => Math.max(0, c - 1));
    void invoke("desk_reject_delivery", { deliveryId, reason: null }).catch(() => {});
  }, []);

  const approveDelivery = useCallback((deliveryId: string, editedMessage?: string) => {
    const pending = pendingDeliveriesRef.current.find((d) => d.deliveryId === deliveryId);
    if (pending) {
      const targetSnap = paneSnapshotsRef.current.find((p) => p.tabId === pending.targetTabId);
      if (!targetSnap || !isDeliveryTargetSessionMatch(pending, targetSnap)) {
        rejectDelivery(deliveryId);
        toast("接收会话已变更运行身份或代次，旧待放行指令已拒绝，请重新派发", "warning");
        return;
      }
    }
    void invoke("desk_approve_delivery", {
      deliveryId,
      editedMessage: editedMessage ?? null,
    }).catch((e) => toast(`放行失败：${String(e)}`, "error"));
  }, [rejectDelivery, toast]);

  const answerQuestion = useCallback(
    (questionId: string, answer: string) => {
      void invoke("desk_answer_question", {
        questionId,
        answer,
        answeredBy: "用户",
      }).catch((e) => toast(`答复提问失败：${String(e)}`, "error"));
    },
    [toast],
  );

  const forwardQuestionToCommander = useCallback(
    (q: DeskPendingQuestion) => {
      setOpenQuestions((prev) =>
        prev.map((x) => (x.questionId === q.questionId ? { ...x, forwarded: true } : x)),
      );
      const prompt = formatDeskQuestionForCommander(q, IS_WINDOWS);
      void sendRawRef.current(q.targetTabId, prompt).then((err) => {
        if (err) toast(`转交提问给「${q.targetAlias}」失败：${err}`, "error");
      });
    },
    [toast],
  );

  const manualForward = useCallback(
    (fromTabId: string, targetTabId: string, action: "send" | "prefill", intent: "review" | "work" | "plain") => {
      const fromSnap = paneSnapshotsRef.current.find((p) => p.tabId === fromTabId);
      const targetSnap = paneSnapshotsRef.current.find((p) => p.tabId === targetTabId);
      if (fromSnap?.blindReviewRound && targetSnap?.blindReviewRound && !fromSnap.blindSubmitted) {
        toast("两席交卷并揭晓后，才能把结果转给另一位盲审专家。", "info");
        return;
      }
      const reply = fromSnap?.lastReply ?? "";
      if (!reply) {
        toast("当前栏位还没有可转发的助手回复", "warning");
        return;
      }
      const text = buildManualForwardText(fromSnap?.alias ?? "同伴", reply, intent);
      void checkIndependentReviewForwardAllowed(deskIdRef.current, fromTabId, targetTabId, text)
        .then(() => {
          if (action === "prefill") prefillToTab(targetTabId, text);
          else void sendRawRef.current(targetTabId, text).then((err) => err && toast(`转发失败：${err}`, "error"));
        })
        .catch((err) => toast(String(err), "warning"));
    },
    [prefillToTab, toast],
  );

  const openTabRows = useMemo(
    () =>
      tabs.map((t) => ({
        id: t.id,
        title: statuses[t.id]?.title ?? t.initialTitle ?? "终端",
        agentId: sessionByTab[t.id]?.agentId ?? statuses[t.id]?.agentId ?? t.initialAgentId,
        cwd: statuses[t.id]?.cwd ?? t.initialCwd,
        runId: statuses[t.id]?.runId ?? t.runId ?? null,
        reuseKey: t.reuseKey ?? null,
      })),
    [tabs, statuses, sessionByTab],
  );

  const indReview = useIndependentReview({
    projectRoot: effectiveProjectRoot,
    activeCwd,
    deskActive,
    deskId,
    inCurrentScope,
    memberPaneIds: effectiveMembers,
    openTabRows,
    statuses,
    sessionByTab,
    addTab,
    setChatSurfaceForTabs,
    joinMember,
    applyPaneMetaBatch,
    changeMaxRounds,
    changeBudgetUsd,
    handleChangeViewMode,
    sendRawToTab,
    prefillToTab,
    fallbackMainTabId: focusedId || activeId,
    toast,
  });
  deliveryOutcomeRef.current = indReview.recordDeliveryOutcomeLocal;
  useEffect(() => {
    setSubmittedReviewerTabs(indReview.submittedReviewerTabIds);
  }, [indReview.submittedReviewerTabIds]);

  const interruptPaneAndRecord = useCallback(
    (tabId: string) => {
      indReview.notifyTabInterrupted(tabId);
      handleInterruptPane(tabId);
    },
    [handleInterruptPane, indReview],
  );

  // 切换「先放行 / 自动」仅改 Rust 放行门控，绝不清空 briefedKeyRef（避免给用户下一句重复注入简报）
  const handleModeChange = useCallback((nextMode: DeskMode) => {
    setMode(nextMode);
  }, []);

  const handleToggleAllowAll = useCallback(() => {
    if (!paneSnapshotsRef.current.some((pane) => pane.blindReviewRound)) setAllowAllCommand((v) => !v);
  }, []);

  const adjudicatePaneTierChange = useCallback(
    async (tabId: string, requestedTier: string, requestedEffort?: string | null) => {
      const snap = paneSnapshotsRef.current.find((p) => p.tabId === tabId);
      if (!snap) return false;
      const generation = snap.generation ?? 1;
      const runId = snap.runId ?? null;
      const badge = classifyCacheImpact({
        fromEffort: snap?.effort ?? null,
        toEffort: requestedEffort ?? snap?.effort ?? null,
        permissionChanged: (snap?.permissionTier ?? "discuss") !== requestedTier,
      });
      try {
        const v = await requestDeskTierChange({
          tabId,
          expectedRunId: runId,
          expectedGeneration: generation,
          expectedGrantRevision: snap?.grantRevision ?? 1,
          requestedTier,
          requestedEffort: requestedEffort ?? null,
          modelChanged: false,
          acceptanceLocked: false,
        });
        if (v.accepted) {
          setGrants((previous) => ({
            ...previous,
            [tabId]: { deskId, generation, runId, revision: v.newGrantRevision, tier: v.effective },
          }));
        }
        toast(
          v.accepted
            ? `已原子生效权限 ${v.effective}（${badge.label}）`
            : v.rejectionReason || "改档被后端拒绝",
          v.accepted ? "success" : "warning",
        );
        return v.accepted;
      } catch (e) {
        toast(`改档判定失败：${String(e)}`, "error");
        return false;
      }
    },
    [deskId, toast],
  );

  const handleRequestExitDesk = useCallback(() => {
    if (history.length === 0) {
      exitDeskHard();
      return;
    }
    setSummaryModal({ open: true, exitMode: true });
  }, [history.length, exitDeskHard]);

  const handleOpenSummaryPreview = useCallback(() => {
    setSummaryModal({ open: true, exitMode: false });
  }, []);

  const handleSaveSummaryNote = useCallback(
    async (markdown: string, shouldExit: boolean) => {
      setSavingSummary(true);
      try {
        const savedPath = await invoke<string>("desk_save_summary_note", {
          cwd: activeCwd || null,
          content: markdown,
        });
        toast(`已保存协作桌决策纪要：${savedPath}`, "success");
        setSummaryModal({ open: false, exitMode: false });
        if (shouldExit) exitDeskHard();
      } catch (e) {
        toast(`保存决策纪要失败：${String(e)}`, "error");
      } finally {
        setSavingSummary(false);
      }
    },
    [activeCwd, exitDeskHard, toast],
  );

  const summaryMarkdown = useMemo(
    () =>
      summaryModal.open
        ? buildDeskSummaryMarkdown({
            panes: paneSnapshots,
            history,
            roundCount,
            costUsd: deskCostUsd,
            costSummary: deskCostSummary,
          })
        : "",
    [summaryModal.open, paneSnapshots, history, roundCount, deskCostUsd, deskCostSummary],
  );

  const {
    focusPane,
    toggleZoomPane,
    getPaneBox,
    renderDividers,
    layoutKeyToken,
  } = useCollabDeskGrid({
    deskActive: (deskActive && inCurrentScope) || plainSplitActive,
    visiblePaneIds,
    paneWeights,
    setPaneWeights,
    zoomedTabId,
    setZoomedTabId,
    setFocusedPaneId,
    onRevealHidden: handleRevealHiddenMember,
  });

  const awaitingPanes = useMemo(
    () => paneSnapshots.filter((p) => p.awaitingConfirm).map((p) => ({ tabId: p.tabId, alias: p.alias })),
    [paneSnapshots],
  );

  const hiddenMemberItems = useMemo(
    () =>
      projection.hiddenMemberIds
        .map((tid) => paneSnapshots.find((p) => p.tabId === tid))
        .filter((p): p is DeskPaneSnapshot => Boolean(p))
        .map((p) => ({
          tabId: p.tabId,
          alias: p.alias,
          model: p.model,
          running: p.running,
          busy: p.busy,
          awaitingConfirm: p.awaitingConfirm,
        })),
    [projection.hiddenMemberIds, paneSnapshots],
  );

  const memberTabRows = useMemo(
    () =>
      effectiveMembers.map((tid) => {
        const snap = paneSnapshots.find((p) => p.tabId === tid);
        const tab = tabs.find((x) => x.id === tid);
        return {
          id: tid,
          title: snap?.alias ?? statuses[tid]?.title ?? tab?.initialTitle ?? "对话",
        };
      }),
    [effectiveMembers, paneSnapshots, statuses, tabs],
  );

  const focusedSnap = useMemo(
    () => paneSnapshots.find((p) => p.tabId === focusedId) ?? null,
    [paneSnapshots, focusedId],
  );

  const legacyBlindPanes = paneSnapshots.filter(
    (p) => p.blindReviewRound && !p.blindReviewRound.startsWith("rev-"),
  );
  const blindEntries = legacyBlindPanes.map((pane) => ({
    tabId: pane.tabId,
    alias: pane.alias,
    submitted: Boolean(pane.lastReply && !pane.busy),
    summary: pane.lastReply,
  }));
  const barNode = inCurrentScope ? (
    <CollabDeskBar
      paneCount={effectiveMembers.length}
      blindEntries={blindEntries}
      blindRevealed={blindRevealed}
      onRevealBlind={() => setBlindRevealed(true)}
      singleModelWarning={
        legacyBlindPanes.length >= 2 &&
        new Set(legacyBlindPanes.map((pane) => pane.agentId)).size < 2
      }
      activeReview={indReview.activeReview}
      onOpenReviewPanel={() => indReview.setPanelOpen(true)}
      undeliveredRecords={indReview.visibleUndelivered}
      onDismissUndelivered={indReview.dismissUndelivered}
      listMode={listMode}
      viewMode={deskState.viewMode}
      hiddenMembers={hiddenMemberItems}
      canJoinCurrentTab={
        Boolean(activeId) &&
        !effectiveMembers.includes(activeId) &&
        effectiveMembers.length < MAX_DESK_PANES
      }
      focusedBusy={Boolean(focusedSnap?.busy)}
      onToggleViewMode={handleToggleViewMode}
      onChangeViewMode={handleChangeViewMode}
      onSelectHiddenMember={handleRevealHiddenMember}
      onJoinCurrentTab={handleJoinCurrentTab}
      onStopFocusedTask={
        onInterruptPane && focusedSnap ? () => interruptPaneAndRecord(focusedSnap.tabId) : undefined
      }
      mode={mode}
      allowAllCommand={allowAllCommand}
      paused={paused}
      roundCount={roundCount}
      maxRounds={maxRounds}
      budgetUsd={budgetUsd}
      costUsd={deskCostUsd}
      costSummary={deskCostSummary}
      pendingCount={pendingDeliveries.length}
      openQuestions={openQuestions}
      interruptedDeliveries={interruptedDeliveries}
      awaitingPanes={awaitingPanes}
      activeDeliveries={activeDeliveries}
      history={history}
      onModeChange={handleModeChange}
      onToggleAllowAll={handleToggleAllowAll}
      onChangeMaxRounds={changeMaxRounds}
      onChangeBudgetUsd={changeBudgetUsd}
      onTogglePause={togglePause}
      onFocusPane={focusPane}
      onResumeInterrupted={resumeInterruptedDeliveries}
      onDismissInterrupted={dismissInterruptedDeliveries}
      onAddPane={addOnePane}
      onOpenLauncher={onOpenLauncher}
      onOpenSummary={handleOpenSummaryPreview}
      onExitDesk={handleRequestExitDesk}
    />
  ) : indReview.visibleUndelivered.length > 0 ? (
    <UndeliveredMessagesBanner
      records={indReview.visibleUndelivered}
      onDismiss={indReview.dismissUndelivered}
    />
  ) : null;

  const launcherNode = (
    <CollabDeskModalsHost
      launcherOpen={launcherOpen || Boolean(presetRequest)}
      defaultCwd={presetRequest?.cwd ?? activeCwd}
      initialPreset={presetRequest?.preset}
      openTabs={openTabRows}
      currentPaneIds={
        inCurrentScope && effectiveMembers.length >= 2
          ? effectiveMembers
          : activeId
            ? [activeId]
            : []
      }
      initialMode={mode}
      initialAllowAll={allowAllCommand}
      onCloseLauncher={onCloseLauncher}
      onLaunchPreset={(plan) =>
        executeDeskLaunch(plan, {
          openTabs: openTabRows,
          addTab,
          setActiveId,
          setExtraPaneIds,
          setFocusedPaneId,
          setChatSurfaceForTabs,
          applyPaneMetaBatch,
          toast,
        })
      }
      summaryOpen={summaryModal.open}
      summaryExitMode={summaryModal.exitMode}
      summaryMarkdown={summaryMarkdown}
      savingSummary={savingSummary}
      onCloseSummary={() => setSummaryModal({ open: false, exitMode: false })}
      onExitWithoutSave={() => {
        setSummaryModal({ open: false, exitMode: false });
        exitDeskHard();
      }}
      onSaveSummary={handleSaveSummaryNote}
      onCopySummarySuccess={() => toast("已复制本桌决策纪要到剪贴板", "info")}
      primaryModalOpen={indReview.modalState.open}
      primaryAction={indReview.modalState.action}
      projectRoot={effectiveProjectRoot}
      anchorTabId={focusedId || activeId}
      currentDeskMemberIds={inCurrentScope ? effectiveMembers : []}
      onChangePrimaryAction={indReview.openPrimaryActionModal}
      onClosePrimaryModal={indReview.closePrimaryActionModal}
      onSubmitJoinExisting={indReview.handleJoinExisting}
      onSubmitInviteModel={indReview.handleInviteModel}
      onSubmitIndependentReview={indReview.handleStartIndependentReview}
      reviewPanelOpen={indReview.panelOpen}
      reviewRecords={indReview.reviews}
      selectedReviewId={indReview.selectedReviewId}
      deliveries={indReview.deliveries}
      onSelectReview={indReview.setSelectedReviewId}
      onCloseReviewPanel={() => indReview.setPanelOpen(false)}
      onAuthorizeStage={indReview.handleAuthorizeStage}
      onSaveOutcome={indReview.handleSaveOutcome}
      onWithdrawDelivery={indReview.handleWithdrawDelivery}
      onInsertToMainComposer={indReview.handleInsertToMainComposer}
      onReviewUpdated={indReview.upsertReviewInState}
      consultHistoryOpen={indReview.consultHistoryOpen}
      onCloseConsultHistory={() => indReview.setConsultHistoryOpen(false)}
    />
  );

  const renderPaneHead = (tabId: string, paneIdx: number, focused: boolean) => {
    if (plainSplitActive) return <PlainSplitPaneHead title={statuses[tabId]?.title || `栏 ${paneIdx + 1}`} cwd={statuses[tabId]?.cwd ?? null} onClose={() => removeMember(tabId)} />;
    const snap = paneSnapshots.find((p) => p.tabId === tabId);
    const wd = getPaneWatchdog(tabId, Boolean(snap?.busy), Boolean(snap?.awaitingConfirm));
    const swapTarget =
      visiblePaneIds.length >= 2
        ? visiblePaneIds[paneIdx === 0 ? 1 : paneIdx - 1]
        : undefined;
    return (
      <CollabDeskPaneHead
        tabId={tabId}
        paneIndex={paneIdx}
        focused={focused}
        alias={snap?.alias ?? (statuses[tabId]?.title || `栏 ${paneIdx + 1}`)}
        canCommand={snap?.canCommand ?? false}
        allowAllCommand={allowAllCommand}
        branch={snap?.branch ?? null}
        gitStat={paneStats[tabId] ?? null}
        listeningPort={findPaneListeningPort(snap?.cwd, bgPorts, IS_WINDOWS)}
        busy={Boolean(snap?.busy)}
        awaitingConfirm={Boolean(snap?.awaitingConfirm)}
        busySince={wd.busySince}
        lastProgressAt={wd.lastProgressAt}
        stalled={wd.stalled}
        zoomed={zoomedTabId === tabId}
        currentModel={snap?.model ?? ""}
        availableModels={getPaneModels ? getPaneModels(tabId) : []}
        allTabs={memberTabRows}
        usedTabIds={EMPTY_USED_TABS}
        peers={paneSnapshots
          .filter((p) => p.tabId !== tabId)
          .map((p) => ({ tabId: p.tabId, alias: p.alias }))}
        hasLatestReply={Boolean(snap?.lastReply)}
        pendingDelivery={pendingForTab(pendingDeliveries, tabId)}
        pendingQuestion={questionForTab(openQuestions, tabId)}
        onSelectTab={(nextId) => handleSwapPanes(tabId, nextId)}
        onSwapPane={swapTarget ? () => handleSwapPanes(tabId, swapTarget) : undefined}
        onRenameAlias={(nextAlias) => renamePane(tabId, nextAlias)}
        onToggleCommand={() => togglePaneCommand(tabId)}
        onToggleZoom={() => toggleZoomPane(tabId)}
        onManualForward={(targetId, action, intent) =>
          manualForward(tabId, targetId, action, intent)
        }
        onApproveDelivery={approveDelivery}
        onRejectDelivery={rejectDelivery}
        onAnswerQuestion={answerQuestion}
        onForwardQuestionToAgent={forwardQuestionToCommander}
        onInterruptPane={onInterruptPane ? () => interruptPaneAndRecord(tabId) : undefined}
        onSwitchModelRetry={
          onRelaunchPaneModel ? (nextModel) => handleSwitchModelRetry(tabId, nextModel) : undefined
        }
        onInspectBranch={() => onInspectPaneBranch(tabId)}
        onOpenPort={onOpenPort}
        onClosePane={() => removeMember(tabId)}
      />
    );
  };

  const renderSlimStrip = (tabId: string, paneIdx: number) => {
    const snap = paneSnapshots.find((p) => p.tabId === tabId);
    const wd = getPaneWatchdog(tabId, Boolean(snap?.busy), Boolean(snap?.awaitingConfirm));
    return (
      <CollabDeskSlimStrip
        tabId={tabId}
        alias={snap?.alias ?? (statuses[tabId]?.title || `栏 ${paneIdx + 1}`)}
        canCommand={allowAllCommand || (snap?.canCommand ?? false)}
        busy={Boolean(snap?.busy)}
        awaitingConfirm={Boolean(snap?.awaitingConfirm)}
        stalled={wd.stalled}
        hasPendingDelivery={Boolean(pendingForTab(pendingDeliveries, tabId))}
        onFocusZoom={() => {
          setFocusedPaneId(tabId);
          setZoomedTabId(tabId);
        }}
        onRestoreGrid={() => setZoomedTabId(null)}
      />
    );
  };

  return {
    wrapOutgoingPrompt,
    barNode,
    launcherNode,
    renderPaneHead,
    renderSlimStrip,
    getPaneBox,
    renderDividers,
    layoutKeyToken,
    memberPaneIds: effectiveMembers, inCurrentScope, listMode, toggleViewMode: handleToggleViewMode,
    quickSplitPeerCount: sameScopePeerCount, quickSplitPeers, removeMember,
    joinSplitTabs,
    interruptPane: interruptPaneAndRecord,
    requestExitDesk: handleRequestExitDesk,
    adjudicatePaneTierChange,
    openPrimaryActionModal: indReview.openPrimaryActionModal,
    openReviewPanel: () => indReview.setPanelOpen(true),
    openConsultHistory: () => indReview.setConsultHistoryOpen(true),
    legacyConsultCount: indReview.legacyConsultCount,
    reviewRecordCount: indReview.reviews.length,
    activeReview: indReview.activeReview,
    activeReviewStageLabel: indReview.activeReview
      ? reviewStageLabel(indReview.activeReview.stage)
      : null,
    sendUnifiedMessage: indReview.sendUnifiedMessage,
    deliveries: indReview.deliveries,
  };
}
