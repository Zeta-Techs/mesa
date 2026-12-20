/**
 * 项目级手动、建议与受限自动协作的前端纯逻辑（R53，V53A / V53B）。
 * 前端只负责展示可解释状态和派发前快速预检，Rust `desk_broker/auto_collab.rs`
 * 是最终裁决。任何暂停结果都不会写正式文件，也不会静默换连接或重试计费请求。
 */
import type { ReviewMaterialVersionDto } from "./review-launch-guard";

export const COLLABORATION_MODES = ["manual", "suggest", "bounded_auto"] as const;
export type CollaborationMode = (typeof COLLABORATION_MODES)[number];

export interface BoundedAutoConnection {
  seatId: string;
  profileId: string;
  agentId: string;
  model: string;
  official: boolean;
  quotedUsdPerCall: number | null;
}

/** 受限自动的七要素授权单。字段保持和 Rust DTO 的 camelCase 对齐。 */
export interface BoundedAutoAuthorization {
  authorizationId: string;
  selectedSeats: string[];
  connections: BoundedAutoConnection[];
  readableMaterials: string[];
  maxCalls: number;
  maxRounds: number;
  budgetUsd: number | null;
  expiresAt: string;
  allowedPurpose: string;
  source: string;
}

export interface BoundedAutoDispatchInput {
  mode: CollaborationMode | string;
  authorization?: BoundedAutoAuthorization | null;
  requestedSeats: string[];
  requestedMaterials: string[];
  requestedProfileIds: string[];
  requestedCalls: number;
  requestedRound: number;
  usedCalls?: number;
  spentUsd?: number;
  purpose: string;
  now: string;
  revoked?: boolean;
  stopRequested?: boolean;
}

export interface BoundedAutoDispatchDecision {
  mode: string;
  allowed: boolean;
  paused: boolean;
  code: string;
  message: string;
  authorizationSource: string | null;
  remainingCalls: number;
  remainingRounds: number;
  extraExpertCalls: number;
  formalWrites: number;
  unknownCostConnections: string[];
  activity: string[];
}

export interface BoundedAutoActivity {
  activityId: string;
  authorizationId: string;
  source: string;
  state: "queued" | "running" | "paused" | "revoked" | "stopped" | "stop_requested" | "completed" | "pending_verify";
  dispatchedCalls: number;
  requestedCalls: number;
  stopRequested: boolean;
  revoked: boolean;
}

export interface ProjectAutoCollabState {
  mode: CollaborationMode;
  authorization: (BoundedAutoAuthorization & {
    usedCalls: number;
    spentUsd: number;
    reservedUsd: number;
    revoked: boolean;
    materials: ReviewMaterialVersionDto[];
  }) | null;
  activities: (BoundedAutoActivity & {
    proposalId: string;
    reviewId: string;
    message: string | null;
  })[];
  chatPaused?: boolean;
}

export function autoCollabMaterialKey(material: ReviewMaterialVersionDto): string {
  return `${material.path} | ${material.range ?? ""} | ${material.approvedSha256 ?? ""}`;
}

export function collaborationModeLabel(mode: CollaborationMode | string): string {
  if (mode === "manual") return "手动";
  if (mode === "bounded_auto") return "受限自动";
  return "建议";
}

export function collaborationModeHint(mode: CollaborationMode | string): string {
  if (mode === "manual") return "不主动派发，由你手动发起";
  if (mode === "bounded_auto") return "仅按完整授权单自动派发，超界立即暂停";
  return "弹出可编辑建议卡，等你确认后再派发";
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

function pause(
  input: BoundedAutoDispatchInput,
  code: string,
  message: string,
  authorizationSource: string | null,
  remainingCalls: number,
  remainingRounds: number,
  unknownCostConnections: string[] = [],
): BoundedAutoDispatchDecision {
  return {
    mode: input.mode.trim(),
    allowed: false,
    paused: true,
    code,
    message,
    authorizationSource,
    remainingCalls,
    remainingRounds,
    extraExpertCalls: Math.max(0, Math.floor(input.usedCalls ?? 0)),
    formalWrites: 0,
    unknownCostConnections,
    activity: [],
  };
}

function isValidBudget(value: number | null | undefined, allOfficial: boolean): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    (allOfficial ? value >= 0 : value > 0)
  );
}

function parseRfc3339(value: string): number {
  const text = value.trim();
  return /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/.test(text) ? Date.parse(text) : NaN;
}

/** 与 Rust 权威判定同口径的前端派发前预检。 */
export function evaluateBoundedAutoDispatch(
  input: BoundedAutoDispatchInput,
): BoundedAutoDispatchDecision {
  const mode = input.mode.trim();
  if (mode === "manual") {
    return pause(input, "manual_requires_user", "当前项目处于手动模式，不主动派发，请由你手动发起", null, 0, 0);
  }
  if (mode === "suggest") {
    return pause(
      input,
      "suggestion_requires_confirmation",
      "当前项目处于建议模式，已回到可编辑建议预览，等待你确认",
      null,
      0,
      0,
    );
  }
  if (mode !== "bounded_auto") {
    return pause(input, "unknown_collaboration_mode", "未知协作模式，已暂停自动派发", null, 0, 0);
  }

  const auth = input.authorization;
  const source = auth?.source.trim() || null;
  const selectedSeats = unique(auth?.selectedSeats ?? []);
  const requestedSeats = unique(input.requestedSeats);
  const allowedMaterials = new Set(unique(auth?.readableMaterials ?? []));
  const requestedMaterials = unique(input.requestedMaterials);
  const connections = auth?.connections ?? [];
  const dispatchConnections = requestedSeats
    .map((seatId) => connections.find((connection) => connection.seatId.trim() === seatId))
    .filter((connection): connection is BoundedAutoConnection => Boolean(connection));
  const fixedProfiles = new Set(dispatchConnections.map((c) => c.profileId.trim()).filter(Boolean));
  const requestedProfiles = new Set(unique(input.requestedProfileIds));
  const remainingCalls = Math.max(0, Math.floor((auth?.maxCalls ?? 0) - (input.usedCalls ?? 0)));
  const remainingRounds = Math.max(0, Math.floor((auth?.maxRounds ?? 0) - Math.max(0, input.requestedRound - 1)));
  const allOfficial = connections.length > 0 && connections.every((connection) => connection.official);
  const incomplete =
    !auth ||
    !auth.authorizationId.trim() ||
    selectedSeats.length === 0 ||
    connections.length !== selectedSeats.length ||
    selectedSeats.some((id) => connections.filter((c) => id === c.seatId.trim()).length !== 1) ||
    connections.some((c) => !c.profileId.trim() || !c.agentId.trim() || !c.model.trim()) ||
    allowedMaterials.size === 0 ||
    !Number.isInteger(auth.maxCalls) ||
    auth.maxCalls <= 0 ||
    !Number.isInteger(auth.maxRounds) ||
    auth.maxRounds <= 0 ||
    !isValidBudget(auth.budgetUsd, allOfficial) ||
    !auth.allowedPurpose.trim() ||
    !source;
  if (incomplete) {
    return pause(
      input,
      "authorization_incomplete",
      auth ? "受限自动授权未完整绑定对象、固定连接、材料范围、次数、预算、到期时间或用途，已退回建议确认" : "受限自动缺少完整七要素授权单，已退回建议确认",
      source,
      remainingCalls,
      remainingRounds,
    );
  }

  const now = parseRfc3339(input.now);
  const expires = parseRfc3339(auth.expiresAt);
  if (!Number.isFinite(now) || !Number.isFinite(expires) || expires <= now) {
    return pause(input, "authorization_expired", "授权已到期或无法核验，已暂停自动派发", source, remainingCalls, remainingRounds);
  }
  if (input.revoked) {
    return pause(input, "authorization_revoked", "授权已撤销，已停止尚未发出的派发", source, remainingCalls, remainingRounds);
  }
  if (input.stopRequested) {
    return pause(input, "dispatch_stop_requested", "已请求停止在途派发，未发出的席位不会再启动", source, remainingCalls, remainingRounds);
  }
  if (!input.purpose.trim() || input.purpose.trim() !== auth.allowedPurpose.trim()) {
    return pause(input, "purpose_changed", "允许用途发生变化，旧授权不再适用，已退回建议确认", source, remainingCalls, remainingRounds);
  }
  if (!requestedSeats.length || requestedSeats.some((s) => !selectedSeats.includes(s))) {
    return pause(input, "seat_scope_expanded", "请求席位超出授权对象范围，已暂停自动派发", source, remainingCalls, remainingRounds);
  }
  if (requestedProfiles.size !== fixedProfiles.size || [...requestedProfiles].some((p) => !fixedProfiles.has(p))) {
    return pause(input, "connection_changed", "请求连接与授权固定 profileId 不一致，已暂停且不自动换连接", source, remainingCalls, remainingRounds);
  }
  if (!requestedMaterials.length || requestedMaterials.some((m) => !allowedMaterials.has(m))) {
    return pause(input, "material_scope_expanded", "请求材料范围超出授权目录，已暂停自动派发", source, remainingCalls, remainingRounds);
  }
  if (!Number.isInteger(input.requestedRound) || input.requestedRound < 1 || input.requestedRound > auth.maxRounds) {
    return pause(input, "round_limit_exceeded", "请求轮次超出授权上限，已暂停并退回建议确认", source, remainingCalls, remainingRounds);
  }
  if (input.requestedCalls !== dispatchConnections.length || input.requestedCalls > remainingCalls) {
    return pause(input, "call_limit_exceeded", "请求调用次数超出剩余额度，已暂停并退回建议确认", source, remainingCalls, remainingRounds);
  }

  const unknown = unique(dispatchConnections
    .filter((c) => !c.official && !(typeof c.quotedUsdPerCall === "number" && Number.isFinite(c.quotedUsdPerCall) && c.quotedUsdPerCall > 0))
    .map((c) => `${c.profileId.trim()}（${c.model.trim()}）`));
  if (unknown.length > 0) {
    return pause(
      input,
      "unknown_cost",
      `存在未报价按量连接：${unknown.join("、")}，有花费硬上限时整组不自动启动`,
      source,
      remainingCalls,
      remainingRounds,
      unknown,
    );
  }
  const estimated = dispatchConnections.reduce((sum, connection) => sum + (connection.official ? 0 : (connection.quotedUsdPerCall ?? 0)), 0);
  const spent = input.spentUsd ?? 0;
  if (!Number.isFinite(spent) || spent < 0 || spent + estimated > (auth.budgetUsd ?? 0) + 1e-9) {
    return pause(input, "budget_exceeded", "预计花费将超过授权硬上限，已暂停且不重试计费请求", source, remainingCalls, remainingRounds);
  }
  return {
    mode: "bounded_auto",
    allowed: true,
    paused: false,
    code: "bounded_auto_allowed",
    message: `授权单 ${auth.authorizationId.trim()} 可放行 ${input.requestedCalls} 次调用，授权来源：${source}，放行后剩余 ${remainingCalls - input.requestedCalls} 次调用 / ${remainingRounds} 轮`,
    authorizationSource: source,
    remainingCalls: remainingCalls - input.requestedCalls,
    remainingRounds,
    extraExpertCalls: input.requestedCalls,
    formalWrites: 0,
    unknownCostConnections: [],
    activity: [`授权 ${auth.authorizationId.trim()} · ${source} · ${input.requestedCalls} 次调用`],
  };
}

export function listActiveBoundedAutoActivities(entries: readonly BoundedAutoActivity[]): BoundedAutoActivity[] {
  return entries.filter((entry) => ["queued", "running", "paused"].includes(entry.state));
}

