import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import { IS_WINDOWS } from "../hotkeys";
import CollabDeskBar, { pendingForTab } from "./CollabDeskBar";
import CollabDeskPaneHead, { CollabDeskSlimStrip } from "./CollabDeskPaneHead";
import CollabDeskLauncher, { executeDeskLaunch } from "./CollabDeskLauncher";
import { useCollabDeskWatchdog } from "./useCollabDeskWatchdog";
import type { NativePermissionMode, SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  buildDeskBriefingPrompt,
  buildManualForwardText,
  buildPaneRoleBriefing,
  countAssistantReplies,
  dedupeDeskAlias,
  DEFAULT_DESK_MAX_ROUNDS,
  defaultPaneAlias,
  DESK_AUTO_REPLY_DEBOUNCE_MS,
  extractLatestAssistantReply,
  formatDeskAutoReplyMessage,
  formatIncomingDeskMessage,
  MAX_DESK_PANES,
  type DeskActiveDelivery,
  type DeskHistoryEntry,
  type DeskMode,
  type DeskPaneConfig,
  type DeskPaneSnapshot,
  type DeskPendingDelivery,
  type DeskReplyItem,
  type DeskReplyReadyPayload,
  type DeskStateSnapshot,
} from "../collab-desk";
import {
  computePaneFlexLayout,
  equalPaneWeights,
  findPaneListeningPort,
  normalizePaneWeights,
  resizeAdjacentPanes,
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
  permission?: "discuss" | "write_tree";
  readonly?: boolean;
  permissionMode?: NativePermissionMode | null;
  nativeMode?: boolean;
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
  const deskActive = visiblePaneIds.length >= 2;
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
  const [activeDeliveries, setActiveDeliveries] = useState<DeskActiveDelivery[]>([]);
  const [history, setHistory] = useState<DeskHistoryEntry[]>([]);

  // 已经附带过协作桌环境说明的栏位（栏位列表变化时清空，保证指挥栏拿到最新同伴名单）
  const briefedKeyRef = useRef<Set<string>>(new Set());
  const roleBriefedRef = useRef<Set<string>>(new Set());
  const completedIdsRef = useRef<Set<string>>(new Set());
  const deliveredReplyIdsRef = useRef<Set<string>>(new Set());
  const replyBufferRef = useRef<Map<string, { batch?: string | null; items: DeskReplyItem[] }>>(new Map());
  const replyTimersRef = useRef<Map<string, number>>(new Map());
  const deskIdRef = useRef(deskId);
  deskIdRef.current = deskId;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const visiblePaneIdsRef = useRef(visiblePaneIds);
  visiblePaneIdsRef.current = visiblePaneIds;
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

  const clearReplyBuffers = useCallback(() => {
    for (const timer of replyTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    replyTimersRef.current.clear();
    replyBufferRef.current.clear();
  }, []);

  // 新进入协作桌时重置轮次与暂停态，并给每个栏位补全默认昵称和主指挥身份（第 1 栏默认为主指挥）
  const prevActiveRef = useRef(deskActive && Boolean(initialPersistedLayout));
  useEffect(() => {
    if (deskActive && !prevActiveRef.current) {
      setDeskId(`desk-${Date.now()}`);
      setPaused(false);
      setRoundCount(0);
      setMaxRounds(DEFAULT_DESK_MAX_ROUNDS);
      setPendingDeliveries([]);
      setActiveDeliveries([]);
      setHistory([]);
      setAutoBranches({});
      setZoomedTabId(null);
      briefedKeyRef.current.clear();
      completedIdsRef.current.clear();
      deliveredReplyIdsRef.current.clear();
      clearReplyBuffers();
    } else if (!deskActive && prevActiveRef.current) {
      setPendingDeliveries([]);
      setActiveDeliveries([]);
      setHistory([]);
      setAutoBranches({});
      setZoomedTabId(null);
      briefedKeyRef.current.clear();
      clearReplyBuffers();
      savePersistedDeskLayout(null);
    }
    prevActiveRef.current = deskActive;
  }, [deskActive, clearReplyBuffers]);

  // 栏位数量变化时自动调整列宽权重数组，专注放大目标不在桌内时自动恢复平铺
  useEffect(() => {
    if (!deskActive) return;
    setPaneWeights((prev) =>
      prev.length === visiblePaneIds.length ? prev : equalPaneWeights(visiblePaneIds.length),
    );
    setZoomedTabId((cur) => (cur && visiblePaneIds.includes(cur) ? cur : null));
  }, [deskActive, visiblePaneIds]);

  // 持久化当前活跃协作桌布局元数据（不含任何密钥或聊天正文），关窗或热重启自动原地复桌
  useEffect(() => {
    if (!deskActive) return;
    const keptMeta: Record<string, Omit<DeskPaneConfig, "tabId">> = {};
    for (const tid of visiblePaneIds) {
      if (paneMeta[tid]) keptMeta[tid] = paneMeta[tid];
    }
    savePersistedDeskLayout({
      paneIds: [...visiblePaneIds],
      mode,
      allowAllCommand,
      maxRounds,
      paneWeights: normalizePaneWeights(paneWeights, visiblePaneIds.length),
      paneMeta: keptMeta,
    });
  }, [deskActive, visiblePaneIds, mode, allowAllCommand, maxRounds, paneWeights, paneMeta]);

  // 栏位集合变化时，为新入桌的栏位补默认昵称与指挥权（左栏默认主指挥），并清掉已离桌目标栏的陈旧派发
  const paneIdsKey = visiblePaneIds.join(",");
  useEffect(() => {
    if (!deskActive) return;
    briefedKeyRef.current.clear();
    const keepSet = new Set(visiblePaneIds);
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
    setPaneMeta((prev) => {
      let changed = false;
      const next = { ...prev };
      const usedAliases = Object.entries(prev)
        .filter(([id]) => visiblePaneIds.includes(id))
        .map(([, m]) => m.alias);
      visiblePaneIds.forEach((tid, idx) => {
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
      const anyCommander = visiblePaneIds.some((tid) => next[tid]?.canCommand);
      if (!anyCommander && visiblePaneIds[0] && next[visiblePaneIds[0]]) {
        next[visiblePaneIds[0]] = { ...next[visiblePaneIds[0]], canCommand: true };
        changed = true;
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deskActive, paneIdsKey]);

  const paneSnapshots: DeskPaneSnapshot[] = useMemo(() => {
    if (!deskActive) return [];
    const seenAliases: string[] = [];
    return visiblePaneIds.map((tid, idx) => {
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
      const permissionTier =
        tab?.readonly || tab?.permission === "discuss"
          ? "discuss"
          : (tab?.permissionMode ?? "ask");
      const nativeMode = sess?.channel?.kind
        ? ["acp", "claude-native", "codex", "opencode", "qwen"].includes(sess.channel.kind)
        : tab?.nativeMode !== false;
      const isolatedWorktree = Boolean(
        meta?.branch || (branch && branch.startsWith("desk/")),
      );
      return {
        tabId: tid,
        alias,
        canCommand: meta?.canCommand ?? idx === 0,
        agentId,
        model,
        cwd,
        branch,
        permissionTier,
        nativeMode,
        isolatedWorktree,
        running: isRunning,
        busy,
        awaitingConfirm,
        lastReply: extractLatestAssistantReply(sess?.conv ?? []),
      };
    });
  }, [deskActive, visiblePaneIds, tabs, statuses, sessionByTab, paneMeta, autoBranches]);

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
      statRefreshSeq,
      fsChangeTick,
      panes: paneSnapshots.map((p) => [
        p.tabId,
        p.alias,
        p.canCommand,
        p.agentId,
        p.model,
        p.cwd,
        p.branch,
        p.permissionTier,
        p.nativeMode,
        p.isolatedWorktree,
        p.running,
        p.busy,
        p.awaitingConfirm,
        p.busy ? -1 : p.lastReply.length,
      ]),
    });
  }, [deskActive, deskId, mode, allowAllCommand, paused, roundCount, maxRounds, statRefreshSeq, fsChangeTick, paneSnapshots]);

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
          panes: [],
        };
    const delay = deskActive ? 160 : 0;
    const t = window.setTimeout(() => {
      void invoke<{ paneBranches?: Record<string, string>; paneStats?: Record<string, DeskPaneGitStat> }>("desk_sync_state", { state })
        .then((info) => {
          if (!deskActive) return;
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

  // 真正将跨栏指令投递进目标栏位，并登记到 activeDeliveries 等待回合结束自动回传
  const dispatchToTarget = useCallback((ev: DeskPendingDelivery) => {
    setPendingDeliveries((prev) => prev.filter((d) => d.deliveryId !== ev.deliveryId));
    setRoundCount((c) => Math.max(c, ev.roundNumber));

    const curMsgs = sessionByTabRef.current[ev.targetTabId]?.conv ?? [];
    const baselineMsgCount = countAssistantReplies(curMsgs);
    const baselineConvLen = curMsgs.length;
    const shouldTrack = Boolean(ev.wait || ev.notifyOnFinish);
    if (shouldTrack) {
      setActiveDeliveries((prev) => [
        ...prev.filter((d) => d.deliveryId !== ev.deliveryId),
        {
          deliveryId: ev.deliveryId,
          fromTabId: ev.fromTabId,
          fromAlias: ev.fromAlias,
          targetTabId: ev.targetTabId,
          targetAlias: ev.targetAlias,
          roundNumber: ev.roundNumber,
          maxRounds: ev.maxRounds,
          startedAt: Date.now(),
          baselineMsgCount,
          baselineConvLen,
          seenWorking: false,
          notifyOnFinish: ev.notifyOnFinish,
          batch: ev.batch ?? null,
        },
      ]);
    }

    const formatted = formatIncomingDeskMessage(
      ev.fromAlias,
      ev.roundNumber,
      ev.maxRounds,
      ev.message,
      { scope: ev.scope, verify: ev.verify },
    );
    const targetMeta = paneMetaRef.current[ev.targetTabId];
    let payloadToSend = formatted;
    if (targetMeta?.roleInstruction && !roleBriefedRef.current.has(ev.targetTabId)) {
      roleBriefedRef.current.add(ev.targetTabId);
      payloadToSend = `${buildPaneRoleBriefing(ev.targetAlias, targetMeta.roleInstruction)}${formatted}`;
    }
    void sendRawRef.current(ev.targetTabId, payloadToSend).then((err) => {
      if (err) {
        setActiveDeliveries((prev) => prev.filter((d) => d.deliveryId !== ev.deliveryId));
        if (shouldTrack && !completedIdsRef.current.has(ev.deliveryId)) {
          completedIdsRef.current.add(ev.deliveryId);
          void invoke("desk_complete_delivery", {
            deliveryId: ev.deliveryId,
            replyText: "",
            error: `目标栏「${ev.targetAlias}」未能接收消息：${err}`,
          }).catch(() => {});
        }
      }
    });
  }, []);

  // 异步完工回信防抖投递：短时间内先后完工的同伴自动合并为一条回信；
  // 原生通道正忙时自动走 Mesa 排队不打断用户当前回合，纯终端态正忙则延迟到空闲再投
  const flushAutoReply = useCallback((toTabId: string) => {
    const existingTimer = replyTimersRef.current.get(toTabId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      replyTimersRef.current.delete(toTabId);
    }
    const entry = replyBufferRef.current.get(toTabId);
    if (!entry || entry.items.length === 0) return;
    if (pausedRef.current || !visiblePaneIdsRef.current.includes(toTabId)) {
      replyBufferRef.current.delete(toTabId);
      return;
    }
    const st = statusesRef.current[toTabId];
    const sess = sessionByTabRef.current[toTabId];
    const nonNativeBusy = !sess?.channel && Boolean(st?.attention === "working" || sess?.pendingReply);
    if (nonNativeBusy) {
      const retryTimer = window.setTimeout(() => flushAutoReply(toTabId), 1200);
      replyTimersRef.current.set(toTabId, retryTimer);
      return;
    }
    replyBufferRef.current.delete(toTabId);
    const text = formatDeskAutoReplyMessage(entry.items, entry.batch);
    if (!text) return;
    void sendRawRef.current(toTabId, text).then((err) => {
      if (err) {
        toast(`自动把同桌回信送回指挥栏失败：${err}`, "warning");
      }
    });
  }, [toast]);

  // 订阅后端发来的待放行、直接投递、历史记录与异步完工回信事件
  useEffect(() => {
    if (!deskActive) return;
    const stopPending = safeListen<DeskPendingDelivery>("desk:delivery-pending", (e) => {
      const p = e.payload;
      setRoundCount((c) => Math.max(c, p.roundNumber));
      setPendingDeliveries((prev) =>
        prev.some((x) => x.deliveryId === p.deliveryId) ? prev : [...prev, p],
      );
      toast(`「${p.fromAlias}」向「${p.targetAlias}」发来跨栏指令，等待你放行`, "info");
    });
    const stopDeliver = safeListen<DeskPendingDelivery>("desk:deliver", (e) => {
      dispatchToTarget(e.payload);
    });
    const stopHistory = safeListen<DeskHistoryEntry>("desk:history-entry", (e) => {
      const entry = e.payload;
      if (!entry?.deliveryId) return;
      setHistory((prev) => {
        const idx = prev.findIndex((x) => x.deliveryId === entry.deliveryId);
        if (idx >= 0) {
          // 同一 deliveryId 由 timeout 转为 completed 等新态时原地更新
          const copy = [...prev];
          copy[idx] = entry;
          return copy;
        }
        return [...prev.slice(-59), entry];
      });
      if (entry.status === "completed") {
        setStatRefreshSeq((n) => n + 1);
      }
    });
    const stopReplyReady = safeListen<DeskReplyReadyPayload>("desk:reply-ready", (e) => {
      const p = e.payload;
      if (!p || p.deskId !== deskIdRef.current || pausedRef.current || !p.toTabId) return;
      const freshItems = (p.items ?? []).filter((it) => {
        if (!it?.deliveryId || deliveredReplyIdsRef.current.has(it.deliveryId)) return false;
        deliveredReplyIdsRef.current.add(it.deliveryId);
        return true;
      });
      if (freshItems.length === 0) return;
      const prevBuf = replyBufferRef.current.get(p.toTabId);
      const mergedItems = prevBuf ? [...prevBuf.items, ...freshItems] : freshItems;
      replyBufferRef.current.set(p.toTabId, {
        batch: p.batch ?? prevBuf?.batch ?? null,
        items: mergedItems,
      });
      const oldTimer = replyTimersRef.current.get(p.toTabId);
      if (oldTimer !== undefined) window.clearTimeout(oldTimer);
      // 显式 --batch 已在 Rust 齐活合并，快速 250ms 投出；散发的异步回信留 1.5s 合并邻近完工同伴
      const delay = p.batch ? 250 : DESK_AUTO_REPLY_DEBOUNCE_MS;
      const timer = window.setTimeout(() => flushAutoReply(p.toTabId), delay);
      replyTimersRef.current.set(p.toTabId, timer);
    });
    return () => {
      stopPending();
      stopDeliver();
      stopHistory();
      stopReplyReady();
      clearReplyBuffers();
    };
  }, [deskActive, dispatchToTarget, flushAutoReply, clearReplyBuffers, toast]);

  // 盯住所有在途跨栏派发：一旦目标栏位产出新一轮真实助手回复且恢复空闲，立即回传给发起方
  useEffect(() => {
    if (activeDeliveries.length === 0) return;
    const toComplete: Array<{ id: string; reply: string; error: string | null }> = [];
    let touchedSeenWorking = false;

    const nextActive = activeDeliveries.map((d) => {
      const st = statuses[d.targetTabId];
      const sess = sessionByTab[d.targetTabId];
      const msgs = sess?.conv ?? [];
      const turnStatus = sess?.channel?.turn?.status;
      const isWorking = Boolean(
        st?.attention === "working" ||
          sess?.pendingReply ||
          turnStatus === "running",
      );
      const isAwaiting = Boolean(
        st?.attention === "confirm" || turnStatus === "awaiting_approval",
      );
      const curReplyCount = countAssistantReplies(msgs);
      const seenWorking = d.seenWorking || isWorking || curReplyCount > d.baselineMsgCount;
      if (seenWorking !== d.seenWorking) touchedSeenWorking = true;

      const elapsed = Date.now() - d.startedAt;
      if (seenWorking && !isWorking && !isAwaiting) {
        const sinceIdx = d.baselineConvLen ?? 0;
        if (turnStatus === "failed" || turnStatus === "cancelled") {
          const reply = extractLatestAssistantReply(msgs, sinceIdx);
          toComplete.push({
            id: d.deliveryId,
            reply,
            error:
              turnStatus === "cancelled"
                ? `目标栏「${d.targetAlias}」本轮被中止`
                : `目标栏「${d.targetAlias}」本轮执行失败`,
          });
          return null;
        }
        if (curReplyCount > d.baselineMsgCount || (turnStatus === "completed" && elapsed > 800)) {
          const reply = extractLatestAssistantReply(msgs, sinceIdx);
          if (reply || elapsed > 2000) {
            toComplete.push({
              id: d.deliveryId,
              reply: reply || "（目标栏已完成本轮，但未输出文字结论）",
              error: null,
            });
            return null;
          }
        }
      }
      return seenWorking === d.seenWorking ? d : { ...d, seenWorking };
    });

    if (toComplete.length > 0) {
      setActiveDeliveries(nextActive.filter((x): x is DeskActiveDelivery => x !== null));
      for (const item of toComplete) {
        if (completedIdsRef.current.has(item.id)) continue;
        completedIdsRef.current.add(item.id);
        void invoke("desk_complete_delivery", {
          deliveryId: item.id,
          replyText: item.reply,
          error: item.error,
        }).catch(() => {});
      }
    } else if (touchedSeenWorking) {
      setActiveDeliveries(nextActive.filter((x): x is DeskActiveDelivery => x !== null));
    }
  }, [activeDeliveries, statuses, sessionByTab]);

  const {
    resetWatchdog,
    handleInterruptPane,
    handleSwitchModelRetry,
    getPaneWatchdog,
  } = useCollabDeskWatchdog({
    deskActive,
    visiblePaneIds,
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
      setActiveDeliveries([]);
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
            canCommand: e.canCommand,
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
      return { ...prev, [tabId]: { ...cur, canCommand: !cur.canCommand } };
    });
  }, []);

  const changeMaxRounds = useCallback((nextCap: number) => {
    setMaxRounds(nextCap);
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
      setActiveDeliveries([]);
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

  const manualForward = useCallback(
    (fromTabId: string, targetTabId: string, action: "send" | "prefill", intent: "review" | "work" | "plain") => {
      const fromSnap = paneSnapshotsRef.current.find((p) => p.tabId === fromTabId);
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
    setAllowAllCommand((v) => !v);
  }, []);

  const focusPane = useCallback(
    (tabId: string) => {
      setFocusedPaneId(tabId);
      setZoomedTabId((cur) => (cur ? tabId : cur));
    },
    [setFocusedPaneId],
  );

  const toggleZoomPane = useCallback(
    (tabId: string) => {
      setFocusedPaneId(tabId);
      setZoomedTabId((cur) => (cur === tabId ? null : tabId));
    },
    [setFocusedPaneId],
  );

  const zoomedIdx = useMemo(() => {
    if (!deskActive || !zoomedTabId) return null;
    const idx = visiblePaneIds.indexOf(zoomedTabId);
    return idx >= 0 ? idx : null;
  }, [deskActive, visiblePaneIds, zoomedTabId]);

  const normWeights = useMemo(
    () => normalizePaneWeights(paneWeights, Math.max(1, visiblePaneIds.length)),
    [paneWeights, visiblePaneIds.length],
  );
  const normWeightsRef = useRef(normWeights);
  normWeightsRef.current = normWeights;

  const startPaneDividerDrag = useCallback(
    (leftIdx: number, areaRef: RefObject<HTMLDivElement | null>, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const area = areaRef.current;
      const rect = area?.getBoundingClientRect();
      if (!area || !rect || rect.width <= 0) return;
      const startX = event.clientX;
      const baseWeights = [...normWeightsRef.current];
      const leftEl = area.querySelector<HTMLElement>(`[data-desk-pane-idx="${leftIdx}"]`);
      const rightEl = area.querySelector<HTMLElement>(`[data-desk-pane-idx="${leftIdx + 1}"]`);
      let latestWeights = baseWeights;
      let rafId: number | null = null;
      const prevUserSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const applyDomWeights = (weights: readonly number[]) => {
        if (leftEl && typeof weights[leftIdx] === "number") {
          leftEl.style.flex = `${weights[leftIdx]} 1 0%`;
        }
        if (rightEl && typeof weights[leftIdx + 1] === "number") {
          rightEl.style.flex = `${weights[leftIdx + 1]} 1 0%`;
        }
      };

      // 拖动中直接改相邻两栏 DOM 样式（零 React 重渲染、零 layoutKey 变化、零 localStorage 写入）；松手统一提交一次
      const onMove = (me: PointerEvent) => {
        const deltaPct = ((me.clientX - startX) / rect.width) * 100;
        latestWeights = resizeAdjacentPanes(baseWeights, leftIdx, deltaPct);
        if (!leftEl || !rightEl) {
          setPaneWeights(latestWeights);
          return;
        }
        if (rafId === null) {
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            applyDomWeights(latestWeights);
          });
        }
      };
      const onUp = (ue: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
        const deltaPct = ((ue.clientX - startX) / rect.width) * 100;
        latestWeights = resizeAdjacentPanes(baseWeights, leftIdx, deltaPct);
        applyDomWeights(latestWeights);
        setPaneWeights(latestWeights);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [],
  );

  const getPaneBox = useCallback(
    (
      paneIdx: number,
      tabVisible: boolean,
    ): { paneClass: string; paneStyle?: CSSProperties; collapsed: boolean } => {
      if (!tabVisible) return { paneClass: "hidden", collapsed: false };
      if (!deskActive || paneIdx < 0) return { paneClass: "flex h-full flex-col", collapsed: false };
      const box = computePaneFlexLayout({
        paneIdx,
        paneCount: visiblePaneIds.length,
        weights: normWeights,
        zoomedIdx,
      });
      return {
        paneClass: box.collapsed
          ? "flex h-full shrink-0 flex-col overflow-hidden"
          : "flex h-full min-w-0 flex-col",
        paneStyle: {
          order: box.order,
          ...(box.width ? { width: box.width } : {}),
          ...(box.flex ? { flex: box.flex } : {}),
        },
        collapsed: box.collapsed,
      };
    },
    [deskActive, visiblePaneIds.length, normWeights, zoomedIdx],
  );

  const renderDividers = useCallback(
    (areaRef: RefObject<HTMLDivElement | null>) => {
      if (!deskActive || zoomedIdx !== null || visiblePaneIds.length < 2) return null;
      return Array.from({ length: visiblePaneIds.length - 1 }, (_, idx) => (
        <div
          key={`desk-divider-${idx}`}
          role="separator"
          data-desk-divider={idx}
          aria-orientation="vertical"
          aria-label={`调整第 ${idx + 1} 与第 ${idx + 2} 栏宽度`}
          title="左右拖动调整相邻两栏宽度；双击恢复全部等宽"
          style={{ order: idx * 2 + 1 }}
          onPointerDown={(e) => startPaneDividerDrag(idx, areaRef, e)}
          onDoubleClick={() => setPaneWeights(equalPaneWeights(visiblePaneIds.length))}
          className="group relative w-1.5 shrink-0 cursor-col-resize bg-hairline/30"
        >
          <span className="absolute inset-y-0 left-0.5 w-0.5 bg-hairline/80 transition-colors group-hover:bg-cta/70" />
        </div>
      ));
    },
    [deskActive, zoomedIdx, visiblePaneIds.length, startPaneDividerDrag],
  );

  const awaitingPanes = useMemo(
    () => paneSnapshots.filter((p) => p.awaitingConfirm).map((p) => ({ tabId: p.tabId, alias: p.alias })),
    [paneSnapshots],
  );

  const barNode = (
    <CollabDeskBar
      paneCount={visiblePaneIds.length}
      mode={mode}
      allowAllCommand={allowAllCommand}
      paused={paused}
      roundCount={roundCount}
      maxRounds={maxRounds}
      pendingCount={pendingDeliveries.length}
      awaitingPanes={awaitingPanes}
      activeDeliveries={activeDeliveries}
      history={history}
      onModeChange={handleModeChange}
      onToggleAllowAll={handleToggleAllowAll}
      onChangeMaxRounds={changeMaxRounds}
      onTogglePause={togglePause}
      onFocusPane={focusPane}
      onAddPane={addOnePane}
      onOpenLauncher={onOpenLauncher}
      onExitDesk={onExitDesk}
    />
  );

  const launcherNode = (
    <CollabDeskLauncher
      open={launcherOpen}
      defaultCwd={activeCwd}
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
        onSelectTab={(nextId) => onSwitchPaneTab(paneIdx, nextId)}
        onRenameAlias={(nextAlias) => renamePane(tabId, nextAlias)}
        onToggleCommand={() => togglePaneCommand(tabId)}
        onToggleZoom={() => toggleZoomPane(tabId)}
        onManualForward={(targetId, action, intent) =>
          manualForward(tabId, targetId, action, intent)
        }
        onApproveDelivery={approveDelivery}
        onRejectDelivery={rejectDelivery}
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

  const layoutKeyToken = deskActive
    ? zoomedIdx !== null
      ? `zoom${zoomedIdx}`
      : `desk${normWeights.map((w) => Math.round(w)).join("-")}`
    : "single";

  return {
    wrapOutgoingPrompt,
    barNode,
    launcherNode,
    renderPaneHead,
    renderSlimStrip,
    getPaneBox,
    renderDividers,
    layoutKeyToken,
  };
}
