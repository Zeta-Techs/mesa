import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  deskStallWarnMsForEffort,
  extractLatestUserPrompt,
  paneActivityFingerprint,
  type DeskActiveDelivery,
  type DeskPaneSnapshot,
} from "../collab-desk";

export interface PaneWatchdogTiming {
  busySince: number | null;
  lastProgressAt: number | null;
  stalled: boolean;
}

const RETRY_TIMEOUT_MS = 18_000;
const RETRY_GRACE_MS = 1_500;

/**
 * 协作桌 90 秒静默卡死监测与「停止 / 换模型原地重跑」独立 Hook（自 `useCollabDesk.tsx` 拆出）：
 * - 取消原先忙碌时每秒 `setInterval` 触发整页（TerminalPage）重渲染的做法；
 * - 改为仅在最近一个忙碌栏即将跨过 90 秒阈值的准确时间点设单次 `setTimeout`，平时零重绘；
 * - 栏头自身的已用秒数由 `CollabDeskPaneHead` 局部轻量计时。
 */
export function useCollabDeskWatchdog({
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
}: {
  deskActive: boolean;
  visiblePaneIds: readonly string[];
  paneSnapshots: readonly DeskPaneSnapshot[];
  statuses: Record<string, TabStatus>;
  sessionByTab: Record<string, SessionLinkState>;
  activeDeliveriesRef: React.RefObject<DeskActiveDelivery[]>;
  completedIdsRef: React.RefObject<Set<string>>;
  setActiveDeliveries: React.Dispatch<React.SetStateAction<DeskActiveDelivery[]>>;
  sendRawRef: React.RefObject<(tabId: string, text: string) => Promise<string | null>>;
  prefillToTab: (tabId: string, text: string) => void;
  onInterruptPane?: (tabId: string) => void;
  onRelaunchPaneModel?: (tabId: string, nextModel: string) => void;
  toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
}) {
  const paneActivityRef = useRef<Record<string, { sig: string; changedAt: number; busySince: number; warnMs: number }>>({});
  const pendingRetryRef = useRef<
    Map<string, { prompt: string; nextModel: string; armedAt: number; sawStopped: boolean }>
  >(new Map());
  const sessionByTabRef = useRef(sessionByTab);
  sessionByTabRef.current = sessionByTab;

  // 只存每个栏是否已跨过 90s 阈值；未变时不更新 state，避免整页重渲染
  const [stalledMap, setStalledMap] = useState<Record<string, boolean>>({});
  const [retryTick, setRetryTick] = useState(0);

  const resetWatchdog = useCallback(() => {
    paneActivityRef.current = {};
    pendingRetryRef.current.clear();
    setStalledMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, []);

  const syncStalledMap = useCallback((now: number) => {
    const next: Record<string, boolean> = {};
    for (const [tid, act] of Object.entries(paneActivityRef.current)) {
      if (now - act.changedAt >= act.warnMs) {
        next[tid] = true;
      }
    }
    setStalledMap((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) {
        return prev;
      }
      return next;
    });
  }, []);

  // 记录各忙碌栏最近进展指纹，并只为「最早即将满 90 秒的那一栏」设单次 setTimeout
  useEffect(() => {
    if (!deskActive) {
      paneActivityRef.current = {};
      setStalledMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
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
      const warnMs = deskStallWarnMsForEffort(snap.effort);
      const prev = nextMap[snap.tabId];
      if (!prev) {
        nextMap[snap.tabId] = { sig, changedAt: now, busySince: now, warnMs };
      } else if (prev.sig !== sig) {
        nextMap[snap.tabId] = { sig, changedAt: now, busySince: prev.busySince, warnMs };
      } else if (prev.warnMs !== warnMs) {
        nextMap[snap.tabId] = { ...prev, warnMs };
      }
    }
    paneActivityRef.current = nextMap;
    syncStalledMap(now);

    let earliestDelay = Number.POSITIVE_INFINITY;
    for (const act of Object.values(nextMap)) {
      const rem = act.changedAt + act.warnMs - now;
      if (rem > 0 && rem < earliestDelay) {
        earliestDelay = rem;
      }
    }
    if (!Number.isFinite(earliestDelay)) return;
    const timer = window.setTimeout(() => syncStalledMap(Date.now()), Math.max(50, earliestDelay));
    return () => window.clearTimeout(timer);
  }, [deskActive, visiblePaneIds, paneSnapshots, sessionByTab, syncStalledMap]);

  // 急救重跑：换模型重启后盯住该栏恢复运行且空闲，立刻把刚才卡死那句原地重发（超时自动回落填框）
  useEffect(() => {
    if (!deskActive || pendingRetryRef.current.size === 0) return;
    const now = Date.now();
    let nextWakeMs = Number.POSITIVE_INFINITY;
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
      if (elapsed > RETRY_TIMEOUT_MS) {
        pendingRetryRef.current.delete(tid);
        if (job.prompt) {
          prefillToTab(tid, job.prompt);
          toast("新模型启动耗时较长，已把刚才那句填进输入框，直接回车即可发送", "info");
        }
        continue;
      }
      if (st?.running && !isBusy && (job.sawStopped || elapsed >= RETRY_GRACE_MS)) {
        pendingRetryRef.current.delete(tid);
        if (job.prompt) {
          void sendRawRef.current(tid, job.prompt).then((err) => {
            if (err) {
              prefillToTab(tid, job.prompt);
              toast(`已切换至 ${job.nextModel}，原句已填框可直接回车发送`, "info");
            }
          });
        }
        continue;
      }
      const waitGrace = st?.running && !isBusy && !job.sawStopped ? RETRY_GRACE_MS - elapsed : Number.POSITIVE_INFINITY;
      const waitTimeout = RETRY_TIMEOUT_MS - elapsed + 50;
      const candidate = Math.min(waitGrace, waitTimeout);
      if (candidate > 0 && candidate < nextWakeMs) {
        nextWakeMs = candidate;
      }
    }
    if (!Number.isFinite(nextWakeMs)) return;
    const timer = window.setTimeout(() => setRetryTick((n) => n + 1), Math.max(50, nextWakeMs));
    return () => window.clearTimeout(timer);
  }, [deskActive, statuses, sessionByTab, retryTick, prefillToTab, sendRawRef, toast]);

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
    [onInterruptPane, activeDeliveriesRef, completedIdsRef, setActiveDeliveries],
  );

  const handleSwitchModelRetry = useCallback(
    (tabId: string, nextModel: string) => {
      const cleanModel = nextModel.trim();
      if (!cleanModel) return;
      const sess = sessionByTabRef.current[tabId];
      const prompt = extractLatestUserPrompt(sess?.conv ?? []);
      onInterruptPane?.(tabId);
      delete paneActivityRef.current[tabId];
      setStalledMap((prev) => {
        if (!prev[tabId]) return prev;
        const copy = { ...prev };
        delete copy[tabId];
        return copy;
      });
      onRelaunchPaneModel?.(tabId, cleanModel);
      if (prompt) {
        pendingRetryRef.current.set(tabId, {
          prompt,
          nextModel: cleanModel,
          armedAt: Date.now(),
          sawStopped: false,
        });
        setRetryTick((n) => n + 1);
        toast(`正在切换至 ${cleanModel} 并准备原地重跑刚才这句…`, "info");
      } else {
        toast(`正在切换至 ${cleanModel}…`, "info");
      }
    },
    [onInterruptPane, onRelaunchPaneModel, toast],
  );

  const getPaneWatchdog = useCallback(
    (tabId: string, busy: boolean, awaitingConfirm: boolean): PaneWatchdogTiming => {
      if (!busy) return { busySince: null, lastProgressAt: null, stalled: false };
      const act = paneActivityRef.current[tabId];
      return {
        busySince: act?.busySince ?? null,
        lastProgressAt: !awaitingConfirm ? (act?.changedAt ?? null) : null,
        stalled: !awaitingConfirm && Boolean(stalledMap[tabId]),
      };
    },
    [stalledMap],
  );

  return {
    resetWatchdog,
    handleInterruptPane,
    handleSwitchModelRetry,
    getPaneWatchdog,
  };
}
