/**
 * 项目助手与主对话贯通桥接纯逻辑（R26，验收 V26A / V26B）：
 * 1. 收敛实际可用动作注册表：双向对齐主对话十类操作卡、项目助手动作按钮、MCP 提议工具与多端分级（`OP_TIERS`），
 *    彻底标明并拦截已退役工具（`delegate` / `run_own` / `consult_create`），保留多端边界；
 * 2. 昨日/最近进度本地事实快照：按时间与来源路径聚合本地步骤/任务、最近采纳回执、未决留话与错误记录，
 *    产出直达原任务或步骤的返回定位（零额外付费总结调用）；
 * 3. 请原负责人继续执行：优先复用仍存活的原运行（`reuse_existing_run` / `mail_send`）而不盲目新开运行，
 *    并结合 R32 原子 `operationId` 领取确保跨桌面、手机、飞书与桌宠只产生 1 个动作；
 * 4. 五类异常边界（退役工具 / 同名收件人歧义 / 权限不足 / 连接离线 / 状态未知）：绝不广播、绝不自动换人、
 *    绝不虚报「已派发/已开工」，只返回具体可执行的下一步指引。
 */

import {
  executeClaimedWorkOrderDispatch,
  type ClaimInvokeFn,
  type ClaimedDispatchExecutionResult,
  type DispatchClaimSource,
} from "./assistant-dispatch-claim.ts";
import { OP_TIERS, opAllowed, type AssistantOp, type OpChannel } from "./assistant-ops.ts";
import { pathWithin, samePath } from "./path-utils.ts";
import type { AssistantActionKind, WorkOrder } from "./project-assistant.ts";

export type BridgeFailureCode =
  | "retired_tool"
  | "ambiguous_recipient"
  | "insufficient_permission"
  | "connection_offline"
  | "delivery_state_unknown";

export interface ConvergedActionEntry {
  id: string;
  assistantAction?: AssistantActionKind;
  mainChatKind?: string;
  mcpTool?: string;
  opTier: AssistantOp;
  status: "active" | "retired";
  nextStepWhenBlocked: string;
}

export const RETIRED_ASSISTANT_TOOLS: Readonly<Record<string, string>> = {
  delegate:
    "旧版项目群自动认领工具 `delegate` 已退役，本次未启动任何运行；请在主对话确认派活操作卡，或使用 `brief_for` 起草交接单。",
  run_own:
    "旧版后台自跑工具 `run_own` 已退役，本次未启动任何运行；请在主对话确认任务操作卡，或开启受控子会话处理。",
  consult_create:
    "旧版独立研讨发起命令 `consult_create` 已退场，本次未发起专家调用；请在主对话确认会审建议卡或从顶栏「协作 → 独立会审」发起（历史记录经「协作 → 历史研讨记录」只读查看）。",
};

export const CONVERGED_ASSISTANT_MAIN_ACTIONS: readonly ConvergedActionEntry[] = [
  {
    id: "view_step_or_file",
    assistantAction: "step",
    mainChatKind: "view",
    mcpTool: "suggest_actions",
    opTier: "navigate",
    status: "active",
    nextStepWhenBlocked: "请在电脑端主对话打开目标步骤或右侧「文件」栏查看",
  },
  {
    id: "review_candidate",
    assistantAction: "review",
    mainChatKind: "review",
    mcpTool: "suggest_actions",
    opTier: "adopt_review",
    status: "active",
    nextStepWhenBlocked: "审阅采纳属于桌面专属操作，请回到电脑端 Mesa 主对话右侧「清单 / 审阅」处理",
  },
  {
    id: "update_task_book",
    assistantAction: "discuss",
    mainChatKind: "update_task_book",
    mcpTool: "apply_draft",
    opTier: "write_back",
    status: "active",
    nextStepWhenBlocked: "更新任务书草稿需在电脑端主对话预览差异并确认写回",
  },
  {
    id: "dispatch_or_start",
    assistantAction: "project",
    mainChatKind: "start",
    mcpTool: "propose_work_order",
    opTier: "dispatch",
    status: "active",
    nextStepWhenBlocked: "请先在主对话或项目助手核对任务单内容后点击「派出去」",
  },
  {
    id: "relay_mail",
    assistantAction: "mail",
    mainChatKind: "revisit",
    mcpTool: "ask",
    opTier: "relay",
    status: "active",
    nextStepWhenBlocked: "请确认目标负责人运行仍在线或先点选具体收件会话",
  },
  {
    id: "propose_rework",
    assistantAction: "step",
    mainChatKind: "propose_rework",
    mcpTool: "propose_rework",
    opTier: "rework",
    status: "active",
    nextStepWhenBlocked: "发补料返工单需在电脑端确认跟进范围与工作副本状态",
  },
  {
    id: "independent_review",
    assistantAction: "consult",
    mainChatKind: "collaborate",
    mcpTool: "consult",
    opTier: "discuss",
    status: "active",
    nextStepWhenBlocked: "多模型独立会审需在电脑端主对话确认席位、材料范围与花费上限后启动",
  },
  {
    id: "schedule_draft",
    assistantAction: "project",
    mainChatKind: "schedule_draft",
    mcpTool: "apply_draft",
    opTier: "navigate",
    status: "active",
    nextStepWhenBlocked: "定时计划草案需在电脑端主对话核对时区与执行频率后确认创建",
  },
  {
    id: "remember_knowledge",
    mainChatKind: "draft",
    mcpTool: "propose_memory",
    opTier: "remember",
    status: "active",
    nextStepWhenBlocked: "请在记忆候选卡上确认记入本项目知识或仅本轮生效",
  },
  {
    id: "retired_delegate",
    mcpTool: "delegate",
    opTier: "dispatch",
    status: "retired",
    nextStepWhenBlocked: RETIRED_ASSISTANT_TOOLS.delegate,
  },
  {
    id: "retired_run_own",
    mcpTool: "run_own",
    opTier: "dispatch",
    status: "retired",
    nextStepWhenBlocked: RETIRED_ASSISTANT_TOOLS.run_own,
  },
  {
    id: "retired_consult_create",
    mcpTool: "consult_create",
    opTier: "discuss",
    status: "retired",
    nextStepWhenBlocked: RETIRED_ASSISTANT_TOOLS.consult_create,
  },
];

export interface ActionGateDecision {
  allowed: boolean;
  failureCode: BridgeFailureCode | null;
  tier: "auto" | "tap" | "desktop" | null;
  claimedStarted: false;
  nextStep: string;
}

/** 校验动作或工具在当前端（桌面 / 手机等）是否可执行，对退役工具与桌面专属权限返回明确下一步指引 */
export function evaluateConvergedActionGate(
  toolOrOpName: string,
  channel: OpChannel,
): ActionGateDecision {
  const key = (toolOrOpName ?? "").trim();
  if (!key) {
    return {
      allowed: false,
      failureCode: "retired_tool",
      tier: null,
      claimedStarted: false,
      nextStep: "未指定有效动作，请在主对话选择具体任务或步骤后再试。",
    };
  }
  const retiredMsg = RETIRED_ASSISTANT_TOOLS[key];
  if (retiredMsg) {
    return {
      allowed: false,
      failureCode: "retired_tool",
      tier: null,
      claimedStarted: false,
      nextStep: retiredMsg,
    };
  }
  const matched = CONVERGED_ASSISTANT_MAIN_ACTIONS.find(
    (a) =>
      a.status === "active" &&
      (a.id === key || a.mcpTool === key || a.mainChatKind === key || a.assistantAction === key),
  );
  const op: AssistantOp | null = matched
    ? matched.opTier
    : key in OP_TIERS
      ? (key as AssistantOp)
      : null;
  if (!op) {
    return {
      allowed: false,
      failureCode: "retired_tool",
      tier: null,
      claimedStarted: false,
      nextStep: `动作「${key}」不在受控白名单内，未执行任何后台操作；请通过主对话操作卡或右侧面板手动处理。`,
    };
  }
  const tier = OP_TIERS[op];
  if (!opAllowed(op, channel)) {
    return {
      allowed: false,
      failureCode: "insufficient_permission",
      tier,
      claimedStarted: false,
      nextStep:
        matched?.nextStepWhenBlocked ??
        `该操作属于电脑端专属确认项，当前端权限不足，未启动任何任务；请回到电脑上的 Mesa 主对话处理。`,
    };
  }
  return {
    allowed: true,
    failureCode: null,
    tier,
    claimedStarted: false,
    nextStep: "",
  };
}

// ── 昨日 / 最近进度事实查询（V26A） ──

const YESTERDAY_PROGRESS_RE =
  /(昨天|昨日|昨晚|上次|上回|最近|前天).{0,8}(进度|做到哪|进展|干了什么|停在哪|到哪一步|做了什么)|(进度|做到哪了?).{0,6}(昨天|上次)/i;

export function isYesterdayProgressQuery(question: string): boolean {
  return YESTERDAY_PROGRESS_RE.test((question ?? "").trim());
}

export interface ProgressFactEventInput {
  id: string;
  kind: "step_work" | "goal_task" | "adoption_receipt" | "pending_mail" | "error_record";
  title: string;
  summary: string;
  at: string;
  stepIndex?: number | null;
  stepName?: string | null;
  taskId?: string | null;
  worktreePath?: string | null;
  sourcePath?: string | null;
}

export interface ProgressReturnTarget {
  projectRoot: string;
  focus: "step" | "goal" | "overview";
  stepIndex: number | null;
  taskId: string | null;
  worktreePath: string | null;
  buttonLabel: string;
}

export interface FactualProgressSnapshot {
  hasFacts: boolean;
  headline: string;
  timelineItems: Array<{
    id: string;
    at: string;
    kind: ProgressFactEventInput["kind"];
    title: string;
    summary: string;
    provenance: string;
  }>;
  returnTarget: ProgressReturnTarget;
}

/**
 * 组装本地事实进度快照（不产生额外付费总结调用），并给出可一键回到原任务或原步骤的导航目标。
 */
export function buildFactualProgressSnapshot(input: {
  projectRoot: string;
  events: readonly ProgressFactEventInput[];
}): FactualProgressSnapshot {
  const sorted = [...input.events].sort((a, b) => b.at.localeCompare(a.at));
  const timelineItems = sorted.slice(0, 8).map((ev) => ({
    id: ev.id,
    at: ev.at,
    kind: ev.kind,
    title: ev.title,
    summary: ev.summary,
    provenance:
      ev.sourcePath?.trim() ||
      (ev.stepName ? `步骤「${ev.stepName}」` : ev.taskId ? `任务 ${ev.taskId}` : "项目本地记录"),
  }));

  const primaryTask = sorted.find(
    (ev) =>
      (ev.kind === "step_work" || ev.kind === "goal_task" || ev.kind === "adoption_receipt") &&
      (ev.stepIndex != null || Boolean(ev.taskId?.trim())),
  );

  if (!primaryTask) {
    return {
      hasFacts: timelineItems.length > 0,
      headline:
        timelineItems.length > 0
          ? `最近一条记录：${timelineItems[0]!.title}（${timelineItems[0]!.at}）`
          : "当前项目暂无最近活动记录，可打开项目概览查看步骤与资料清单。",
      timelineItems,
      returnTarget: {
        projectRoot: input.projectRoot,
        focus: "overview",
        stepIndex: null,
        taskId: null,
        worktreePath: null,
        buttonLabel: "打开项目概览",
      },
    };
  }

  const returnTarget: ProgressReturnTarget =
    primaryTask.stepIndex != null
      ? {
          projectRoot: input.projectRoot,
          focus: "step",
          stepIndex: primaryTask.stepIndex,
          taskId: null,
          worktreePath: primaryTask.worktreePath ?? null,
          buttonLabel: `回到原步骤：${primaryTask.stepName || `第 ${primaryTask.stepIndex + 1} 步`}`,
        }
      : {
          projectRoot: input.projectRoot,
          focus: "goal",
          stepIndex: null,
          taskId: primaryTask.taskId ?? null,
          worktreePath: primaryTask.worktreePath ?? null,
          buttonLabel: `回到原任务：${primaryTask.title}`,
        };

  return {
    hasFacts: true,
    headline: `上次停在「${primaryTask.title}」（${primaryTask.at}）：${primaryTask.summary}`,
    timelineItems,
    returnTarget,
  };
}

// ── 请原负责人继续执行与五类异常不虚报开工守卫（V26A / V26B） ──

export interface ContinuationCandidateAssignee {
  assigneeId: string;
  displayName: string;
  kind: "step" | "goal" | "advisor" | "session";
  stepIndex?: number | null;
  taskId?: string | null;
  worktreePath?: string | null;
  runId?: string | null;
  running: boolean;
  shell?: boolean;
  permissionTier: "discuss" | "ask" | "auto" | "full" | string;
  profileId?: string | null;
  profileOnline?: boolean;
  profileBlockedReason?: string | null;
  lastActiveAt: string;
}

export type ContinuationPlan =
  | {
      ok: true;
      mode: "reuse_existing_run" | "resume_closed_session";
      claimedStarted: false;
      assignee: ContinuationCandidateAssignee;
      reusedRunId: string | null;
      spawnNewRun: boolean;
      summary: string;
    }
  | {
      ok: false;
      failureCode: BridgeFailureCode;
      claimedStarted: false;
      launchedRuns: 0;
      ambiguousCandidates?: Array<{ assigneeId: string; displayName: string; detail: string }>;
      reason: string;
      nextStep: string;
    };

/**
 * 解析「请刚才那位 / 原来那位 / 指定名称继续」：
 * - 若原运行仍存活（`running && !shell && runId`），优先走 `reuse_existing_run`（通过留话复用原会话，绝不重复新开运行）；
 * - 若遇到退役工具、同名收件人歧义、权限不足、离线或上次投递状态未知（`pending_verify`），只返回可执行下一步，绝不广播或虚报开工。
 */
export function resolveOriginalAssigneeContinuation(input: {
  projectRoot: string;
  requestedToolOrAction?: string | null;
  recipientQuery?: string | null;
  explicitAssigneeId?: string | null;
  channel: OpChannel;
  requiresWrite?: boolean;
  previousClaimState?: "claimed" | "dispatched" | "pending_verify" | null;
  previousOperationId?: string | null;
  candidates: readonly ContinuationCandidateAssignee[];
  isWindows?: boolean;
}): ContinuationPlan {
  // 1. 退役工具拦截
  if (input.requestedToolOrAction) {
    const gate = evaluateConvergedActionGate(input.requestedToolOrAction, input.channel);
    if (!gate.allowed) {
      return {
        ok: false,
        failureCode: gate.failureCode ?? "retired_tool",
        claimedStarted: false,
        launchedRuns: 0,
        reason: `操作「${input.requestedToolOrAction}」当前不可执行`,
        nextStep: gate.nextStep,
      };
    }
  }

  // 2. 上次派发状态未知（pending_verify）不自动重发
  if (input.previousClaimState === "pending_verify") {
    const opLabel = input.previousOperationId ? `（操作号 ${input.previousOperationId}）` : "";
    return {
      ok: false,
      failureCode: "delivery_state_unknown",
      claimedStarted: false,
      launchedRuns: 0,
      reason: `上一次操作回执状态未知${opLabel}，尚未确认原运行是否已启动`,
      nextStep:
        "请先在主对话或项目概览核对原任务运行状态；确认未启动后再手动发起，系统不会自动补发。",
    };
  }

  const isWin = Boolean(input.isWindows);
  const inProject = input.candidates.filter((c) => {
    if (!c.worktreePath || !input.projectRoot) return true;
    return (
      samePath(c.worktreePath, input.projectRoot, isWin) ||
      pathWithin(c.worktreePath, input.projectRoot, isWin) ||
      c.worktreePath.startsWith(input.projectRoot)
    );
  });

  // 3. 匹配收件人并硬性阻断同名歧义（绝不广播或盲猜第一个）
  let matched: ContinuationCandidateAssignee[] = [];
  const explicitId = (input.explicitAssigneeId ?? "").trim();
  const query = (input.recipientQuery ?? "").trim();

  if (explicitId) {
    matched = inProject.filter(
      (c) => c.assigneeId === explicitId || (c.runId && c.runId === explicitId),
    );
  } else if (query && !/^(原来那位|刚才那位|上一位|原人|他|她|它)$/.test(query)) {
    const exact = inProject.filter(
      (c) => c.displayName.trim().toLowerCase() === query.toLowerCase(),
    );
    matched =
      exact.length > 0
        ? exact
        : inProject.filter((c) => c.displayName.toLowerCase().includes(query.toLowerCase()));
  } else {
    // 「请原人继续」：取最近活动的非空候选；若同一最近时刻或同一目录并存多位同名活跃候选同样判歧义
    const sorted = [...inProject].sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
    if (sorted.length > 0) {
      const top = sorted[0]!;
      const ties = sorted.filter(
        (c) =>
          c.assigneeId !== top.assigneeId &&
          c.running &&
          top.running &&
          (c.displayName.trim() === top.displayName.trim() || c.lastActiveAt === top.lastActiveAt),
      );
      matched = [top, ...ties];
    }
  }

  if (matched.length === 0) {
    return {
      ok: false,
      failureCode: "ambiguous_recipient",
      claimedStarted: false,
      launchedRuns: 0,
      reason: query ? `当前项目中未找到匹配的收件人「${query}」` : "当前项目尚无可供接续的最近任务负责人",
      nextStep: "请在主对话侧栏点选要继续的具体对话或步骤，不会向全部成员广播。",
    };
  }

  if (matched.length > 1) {
    return {
      ok: false,
      failureCode: "ambiguous_recipient",
      claimedStarted: false,
      launchedRuns: 0,
      ambiguousCandidates: matched.map((c) => ({
        assigneeId: c.assigneeId,
        displayName: c.displayName,
        detail: `${c.kind} · ${c.runId ? `运行 ${c.runId.slice(0, 8)}` : "未运行"}`,
      })),
      reason: `匹配到 ${matched.length} 位同名或并列收件人（${matched.map((m) => `${m.displayName}[${m.assigneeId}]`).join("、")}）`,
      nextStep: "请明确点选其中一位具体负责人（或指定会话编号），系统不会群发广播或猜测代选。",
    };
  }

  const target = matched[0]!;

  // 4. 权限校验（跨端桌面专属限制 + 只读会话请求写文件拦截）
  if (input.requiresWrite && target.permissionTier === "discuss") {
    return {
      ok: false,
      failureCode: "insufficient_permission",
      claimedStarted: false,
      launchedRuns: 0,
      reason: `「${target.displayName}」当前处于只读讨论权限（discuss），不能直接改写项目文件`,
      nextStep:
        input.channel === "desktop"
          ? "请在主对话将任务派往独立隔离可写工作树，或先由用户授权升级该会话权限。"
          : "请回到电脑端 Mesa 主对话批准可写隔离工作区后再继续。",
    };
  }

  // 5. 连接离线 / 未就绪拦截
  if (target.profileOnline === false || Boolean(target.profileBlockedReason?.trim())) {
    const why = target.profileBlockedReason?.trim() || "所绑定的连接离线或登录凭证已失效";
    return {
      ok: false,
      failureCode: "connection_offline",
      claimedStarted: false,
      launchedRuns: 0,
      reason: `「${target.displayName}」当前无法连接（${why}），未启动运行`,
      nextStep: "请打开「连接管理」修复登录状态或切换到本机就绪连接后再试，系统不会自动偷换其他付费账号。",
    };
  }

  // 6. 存活运行优先复用（绝不重复新开第二个运行）
  if (target.running && !target.shell && target.runId) {
    return {
      ok: true,
      mode: "reuse_existing_run",
      claimedStarted: false,
      assignee: target,
      reusedRunId: target.runId,
      spawnNewRun: false,
      summary: `优先复用「${target.displayName}」正在运行的既有会话（${target.runId}），不新开重复进程`,
    };
  }

  return {
    ok: true,
    mode: "resume_closed_session",
    claimedStarted: false,
    assignee: target,
    reusedRunId: null,
    spawnNewRun: true,
    summary: `「${target.displayName}」原运行已结束，将按原任务身份接回历史会话继续`,
  };
}

/**
 * 结合 R32 跨端原子领取执行「请原人继续」：
 * - 前置边界（退役工具 / 同名歧义 / 权限不足 / 离线 / 状态未知）不通过时，0 领取副作用、0 运行启动、绝不虚报开工；
 * - 通过后走 `executeClaimedWorkOrderDispatch`，桌面与手机并发点击同一接续动作时严格只产生 1 个动作（优先 `mail` 复用既有运行）。
 */
export async function executeClaimedOriginalContinuation(input: {
  projectRoot: string;
  turnAt: string;
  source: DispatchClaimSource;
  instruction: string;
  plan: ContinuationPlan;
  order: WorkOrder;
  sendMailToExistingRun: (runId: string, text: string) => Promise<{ mailId: string }>;
  resumeClosedAssignee: () => Promise<{ worktreePath?: string }>;
  invokeFn?: ClaimInvokeFn;
  nowIso?: () => string;
}): Promise<{
  ok: boolean;
  reusedExistingRun: boolean;
  executedByCaller: boolean;
  operationId: string | null;
  failureCode: BridgeFailureCode | null;
  nextStep: string | null;
  claimResult: ClaimedDispatchExecutionResult | null;
}> {
  if (!input.plan.ok) {
    return {
      ok: false,
      reusedExistingRun: false,
      executedByCaller: false,
      operationId: null,
      failureCode: input.plan.failureCode,
      nextStep: input.plan.nextStep,
      claimResult: null,
    };
  }

  const validPlan = input.plan;
  const claimResult = await executeClaimedWorkOrderDispatch({
    projectRoot: input.projectRoot,
    turnAt: input.turnAt,
    source: input.source,
    order: input.order,
    invokeFn: input.invokeFn,
    nowIso: input.nowIso,
    runDispatch: async () => {
      if (validPlan.mode === "reuse_existing_run" && validPlan.reusedRunId) {
        const sent = await input.sendMailToExistingRun(validPlan.reusedRunId, input.instruction);
        return {
          mode: "mail",
          mailId: sent.mailId,
          worktreePath: validPlan.assignee.worktreePath ?? undefined,
          note: `已复用「${validPlan.assignee.displayName}」既有运行（${validPlan.reusedRunId}）送达跟进指令`,
        };
      }
      const resumed = await input.resumeClosedAssignee();
      return {
        mode: "resume",
        worktreePath: resumed.worktreePath ?? validPlan.assignee.worktreePath ?? undefined,
        note: `已接回「${validPlan.assignee.displayName}」上次会话继续处理`,
      };
    },
  });

  return {
    ok: claimResult.ok,
    reusedExistingRun: validPlan.mode === "reuse_existing_run" && claimResult.executedByCaller,
    executedByCaller: claimResult.executedByCaller,
    operationId: claimResult.operationId,
    failureCode: claimResult.state === "pending_verify" ? "delivery_state_unknown" : null,
    nextStep:
      claimResult.state === "pending_verify"
        ? "请先在主对话或项目概览核对原任务运行是否已收到指令，系统不会自动重发。"
        : null,
    claimResult,
  };
}
