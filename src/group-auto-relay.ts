/**
 * 项目群低风险自动接力与封顶纯逻辑（批次 3）：
 * - 严格镜像 Rust `delegation.rs` 的硬封顶（每项目同时 ≤ 1、跨项目同时 ≤ 2、每步每天自动待办轮 ≤ 4）；
 * - 严禁自动执行重启前遗留的旧待办或旧保存点（只认本次打开 Mesa 之后的事件）；
 * - 严禁自动执行实验 / 设计 / 人工直接写的 instruction 待办（这些必须由人显式触发）；
 * - 全部纯函数，供 `ProjectGroupView` 协调器与 `tests/group-auto-relay.test.ts` 单测共用。
 */
import type { GroupMemberDto } from "./project-group.ts";
import type { OwnerInboxItemDto } from "./owner-inbox.ts";

export const MAX_ACTIVE_AUTO_PER_PROJECT = 1;
export const MAX_GLOBAL_CONCURRENT_AUTO = 2;
export const MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY = 4;

export interface DelegationConfigDto {
  configured: boolean;
  paused: boolean;
  autoAllowed: string[];
  dismissedPromotions?: string[];
  cleanApprovals?: Record<string, string[]>;
}

/** 步骤类型 → 授权清单类别（与 Rust `delegation.rs` 同口径；experiment/design/other 永不自动） */
export function orderKindForStepKind(stepKind: string): string | null {
  switch (stepKind) {
    case "search":
      return "search_lit";
    case "notes":
      return "read_notes";
    case "outline":
      return "revise_outline";
    case "draft":
    case "writing":
      return "revise_draft";
    case "polish":
    case "final":
      return "final_rerender";
    case "analysis":
      return "redo_analysis";
    case "clean":
      return "change_clean_rules";
    default:
      return null;
  }
}

/** 判断单条待办箱条目是否允许按授权清单自动启动 */
export function isInboxItemAutoAllowed(
  item: Pick<OwnerInboxItemDto, "status" | "kind" | "at">,
  stepKind: string,
  delegation: Pick<DelegationConfigDto, "configured" | "paused" | "autoAllowed">,
  sessionStartedAtMs: number,
): boolean {
  if (!delegation.configured || delegation.paused) return false;
  if (item.status !== "pending") return false;
  const itemMs = Date.parse(item.at);
  // 重启前遗留的旧待办绝不在打开软件时悄悄自动跑，必须等人确认
  if (!Number.isFinite(itemMs) || itemMs <= sessionStartedAtMs) return false;

  const allowed = new Set(delegation.autoAllowed);
  if (item.kind === "upstream_saved") {
    // 实验/设计类步骤即使上游有保存也不自动重跑实验
    if (stepKind === "experiment" || stepKind === "design") return false;
    return allowed.has("downstream_followup");
  }
  if (item.kind === "new_fulltext") {
    return allowed.has("new_fulltext");
  }
  if (item.kind === "rework") {
    const orderKind = orderKindForStepKind(stepKind);
    return orderKind !== null && allowed.has(orderKind);
  }
  // 人手工记的 instruction 或 verify_blocked 不做未经点击的静默触发
  return false;
}

/** 挑出某位负责人此刻允许按授权清单自动执行的待办项（仍按同源同类合轮规矩取第一组） */
export function filterAutoEligibleInboxItems(
  items: readonly OwnerInboxItemDto[],
  stepKind: string,
  delegation: Pick<DelegationConfigDto, "configured" | "paused" | "autoAllowed">,
  sessionStartedAtMs: number,
): OwnerInboxItemDto[] {
  return items.filter((it) =>
    isInboxItemAutoAllowed(it, stepKind, delegation, sessionStartedAtMs),
  );
}

/** 硬封顶检查：同项目 ≤ 1、跨项目 ≤ 2、单步每日自动待办轮 ≤ 4 */
export function canAutoRunInProject(params: {
  delegation: Pick<DelegationConfigDto, "configured" | "paused">;
  projectInFlight: number;
  globalInFlight: number;
  stepDailyCount: number;
}): boolean {
  if (!params.delegation.configured || params.delegation.paused) return false;
  if (params.projectInFlight >= MAX_ACTIVE_AUTO_PER_PROJECT) return false;
  if (params.globalInFlight >= MAX_GLOBAL_CONCURRENT_AUTO) return false;
  if (params.stepDailyCount >= MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY) return false;
  return true;
}

/** 交前自查自动返改资格检查：仅对本次会话新交差且存在核验拦下的步骤生效，受同套封顶与单轮去重约束 */
export function canAutoSelfCheckRetry(params: {
  delegation: Pick<DelegationConfigDto, "configured" | "paused" | "autoAllowed">;
  member: Pick<GroupMemberDto, "state" | "checksBlocked" | "workspaceId">;
  projectInFlight: number;
  globalInFlight: number;
  stepDailyCount: number;
  latestRunId: string | null;
  latestRunAt: string | null;
  attemptedRoundIds: ReadonlySet<string>;
  sessionStartedAtMs: number;
}): boolean {
  if (!params.delegation.autoAllowed.includes("self_check")) return false;
  if (
    !canAutoRunInProject({
      delegation: params.delegation,
      projectInFlight: params.projectInFlight,
      globalInFlight: params.globalInFlight,
      stepDailyCount: params.stepDailyCount,
    })
  ) {
    return false;
  }
  if (params.member.state !== "review" || params.member.checksBlocked <= 0) return false;
  if (!params.member.workspaceId || !params.latestRunId) return false;
  if (params.attemptedRoundIds.has(params.latestRunId)) return false;
  const runMs = params.latestRunAt ? Date.parse(params.latestRunAt) : Number.NaN;
  if (!Number.isFinite(runMs) || runMs <= params.sessionStartedAtMs) return false;
  return true;
}

const DAILY_CAP_PREFIX = "ccode.autoRelay.day.";

function todayStamp(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function readStepAutoRoundsToday(
  projectKey: string,
  stepKey: string,
  storage?: Pick<Storage, "getItem">,
  now?: Date,
): number {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return 0;
  try {
    const raw = store.getItem(`${DAILY_CAP_PREFIX}${todayStamp(now)}:${projectKey}:${stepKey}`);
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function bumpStepAutoRoundsToday(
  projectKey: string,
  stepKey: string,
  storage?: Pick<Storage, "getItem" | "setItem">,
  now?: Date,
): number {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  const next = readStepAutoRoundsToday(projectKey, stepKey, store, now) + 1;
  if (store) {
    try {
      store.setItem(`${DAILY_CAP_PREFIX}${todayStamp(now)}:${projectKey}:${stepKey}`, String(next));
    } catch {
      /* 存储不可用时不阻断 */
    }
  }
  return next;
}
