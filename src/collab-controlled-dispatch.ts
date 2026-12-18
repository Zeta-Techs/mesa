/**
 * 多会话布局与执行解耦守卫、受控派发校验及「分头 + 指定主持 + 条件接力」编排状态机（R24 · V24A / V24B）：
 * 1. 布局与执行解耦：列表 ↔ 并排切换仅更新可见栏投影，不启动新运行、不重置各栏草稿/队列/审批、不自动扩大跨栏授权；
 * 2. 受控派发：逐单核验指定收件人、允许材料与版本、目标目录、单层委派与权限不扩张、轮次与预算护栏、幂等键及前序投递回执确定性；
 *    异常（超限、投递未知、重复派发、越权、隔离失败）只暂停对应动作并完整保留已产出证据与待发草稿；
 * 3. 分头 + 指定主持 + 条件接力：A、B 首轮只读分头核查完成后，下游可写席位 C 停在「等待人工采纳」门禁（C 启动运行数恒为 0）；
 *    仅在用户勾选采纳具体意见且目标材料版本未漂移、隔离工作区就绪时，才向 C 下发仅含获准条目与交付路径的指令并启动单次运行。
 */

export type DeskPermissionTier = "discuss" | "ask" | "auto" | "full";

export function deskPermissionRank(tier: string | null | undefined): number {
  switch ((tier ?? "").trim().toLowerCase()) {
    case "discuss":
      return 0;
    case "ask":
      return 1;
    case "auto":
      return 2;
    case "full":
      return 3;
    default:
      return 1;
  }
}

export interface SessionPaneRuntimeSnapshot {
  tabId: string;
  alias: string;
  canCommand: boolean;
  permissionTier: DeskPermissionTier;
  cwd: string;
  isolatedWorktree: boolean;
  draftText: string;
  queuedCount: number;
  awaitingApprovalRequestId: string | null;
  runCount: number;
}

export interface LayoutTransitionAudit {
  decoupled: boolean;
  newRunsStarted: number;
  grantsAdded: number;
  allPanesIndividuallyEditable: boolean;
  draftsPreserved: boolean;
  queuesPreserved: boolean;
  approvalsPreserved: boolean;
}

/**
 * 核验多段已有会话在列表视图与并排视图之间切换时严格满足「布局与执行解耦」（V24A / V24B）。
 */
export function auditLayoutSwitchDecoupling(input: {
  beforePanes: readonly SessionPaneRuntimeSnapshot[];
  afterPanes: readonly SessionPaneRuntimeSnapshot[];
  visibleTabIdsAfter: readonly string[];
  newRunsTriggered: number;
  extraGrantsIssued: number;
}): LayoutTransitionAudit {
  const beforeById = new Map(input.beforePanes.map((p) => [p.tabId, p]));
  let draftsPreserved = input.beforePanes.length === input.afterPanes.length;
  let queuesPreserved = draftsPreserved;
  let approvalsPreserved = draftsPreserved;
  let allVisiblePresent = input.visibleTabIdsAfter.every((id) =>
    input.afterPanes.some((p) => p.tabId === id),
  );

  for (const after of input.afterPanes) {
    const before = beforeById.get(after.tabId);
    if (!before) {
      draftsPreserved = false;
      queuesPreserved = false;
      approvalsPreserved = false;
      continue;
    }
    if (before.draftText !== after.draftText) draftsPreserved = false;
    if (before.queuedCount !== after.queuedCount) queuesPreserved = false;
    if (before.awaitingApprovalRequestId !== after.awaitingApprovalRequestId) {
      approvalsPreserved = false;
    }
    if (after.runCount !== before.runCount) {
      allVisiblePresent = false;
    }
  }

  const allPanesIndividuallyEditable =
    allVisiblePresent && input.afterPanes.length >= 2;
  const decoupled =
    input.newRunsTriggered === 0 &&
    input.extraGrantsIssued === 0 &&
    draftsPreserved &&
    queuesPreserved &&
    approvalsPreserved &&
    allPanesIndividuallyEditable;

  return {
    decoupled,
    newRunsStarted: input.newRunsTriggered,
    grantsAdded: input.extraGrantsIssued,
    allPanesIndividuallyEditable,
    draftsPreserved,
    queuesPreserved,
    approvalsPreserved,
  };
}

export type ControlledDispatchBlockCode =
  | "missing_recipient"
  | "unauthorized_sender"
  | "single_level_delegation_exceeded"
  | "permission_escalation_blocked"
  | "peer_approval_impersonation"
  | "isolation_failed_paused"
  | "round_cap_exceeded"
  | "budget_exceeded"
  | "unpriced_model_under_budget_cap"
  | "delivery_unknown_paused"
  | "duplicate_dispatch_blocked";

export interface ControlledDispatchEnvelope {
  dispatchId: string;
  fromTabId: string;
  fromIsDesignatedHost: boolean;
  fromHasActiveInboundDelegation: boolean;
  fromPermissionTier: DeskPermissionTier;
  allowAllCommand: boolean;
  toTabId: string;
  toPermissionTier: DeskPermissionTier;
  toRequiresIsolatedWorktree: boolean;
  toIsolatedWorktreeReady: boolean;
  explicitSharedWriteConfirmed?: boolean;
  allowedMaterials: readonly string[];
  targetDirectory: string;
  message: string;
  roundCount: number;
  maxRounds: number;
  budgetUsd: number | null;
  currentCostUsd: number;
  hasUnpricedApiUsage?: boolean;
  alreadyDispatchedIds: ReadonlySet<string>;
  unknownReceiptTargetTabs: ReadonlySet<string>;
}

export interface ControlledDispatchValidationResult {
  allowed: boolean;
  pausedOnlyThisAction: boolean;
  preservedPriorEvidence: true;
  code: ControlledDispatchBlockCode | null;
  reason: string | null;
}

const PEER_FAKE_APPROVAL_RE =
  /(?:\[Mesa\s*用户已批准\]|代用户批准|替用户放行|免经用户确认直接写回)/i;

/**
 * 受控派发前置校验（V24B）：
 * 超限、投递未知、重复派发、越权、子任务提权或可写隔离失败时，仅暂停当前动作并完整保留已有证据。
 */
export function validateControlledDeskDispatch(
  env: ControlledDispatchEnvelope,
): ControlledDispatchValidationResult {
  const deny = (
    code: ControlledDispatchBlockCode,
    reason: string,
  ): ControlledDispatchValidationResult => ({
    allowed: false,
    pausedOnlyThisAction: true,
    preservedPriorEvidence: true,
    code,
    reason,
  });

  if (!env.toTabId.trim() || env.toTabId.trim() === env.fromTabId.trim()) {
    return deny("missing_recipient", "必须指定明确且不同于发送方的目标收件会话。");
  }
  if (env.alreadyDispatchedIds.has(env.dispatchId.trim())) {
    return deny(
      "duplicate_dispatch_blocked",
      `派发单 ${env.dispatchId} 已在投递记录中，已拦截重复派发并保留原记录。`,
    );
  }
  if (env.unknownReceiptTargetTabs.has(env.toTabId.trim())) {
    return deny(
      "delivery_unknown_paused",
      "目标会话上一条跨栏投递回执状态未知，已暂停向该席位追加派发并保留现有证据待核对。",
    );
  }
  if (PEER_FAKE_APPROVAL_RE.test(env.message)) {
    return deny(
      "peer_approval_impersonation",
      "协作同伴消息不得代替用户审批或伪造用户放行标记。",
    );
  }
  if (!env.fromIsDesignatedHost && !env.allowAllCommand) {
    return deny(
      "unauthorized_sender",
      "当前会话不是指定主持栏且未开启全员互发授权，只能向主持栏回信，不能主动派发新任务。",
    );
  }
  if (env.fromHasActiveInboundDelegation && !env.fromIsDesignatedHost) {
    return deny(
      "single_level_delegation_exceeded",
      "只授权单层委派：当前栏正在执行上级派发的子任务，不能继续转包给第三栏。",
    );
  }
  if (
    !env.fromIsDesignatedHost &&
    deskPermissionRank(env.toPermissionTier) > deskPermissionRank(env.fromPermissionTier)
  ) {
    return deny(
      "permission_escalation_blocked",
      `子任务不得比父任务获得更宽权限（发送方 ${env.fromPermissionTier} → 目标方 ${env.toPermissionTier}）。`,
    );
  }
  if (
    env.toPermissionTier !== "discuss" &&
    env.toRequiresIsolatedWorktree &&
    !env.toIsolatedWorktreeReady &&
    !env.explicitSharedWriteConfirmed
  ) {
    return deny(
      "isolation_failed_paused",
      "可写目标席位的独立隔离目录未就绪，已暂停该席位派发（绝不降级为共享目录可写）。",
    );
  }
  if (env.maxRounds < 999 && env.roundCount >= env.maxRounds) {
    return deny(
      "round_cap_exceeded",
      `已达本桌轮次上限（${env.roundCount}/${env.maxRounds}），已暂停新派发并保留全部已产出结果。`,
    );
  }
  if (env.budgetUsd !== null && env.budgetUsd > 0) {
    if (env.currentCostUsd >= env.budgetUsd) {
      return deny(
        "budget_exceeded",
        `已达本桌按量预算上限（$${env.currentCostUsd.toFixed(2)} / $${env.budgetUsd.toFixed(2)}），已暂停新派发并保留已有证据。`,
      );
    }
    if (env.hasUnpricedApiUsage) {
      return deny(
        "unpriced_model_under_budget_cap",
        "已开启花费上限但存在未配置价格的按量模型，已暂停自动续派并保留已有结果。",
      );
    }
  }

  return {
    allowed: true,
    pausedOnlyThisAction: false,
    preservedPriorEvidence: true,
    code: null,
    reason: null,
  };
}

export interface MaterialVersionStamp {
  materialRef: string;
  version: string;
}

export interface UpstreamSubmittedOpinion {
  opinionId: string;
  seatId: string;
  seatAlias: string;
  summary: string;
  evidenceRef: string;
}

export interface UpstreamFanoutSeatState {
  seatId: string;
  alias: string;
  permissionTier: "discuss";
  status: "running" | "delivered" | "failed";
  opinions: UpstreamSubmittedOpinion[];
}

export type DownstreamRelayStatus =
  | "waiting_upstream"
  | "waiting_human_adoption"
  | "paused_material_version_changed"
  | "paused_isolation_failed"
  | "paused_guardrail"
  | "dispatched";

export interface DownstreamConditionalSeat {
  seatId: string;
  alias: string;
  permissionTier: "ask" | "auto" | "full";
  targetDeliverablePath: string;
  isolatedWorktreePath: string | null;
  status: DownstreamRelayStatus;
  launchedRuns: number;
  adoptedOpinionIds: string[];
  dispatchedPayload: string | null;
  pauseReason: string | null;
}

export interface ConditionalRelayPlan {
  planId: string;
  designatedHostTabId: string;
  sharedMaterials: MaterialVersionStamp[];
  firstRoundMutualBlind: true;
  upstreamSeats: UpstreamFanoutSeatState[];
  downstreamSeat: DownstreamConditionalSeat;
}

export function createConditionalRelayPlan(input: {
  planId: string;
  designatedHostTabId: string;
  sharedMaterials: readonly MaterialVersionStamp[];
  upstreamSeats: readonly { seatId: string; alias: string }[];
  downstreamSeat: {
    seatId: string;
    alias: string;
    permissionTier?: "ask" | "auto" | "full";
    targetDeliverablePath: string;
    isolatedWorktreePath: string | null;
  };
}): ConditionalRelayPlan {
  return {
    planId: input.planId,
    designatedHostTabId: input.designatedHostTabId,
    sharedMaterials: input.sharedMaterials.map((m) => ({ ...m })),
    firstRoundMutualBlind: true,
    upstreamSeats: input.upstreamSeats.map((s) => ({
      seatId: s.seatId,
      alias: s.alias,
      permissionTier: "discuss",
      status: "running",
      opinions: [],
    })),
    downstreamSeat: {
      seatId: input.downstreamSeat.seatId,
      alias: input.downstreamSeat.alias,
      permissionTier: input.downstreamSeat.permissionTier ?? "ask",
      targetDeliverablePath: input.downstreamSeat.targetDeliverablePath,
      isolatedWorktreePath: input.downstreamSeat.isolatedWorktreePath,
      status: "waiting_upstream",
      launchedRuns: 0,
      adoptedOpinionIds: [],
      dispatchedPayload: null,
      pauseReason: null,
    },
  };
}

/**
 * 记录上游分头席位（A 或 B）提交的核查意见：
 * 即使 A、B 全部完成交付，下游席位 C 也只进入 `waiting_human_adoption`，`launchedRuns` 严格保持 0（V24A）。
 */
export function recordConditionalUpstreamDelivery(
  plan: ConditionalRelayPlan,
  seatId: string,
  opinions: readonly Omit<UpstreamSubmittedOpinion, "seatId" | "seatAlias">[],
): ConditionalRelayPlan {
  const upstreamSeats = plan.upstreamSeats.map((seat) => {
    if (seat.seatId !== seatId) return seat;
    return {
      ...seat,
      status: "delivered" as const,
      opinions: opinions.map((op) => ({
        ...op,
        seatId: seat.seatId,
        seatAlias: seat.alias,
      })),
    };
  });
  const anyDelivered = upstreamSeats.some((s) => s.status === "delivered");
  const allSettled = upstreamSeats.every((s) => s.status !== "running");

  const nextDownstreamStatus: DownstreamRelayStatus =
    plan.downstreamSeat.status === "dispatched"
      ? "dispatched"
      : allSettled && anyDelivered
        ? "waiting_human_adoption"
        : plan.downstreamSeat.status;

  return {
    ...plan,
    upstreamSeats,
    downstreamSeat: {
      ...plan.downstreamSeat,
      status: nextDownstreamStatus,
      // 严禁在人工勾选采纳前自动启动 C 的付费运行
      launchedRuns: plan.downstreamSeat.launchedRuns,
    },
  };
}

/**
 * 指定主持模式下的成员传话边界：非主持成员允许向主持栏回信，禁止自行扩大范围或直接驱动同伴席位。
 */
export function evaluateDesignatedHostRouting(input: {
  designatedHostTabId: string;
  fromTabId: string;
  toTabId: string;
  isReplyToHost: boolean;
  attemptsScopeExpansion?: boolean;
}): { allowed: boolean; reason: string | null } {
  if (input.attemptsScopeExpansion) {
    return {
      allowed: false,
      reason: "协作席位不能自行扩大目录、材料或写入范围，须由用户在确认卡批准。",
    };
  }
  if (input.fromTabId === input.designatedHostTabId) {
    return { allowed: true, reason: null };
  }
  if (input.isReplyToHost && input.toTabId === input.designatedHostTabId) {
    return { allowed: true, reason: null };
  }
  return {
    allowed: false,
    reason: "当前为指定主持协作模式：非主持成员只能向主持栏回信，不能直接向其他成员派发任务。",
  };
}

/**
 * 用户明确勾选采纳部分意见后触发下游条件接力席位 C（V24A / V24B）：
 * - 只把获准意见、输入版本与隔离交付路径交给 C（未采纳意见绝不混入）；
 * - 若材料版本已变化（如表 2 从 v3 变为 v4）或 C 隔离工作区未就绪，暂停 C（`launchedRuns === 0`）并完整保留前置证据。
 */
export function approveConditionalRelayAdoption(input: {
  plan: ConditionalRelayPlan;
  adoptedOpinionIds: readonly string[];
  currentMaterials: readonly MaterialVersionStamp[];
  budgetExceededReason?: string | null;
}): ConditionalRelayPlan {
  const { plan } = input;
  if (plan.downstreamSeat.status === "dispatched") {
    return plan;
  }

  const allOpinions = plan.upstreamSeats.flatMap((s) => s.opinions);
  const pickedSet = new Set(input.adoptedOpinionIds);
  const adopted = allOpinions.filter((op) => pickedSet.has(op.opinionId));
  if (adopted.length === 0) {
    return {
      ...plan,
      downstreamSeat: {
        ...plan.downstreamSeat,
        status: "waiting_human_adoption",
        pauseReason: "请至少勾选 1 条同意采纳的意见后再启动下游修改。",
      },
    };
  }

  const currentVersionMap = new Map(
    input.currentMaterials.map((m) => [m.materialRef, m.version]),
  );
  const drifted = plan.sharedMaterials.filter((base) => {
    const cur = currentVersionMap.get(base.materialRef);
    return !cur || cur !== base.version;
  });
  if (drifted.length > 0) {
    const driftDesc = drifted
      .map(
        (d) =>
          `${d.materialRef}（审阅基准 ${d.version} → 当前 ${
            currentVersionMap.get(d.materialRef) ?? "缺失"
          }）`,
      )
      .join("、");
    return {
      ...plan,
      downstreamSeat: {
        ...plan.downstreamSeat,
        status: "paused_material_version_changed",
        adoptedOpinionIds: adopted.map((a) => a.opinionId),
        pauseReason: `输入材料版本已变化：${driftDesc}。请先核对版本差异后再决定是否下发。`,
      },
    };
  }

  if (!plan.downstreamSeat.isolatedWorktreePath?.trim()) {
    return {
      ...plan,
      downstreamSeat: {
        ...plan.downstreamSeat,
        status: "paused_isolation_failed",
        adoptedOpinionIds: adopted.map((a) => a.opinionId),
        pauseReason: `下游可写席位「${plan.downstreamSeat.alias}」缺少独立隔离目录，已暂停启动且保留上游核查意见。`,
      },
    };
  }

  if (input.budgetExceededReason) {
    return {
      ...plan,
      downstreamSeat: {
        ...plan.downstreamSeat,
        status: "paused_guardrail",
        adoptedOpinionIds: adopted.map((a) => a.opinionId),
        pauseReason: input.budgetExceededReason,
      },
    };
  }

  const versionSummary = plan.sharedMaterials
    .map((m) => `${m.materialRef}@${m.version}`)
    .join("、");
  const opinionLines = adopted.map(
    (op, idx) =>
      `${idx + 1}. [${op.seatAlias} · ${op.opinionId}] ${op.summary}（依据：${op.evidenceRef}）`,
  );
  const payload = [
    `[条件接力任务 · 仅按作者已采纳条目在隔离目录修改，禁止扩大为全面改稿]`,
    `输入基准版本：${versionSummary}`,
    `隔离交付路径：${plan.downstreamSeat.targetDeliverablePath}`,
    `获准采纳的修改条目（共 ${adopted.length} 条）：`,
    ...opinionLines,
  ].join("\n");

  return {
    ...plan,
    downstreamSeat: {
      ...plan.downstreamSeat,
      status: "dispatched",
      launchedRuns: plan.downstreamSeat.launchedRuns + 1,
      adoptedOpinionIds: adopted.map((a) => a.opinionId),
      dispatchedPayload: payload,
      pauseReason: null,
    },
  };
}
