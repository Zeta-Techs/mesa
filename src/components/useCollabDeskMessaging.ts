import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import { IS_WINDOWS } from "../hotkeys";
import type { SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  buildPaneRoleBriefing,
  countAssistantReplies,
  DESK_AUTO_REPLY_DEBOUNCE_MS,
  extractLatestAssistantReply,
  formatDeskAutoReplyMessage,
  formatDeskLateAnswerMessage,
  formatDeskQuestionForCommander,
  formatIncomingDeskMessage,
  type DeskActiveDelivery,
  type DeskHistoryEntry,
  type DeskPaneConfig,
  type DeskPaneSnapshot,
  type DeskPendingDelivery,
  type DeskPendingQuestion,
  type DeskQuestionLateAnswerPayload,
  type DeskReplyItem,
  type DeskReplyReadyPayload,
} from "../collab-desk";

/**
 * 多栏协作桌跨栏消息投递、回合完工监听、批次防抖回信与中途提问事件处理子 Hook
 * （自 `useCollabDesk.tsx` 拆出，严守单文件 1200 行红线）。
 */
export function useCollabDeskMessaging({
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
  toast,
}: {
  deskActive: boolean;
  deskIdRef: MutableRefObject<string>;
  pausedRef: MutableRefObject<boolean>;
  memberPaneIdsRef: MutableRefObject<readonly string[]>;
  paneSnapshotsRef: MutableRefObject<readonly DeskPaneSnapshot[]>;
  paneMetaRef: MutableRefObject<Record<string, Omit<DeskPaneConfig, "tabId">>>;
  roleBriefedRef: MutableRefObject<Set<string>>;
  completedIdsRef: MutableRefObject<Set<string>>;
  statuses: Record<string, TabStatus>;
  statusesRef: MutableRefObject<Record<string, TabStatus>>;
  sessionByTab: Record<string, SessionLinkState>;
  sessionByTabRef: MutableRefObject<Record<string, SessionLinkState>>;
  sendRawRef: MutableRefObject<(tabId: string, text: string) => Promise<string | null>>;
  activeDeliveries: readonly DeskActiveDelivery[];
  setActiveDeliveries: Dispatch<SetStateAction<DeskActiveDelivery[]>>;
  setPendingDeliveries: Dispatch<SetStateAction<DeskPendingDelivery[]>>;
  setOpenQuestions: Dispatch<SetStateAction<DeskPendingQuestion[]>>;
  setHistory: Dispatch<SetStateAction<DeskHistoryEntry[]>>;
  setRoundCount: Dispatch<SetStateAction<number>>;
  setStatRefreshSeq: Dispatch<SetStateAction<number>>;
  toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
}) {
  const deliveredReplyIdsRef = useRef<Set<string>>(new Set());
  const replyBufferRef = useRef<Map<string, { batch?: string | null; items: DeskReplyItem[] }>>(
    new Map(),
  );
  const replyTimersRef = useRef<Map<string, number>>(new Map());

  const clearReplyBuffers = useCallback(() => {
    for (const timer of replyTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    replyTimersRef.current.clear();
    replyBufferRef.current.clear();
  }, []);

  const resetDeliveredReplies = useCallback(() => {
    deliveredReplyIdsRef.current.clear();
    clearReplyBuffers();
  }, [clearReplyBuffers]);

  const dispatchToTarget = useCallback(
    (ev: DeskPendingDelivery) => {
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
        { scope: ev.scope, verify: ev.verify, isWindows: IS_WINDOWS },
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
    },
    [
      completedIdsRef,
      paneMetaRef,
      roleBriefedRef,
      sendRawRef,
      sessionByTabRef,
      setActiveDeliveries,
      setPendingDeliveries,
      setRoundCount,
    ],
  );

  const flushAutoReply = useCallback(
    (toTabId: string) => {
      const existingTimer = replyTimersRef.current.get(toTabId);
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        replyTimersRef.current.delete(toTabId);
      }
      const entry = replyBufferRef.current.get(toTabId);
      if (!entry || entry.items.length === 0) return;
      if (pausedRef.current || !memberPaneIdsRef.current.includes(toTabId)) {
        replyBufferRef.current.delete(toTabId);
        return;
      }
      const st = statusesRef.current[toTabId];
      const sess = sessionByTabRef.current[toTabId];
      const nonNativeBusy =
        !sess?.channel && Boolean(st?.attention === "working" || sess?.pendingReply);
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
    },
    [pausedRef, sendRawRef, sessionByTabRef, statusesRef, toast, memberPaneIdsRef],
  );

  useEffect(() => {
    if (!deskActive) return;
    const stopPending = safeListen<DeskPendingDelivery>("desk:delivery-pending", (e) => {
      const p = e.payload;
      const targetSnap = paneSnapshotsRef.current.find((s) => s.tabId === p.targetTabId);
      const stamped: DeskPendingDelivery = {
        ...p,
        targetRunId: p.targetRunId !== undefined ? p.targetRunId : (targetSnap?.runId ?? null),
        targetGeneration:
          p.targetGeneration != null ? p.targetGeneration : (targetSnap?.generation ?? 1),
      };
      setRoundCount((c) => Math.max(c, stamped.roundNumber));
      setPendingDeliveries((prev) =>
        prev.some((x) => x.deliveryId === stamped.deliveryId) ? prev : [...prev, stamped],
      );
      toast(`「${stamped.fromAlias}」向「${stamped.targetAlias}」发来跨栏指令，等待你放行`, "info");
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
      const delay = p.batch ? 250 : DESK_AUTO_REPLY_DEBOUNCE_MS;
      const timer = window.setTimeout(() => flushAutoReply(p.toTabId), delay);
      replyTimersRef.current.set(p.toTabId, timer);
    });
    const stopQuestionRaised = safeListen<DeskPendingQuestion>("desk:question-raised", (e) => {
      const q = e.payload;
      if (!q?.questionId || q.deskId !== deskIdRef.current) return;
      setRoundCount((c) => Math.max(c, q.roundNumber));
      const willAutoForward = Boolean(q.autoForward);
      setOpenQuestions((prev) =>
        prev.some((x) => x.questionId === q.questionId)
          ? prev
          : [...prev, { ...q, forwarded: willAutoForward }],
      );
      if (willAutoForward) {
        const prompt = formatDeskQuestionForCommander(q, IS_WINDOWS);
        void sendRawRef.current(q.targetTabId, prompt).then((err) => {
          if (err) toast(`向「${q.targetAlias}」转交中途提问失败：${err}`, "warning");
        });
      } else {
        toast(`「${q.fromAlias}」发来中途提问（#${q.questionId}），可直接答复或转交指挥栏`, "info");
      }
    });
    const stopQuestionResolved = safeListen<{ questionId: string; deskId: string }>(
      "desk:question-resolved",
      (e) => {
        const qid = e.payload?.questionId;
        if (!qid) return;
        setOpenQuestions((prev) => prev.filter((x) => x.questionId !== qid));
      },
    );
    const stopQuestionLate = safeListen<DeskQuestionLateAnswerPayload>(
      "desk:question-late-answer",
      (e) => {
        const p = e.payload;
        if (!p || p.deskId !== deskIdRef.current || pausedRef.current || !p.toTabId) return;
        void sendRawRef.current(p.toTabId, formatDeskLateAnswerMessage(p));
      },
    );
    return () => {
      stopPending();
      stopDeliver();
      stopHistory();
      stopReplyReady();
      stopQuestionRaised();
      stopQuestionResolved();
      stopQuestionLate();
      clearReplyBuffers();
    };
  }, [
    clearReplyBuffers,
    deskActive,
    deskIdRef,
    dispatchToTarget,
    flushAutoReply,
    paneSnapshotsRef,
    pausedRef,
    sendRawRef,
    setHistory,
    setOpenQuestions,
    setPendingDeliveries,
    setRoundCount,
    setStatRefreshSeq,
    toast,
  ]);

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
        st?.attention === "working" || sess?.pendingReply || turnStatus === "running",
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
  }, [activeDeliveries, completedIdsRef, sessionByTab, setActiveDeliveries, statuses]);

  return {
    clearReplyBuffers,
    resetDeliveredReplies,
  };
}
