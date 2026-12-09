import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import { IS_WINDOWS } from "../hotkeys";
import CollabDeskBar, { pendingForTab } from "./CollabDeskBar";
import CollabDeskPaneHead from "./CollabDeskPaneHead";
import CollabDeskLauncher, { type DeskLaunchPlan } from "./CollabDeskLauncher";
import type { NativePermissionMode, SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  buildDeskBriefingPrompt,
  buildManualForwardText,
  buildPaneRoleBriefing,
  countAssistantReplies,
  DEFAULT_DESK_MAX_ROUNDS,
  defaultPaneAlias,
  DESK_AUTO_REPLY_DEBOUNCE_MS,
  extractLatestAssistantReply,
  extractLatestUserPrompt,
  formatDeskAutoReplyMessage,
  formatIncomingDeskMessage,
  MAX_DESK_PANES,
  paneActivityFingerprint,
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

interface TabLite {
  id: string;
  initialAgentId?: string | null;
  initialTitle?: string | null;
  initialCwd?: string | null;
  initialModel?: string | null;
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
  launcherOpen,
  onOpenLauncher,
  onCloseLauncher,
  onExitDesk,
  onSwitchPaneTab,
  onClosePaneAt,
  onInspectPaneBranch,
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
  launcherOpen: boolean;
  onOpenLauncher: () => void;
  onCloseLauncher: () => void;
  onExitDesk: () => void;
  onSwitchPaneTab: (paneIdx: number, nextTabId: string) => void;
  onClosePaneAt: (tabId: string) => void;
  onInspectPaneBranch: (tabId: string) => void;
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
  const [mode, setMode] = useState<DeskMode>("confirm");
  const [allowAllCommand, setAllowAllCommand] = useState(false);
  const [paused, setPaused] = useState(false);
  const [roundCount, setRoundCount] = useState(0);
  const [maxRounds, setMaxRounds] = useState(DEFAULT_DESK_MAX_ROUNDS);
  const [paneMeta, setPaneMeta] = useState<Record<string, Omit<DeskPaneConfig, "tabId">>>({});
  const [autoBranches, setAutoBranches] = useState<Record<string, string>>({});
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
  const paneActivityRef = useRef<Record<string, { sig: string; changedAt: number; busySince: number }>>({});
  const pendingRetryRef = useRef<
    Map<string, { prompt: string; nextModel: string; armedAt: number; sawStopped: boolean }>
  >(new Map());
  const [watchdogNow, setWatchdogNow] = useState(() => Date.now());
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
  const prevActiveRef = useRef(false);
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
      briefedKeyRef.current.clear();
      completedIdsRef.current.clear();
      deliveredReplyIdsRef.current.clear();
      clearReplyBuffers();
      pendingRetryRef.current.clear();
    } else if (!deskActive && prevActiveRef.current) {
      setPendingDeliveries([]);
      setActiveDeliveries([]);
      setHistory([]);
      setAutoBranches({});
      briefedKeyRef.current.clear();
      clearReplyBuffers();
      pendingRetryRef.current.clear();
    }
    prevActiveRef.current = deskActive;
  }, [deskActive, clearReplyBuffers]);

  // 栏位集合变化时，为新入桌的栏位补默认昵称与指挥权（左栏默认主指挥），并刷新简报标记
  const paneIdsKey = visiblePaneIds.join(",");
  useEffect(() => {
    if (!deskActive) return;
    briefedKeyRef.current.clear();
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
      return {
        tabId: tid,
        alias,
        canCommand: meta?.canCommand ?? idx === 0,
        agentId,
        model,
        cwd,
        branch: meta?.branch ?? autoBranches[tid] ?? null,
        running: isRunning,
        busy,
        awaitingConfirm,
        lastReply: extractLatestAssistantReply(sess?.conv ?? []),
      };
    });
  }, [deskActive, visiblePaneIds, tabs, statuses, sessionByTab, paneMeta, autoBranches]);

  const paneSnapshotsRef = useRef(paneSnapshots);
  paneSnapshotsRef.current = paneSnapshots;

  // 把最新协作桌状态同步给 Rust `desk_broker.rs`（带轻节流，免高频流式时刷屏 invoke）
  const syncSignature = useMemo(() => {
    if (!deskActive) return "inactive";
    return JSON.stringify({
      deskId,
      mode,
      allowAllCommand,
      paused,
      roundCount,
      maxRounds,
      panes: paneSnapshots.map((p) => [
        p.tabId,
        p.alias,
        p.canCommand,
        p.agentId,
        p.model,
        p.cwd,
        p.branch,
        p.running,
        p.busy,
        p.awaitingConfirm,
        p.lastReply.length,
      ]),
    });
  }, [deskActive, deskId, mode, allowAllCommand, paused, roundCount, maxRounds, paneSnapshots]);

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
    const delay = deskActive ? 120 : 0;
    const t = window.setTimeout(() => {
      void invoke<{ paneBranches?: Record<string, string> }>("desk_sync_state", { state })
        .then((info) => {
          const map = info?.paneBranches;
          if (!map || !deskActive) return;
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
        if (prev.some((x) => x.deliveryId === entry.deliveryId)) return prev;
        return [...prev.slice(-59), entry];
      });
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
        if (turnStatus === "failed" || turnStatus === "cancelled") {
          const reply = extractLatestAssistantReply(msgs);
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
          const reply = extractLatestAssistantReply(msgs);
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

  // 90 秒静默卡死监测：记录各忙碌栏最近一次输出进展时间戳；仅当有栏位运行时启 1 秒定时，空闲零开销
  const anyPaneBusy = useMemo(
    () => deskActive && paneSnapshots.some((p) => p.busy),
    [deskActive, paneSnapshots],
  );
  useEffect(() => {
    if (!deskActive) {
      paneActivityRef.current = {};
      return;
    }
    const now = Date.now();
    const nextMap = { ...paneActivityRef.current };
    const activeSet = new Set(visiblePaneIds);
    for (const k of Object.keys(nextMap)) {
      if (!activeSet.has(k)) delete nextMap[k];
    }
    for (const snap of paneSnapshots) {
      if (!snap.busy || snap.awaitingConfirm) {
        delete nextMap[snap.tabId];
        continue;
      }
      const sess = sessionByTab[snap.tabId];
      const ch = sess?.channel;
      const tools = ch?.liveTools ?? [];
      const lastTool = tools[tools.length - 1];
      const toolSig = `${tools.length}:${lastTool?.status ?? ""}:${lastTool?.outputTail?.length ?? 0}:${ch?.liveText?.length ?? 0}:${ch?.thinkingLive?.length ?? 0}`;
      const sig = paneActivityFingerprint(
        sess?.conv ?? [],
        sess?.liveReply,
        sess?.liveThinking,
        ch?.turn?.status,
        toolSig,
      );
      const prev = nextMap[snap.tabId];
      if (!prev) {
        nextMap[snap.tabId] = { sig, changedAt: now, busySince: now };
      } else if (prev.sig !== sig) {
        nextMap[snap.tabId] = { sig, changedAt: now, busySince: prev.busySince };
      }
    }
    paneActivityRef.current = nextMap;
  }, [deskActive, visiblePaneIds, paneSnapshots, sessionByTab]);

  useEffect(() => {
    if (!anyPaneBusy) return;
    setWatchdogNow(Date.now());
    const id = window.setInterval(() => setWatchdogNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [anyPaneBusy]);

  // 急救重跑：换模型重启后盯住该栏恢复运行且空闲，立刻把刚才卡死那句原地重发（超时自动回落填框）
  useEffect(() => {
    if (!deskActive || pendingRetryRef.current.size === 0) return;
    const now = Date.now();
    for (const [tid, job] of Array.from(pendingRetryRef.current.entries())) {
      const st = statuses[tid];
      const sess = sessionByTab[tid];
      const isBusy = Boolean(
        st?.attention === "working" || sess?.pendingReply || sess?.channel?.turn?.status === "running",
      );
      if (!st?.running) {
        job.sawStopped = true;
      }
      const elapsed = now - job.armedAt;
      if (elapsed > 18_000) {
        pendingRetryRef.current.delete(tid);
        if (job.prompt) {
          prefillToTab(tid, job.prompt);
          toast("新模型启动耗时较长，已把刚才那句填进输入框，直接回车即可发送", "info");
        }
        continue;
      }
      if (st?.running && !isBusy && (job.sawStopped || elapsed >= 1500)) {
        pendingRetryRef.current.delete(tid);
        if (job.prompt) {
          void sendRawRef.current(tid, job.prompt).then((err) => {
            if (err) {
              prefillToTab(tid, job.prompt);
              toast(`已切换至 ${job.nextModel}，原句已填框可直接回车发送`, "info");
            }
          });
        }
      }
    }
  }, [deskActive, statuses, sessionByTab, watchdogNow, prefillToTab, toast]);

  const handleInterruptPane = useCallback(
    (tabId: string) => {
      onInterruptPane?.(tabId);
      const hit = activeDeliveriesRef.current.find((d) => d.targetTabId === tabId);
      if (hit && !completedIdsRef.current.has(hit.deliveryId)) {
        completedIdsRef.current.add(hit.deliveryId);
        setActiveDeliveries((prev) => prev.filter((d) => d.deliveryId !== hit.deliveryId));
        void invoke("desk_complete_delivery", {
          deliveryId: hit.deliveryId,
          replyText: "",
          error: `用户手动停止了「${hit.targetAlias}」本轮运行`,
        }).catch(() => {});
      }
    },
    [onInterruptPane],
  );

  const handleSwitchModelRetry = useCallback(
    (tabId: string, nextModel: string) => {
      const cleanModel = nextModel.trim();
      if (!cleanModel) return;
      const sess = sessionByTabRef.current[tabId];
      const prompt = extractLatestUserPrompt(sess?.conv ?? []);
      onInterruptPane?.(tabId);
      delete paneActivityRef.current[tabId];
      onRelaunchPaneModel?.(tabId, cleanModel);
      if (prompt) {
        pendingRetryRef.current.set(tabId, {
          prompt,
          nextModel: cleanModel,
          armedAt: Date.now(),
          sawStopped: false,
        });
        toast(`正在切换至 ${cleanModel} 并准备原地重跑刚才这句…`, "info");
      } else {
        toast(`正在切换至 ${cleanModel}…`, "info");
      }
    },
    [onInterruptPane, onRelaunchPaneModel, toast],
  );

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

  const renamePane = useCallback((tabId: string, nextAlias: string) => {
    const clean = nextAlias.trim();
    if (!clean) return;
    briefedKeyRef.current.clear();
    setPaneMeta((prev) => {
      const cur = prev[tabId] ?? { alias: clean, canCommand: false, branch: null };
      return { ...prev, [tabId]: { ...cur, alias: clean, customAlias: true } };
    });
  }, []);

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
    setPaused((cur) => {
      const next = !cur;
      if (next) {
        setPendingDeliveries([]);
        setActiveDeliveries([]);
        clearReplyBuffers();
        void invoke("desk_stop_all", { reason: "用户点击了协作桌总暂停" }).catch(() => {});
      }
      return next;
    });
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
      onFocusPane={setFocusedPaneId}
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
    const act = paneActivityRef.current[tabId];
    const busyElapsedMs = snap?.busy && act ? Math.max(0, watchdogNow - act.busySince) : 0;
    const stalledMs =
      snap?.busy && !snap.awaitingConfirm && act ? Math.max(0, watchdogNow - act.changedAt) : 0;
    return (
      <CollabDeskPaneHead
        tabId={tabId}
        paneIndex={paneIdx}
        focused={focused}
        alias={snap?.alias ?? (statuses[tabId]?.title || `栏 ${paneIdx + 1}`)}
        canCommand={snap?.canCommand ?? paneIdx === 0}
        allowAllCommand={allowAllCommand}
        branch={snap?.branch ?? null}
        busy={Boolean(snap?.busy)}
        awaitingConfirm={Boolean(snap?.awaitingConfirm)}
        busyElapsedMs={busyElapsedMs}
        stalledMs={stalledMs}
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
        onClosePane={() => onClosePaneAt(tabId)}
      />
    );
  };

  return {
    wrapOutgoingPrompt,
    barNode,
    launcherNode,
    renderPaneHead,
  };
}

/**
 * 执行「开启多栏协作桌」方案：支持直接组合已开标签（零重启），或按预设新建 2～3 栏完整对话，
 * 勾选了独立分支的栏位自动经 `coding_create_worktree` 开独立工作树防改文件冲突。
 */
export async function executeDeskLaunch(
  plan: DeskLaunchPlan,
  ctx: {
    openTabs: readonly { id: string; title: string; agentId?: string | null }[];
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
    applyPaneMetaBatch: (
      entries: Array<{
        tabId: string;
        alias: string;
        canCommand: boolean;
        branch?: string | null;
        roleInstruction?: string | null;
      }>,
      mode: DeskMode,
      allowAll: boolean,
    ) => void;
    toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
  },
): Promise<void> {
  if (plan.kind === "existing" && plan.existingTabIds && plan.existingTabIds.length >= 2) {
    const ids = plan.existingTabIds;
    const aliases: string[] = [];
    const entries = ids.map((tid, idx) => {
      const t = ctx.openTabs.find((x) => x.id === tid);
      const alias = defaultPaneAlias(t?.agentId, t?.title, aliases);
      aliases.push(alias);
      return { tabId: tid, alias, canCommand: idx === 0, branch: null };
    });
    ctx.setActiveId(ids[0]);
    ctx.setExtraPaneIds(ids.slice(1));
    ctx.setFocusedPaneId(ids[0]);
    ctx.applyPaneMetaBatch(entries, plan.mode, plan.allowAllCommand);
    return;
  }

  const slots = plan.slots ?? [];
  if (slots.length < 2) return;
  const now = new Date();
  const stamp = `${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;

  const createdIds: string[] = [];
  const entries: Array<{
    tabId: string;
    alias: string;
    canCommand: boolean;
    branch?: string | null;
    roleInstruction?: string | null;
  }> = [];
  for (const slot of slots) {
    let slotCwd = plan.cwd || "~";
    let slotBranch: string | null = null;
    if (slot.isolateWorktree && slotCwd && slotCwd !== "~") {
      const slug = slot.alias
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "work";
      const branch = `desk/${slug}-${stamp}`;
      try {
        const op = await invoke<{ ok: boolean; message?: string; worktree?: { path: string; branch?: string } | null }>(
          "coding_create_worktree",
          {
            repoPath: slotCwd,
            branch,
            source: { kind: "fromBase" },
          },
        );
        if (op.ok && op.worktree?.path) {
          slotCwd = op.worktree.path;
          slotBranch = op.worktree.branch ?? branch;
        } else {
          ctx.toast(`「${slot.alias}」未建独立分支，改为共享主目录：${op.message || "非 Git 仓库"}`, "info");
        }
      } catch {
        // 非 Git 仓库静默留在当前目录
      }
    }
    const tid = ctx.addTab({
      cwd: slotCwd,
      agentId: slot.agentId,
      profileId: slot.profileId || undefined,
      model: slot.model || undefined,
      effort: slot.effort || null,
      title: slot.alias.trim(),
      permission: slot.permission === "discuss" ? "discuss" : "write_tree",
      permissionMode: slot.permission === "discuss" ? null : slot.permission,
      nativeMode: true,
    });
    createdIds.push(tid);
    entries.push({
      tabId: tid,
      alias: slot.alias.trim(),
      canCommand: slot.canCommand,
      branch: slotBranch,
      roleInstruction: slot.roleInstruction ?? null,
    });
  }
  ctx.setChatSurfaceForTabs(createdIds);
  ctx.setActiveId(createdIds[0]);
  ctx.setExtraPaneIds(createdIds.slice(1));
  ctx.setFocusedPaneId(createdIds[0]);
  ctx.applyPaneMetaBatch(entries, plan.mode, plan.allowAllCommand);
}
