import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ConsultListItem } from "../consult";
import {
  countAssistantReplies,
  extractLatestAssistantReply,
  type DeskMode,
} from "../collab-desk";
import { IS_WINDOWS } from "../hotkeys";
import {
  peekIndependentReviewSeed,
  subscribeIndependentReviewSeed,
} from "../independent-review-seed";
import { samePath } from "../path-utils";
import {
  advanceIndependentReviewStage,
  buildInitialBlindReviewPrompt,
  buildModelInvitePrompt,
  clampIndependentReviewRounds,
  createIndependentReviewRecord,
  listIndependentReviewRecords,
  listUnifiedDeliveries,
  markUnifiedDeliveryOutcome,
  recordIndependentReviewSubmission,
  reviewStageLabel,
  saveIndependentReviewOutcome,
  selectUnifiedDeliveryChannel,
  sendUnifiedCrossSessionMessage,
  withdrawUnifiedDelivery,
  type CollabCandidateTabRow,
  type IndependentReviewRecordDto,
  type ReviewOutcomeInputDto,
  type UnifiedDeliverySendInputDto,
  type UnifiedMessageRecordDto,
} from "../independent-review";
import type {
  CollabPrimaryAction,
  InviteModelPlan,
  JoinExistingPlan,
  StartIndependentReviewPlan,
} from "./IndependentReviewModal";
import type { NativePermissionMode, SessionLinkState, TabStatus } from "../pages/TerminalPage";
import type { SpaceViewMode } from "../space-layout";

interface TrackedReviewerTurn {
  baselineCount: number;
  baselineConvLen: number;
  recordedCount: number;
  seenWorking: boolean;
  interrupted: boolean;
}

/**
 * 独立会审与跨会话统一送达前端协调控制器（T16a，自 `useCollabDesk.tsx` 独立拆出以严守单文件行数红线）：
 * - 加载并同步项目 `.ccode/local/independent-reviews.json` 会审记录（关闭重开窗口仍可查阅）；
 * - 驱动「协作」菜单三个主动作（加入已有对话、邀请新模型、独立会审）；
 * - 按真实回合完成与中断事件向 Rust 意见台账记账（去重、迟到、缺席、有限意见均以 Rust 返回为准，彻底废弃 `lastReply && !busy` 猜测）；
 * - 汇总统一送达状态与「未送达」告警，支持撤回待放行消息。
 */
export function useIndependentReview({
  projectRoot,
  activeCwd,
  deskActive,
  deskId,
  inCurrentScope,
  memberPaneIds,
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
  fallbackMainTabId,
  toast,
}: {
  projectRoot: string | null;
  activeCwd: string;
  deskActive: boolean;
  deskId: string;
  inCurrentScope: boolean;
  memberPaneIds: readonly string[];
  openTabRows: readonly CollabCandidateTabRow[];
  statuses: Record<string, TabStatus>;
  sessionByTab: Record<string, SessionLinkState>;
  addTab: (init: {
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
  setChatSurfaceForTabs: (ids: string[]) => void;
  joinMember: (tabId: string, cwdHint?: string | null) => void;
  applyPaneMetaBatch: (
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
  ) => void;
  changeMaxRounds: (nextCap: number) => void;
  changeBudgetUsd: (nextUsd: number | null) => void;
  handleChangeViewMode: (mode: SpaceViewMode) => void;
  sendRawToTab: (tabId: string, text: string) => Promise<string | null>;
  prefillToTab?: (tabId: string, text: string) => void;
  fallbackMainTabId?: string;
  toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
}) {
  const [modalState, setModalState] = useState<{
    open: boolean;
    action: CollabPrimaryAction;
  }>({ open: false, action: "independent-review" });
  const [panelOpen, setPanelOpen] = useState(false);
  const [consultHistoryOpen, setConsultHistoryOpen] = useState(false);
  const [legacyConsultCount, setLegacyConsultCount] = useState(0);
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  const [reviews, setReviews] = useState<IndependentReviewRecordDto[]>([]);
  const [deliveries, setDeliveries] = useState<UnifiedMessageRecordDto[]>([]);
  const [dismissedUndeliveredIds, setDismissedUndeliveredIds] = useState<Set<string>>(
    () => new Set(),
  );

  const trackedTurnsRef = useRef<Map<string, TrackedReviewerTurn>>(new Map());
  const submittingKeysRef = useRef<Set<string>>(new Set());

  const refreshReviews = useCallback(async (rootOverride?: string | null) => {
    const root = (rootOverride ?? projectRoot ?? "").trim();
    if (!root || root === "~") {
      setReviews([]);
      return;
    }
    try {
      const list = await listIndependentReviewRecords(root);
      if (Array.isArray(list)) {
        setReviews(list);
        setSelectedReviewId((cur) =>
          cur && list.some((r) => r.reviewId === cur) ? cur : (list[0]?.reviewId ?? null),
        );
      }
    } catch {
      // 非项目目录静默忽略
    }
  }, [projectRoot]);

  const refreshDeliveries = useCallback(async () => {
    try {
      const list = await listUnifiedDeliveries(
        projectRoot && projectRoot !== "~" ? projectRoot : null,
        deskActive ? deskId : null,
      );
      if (Array.isArray(list)) {
        setDeliveries(list.filter((d): d is UnifiedMessageRecordDto => Boolean(d && d.messageId)));
      }
    } catch {
      // 忽略瞬时读取失败
    }
  }, [projectRoot, deskActive, deskId]);

  useEffect(() => {
    void refreshReviews();
  }, [refreshReviews]);

  useEffect(() => {
    void refreshDeliveries();
  }, [refreshDeliveries]);

  useEffect(() => {
    const checkSeed = () => {
      if (peekIndependentReviewSeed(projectRoot, IS_WINDOWS)) {
        setModalState({ open: true, action: "independent-review" });
      }
    };
    checkSeed();
    return subscribeIndependentReviewSeed(checkSeed);
  }, [projectRoot]);

  useEffect(() => {
    const root = (projectRoot ?? "").trim();
    if (!root || root === "~") {
      setLegacyConsultCount(0);
      return;
    }
    let alive = true;
    void invoke<ConsultListItem[]>("consult_list", { projectRoots: [root] })
      .then((list) => {
        if (!alive) return;
        const count = Array.isArray(list)
          ? list.filter((c) => !c.projectRoot || samePath(c.projectRoot, root, IS_WINDOWS)).length
          : 0;
        setLegacyConsultCount(count);
      })
      .catch(() => {
        if (alive) setLegacyConsultCount(0);
      });
    return () => {
      alive = false;
    };
  }, [projectRoot]);

  const activeReview = useMemo(() => {
    if (reviews.length === 0) return null;
    if (deskActive && deskId) {
      const byDesk = reviews.find((r) => r.deskId === deskId);
      if (byDesk) return byDesk;
    }
    return reviews.find((r) => r.stage !== "completed") ?? null;
  }, [reviews, deskActive, deskId]);

  const submittedReviewerTabIds = useMemo(() => {
    const set = new Set<string>();
    if (!activeReview) return set;
    for (const entry of activeReview.ledger) {
      if (entry.status === "submitted" && entry.tabId) {
        set.add(entry.tabId);
      }
    }
    return set;
  }, [activeReview]);

  const upsertReviewInState = useCallback((updated: IndependentReviewRecordDto) => {
    setReviews((prev) => {
      const exists = prev.some((r) => r.reviewId === updated.reviewId);
      if (!exists) return [updated, ...prev];
      return prev.map((r) => (r.reviewId === updated.reviewId ? updated : r));
    });
    setSelectedReviewId((cur) => cur ?? updated.reviewId);
  }, []);

  // 监听活跃会审中各评审席位的真实回合完成与失败/取消事件，驱动后端台账记账
  useEffect(() => {
    if (!activeReview || !projectRoot || projectRoot === "~") return;
    for (const entry of activeReview.ledger) {
      const tabId = entry.tabId;
      if (!tabId) continue;
      const trackKey = `${activeReview.reviewId}:${entry.slotId}`;
      const st = statuses[tabId];
      const sess = sessionByTab[tabId];
      const msgs = sess?.conv ?? [];
      const curCount = countAssistantReplies(msgs);

      let tracked = trackedTurnsRef.current.get(trackKey);
      if (!tracked) {
        // 已存在于磁盘台账中的场次恢复时，以当前消息数为基线，防止重开窗口时把历史旧消息重交一次
        const alreadySettled = entry.status !== "pending";
        tracked = {
          baselineCount: alreadySettled ? curCount : 0,
          baselineConvLen: alreadySettled ? msgs.length : 0,
          recordedCount: alreadySettled ? curCount : 0,
          seenWorking: false,
          interrupted: entry.status === "absent",
        };
        trackedTurnsRef.current.set(trackKey, tracked);
      }

      const turnStatus = sess?.channel?.turn?.status;
      const isWorking = Boolean(
        st?.attention === "working" || sess?.pendingReply || turnStatus === "running",
      );
      const isAwaiting = Boolean(
        st?.attention === "confirm" || turnStatus === "awaiting_approval",
      );
      if (isWorking || curCount > tracked.recordedCount) {
        tracked.seenWorking = true;
      }

      if (
        !tracked.interrupted &&
        tracked.seenWorking &&
        !isWorking &&
        !isAwaiting &&
        (turnStatus === "cancelled" || turnStatus === "failed")
      ) {
        tracked.interrupted = true;
        const lockKey = `${trackKey}:abort`;
        if (!submittingKeysRef.current.has(lockKey)) {
          submittingKeysRef.current.add(lockKey);
          void recordIndependentReviewSubmission({
            projectRoot,
            reviewId: activeReview.reviewId,
            slotId: entry.slotId,
            tabId,
            runId: st?.runId ?? entry.runId ?? null,
            kind: turnStatus === "cancelled" ? "interrupted" : "failed",
            text: "",
            reason: turnStatus === "cancelled" ? "评审会话中途中断" : "评审会话执行失败",
          })
            .then((res) => upsertReviewInState(res.record))
            .catch(() => {})
            .finally(() => submittingKeysRef.current.delete(lockKey));
        }
        continue;
      }

      if (!isWorking && !isAwaiting && curCount > tracked.recordedCount) {
        const sinceIdx = tracked.baselineConvLen;
        const latestReply = extractLatestAssistantReply(msgs, sinceIdx).trim();
        tracked.recordedCount = curCount;
        tracked.baselineConvLen = msgs.length;
        if (!latestReply) continue;
        const lockKey = `${trackKey}:reply:${curCount}`;
        if (submittingKeysRef.current.has(lockKey)) continue;
        submittingKeysRef.current.add(lockKey);
        void recordIndependentReviewSubmission({
          projectRoot,
          reviewId: activeReview.reviewId,
          slotId: entry.slotId,
          tabId,
          runId: st?.runId ?? entry.runId ?? null,
          kind: "reply",
          text: latestReply,
        })
          .then((res) => upsertReviewInState(res.record))
          .catch(() => {})
          .finally(() => submittingKeysRef.current.delete(lockKey));
      }
    }
  }, [activeReview, projectRoot, sessionByTab, statuses, upsertReviewInState]);

  /** 当用户主动点击「停止任务」中断某栏时，若该栏为当前会审评审席，立即向后端台账登记「缺席」 */
  const notifyTabInterrupted = useCallback(
    (tabId: string, reason = "用户停止了该评审任务") => {
      if (!activeReview || !projectRoot || projectRoot === "~") return;
      const entry = activeReview.ledger.find((e) => e.tabId === tabId);
      if (!entry || entry.status === "submitted") return;
      const trackKey = `${activeReview.reviewId}:${entry.slotId}`;
      const cur = trackedTurnsRef.current.get(trackKey);
      if (cur) cur.interrupted = true;
      void recordIndependentReviewSubmission({
        projectRoot,
        reviewId: activeReview.reviewId,
        slotId: entry.slotId,
        tabId,
        runId: statuses[tabId]?.runId ?? entry.runId ?? null,
        kind: "interrupted",
        text: "",
        reason,
      })
        .then((res) => upsertReviewInState(res.record))
        .catch(() => {});
    },
    [activeReview, projectRoot, statuses, upsertReviewInState],
  );

  const openPrimaryActionModal = useCallback((action: CollabPrimaryAction) => {
    setModalState({ open: true, action });
  }, []);

  const closePrimaryActionModal = useCallback(() => {
    setModalState((prev) => ({ ...prev, open: false }));
  }, []);

  const sendUnifiedMessage = useCallback(
    async (input: UnifiedDeliverySendInputDto) => {
      const effDeskActive = input.deskActiveHint ?? deskActive;
      const effTabs = input.deskMemberTabIdsHint ?? (deskActive ? memberPaneIds : []);
      const hintRunIds = memberPaneIds
        .map((tid) => statuses[tid]?.runId ?? openTabRows.find((r) => r.id === tid)?.runId ?? null)
        .filter((x): x is string => Boolean(x));
      const effRuns = input.deskMemberRunIdsHint ?? (deskActive ? hintRunIds : []);
      const effRoot = input.projectRoot ?? (projectRoot && projectRoot !== "~" ? projectRoot : null);
      // 生产预选路校验（与后端 select_delivery_channel 共读夹具一致）
      const previewChannel = selectUnifiedDeliveryChannel({
        deskActive: effDeskActive,
        deskMemberTabIds: effTabs,
        deskMemberRunIds: effRuns,
        senderTabId: input.fromTabId,
        senderRunId: input.fromRunId,
        recipientTabId: input.toTabId,
        recipientRunId: input.toRunId,
        sameProject: input.sameProject ?? Boolean(effRoot),
      });
      const res = await sendUnifiedCrossSessionMessage({
        ...input,
        projectRoot: effRoot,
        sameProject: input.sameProject ?? (previewChannel === "project_mail" || Boolean(effRoot)),
        deskActiveHint: effDeskActive,
        deskIdHint: input.deskIdHint ?? (deskActive ? deskId : null),
        deskMemberTabIdsHint: effTabs,
        deskMemberRunIdsHint: effRuns,
      });
      setDeliveries((prev) => {
        const filtered = prev.filter((x) => x.messageId !== res.record.messageId);
        return [res.record, ...filtered];
      });
      if (res.record.status === "undelivered") {
        setDismissedUndeliveredIds((prev) => {
          const next = new Set(prev);
          next.delete(res.record.messageId);
          return next;
        });
      }
      return res;
    },
    [deskActive, deskId, memberPaneIds, openTabRows, projectRoot, statuses],
  );

  const handleJoinExisting = useCallback(
    async (plan: JoinExistingPlan) => {
      const ids = plan.selectedTabIds.filter(Boolean);
      if (ids.length < 2) return;
      const cwd = projectRoot || activeCwd || "~";
      if (inCurrentScope && memberPaneIds.length >= 2) {
        for (const tid of ids) {
          if (!memberPaneIds.includes(tid)) {
            joinMember(tid, cwd);
          }
        }
        toast("已将选中的本项目对话加入协作", "success");
        return;
      }
      const entries = ids.map((tid, idx) => {
        const row = openTabRows.find((t) => t.id === tid);
        return {
          tabId: tid,
          alias: row?.title || `对话 ${idx + 1}`,
          canCommand: idx === 0,
          branch: null,
        };
      });
      applyPaneMetaBatch(entries, "confirm", false, cwd);
    },
    [activeCwd, applyPaneMetaBatch, inCurrentScope, joinMember, memberPaneIds, openTabRows, projectRoot, toast],
  );

  const handleInviteModel = useCallback(
    async (plan: InviteModelPlan) => {
      const cwd = projectRoot || activeCwd || "~";
      const newTabId = addTab({
        cwd,
        agentId: plan.agentId,
        profileId: plan.profileId || undefined,
        model: plan.model || undefined,
        title: plan.alias,
        permission: plan.readonly ? "discuss" : "write_tree",
        readonly: plan.readonly,
        permissionMode: plan.readonly ? null : "ask",
        nativeMode: true,
      });
      setChatSurfaceForTabs([newTabId]);
      const safeRounds = clampIndependentReviewRounds(plan.maxRounds);

      if (inCurrentScope && memberPaneIds.length >= 2) {
        joinMember(newTabId, cwd);
      } else {
        const hostRow = openTabRows.find((t) => t.id === plan.anchorTabId);
        applyPaneMetaBatch(
          [
            {
              tabId: plan.anchorTabId,
              alias: hostRow?.title || "主对话",
              canCommand: true,
              branch: null,
            },
            {
              tabId: newTabId,
              alias: plan.alias,
              canCommand: false,
              branch: null,
            },
          ],
          "auto",
          false,
          cwd,
        );
      }
      changeMaxRounds(safeRounds);
      changeBudgetUsd(plan.budgetUsd);
      if (plan.backgroundListMode) {
        handleChangeViewMode("list");
      }

      // 通过协作桌启动后的首句协作邀请下发（稍等状态同步或直接经统一送达队列）
      const prompt = buildModelInvitePrompt({
        question: plan.question,
        alias: plan.alias,
        sharedFiles: plan.sharedFiles,
        readonly: plan.readonly,
        maxRounds: safeRounds,
        budgetUsd: plan.budgetUsd,
        stopCondition: plan.stopCondition,
      });
      const hostRow = openTabRows.find((t) => t.id === plan.anchorTabId);
      await sendUnifiedMessage({
        messageId: `umsg-invite-${Date.now()}-${newTabId}`,
        projectRoot: projectRoot && projectRoot !== "~" ? projectRoot : null,
        fromTabId: plan.anchorTabId,
        fromRunId: hostRow?.runId ?? statuses[plan.anchorTabId]?.runId ?? null,
        fromLabel: hostRow?.title ?? "主对话",
        toTabId: newTabId,
        toRunId: statuses[newTabId]?.runId ?? null,
        toLabel: plan.alias,
        text: prompt,
        sameProject: Boolean(projectRoot && projectRoot !== "~"),
        isInitialReviewPrompt: true,
      }).catch(() => {});
    },
    [
      activeCwd,
      addTab,
      applyPaneMetaBatch,
      changeBudgetUsd,
      changeMaxRounds,
      handleChangeViewMode,
      inCurrentScope,
      joinMember,
      memberPaneIds.length,
      openTabRows,
      projectRoot,
      sendUnifiedMessage,
      setChatSurfaceForTabs,
      statuses,
    ],
  );

  const handleStartIndependentReview = useCallback(
    async (plan: StartIndependentReviewPlan) => {
      const root = (projectRoot ?? "").trim();
      if (!root || root === "~") {
        throw new Error("请先在科研项目对话中发起独立会审");
      }
      const tabA = addTab({
        cwd: root,
        agentId: plan.reviewerA.agentId,
        profileId: plan.reviewerA.profileId || undefined,
        model: plan.reviewerA.model || undefined,
        title: plan.reviewerA.alias,
        permission: "discuss",
        readonly: true,
        permissionMode: null,
        nativeMode: true,
      });
      const tabB = addTab({
        cwd: root,
        agentId: plan.reviewerB.agentId,
        profileId: plan.reviewerB.profileId || undefined,
        model: plan.reviewerB.model || undefined,
        title: plan.reviewerB.alias,
        permission: "discuss",
        readonly: true,
        permissionMode: null,
        nativeMode: true,
      });
      setChatSurfaceForTabs([tabA, tabB]);

      const hostRow = openTabRows.find((t) => t.id === plan.hostTabId);
      const nextDeskId = `desk-rev-${Date.now()}`;
      const safeRounds = clampIndependentReviewRounds(plan.maxRounds);

      const created = await createIndependentReviewRecord({
        projectRoot: root,
        deskId: nextDeskId,
        question: plan.question,
        sharedFiles: plan.sharedFiles,
        maxRounds: safeRounds,
        budgetUsd: plan.budgetUsd,
        targetStep: plan.targetStep ?? null,
        members: [
          {
            slotId: "host",
            role: "host",
            alias: hostRow?.title || "主对话",
            tabId: plan.hostTabId,
            runId: hostRow?.runId ?? statuses[plan.hostTabId]?.runId ?? null,
            agentId: hostRow?.agentId ?? "agy",
            model: "",
            permission: "ask",
          },
          {
            slotId: "reviewer_a",
            role: "reviewer",
            alias: plan.reviewerA.alias,
            tabId: tabA,
            runId: null,
            agentId: plan.reviewerA.agentId,
            profileId: plan.reviewerA.profileId || null,
            model: plan.reviewerA.model,
            permission: "discuss",
          },
          {
            slotId: "reviewer_b",
            role: "reviewer",
            alias: plan.reviewerB.alias,
            tabId: tabB,
            runId: null,
            agentId: plan.reviewerB.agentId,
            profileId: plan.reviewerB.profileId || null,
            model: plan.reviewerB.model,
            permission: "discuss",
          },
        ],
      });

      // 初始化新评审席位的回合追踪基线为 0，准备捕获各自首轮正式提交
      trackedTurnsRef.current.set(`${created.reviewId}:reviewer_a`, {
        baselineCount: 0,
        baselineConvLen: 0,
        recordedCount: 0,
        seenWorking: false,
        interrupted: false,
      });
      trackedTurnsRef.current.set(`${created.reviewId}:reviewer_b`, {
        baselineCount: 0,
        baselineConvLen: 0,
        recordedCount: 0,
        seenWorking: false,
        interrupted: false,
      });

      upsertReviewInState(created);
      setSelectedReviewId(created.reviewId);

      applyPaneMetaBatch(
        [
          {
            tabId: plan.hostTabId,
            alias: hostRow?.title || "主对话",
            canCommand: true,
            blind: false,
            branch: null,
          },
          {
            tabId: tabA,
            alias: plan.reviewerA.alias,
            canCommand: false,
            blind: true,
            blindReviewId: created.reviewId,
            branch: null,
          },
          {
            tabId: tabB,
            alias: plan.reviewerB.alias,
            canCommand: false,
            blind: true,
            blindReviewId: created.reviewId,
            branch: null,
          },
        ],
        "auto",
        false,
        root,
        nextDeskId,
      );
      changeMaxRounds(safeRounds);
      changeBudgetUsd(plan.budgetUsd);
      if (plan.backgroundListMode) {
        handleChangeViewMode("list");
      }

      if (created.singleVendorWarning) {
        toast("单模型降级提醒：两席盲审使用同一家 CLI，建议尽量搭配异构模型。", "warning");
      }

      // 待新评审标签挂载完成后立即下发各自的首轮盲审问题，若发送失败明确登记「未送达」而不改道重发
      const initialPrompts = [
        {
          msgId: `umsg-rev-init-${created.reviewId}-a`,
          tabId: tabA,
          alias: plan.reviewerA.alias,
          prompt: buildInitialBlindReviewPrompt({
            question: plan.question,
            reviewerAlias: plan.reviewerA.alias,
            sharedFiles: plan.sharedFiles,
            targetStep: plan.targetStep,
          }),
        },
        {
          msgId: `umsg-rev-init-${created.reviewId}-b`,
          tabId: tabB,
          alias: plan.reviewerB.alias,
          prompt: buildInitialBlindReviewPrompt({
            question: plan.question,
            reviewerAlias: plan.reviewerB.alias,
            sharedFiles: plan.sharedFiles,
            targetStep: plan.targetStep,
          }),
        },
      ];

      window.setTimeout(() => {
        for (const item of initialPrompts) {
          const fallbackMeta: UnifiedMessageRecordDto = {
            messageId: item.msgId,
            projectRoot: root,
            deskId: nextDeskId,
            fromSession: plan.hostTabId,
            fromTabId: plan.hostTabId,
            fromLabel: hostRow?.title || "主对话",
            toSession: item.tabId,
            toTabId: item.tabId,
            toLabel: item.alias,
            channel: "desk",
            status: "pending_approval",
            textPreview: item.prompt.slice(0, 180),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          void sendRawToTab(item.tabId, item.prompt).then((err) => {
            if (err) {
              const reason = `首轮盲审问题未能送达「${item.alias}」：${err}`;
              void markUnifiedDeliveryOutcome(item.msgId, "undelivered", reason, fallbackMeta)
                .then((rec) => {
                  const valid = rec && rec.messageId ? rec : { ...fallbackMeta, status: "undelivered", failureReason: reason };
                  setDeliveries((prev) => [valid, ...prev.filter((d) => d && d.messageId !== item.msgId)]);
                })
                .catch(() => {
                  setDeliveries((prev) => [
                    { ...fallbackMeta, status: "undelivered", failureReason: reason },
                    ...prev.filter((d) => d && d.messageId !== item.msgId),
                  ]);
                });
            } else {
              void markUnifiedDeliveryOutcome(item.msgId, "delivered", null, fallbackMeta)
                .then((rec) => {
                  if (rec && rec.messageId) {
                    setDeliveries((prev) => [rec, ...prev.filter((d) => d && d.messageId !== item.msgId)]);
                  }
                })
                .catch(() => {});
            }
          });
        }
      }, 0);

      return created;
    },
    [
      addTab,
      applyPaneMetaBatch,
      changeBudgetUsd,
      changeMaxRounds,
      handleChangeViewMode,
      openTabRows,
      projectRoot,
      sendRawToTab,
      setChatSurfaceForTabs,
      statuses,
      toast,
      upsertReviewInState,
    ],
  );

  const handleAuthorizeStage = useCallback(
    async (reviewId: string, nextStage: "cross_challenge" | "synthesizing" | "completed") => {
      if (!projectRoot || projectRoot === "~") return;
      const updated = await advanceIndependentReviewStage(projectRoot, reviewId, nextStage);
      upsertReviewInState(updated);
      toast(`已授权推进独立会审至：${reviewStageLabel(updated.stage)}`, "success");
    },
    [projectRoot, toast, upsertReviewInState],
  );

  const handleSaveOutcome = useCallback(
    async (reviewId: string, outcome: ReviewOutcomeInputDto, markCompleted: boolean) => {
      if (!projectRoot || projectRoot === "~") return;
      const updated = await saveIndependentReviewOutcome(
        projectRoot,
        reviewId,
        outcome,
        markCompleted,
      );
      upsertReviewInState(updated);
      toast("已保存独立会审结论与修改建议记录", "success");
    },
    [projectRoot, toast, upsertReviewInState],
  );

  const handleWithdrawDelivery = useCallback(
    async (messageId: string) => {
      try {
        const updated = await withdrawUnifiedDelivery(messageId);
        setDeliveries((prev) =>
          prev.map((d) => (d.messageId === updated.messageId ? updated : d)),
        );
        toast("已撤回跨会话消息", "info");
      } catch (e) {
        toast(`撤回失败：${String(e)}`, "warning");
      }
    },
    [toast],
  );

  const recordDeliveryOutcomeLocal = useCallback((rec: UnifiedMessageRecordDto | null | undefined) => {
    if (!rec || !rec.messageId) return;
    setDeliveries((prev) => {
      const rest = prev.filter((d) => Boolean(d && d.messageId !== rec.messageId));
      return [rec, ...rest];
    });
    if (rec.status === "undelivered") {
      setDismissedUndeliveredIds((prev) => {
        const next = new Set(prev);
        next.delete(rec.messageId);
        return next;
      });
    }
  }, []);

  const dismissUndelivered = useCallback((messageId: string) => {
    setDismissedUndeliveredIds((prev) => new Set(prev).add(messageId));
  }, []);

  const visibleUndelivered = useMemo(
    () =>
      deliveries.filter(
        (d) =>
          Boolean(d && d.messageId) &&
          d.status === "undelivered" &&
          !dismissedUndeliveredIds.has(d.messageId),
      ),
    [deliveries, dismissedUndeliveredIds],
  );

  const handleInsertToMainComposer = useCallback(
    (review: IndependentReviewRecordDto, text: string) => {
      if (!prefillToTab) return;
      const hostTab = review.members.find((m) => m.role === "host")?.tabId ?? null;
      const openIds = new Set(openTabRows.map((t) => t.id));
      const projectMainTab =
        openTabRows.find((t) => Boolean(t.reuseKey && t.reuseKey.startsWith("project-main:")))?.id ??
        null;
      const targetTabId =
        (hostTab && openIds.has(hostTab) ? hostTab : null) ??
        projectMainTab ??
        fallbackMainTabId ??
        openTabRows[0]?.id ??
        null;
      if (!targetTabId) return;
      prefillToTab(targetTabId, text);
      toast("已放进主对话输入框（未发送，核对后可发送）", "info");
    },
    [fallbackMainTabId, openTabRows, prefillToTab, toast],
  );

  return {
    modalState,
    openPrimaryActionModal,
    closePrimaryActionModal,
    panelOpen,
    setPanelOpen,
    consultHistoryOpen,
    setConsultHistoryOpen,
    legacyConsultCount,
    selectedReviewId,
    setSelectedReviewId,
    reviews,
    activeReview,
    submittedReviewerTabIds,
    deliveries,
    visibleUndelivered,
    refreshReviews,
    refreshDeliveries,
    upsertReviewInState,
    handleInsertToMainComposer,
    handleJoinExisting,
    handleInviteModel,
    handleStartIndependentReview,
    handleAuthorizeStage,
    handleSaveOutcome,
    handleWithdrawDelivery,
    sendUnifiedMessage,
    recordDeliveryOutcomeLocal,
    dismissUndelivered,
    notifyTabInterrupted,
  };
}
