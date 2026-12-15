import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import { classifyCacheImpact, isPendingReviewReadonly, requestDeskTierChange, toggleListVsMultiLayout } from "../space-layout";
import CollabDeskBar, { pendingForTab, questionForTab } from "./CollabDeskBar";
import CollabDeskPaneHead, { CollabDeskSlimStrip } from "./CollabDeskPaneHead";
import CollabDeskLauncher, { executeDeskLaunch } from "./CollabDeskLauncher";
import CollabDeskSummaryModal from "./CollabDeskSummaryModal";
import { useCollabDeskGrid } from "./useCollabDeskGrid";
import { useCollabDeskMessaging } from "./useCollabDeskMessaging";
import { useCollabDeskWatchdog } from "./useCollabDeskWatchdog";
import type { NativePermissionMode, SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  buildDeskBriefingPrompt,
  buildDeskSummaryMarkdown,
  buildManualForwardText,
  buildPaneRoleBriefing,
  dedupeDeskAlias,
  DEFAULT_DESK_MAX_ROUNDS,
  defaultPaneAlias,
  detectPaneQuotaBlock,
  extractLatestAssistantReply,
  formatDeskQuestionForCommander,
  MAX_DESK_PANES,
  type DeskActiveDelivery,
  type DeskHistoryEntry,
  type DeskMode,
  type DeskPaneConfig,
  type DeskPaneSnapshot,
  type DeskPendingDelivery,
  type DeskPendingQuestion,
  type DeskStateSnapshot,
  type PersistedDeskDeliveryDto,
  type SavedDeskPreset,
} from "../collab-desk";
import {
  equalPaneWeights,
  findPaneListeningPort,
  normalizePaneWeights,
  savePersistedDeskLayout,
  type DeskPaneGitStat,
  type PersistedDeskLayout,
} from "../collab-desk-layout";
import type { PortInfoDto } from "../types";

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
}

/**
 * 多栏协作桌控制器 Hook（挂在 TerminalPage，避免继续撑大 6900+ 行的 TerminalPage.tsx）：
 * - 维护协作桌控制状态（放行/自动档、指挥权、暂停、轮次上限、每栏昵称）；
 * - 实时同步全桌快照到 Rust `desk_broker.rs`；
 * - 监听 `desk:delivery-pending` / `desk:deliver`，把跨栏指令立刻投递进目标真实对话；
 * - 盯住目标栏回合完成，第一时间抽取真实最终回复并回传 `desk_complete_delivery` 唤醒指挥栏。
 */
export function useCollabDesk({
  visiblePaneIds,
  tabs,
  statuses,
  sessionByTab,
  activeCwd,
  initialPersistedLayout,
  launcherOpen,
  presetRequest,
  onOpenLauncher,
  onCloseLauncher,
  onExitDesk,
  onSwitchPaneTab,
  onClosePaneAt,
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
  visiblePaneIds: readonly string[];
  tabs: readonly TabLite[];
  statuses: Record<string, TabStatus>;
  sessionByTab: Record<string, SessionLinkState>;
  activeCwd: string;
  initialPersistedLayout?: PersistedDeskLayout | null;
  launcherOpen: boolean;
  presetRequest?: { preset: SavedDeskPreset; cwd: string } | null;
  onOpenLauncher: () => void;
  onCloseLauncher: () => void;
  onExitDesk: () => void;
  onSwitchPaneTab: (paneIdx: number, nextTabId: string) => void;
  onClosePaneAt: (tabId: string) => void;
  onInspectPaneBranch: (tabId: string) => void;
  bgPorts?: readonly PortInfoDto[];
  /** 文件监听/提交后递增，静置协作桌据此顺手刷新 `+增 -删` 徽章而无需定时空跑 */
  fsChangeTick?: number;
  onOpenPort?: (url: string) => void;
  onInterruptPane?: (tabId: string) => void;
  onRelaunchPaneModel?: (tabId: string, nextModel: string) => void;
  getPaneModels?: (tabId: string) => readonly string[];
  addTab: (init: {
    cwd?: string;
    agentId?: string;
    profileId?: string;
    model?: string;
    effort?: string | null;
    title?: string;
    permission?: "discuss" | "write_tree";
    permissionMode?: NativePermissionMode | null;
    nativeMode?: boolean;
  }) => string;
  setActiveId: (id: string) => void;
  setExtraPaneIds: (ids: string[]) => void;
  setFocusedPaneId: (id: string | null) => void;
  setChatSurfaceForTabs: (ids: string[]) => void;
  sendRawToTab: (tabId: string, text: string) => Promise<string | null>;
  prefillToTab: (tabId: string, text: string) => void;
  toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
}) {
  // M2b（R08 / R13）：协作桌成员名单与当前屏幕可见栏解耦——切回列表视图绝不失活、不丢成员/指挥权/在途投递
  const [memberPaneIds, setMemberPaneIds] = useState<string[]>(() =>
    initialPersistedLayout && initialPersistedLayout.paneIds.length >= 2
      ? initialPersistedLayout.paneIds
      : [],
  );
  const syncRevisionRef = useRef(0);
  const [grants, setGrants] = useState<Record<string, {
    deskId: string; generation: number; runId: string | null; revision: number; tier: string;
  }>>({});

  useEffect(() => {
    const liveIds = new Set(tabs.map((t) => t.id));
    setMemberPaneIds((prev) => {
      const kept = prev.filter((id) => liveIds.has(id));
      if (visiblePaneIds.length >= 2) {
        const merged = [...kept];
        for (const vid of visiblePaneIds) {
          if (liveIds.has(vid) && !merged.includes(vid)) merged.push(vid);
        }
        if (merged.length === prev.length && merged.every((x, i) => x === prev[i])) return prev;
        return merged;
      }
      if (kept.length === prev.length && kept.every((x, i) => x === prev[i])) return prev;
      return kept;
    });
  }, [tabs, visiblePaneIds]);

  const effectiveMembers = memberPaneIds.length >= 2 ? memberPaneIds : visiblePaneIds;
  const deskActive = effectiveMembers.length >= 2;
  const listMode = deskActive && visiblePaneIds.length < 2;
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
  const [paneMeta, setPaneMeta] = useState<Record<string, Omit<DeskPaneConfig, "tabId">>>(
    () => initialPersistedLayout?.paneMeta ?? {},
  );
  const [paneWeights, setPaneWeights] = useState<number[]>(() =>
    normalizePaneWeights(
      initialPersistedLayout?.paneWeights,
      Math.max(2, visiblePaneIds.length),
    ),
  );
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
  const visiblePaneIdsRef = useRef(effectiveMembers);
  visiblePaneIdsRef.current = effectiveMembers;
  const activeDeliveriesRef = useRef(activeDeliveries);
  activeDeliveriesRef.current = activeDeliveries;
  const paneMetaRef = useRef(paneMeta);
  paneMetaRef.current = paneMeta;
  const sessionByTabRef = useRef(sessionByTab);
  sessionByTabRef.current = sessionByTab;
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  const sendRawRef = useRef(sendRawToTab);
  sendRawRef.current = sendRawToTab;

  const { clearReplyBuffers, resetDeliveredReplies } = useCollabDeskMessaging({
    deskActive,
    deskIdRef,
    pausedRef,
    visiblePaneIdsRef,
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
      setHistory([]);
      setAutoBranches({});
      setZoomedTabId(null);
      briefedKeyRef.current.clear();
      clearReplyBuffers();
      savePersistedDeskLayout(null);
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
    if (!deskActive || listMode) return;
    setPaneWeights((prev) =>
      prev.length === visiblePaneIds.length ? prev : equalPaneWeights(visiblePaneIds.length),
    );
    setZoomedTabId((cur) => (cur && visiblePaneIds.includes(cur) ? cur : null));
  }, [deskActive, listMode, visiblePaneIds]);

  // 持久化当前活跃协作桌布局元数据（不含任何密钥或聊天正文），关窗或热重启自动原地复桌
  useEffect(() => {
    if (!deskActive || listMode) return;
    const keptMeta: Record<string, Omit<DeskPaneConfig, "tabId">> = {};
    for (const tid of visiblePaneIds) {
      if (paneMeta[tid]) keptMeta[tid] = paneMeta[tid];
    }
    savePersistedDeskLayout({
      paneIds: [...visiblePaneIds],
      mode,
      allowAllCommand,
      maxRounds,
      budgetUsd,
      paneWeights: normalizePaneWeights(paneWeights, visiblePaneIds.length),
      paneMeta: keptMeta,
    });
  }, [deskActive, listMode, visiblePaneIds, mode, allowAllCommand, maxRounds, budgetUsd, paneWeights, paneMeta]);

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
  const paneSnapshots: DeskPaneSnapshot[] = useMemo(() => {
    if (!deskActive) return [];
    const seenAliases: string[] = [];
    return effectiveMembers.map((tid, idx) => {
      const tab = tabs.find((x) => x.id === tid);
      const st = statuses[tid];
      const sess = sessionByTab[tid];
      const isRunning = Boolean(st?.running);
      // 未启动（开局前）优先读 launchPick（在空栏右下角换 Agent / 换模型立刻生效）；
      // 运行中（中途换模型）优先读实时观测 modelSeen / status.model / launchModel
      const agentId = isRunning
        ? (st?.agentId ?? sess?.agentId ?? tab?.initialAgentId ?? "claude-code")
        : (sess?.launchPick?.agentId ?? sess?.agentId ?? st?.agentId ?? tab?.initialAgentId ?? "claude-code");
      const meta = paneMeta[tid];
      const autoAlias = defaultPaneAlias(agentId, st?.title ?? tab?.initialTitle, seenAliases);
      const alias =
        !isRunning && !meta?.customAlias && sess?.launchPick?.agentId && sess.launchPick.agentId !== tab?.initialAgentId
          ? autoAlias
          : (meta?.alias || autoAlias);
      seenAliases.push(alias);
      const model = isRunning
        ? (st?.modelSeen || st?.model || st?.launchModel || sess?.launchPick?.model || tab?.initialModel || "")
        : (sess?.launchPick?.model || st?.model || st?.launchModel || tab?.initialModel || "");
      const cwd = st?.cwd ?? tab?.initialCwd ?? "";
      const busy = Boolean(
        st?.attention === "working" ||
          sess?.pendingReply ||
          sess?.channel?.turn?.status === "running",
      );
      const awaitingConfirm = Boolean(
        st?.attention === "confirm" ||
          sess?.channel?.turn?.status === "awaiting_approval",
      );
      const branch = meta?.branch ?? autoBranches[tid] ?? null;
      const reviewReadonly = isPendingReviewReadonly(tab?.reviewLifecycle);
      const runId = st?.runId ?? tab?.runId ?? null;
      const generation = st?.startedAt ?? 1;
      const saved = grants[tid];
      const grant = saved?.deskId === deskId && saved.generation === generation && saved.runId === runId ? saved : null;
      const permissionTier =
        reviewReadonly || tab?.readonly
          ? "discuss"
          : (grant?.tier ?? (tab?.permission === "discuss" ? "discuss" : tab?.permissionMode ?? "ask"));
      const nativeMode = sess?.channel?.kind
        ? ["acp", "claude-native", "codex", "opencode", "qwen"].includes(sess.channel.kind)
        : tab?.nativeMode !== false;
      const isolatedWorktree = Boolean(
        meta?.branch || (branch && branch.startsWith("desk/")),
      );
      const profileId = isRunning
        ? (st?.profileId || null)
        : (sess?.launchPick?.profileId || st?.profileId || null);
      const sessionId = sess?.sessionId ?? st?.sessionId ?? null;
      const quotaBlocked = detectPaneQuotaBlock({
        connIssue: sess?.connIssue ?? null,
        quotaLimitHint: sess?.quotaLimitHint ?? null,
      });
      return {
        tabId: tid,
        alias,
        canCommand: !meta?.blind && (meta?.canCommand ?? idx === 0),
        blindReviewRound: meta?.blind ? deskId : null,
        blindSubmitted: Boolean(meta?.blind && blindRevealed),
        agentId,
        model,
        effort: sess?.launchPick?.effort ?? tab?.effort ?? null,
        cwd,
        branch,
        permissionTier,
        nativeMode,
        isolatedWorktree,
        profileId,
        sessionId,
        quotaBlocked,
        running: isRunning,
        busy,
        awaitingConfirm,
        lastReply: extractLatestAssistantReply(sess?.conv ?? []),
        visible: visiblePaneIds.includes(tid),
        runId,
        generation,
        grantRevision: grant?.revision ?? 1,
        reviewReadonly,
      };
    });
  }, [deskActive, effectiveMembers, visiblePaneIds, tabs, statuses, sessionByTab, paneMeta, autoBranches, deskId, blindRevealed, grants]);

  const paneSnapshotsRef = useRef(paneSnapshots);
  paneSnapshotsRef.current = paneSnapshots;

  // 把最新协作桌状态同步给 Rust `desk_broker.rs`：
  // - 栏位运行中（busy）不因流式正文长度变化高频同步，只在回合结束（busy 变 false）后一次性送出最终回复；
  // - 完工事件（statRefreshSeq）与文件监听（fsChangeTick）按需拉新 `+add -del` 徽章，静置不漏刷也不空跑。
  const syncSignature = useMemo(() => {
    if (!deskActive) return "inactive";
    return JSON.stringify({
      deskId,
      mode,
      allowAllCommand,
      paused,
      roundCount,
      maxRounds,
      budgetUsd,
      statRefreshSeq,
      fsChangeTick,
      panes: paneSnapshots.map((p) => [
        p.tabId,
        p.alias,
        p.canCommand,
        p.blindReviewRound,
        p.blindSubmitted,
        p.agentId,
        p.model,
        p.cwd,
        p.branch,
        p.permissionTier,
        p.visible,
        p.runId,
        p.generation,
        p.grantRevision,
        p.reviewReadonly,
        p.nativeMode,
        p.isolatedWorktree,
        p.profileId,
        p.sessionId,
        p.quotaBlocked,
        p.running,
        p.busy,
        p.awaitingConfirm,
        p.busy ? -1 : p.lastReply.length,
      ]),
    });
  }, [deskActive, deskId, mode, allowAllCommand, paused, roundCount, maxRounds, budgetUsd, statRefreshSeq, fsChangeTick, paneSnapshots]);

  useEffect(() => {
    const state: DeskStateSnapshot = deskActive
      ? {
          active: true,
          deskId,
          mode,
          allowAllCommand,
          paused,
          roundCount,
          maxRounds,
          budgetUsd,
          syncRevision: ++syncRevisionRef.current,
          panes: paneSnapshotsRef.current,
        }
      : {
          active: false,
          deskId: "",
          mode: "confirm",
          allowAllCommand: false,
          paused: false,
          roundCount: 0,
          maxRounds: DEFAULT_DESK_MAX_ROUNDS,
          syncRevision: ++syncRevisionRef.current,
          panes: [],
        };
    const delay = deskActive ? 160 : 0;
    const t = window.setTimeout(() => {
      void invoke<{
        paneBranches?: Record<string, string>;
        paneStats?: Record<string, DeskPaneGitStat>;
        costUsd?: number | null;
      }>("desk_sync_state", { state })
        .then((info) => {
          if (!deskActive) return;
          if (typeof info?.costUsd === "number" && info.costUsd > 0) {
            setDeskCostUsd(info.costUsd);
          } else {
            setDeskCostUsd(null);
          }
          const map = info?.paneBranches;
          if (map) {
            setAutoBranches((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const [k, v] of Object.entries(map)) {
                if (v && next[k] !== v) {
                  next[k] = v;
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
          if (info?.paneStats) {
            const nextStats = info.paneStats;
            setPaneStats((prev) => {
              const prevKeys = Object.keys(prev);
              const nextKeys = Object.keys(nextStats);
              if (
                prevKeys.length === nextKeys.length &&
                nextKeys.every(
                  (k) => prev[k]?.add === nextStats[k]?.add && prev[k]?.del === nextStats[k]?.del,
                )
              ) {
                return prev;
              }
              return nextStats;
            });
          }
        })
        .catch(() => {});
    }, delay);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncSignature]);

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
      if (!deskActive) return rawText;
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
    [deskActive, deskId, mode, allowAllCommand],
  );

  const applyPaneMetaBatch = useCallback(
    (
      entries: Array<{
        tabId: string;
        alias: string;
        canCommand: boolean;
        blind?: boolean;
        branch?: string | null;
        roleInstruction?: string | null;
      }>,
      nextMode: DeskMode,
      nextAllowAll: boolean,
    ) => {
      setDeskId(`desk-${Date.now()}`);
      setMode(nextMode);
      setAllowAllCommand(nextAllowAll);
      setPaused(false);
      setRoundCount(0);
      setMaxRounds(DEFAULT_DESK_MAX_ROUNDS);
      setPendingDeliveries([]);
      setOpenQuestions([]);
      setActiveDeliveries([]);
      setDeskCostUsd(null);
      setHistory([]);
      setAutoBranches({});
      briefedKeyRef.current.clear();
      roleBriefedRef.current.clear();
      completedIdsRef.current.clear();
      setPaneMeta((prev) => {
        const next = { ...prev };
        for (const e of entries) {
          next[e.tabId] = {
            alias: e.alias,
            canCommand: !e.blind && e.canCommand,
            blind: e.blind,
            branch: e.branch ?? null,
            roleInstruction: e.roleInstruction ?? null,
          };
        }
        return next;
      });
    },
    [],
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

  // 真在当前协作桌右侧新增一栏独立对话（保留现有各栏完全不动）
  const addOnePane = useCallback(() => {
    if (visiblePaneIds.length >= MAX_DESK_PANES) return;
    const newId = addTab({
      cwd: activeCwd || "~",
      nativeMode: true,
    });
    setChatSurfaceForTabs([newId]);
    setExtraPaneIds([...visiblePaneIds.slice(1), newId]);
    setFocusedPaneId(newId);
  }, [activeCwd, addTab, setChatSurfaceForTabs, setExtraPaneIds, setFocusedPaneId, visiblePaneIds]);

  const togglePause = useCallback(() => {
    const next = !pausedRef.current;
    setPaused(next);
    if (next) {
      setPendingDeliveries([]);
      setOpenQuestions([]);
      setActiveDeliveries([]);
      setDeskCostUsd(null);
      clearReplyBuffers();
      void invoke("desk_stop_all", { reason: "用户点击了协作桌总暂停" }).catch(() => {});
    }
  }, [clearReplyBuffers]);

  const approveDelivery = useCallback((deliveryId: string, editedMessage?: string) => {
    void invoke("desk_approve_delivery", {
      deliveryId,
      editedMessage: editedMessage ?? null,
    }).catch((e) => toast(`放行失败：${String(e)}`, "error"));
  }, [toast]);

  const rejectDelivery = useCallback((deliveryId: string) => {
    setPendingDeliveries((prev) => prev.filter((d) => d.deliveryId !== deliveryId));
    setRoundCount((c) => Math.max(0, c - 1));
    void invoke("desk_reject_delivery", { deliveryId, reason: null }).catch(() => {});
  }, []);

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
      if (action === "prefill") {
        prefillToTab(targetTabId, text);
      } else {
        void sendRawRef.current(targetTabId, text).then((err) => {
          if (err) toast(`转发失败：${err}`, "error");
        });
      }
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
      })),
    [tabs, statuses, sessionByTab],
  );

  // 切换「先放行 / 自动」仅改 Rust 放行门控，绝不清空 briefedKeyRef（避免给用户下一句重复注入简报）
  const handleModeChange = useCallback((nextMode: DeskMode) => {
    setMode(nextMode);
  }, []);

  const handleToggleAllowAll = useCallback(() => {
    if (!paneSnapshotsRef.current.some((pane) => pane.blindReviewRound)) setAllowAllCommand((v) => !v);
  }, []);

  const exitDeskHard = useCallback(() => {
    setMemberPaneIds([]);
    onExitDesk();
  }, [onExitDesk]);

  const handleToggleViewMode = useCallback(() => {
    const activeTab = visiblePaneIds[0] ?? effectiveMembers[0] ?? "";
    const currentExtras = visiblePaneIds.slice(1);
    const res = toggleListVsMultiLayout({
      memberPaneIds: effectiveMembers,
      activeId: activeTab,
      currentExtraPaneIds: currentExtras,
    });
    setExtraPaneIds(res.nextExtraPaneIds);
    setFocusedPaneId(res.nextListMode ? null : activeTab);
    toast(
      res.nextListMode
        ? `已切回列表视图（${res.preservedMembers.length} 位协作桌成员后台保活、在途投递不丢）`
        : `已恢复多栏协作视图（${res.preservedMembers.length} 位成员）`,
      "info",
    );
  }, [effectiveMembers, visiblePaneIds, setExtraPaneIds, setFocusedPaneId, toast]);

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
          })
        : "",
    [summaryModal.open, paneSnapshots, history, roundCount, deskCostUsd],
  );

  const {
    focusPane,
    toggleZoomPane,
    getPaneBox,
    renderDividers,
    layoutKeyToken,
  } = useCollabDeskGrid({
    deskActive,
    visiblePaneIds,
    paneWeights,
    setPaneWeights,
    zoomedTabId,
    setZoomedTabId,
    setFocusedPaneId,
  });

  const awaitingPanes = useMemo(
    () => paneSnapshots.filter((p) => p.awaitingConfirm).map((p) => ({ tabId: p.tabId, alias: p.alias })),
    [paneSnapshots],
  );

  const blindPanes = paneSnapshots.filter((p) => p.blindReviewRound);
  const blindEntries = blindPanes.map((pane) => ({
    tabId: pane.tabId,
    alias: pane.alias,
    submitted: Boolean(pane.lastReply && !pane.busy),
    summary: pane.lastReply,
  }));
  const barNode = (
    <CollabDeskBar
      paneCount={effectiveMembers.length}
      blindEntries={blindEntries}
      blindRevealed={blindRevealed}
      onRevealBlind={() => setBlindRevealed(true)}
      singleModelWarning={blindPanes.length >= 2 && new Set(blindPanes.map((pane) => pane.agentId)).size < 2}
      listMode={listMode}
      onToggleViewMode={handleToggleViewMode}
      mode={mode}
      allowAllCommand={allowAllCommand}
      paused={paused}
      roundCount={roundCount}
      maxRounds={maxRounds}
      budgetUsd={budgetUsd}
      costUsd={deskCostUsd}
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
  );

  const launcherNode = (
    <>
      <CollabDeskLauncher
        open={launcherOpen || Boolean(presetRequest)}
        defaultCwd={presetRequest?.cwd ?? activeCwd}
        initialPreset={presetRequest?.preset}
        openTabs={openTabRows}
        currentPaneIds={visiblePaneIds}
        initialMode={mode}
        initialAllowAll={allowAllCommand}
        onClose={onCloseLauncher}
        onLaunch={(plan) =>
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
      />
      <CollabDeskSummaryModal
        open={summaryModal.open}
        initialMarkdown={summaryMarkdown}
        exitMode={summaryModal.exitMode}
        saving={savingSummary}
        onClose={() => setSummaryModal({ open: false, exitMode: false })}
        onExitWithoutSave={() => {
          setSummaryModal({ open: false, exitMode: false });
          exitDeskHard();
        }}
        onSave={handleSaveSummaryNote}
        onCopySuccess={() => toast("已复制本桌决策纪要到剪贴板", "info")}
      />
    </>
  );

  const renderPaneHead = (tabId: string, paneIdx: number, focused: boolean) => {
    const snap = paneSnapshots[paneIdx];
    const usedSet = new Set(visiblePaneIds);
    const wd = getPaneWatchdog(tabId, Boolean(snap?.busy), Boolean(snap?.awaitingConfirm));
    return (
      <CollabDeskPaneHead
        tabId={tabId}
        paneIndex={paneIdx}
        focused={focused}
        alias={snap?.alias ?? (statuses[tabId]?.title || `栏 ${paneIdx + 1}`)}
        canCommand={snap?.canCommand ?? paneIdx === 0}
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
        allTabs={openTabRows}
        usedTabIds={usedSet}
        peers={paneSnapshots
          .filter((p) => p.tabId !== tabId)
          .map((p) => ({ tabId: p.tabId, alias: p.alias }))}
        hasLatestReply={Boolean(snap?.lastReply)}
        pendingDelivery={pendingForTab(pendingDeliveries, tabId)}
        pendingQuestion={questionForTab(openQuestions, tabId)}
        onSelectTab={(nextId) => onSwitchPaneTab(paneIdx, nextId)}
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
        onInterruptPane={onInterruptPane ? () => handleInterruptPane(tabId) : undefined}
        onSwitchModelRetry={
          onRelaunchPaneModel ? (nextModel) => handleSwitchModelRetry(tabId, nextModel) : undefined
        }
        onInspectBranch={() => onInspectPaneBranch(tabId)}
        onOpenPort={onOpenPort}
        onClosePane={() => onClosePaneAt(tabId)}
      />
    );
  };

  const renderSlimStrip = (tabId: string, paneIdx: number) => {
    const snap = paneSnapshots[paneIdx];
    const wd = getPaneWatchdog(tabId, Boolean(snap?.busy), Boolean(snap?.awaitingConfirm));
    return (
      <CollabDeskSlimStrip
        tabId={tabId}
        alias={snap?.alias ?? (statuses[tabId]?.title || `栏 ${paneIdx + 1}`)}
        canCommand={allowAllCommand || (snap?.canCommand ?? paneIdx === 0)}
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
    memberPaneIds: effectiveMembers,
    adjudicatePaneTierChange,
  };
}
