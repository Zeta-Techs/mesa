/**
 * 主对话真实运行能力探查、换 Agent 差异解释与项目身份/首问生命周期守卫（R47 · V47A / V47B）：
 * - **零隐形意图分类模型（`classifierModelCalls === 0`）**：所有能力判断、预览与状态流转均基于本地事实，不触发任何额外模型请求；
 * - 按实际通道与 CLI 版本区分：
 *   - 指令落点：`system_append`（系统级追加）/ `first_message`（随首条消息附带）/ `cli_managed`（由 CLI 管理）/ `unverified`（尚未验证）；
 *   - 内置工具状态：`loaded_mcp`（已加载内置只读与提议工具）/ `text_fallback`（终端兼容路径）/
 *     `missing_helper`（缺少内置工具程序，绝不虚报已加载）/ `unknown_channel`（CLI 未装或版本低于门槛，未加载工具）；
 *   - 背景新鲜度：`fresh` / `stale_items_excluded`（来源变更的过期记忆已排除，不虚报生效）/ `off` / `unreadable` / `no_project`；
 * - 新建、恢复、首问失败重试保持完全相同的项目身份（`projectIdentity`）；
 * - 缺工具、未知通道、过期背景、首问发送失败或中途换连接时绝不虚报已生效，跨项目切换时严禁向别的项目附带原项目背景。
 */

import { invoke } from "@tauri-apps/api/core";
import type { InstructionDeliveryReportDto } from "./agent-instructions";
import { pathKey, pathWithin, samePath } from "./path-utils";
import { PROJECT_MAIN_KEY_PREFIX } from "./quick-chat";

export type BuiltinToolState =
  | "loaded_mcp"
  | "text_fallback"
  | "missing_helper"
  | "unknown_channel";

export type BackgroundFreshnessState =
  | "fresh"
  | "stale_items_excluded"
  | "off"
  | "unreadable"
  | "no_project";

export interface MainChatProjectIdentityDto {
  projectId: string | null;
  canonicalRoot: string;
  projectName: string;
}

export interface MainChatRuntimeCapabilityDto {
  agentId: string;
  profileId: string | null;
  accountType: string;
  cliInstalled: boolean;
  cliVersion: string | null;
  projectIdentity: MainChatProjectIdentityDto | null;
  instructionDelivery: InstructionDeliveryReportDto;
  builtinToolState: BuiltinToolState;
  builtinToolLabel: string;
  builtinToolDetail: string;
  backgroundFreshness: BackgroundFreshnessState;
  backgroundDetail: string;
  staleMemoryCount: number;
  notProvidedItems: string[];
  /** 恒为 0：普通问答与发送前预览绝不调用任何隐形意图分类模型（V47A） */
  classifierModelCalls: 0;
}

export interface InspectMainChatCapabilityInput {
  projectRoot?: string | null;
  agentId: string;
  profileId?: string | null;
  nativeMode?: boolean;
  isResumeOrFork?: boolean;
}

export async function fetchMainChatRuntimeCapability(
  input: InspectMainChatCapabilityInput,
): Promise<MainChatRuntimeCapabilityDto> {
  const dto = await invoke<MainChatRuntimeCapabilityDto>(
    "inspect_main_chat_runtime_capability",
    {
      input: {
        projectRoot: input.projectRoot ?? null,
        agentId: input.agentId,
        profileId: input.profileId ?? null,
        nativeMode: input.nativeMode ?? true,
        isResumeOrFork: Boolean(input.isResumeOrFork),
      },
    },
  );
  return {
    ...dto,
    classifierModelCalls: 0,
  };
}

export interface AgentSwitchCapabilityDiff {
  fromAgentId: string;
  toAgentId: string;
  sameProjectIdentity: boolean;
  instructionChanged: boolean;
  toolsChanged: boolean;
  instructionLayerExplanation: string;
  materialExplanation: string;
  toolExplanation: string;
  unobservableNotice: string;
  requiresResendOrHandoff: boolean;
  classifierModelCalls: 0;
}

function sameIdentity(
  a: MainChatProjectIdentityDto | null,
  b: MainChatProjectIdentityDto | null,
  isWindows = false,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.projectId && b.projectId && a.projectId !== b.projectId) return false;
  return samePath(a.canonicalRoot, b.canonicalRoot, isWindows);
}

/** 换 Agent 或换连接后解释指令层级、材料附带与内置工具能力的变化（V47A，0 隐形模型调用）。 */
export function explainAgentSwitchCapabilityDiff(
  prev: MainChatRuntimeCapabilityDto,
  next: MainChatRuntimeCapabilityDto,
  isWindows = false,
): AgentSwitchCapabilityDiff {
  const sameProj = sameIdentity(prev.projectIdentity, next.projectIdentity, isWindows);
  const prevMode = prev.instructionDelivery.modeLabel;
  const nextMode = next.instructionDelivery.modeLabel;
  const instructionChanged =
    prev.instructionDelivery.mode !== next.instructionDelivery.mode ||
    prev.instructionDelivery.singlePathId !== next.instructionDelivery.singlePathId;
  const toolsChanged = prev.builtinToolState !== next.builtinToolState;

  const instructionLayerExplanation = instructionChanged
    ? `指令投递层由「${prevMode}」（${prev.instructionDelivery.wireAcceptedAs}）变为「${nextMode}」（${next.instructionDelivery.wireAcceptedAs}）`
    : `指令投递层保持「${nextMode}」（${next.instructionDelivery.wireAcceptedAs}）`;

  const materialExplanation =
    next.backgroundFreshness === "stale_items_excluded"
      ? `${next.backgroundDetail}；切换连接后原连接已送达状态不会冒充新连接已生效，将在新会话或接力首轮重新按当前规则附带`
      : next.backgroundFreshness === "off" || next.backgroundFreshness === "unreadable"
        ? `${next.backgroundDetail}（不会虚报项目背景已生效）`
        : `${next.backgroundDetail}；切换后仅随新会话首轮或接力简报附带一次`;

  const toolExplanation = toolsChanged
    ? `内置工具由「${prev.builtinToolLabel}」变为「${next.builtinToolLabel}」（${next.builtinToolDetail}）`
    : `内置工具保持「${next.builtinToolLabel}」（${next.builtinToolDetail}）`;

  return {
    fromAgentId: prev.agentId,
    toAgentId: next.agentId,
    sameProjectIdentity: sameProj,
    instructionChanged,
    toolsChanged,
    instructionLayerExplanation,
    materialExplanation,
    toolExplanation,
    unobservableNotice: "第三方服务端与 CLI 内部隐藏系统提示词不可见",
    requiresResendOrHandoff:
      prev.agentId !== next.agentId || (prev.profileId ?? "") !== (next.profileId ?? ""),
    classifierModelCalls: 0,
  };
}

export type MainChatSessionPhase = "new" | "resumed" | "active" | "first_turn_failed";
export type FirstTurnDeliveryState = "pending" | "confirmed" | "failed";

export interface MainChatSessionBindingState {
  projectIdentity: MainChatProjectIdentityDto | null;
  agentId: string;
  profileId: string | null;
  connectionKey: string;
  phase: MainChatSessionPhase;
  firstTurnDeliveryState: FirstTurnDeliveryState;
  /** 仅在首问确认送达且背景真实可用时为 true；首问失败/换连接/关闭/读取失败均为 false */
  backgroundClaimedEffective: boolean;
  /** 被排除的过期记忆条数（>0 时绝不虚报这些过期条目已生效） */
  excludedStaleMemoryCount: number;
  /** 仅在首问确认送达且 `builtinToolState === "loaded_mcp"` 时为 true；缺 helper 或未知通道恒为 false */
  toolsClaimedEffective: boolean;
  /** 指令落点是否已在新连接确认生效 */
  instructionClaimedEffective: boolean;
  lastFailureReason: string | null;
  classifierModelCalls: 0;
}

export function buildConnectionKey(agentId: string, profileId?: string | null): string {
  return `${agentId.trim()}::${(profileId ?? "").trim()}`;
}

export function createMainChatSessionBinding(input: {
  projectIdentity: MainChatProjectIdentityDto | null;
  agentId: string;
  profileId?: string | null;
  phase?: "new" | "resumed";
  capability?: MainChatRuntimeCapabilityDto | null;
}): MainChatSessionBindingState {
  const isResumed = input.phase === "resumed";
  const cap = input.capability ?? null;
  const deliveryConfirmed =
    isResumed && cap !== null && cap.instructionDelivery.mode !== "unverified";
  return {
    projectIdentity: input.projectIdentity
      ? { ...input.projectIdentity }
      : null,
    agentId: input.agentId,
    profileId: input.profileId ?? null,
    connectionKey: buildConnectionKey(input.agentId, input.profileId),
    phase: isResumed ? "resumed" : "new",
    firstTurnDeliveryState: deliveryConfirmed ? "confirmed" : "pending",
    backgroundClaimedEffective:
      deliveryConfirmed &&
      (cap?.backgroundFreshness === "fresh" ||
        cap?.backgroundFreshness === "stale_items_excluded"),
    excludedStaleMemoryCount: cap?.staleMemoryCount ?? 0,
    toolsClaimedEffective: deliveryConfirmed && cap?.builtinToolState === "loaded_mcp",
    instructionClaimedEffective: deliveryConfirmed,
    lastFailureReason: null,
    classifierModelCalls: 0,
  };
}

export type MainChatLifecycleEvent =
  | { type: "resume"; capability: MainChatRuntimeCapabilityDto }
  | { type: "first_turn_succeeded"; capability: MainChatRuntimeCapabilityDto }
  | { type: "first_turn_failed"; reason: string }
  | { type: "retry_first_turn" }
  | {
      type: "switch_connection";
      agentId: string;
      profileId?: string | null;
      capability?: MainChatRuntimeCapabilityDto | null;
    };

/**
 * 主对话生命周期转移（V47A / V47B）：
 * - 新建 → 恢复 → 首问失败 → 重试 全程锁定同一 `projectIdentity`，`classifierModelCalls` 恒为 0；
 * - 首问失败或中途换连接时立即撤销 `backgroundClaimedEffective / toolsClaimedEffective / instructionClaimedEffective`，绝不虚报已生效；
 * - 缺少 `mesa_helper` 或未知通道即使首问发出去，也绝不把 `toolsClaimedEffective` 标为 true。
 */
export function transitionMainChatLifecycle(
  state: MainChatSessionBindingState,
  event: MainChatLifecycleEvent,
): MainChatSessionBindingState {
  const lockedIdentity = state.projectIdentity ? { ...state.projectIdentity } : null;
  switch (event.type) {
    case "resume": {
      const cap = event.capability;
      const verified = cap.instructionDelivery.mode !== "unverified";
      return {
        ...state,
        projectIdentity: lockedIdentity,
        phase: "resumed",
        firstTurnDeliveryState: verified ? "confirmed" : "pending",
        backgroundClaimedEffective:
          verified &&
          (cap.backgroundFreshness === "fresh" ||
            cap.backgroundFreshness === "stale_items_excluded"),
        excludedStaleMemoryCount: cap.staleMemoryCount,
        toolsClaimedEffective: verified && cap.builtinToolState === "loaded_mcp",
        instructionClaimedEffective: verified,
        lastFailureReason: null,
        classifierModelCalls: 0,
      };
    }
    case "first_turn_succeeded": {
      const cap = event.capability;
      const verified = cap.instructionDelivery.mode !== "unverified";
      return {
        ...state,
        projectIdentity: lockedIdentity,
        phase: "active",
        firstTurnDeliveryState: "confirmed",
        backgroundClaimedEffective:
          cap.backgroundFreshness === "fresh" ||
          cap.backgroundFreshness === "stale_items_excluded",
        excludedStaleMemoryCount: cap.staleMemoryCount,
        toolsClaimedEffective: cap.builtinToolState === "loaded_mcp",
        instructionClaimedEffective: verified,
        lastFailureReason: null,
        classifierModelCalls: 0,
      };
    }
    case "first_turn_failed": {
      return {
        ...state,
        projectIdentity: lockedIdentity,
        phase: "first_turn_failed",
        firstTurnDeliveryState: "failed",
        backgroundClaimedEffective: false,
        toolsClaimedEffective: false,
        instructionClaimedEffective: false,
        lastFailureReason: event.reason || "首条消息未送达",
        classifierModelCalls: 0,
      };
    }
    case "retry_first_turn": {
      return {
        ...state,
        projectIdentity: lockedIdentity,
        phase: "new",
        firstTurnDeliveryState: "pending",
        backgroundClaimedEffective: false,
        toolsClaimedEffective: false,
        instructionClaimedEffective: false,
        lastFailureReason: null,
        classifierModelCalls: 0,
      };
    }
    case "switch_connection": {
      const nextKey = buildConnectionKey(event.agentId, event.profileId);
      const changed = nextKey !== state.connectionKey;
      if (!changed) return state;
      return {
        ...state,
        projectIdentity: lockedIdentity,
        agentId: event.agentId,
        profileId: event.profileId ?? null,
        connectionKey: nextKey,
        firstTurnDeliveryState: "pending",
        backgroundClaimedEffective: false,
        excludedStaleMemoryCount:
          event.capability?.staleMemoryCount ?? state.excludedStaleMemoryCount,
        toolsClaimedEffective: false,
        instructionClaimedEffective: false,
        classifierModelCalls: 0,
      };
    }
  }
}

/** 从 `project-main:<root>` 复用键提取绑定的项目根路径；非项目主对话返回 `null`。 */
export function extractBoundProjectRootFromReuseKey(
  reuseKey: string | null | undefined,
): string | null {
  if (!reuseKey || !reuseKey.startsWith(PROJECT_MAIN_KEY_PREFIX)) return null;
  const raw = reuseKey.slice(PROJECT_MAIN_KEY_PREFIX.length).trim();
  return raw ? raw : null;
}

/**
 * 跨项目防串包守卫（V47B）：
 * 当会话已绑定特定项目身份（`expectedProjectRoot` 或 `project-main:<root>`）时，
 * 若请求拼包的目录属于别的项目或随手聊目录，立即阻断附带，防止把 A 项目的背景带进 B 项目。
 */
export function guardCrossProjectContextAttachment(input: {
  expectedProjectRoot?: string | null;
  reuseKey?: string | null;
  requestedPath: string;
  isWindows?: boolean;
}): { allowed: boolean; reason: string | null } {
  const isWin = Boolean(input.isWindows);
  const boundFromExpected = input.expectedProjectRoot?.trim() || null;
  const boundFromReuseKey = extractBoundProjectRootFromReuseKey(input.reuseKey);
  const req = input.requestedPath.trim();
  if (!req) {
    return { allowed: false, reason: "目标目录为空，已跳过附带项目背景" };
  }
  if (boundFromExpected) {
    const match =
      samePath(boundFromExpected, req, isWin) ||
      pathWithin(boundFromExpected, req, isWin);
    if (!match) {
      return {
        allowed: false,
        reason: "当前会话绑定的项目身份与目标目录不一致，已阻止向其他项目附带背景说明",
      };
    }
  }
  if (boundFromReuseKey) {
    const boundKey = pathKey(boundFromReuseKey, isWin);
    const reqKey = pathKey(req, isWin);
    const within =
      reqKey === boundKey || reqKey.startsWith(`${boundKey}/`);
    if (!within) {
      return {
        allowed: false,
        reason: "主对话复用键绑定的项目与请求目录不一致，已阻止跨项目附带背景说明",
      };
    }
  }
  return { allowed: true, reason: null };
}
