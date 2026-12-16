import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import { IS_WINDOWS } from "../hotkeys";
import type { DeskPaneGitStat } from "../collab-desk-layout";
import type { CostAccountingSummaryDto } from "../cost-accounting";
import type { SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  buildPaneRoleBriefing,
  countAssistantReplies,
  DEFAULT_DESK_MAX_ROUNDS,
  DESK_AUTO_REPLY_DEBOUNCE_MS,
  extractLatestAssistantReply,
  formatDeskAutoReplyMessage,
  formatDeskLateAnswerMessage,
  formatDeskQuestionForCommander,
  formatIncomingDeskMessage,
  type DeskActiveDelivery,
  type DeskHistoryEntry,
  type DeskMode,
  type DeskPaneConfig,
  type DeskPaneSnapshot,
  type DeskPendingDelivery,
  type DeskPendingQuestion,
  type DeskQuestionLateAnswerPayload,
  type DeskReplyItem,
  type DeskReplyReadyPayload,
  type DeskStateSnapshot,
} from "../collab-desk";
import {
  markUnifiedDeliveryOutcome,
  type UnifiedMessageRecordDto,
} from "../independent-review";
import {
  approveConditionalRelayAdoption,
  createConditionalRelayPlan,
  deskPermissionRank,
  evaluateDesignatedHostRouting,
  recordConditionalUpstreamDelivery,
  validateControlledDeskDispatch,
  type ConditionalRelayPlan,
  type DeskPermissionTier,
} from "../collab-controlled-dispatch";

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
  onDeliveryOutcome,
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
  onDeliveryOutcome?: (record: UnifiedMessageRecordDto) => void;
  toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
}) {
  const dispatchedMsgIdsRef = useRef<Set<string>>(new Set());
  const unknownReceiptTargetTabsRef = useRef<Set<string>>(new Set());
  const conditionalRelayPlanRef = useRef<ConditionalRelayPlan | null>(null);
  const deliveredReplyIdsRef = useRef<Set<string>>(new Set());
  const inFlightReplyTabsRef = useRef<Set<string>>(new Set());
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
    inFlightReplyTabsRef.current.clear();
  }, []);

  const resetDeliveredReplies = useCallback(() => {
    dispatchedMsgIdsRef.current.clear();
    unknownReceiptTargetTabsRef.current.clear();
    conditionalRelayPlanRef.current = null;
    deliveredReplyIdsRef.current.clear();
    clearReplyBuffers();
  }, [clearReplyBuffers]);

  const dispatchToTarget = useCallback(
    (ev: DeskPendingDelivery & { messageId?: string }) => {
      const msgKey = (ev.messageId ?? ev.deliveryId ?? "").trim();
      const senderSnap = paneSnapshotsRef.current.find((s) => s.tabId === ev.fromTabId);
      const targetSnap = paneSnapshotsRef.current.find((s) => s.tabId === ev.targetTabId);
      const hostSnap = paneSnapshotsRef.current.find((s) => s.canCommand);
      if (hostSnap && conditionalRelayPlanRef.current) {
        const hostCheck = evaluateDesignatedHostRouting({
          designatedHostTabId: hostSnap.tabId,
          fromTabId: ev.fromTabId,
          toTabId: ev.targetTabId,
          isReplyToHost: ev.targetTabId === hostSnap.tabId,
        });
        if (!hostCheck.allowed) {
          toast(hostCheck.reason ?? "受指定主持规则拦截，已暂停本次派发", "warning");
          return;
        }
      }
      if (senderSnap && targetSnap) {
        const fromTier = (senderSnap.permissionTier ?? "ask") as DeskPermissionTier;
        const toTier = (targetSnap.permissionTier ?? "ask") as DeskPermissionTier;
        const hasInbound = activeDeliveriesRef_hasInbound(
          activeDeliveries,
          ev.fromTabId,
          ev.targetTabId,
        );
        const check = validateControlledDeskDispatch({
          dispatchId: msgKey || ev.deliveryId,
          fromTabId: ev.fromTabId,
          fromIsDesignatedHost: Boolean(senderSnap.canCommand),
          fromHasActiveInboundDelegation: hasInbound,
          fromPermissionTier: deskPermissionRank(fromTier) >= 0 ? fromTier : "ask",
          allowAllCommand: true,
          toTabId: ev.targetTabId,
          toPermissionTier: toTier,
          toRequiresIsolatedWorktree: false,
          toIsolatedWorktreeReady: Boolean(targetSnap.isolatedWorktree ?? true),
          allowedMaterials: ev.scope ?? [],
          targetDirectory: targetSnap.cwd || "",
          message: ev.message,
          roundCount: Math.max(0, ev.roundNumber - 1),
          maxRounds: ev.maxRounds,
          budgetUsd: null,
          currentCostUsd: 0,
          alreadyDispatchedIds: dispatchedMsgIdsRef.current,
          unknownReceiptTargetTabs: unknownReceiptTargetTabsRef.current,
        });
        if (!check.allowed) {
          toast(check.reason ?? "受控派发校验未通过，已暂停该动作并保留证据", "warning");
          return;
        }
      }
      if (msgKey) {
        if (dispatchedMsgIdsRef.current.has(msgKey)) return;
        dispatchedMsgIdsRef.current.add(msgKey);
      }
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
      const needsRoleBrief = Boolean(
        targetMeta?.roleInstruction && !roleBriefedRef.current.has(ev.targetTabId),
      );
      if (needsRoleBrief && targetMeta?.roleInstruction) {
        payloadToSend = `${buildPaneRoleBriefing(ev.targetAlias, targetMeta.roleInstruction)}${formatted}`;
      }
      const fallbackMeta: UnifiedMessageRecordDto | null = msgKey
        ? {
            messageId: msgKey,
            deskId: ev.deskId || deskIdRef.current,
            fromSession: ev.fromTabId,
            fromTabId: ev.fromTabId,
            fromLabel: ev.fromAlias,
            toSession: ev.targetTabId,
            toTabId: ev.targetTabId,
            toLabel: ev.targetAlias,
            channel: "desk",
            status: "pending_approval",
            textPreview: ev.message.slice(0, 200),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
        : null;
      void sendRawRef.current(ev.targetTabId, payloadToSend).then((err) => {
        if (err) {
          if (msgKey) dispatchedMsgIdsRef.current.delete(msgKey);
          setActiveDeliveries((prev) => prev.filter((d) => d.deliveryId !== ev.deliveryId));
          const failReason = `目标栏「${ev.targetAlias}」未能接收消息：${err}`;
          if (msgKey) {
            void markUnifiedDeliveryOutcome(msgKey, "undelivered", failReason, fallbackMeta)
              .then((rec) => {
                if (rec && rec.messageId) onDeliveryOutcome?.(rec);
                else if (fallbackMeta) {
                  onDeliveryOutcome?.({
                    ...fallbackMeta,
                    status: "undelivered",
                    failureReason: failReason,
                  });
                }
              })
              .catch(() => {
                if (fallbackMeta) {
                  onDeliveryOutcome?.({
                    ...fallbackMeta,
                    status: "undelivered",
                    failureReason: failReason,
                  });
                }
              });
          }
          if (shouldTrack && !completedIdsRef.current.has(ev.deliveryId)) {
            completedIdsRef.current.add(ev.deliveryId);
            void invoke("desk_complete_delivery", {
              deliveryId: ev.deliveryId,
              replyText: "",
              error: failReason,
            }).catch(() => {});
          }
        } else {
          if (needsRoleBrief) roleBriefedRef.current.add(ev.targetTabId);
          if (msgKey) {
            void markUnifiedDeliveryOutcome(msgKey, "delivered", null, fallbackMeta)
              .then((rec) => {
                if (rec && rec.messageId) onDeliveryOutcome?.(rec);
              })
              .catch(() => {});
          }
        }
      });
    },
    [
      activeDeliveries,
      completedIdsRef,
      deskIdRef,
      onDeliveryOutcome,
      paneMetaRef,
      paneSnapshotsRef,
      roleBriefedRef,
      sendRawRef,
      sessionByTabRef,
      setActiveDeliveries,
      setPendingDeliveries,
      setRoundCount,
      toast,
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
      if (nonNativeBusy || inFlightReplyTabsRef.current.has(toTabId)) {
        const retryTimer = window.setTimeout(() => flushAutoReply(toTabId), 1200);
        replyTimersRef.current.set(toTabId, retryTimer);
        return;
      }
      const snapshotItems = [...entry.items];
      const sentIds = new Set(snapshotItems.map((it) => it.deliveryId).filter(Boolean));
      const text = formatDeskAutoReplyMessage(snapshotItems, entry.batch);
      if (!text) {
        replyBufferRef.current.delete(toTabId);
        return;
      }
      inFlightReplyTabsRef.current.add(toTabId);
      void sendRawRef.current(toTabId, text).then((err) => {
        inFlightReplyTabsRef.current.delete(toTabId);
        if (err) {
          // 投递失败时保留待发回信缓冲、不标记已送达，也不自动死循环重发
          toast(`自动把同桌回信送回指挥栏失败（待发内容已保留）：${err}`, "warning");
          return;
        }
        for (const id of sentIds) deliveredReplyIdsRef.current.add(id);
        const latest = replyBufferRef.current.get(toTabId);
        if (!latest) return;
        const remaining = latest.items.filter((it) => !sentIds.has(it.deliveryId));
        if (remaining.length === 0) {
          replyBufferRef.current.delete(toTabId);
        } else {
          replyBufferRef.current.set(toTabId, { batch: latest.batch, items: remaining });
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
      const prevBuf = replyBufferRef.current.get(p.toTabId);
      const bufferedIds = new Set((prevBuf?.items ?? []).map((it) => it.deliveryId));
      const freshItems = (p.items ?? []).filter((it) => {
        if (
          !it?.deliveryId ||
          deliveredReplyIdsRef.current.has(it.deliveryId) ||
          bufferedIds.has(it.deliveryId)
        ) {
          return false;
        }
        bufferedIds.add(it.deliveryId);
        return true;
      });
      if (freshItems.length === 0) return;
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

  const bindConditionalRelayPlan = useCallback(
    (input: Parameters<typeof createConditionalRelayPlan>[0]) => {
      const next = createConditionalRelayPlan(input);
      conditionalRelayPlanRef.current = next;
      return next;
    },
    [],
  );

  const recordRelaySeatOpinion = useCallback(
    (
      seatId: string,
      opinions: Parameters<typeof recordConditionalUpstreamDelivery>[2],
    ) => {
      if (!conditionalRelayPlanRef.current) return null;
      const next = recordConditionalUpstreamDelivery(
        conditionalRelayPlanRef.current,
        seatId,
        opinions,
      );
      conditionalRelayPlanRef.current = next;
      return next;
    },
    [],
  );

  const confirmRelayHumanAdoption = useCallback(
    (
      adoptedOpinionIds: readonly string[],
      currentMaterials: Parameters<typeof approveConditionalRelayAdoption>[0]["currentMaterials"],
    ) => {
      if (!conditionalRelayPlanRef.current) return null;
      const next = approveConditionalRelayAdoption({
        plan: conditionalRelayPlanRef.current,
        adoptedOpinionIds,
        currentMaterials,
      });
      conditionalRelayPlanRef.current = next;
      return next;
    },
    [],
  );

  return {
    clearReplyBuffers,
    resetDeliveredReplies,
    bindConditionalRelayPlan,
    recordRelaySeatOpinion,
    confirmRelayHumanAdoption,
  };
}

function activeDeliveriesRef_hasInbound(
  activeDeliveries: readonly DeskActiveDelivery[],
  callerTabId: string,
  targetTabId: string,
): boolean {
  return activeDeliveries.some(
    (d) => d.targetTabId === callerTabId && d.fromTabId !== targetTabId,
  );
}

/** 将最新协作桌快照同步到 Rust `desk_broker.rs`，并刷回各栏分支、改动统计与累计 API 花费 */
export function useCollabDeskBrokerSync({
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
}: {
  deskActive: boolean;
  deskId: string;
  mode: DeskMode;
  allowAllCommand: boolean;
  paused: boolean;
  roundCount: number;
  maxRounds: number;
  budgetUsd: number | null;
  statRefreshSeq: number;
  fsChangeTick: number;
  paneSnapshots: readonly DeskPaneSnapshot[];
  paneSnapshotsRef: MutableRefObject<DeskPaneSnapshot[]>;
  syncRevisionRef: MutableRefObject<number>;
  setDeskCostUsd: Dispatch<SetStateAction<number | null>>;
  setDeskCostSummary?: Dispatch<SetStateAction<CostAccountingSummaryDto | null>>;
  setAutoBranches: Dispatch<SetStateAction<Record<string, string>>>;
  setPaneStats: Dispatch<SetStateAction<Record<string, DeskPaneGitStat>>>;
}) {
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
  }, [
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
  ]);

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
        costSummary?: CostAccountingSummaryDto | null;
      }>("desk_sync_state", { state })
        .then((info) => {
          if (!deskActive) return;
          setDeskCostUsd(
            typeof info?.costUsd === "number" && info.costUsd > 0 ? info.costUsd : null,
          );
          setDeskCostSummary?.(info?.costSummary ?? null);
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
}
