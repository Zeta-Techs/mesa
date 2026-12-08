/**
 * 项目群 / 团队对话 / 负责人私聊底部聊天层模型选择菜单的纯逻辑（tests/chat-slot-model.test.ts）。
 * - 统一计算项目助手与负责人只读商量的运行形态标注；
 * - 过滤可见连接并优先按项目默认连接落点；
 * - 按聊天层 ChatModelMenu 同口径格式化触发器芯片文案；
 * - 生成槽位保存后的新 ProjectDto 快照，保证群对话与「成员」页即时同步。
 */
import { officialModelLabel, type OfficialAliasTable } from "./official-model-names.ts";
import { INSPECT_AGENTS, TIER1_ASSISTANT_AGENTS } from "./project-assistant.ts";
import { ASIDE_NATIVE_AGENTS } from "./chat-aside.ts";
import type { ProjectAgentBinding } from "./project-agents.ts";

export type SlotModelKind = "assistant" | "owner-discuss";

export interface SlotCapabilityInfo {
  short: string;
  detail: string;
  tone: "ok" | "neutral" | "warn";
}

export interface SlotProfileLike {
  id: string;
  agent: string;
  name: string;
  models: readonly string[];
  gatewayId?: string | null;
  accountType?: string;
  officialRef?: { accountHint?: string | null } | null;
}

export function slotAgentCapability(
  kind: SlotModelKind,
  agentId: string | null | undefined,
): SlotCapabilityInfo {
  if (!agentId) {
    return kind === "assistant"
      ? {
          short: "跟随 AI 功能",
          detail: "使用设置 → AI 与 Agent 中的默认连接，只读不改文件",
          tone: "neutral",
        }
      : {
          short: "默认只读",
          detail: "按成员或项目默认连接只读作答，不改文件",
          tone: "neutral",
        };
  }
  if (agentId === "direct-api") {
    return {
      short: "直连只读",
      detail: "免启终端直接请求模型 · 可只读查项目文件与调用工具，绝不改文件",
      tone: "ok",
    };
  }
  if (kind === "assistant") {
    if (TIER1_ASSISTANT_AGENTS.includes(agentId)) {
      return {
        short: "只读 Agent",
        detail: "持久只读会话 · 可自主调用 Mesa 工具、读文件与看图，绝不改文件",
        tone: "ok",
      };
    }
    if (INSPECT_AGENTS.includes(agentId)) {
      return {
        short: "只读查文件",
        detail: "支持只读核对项目文件与看图，绝不改文件",
        tone: "neutral",
      };
    }
    return {
      short: "仅看记录",
      detail: "按项目记录回答，暂不支持直接读文件与看图",
      tone: "warn",
    };
  }
  if ((ASIDE_NATIVE_AGENTS as readonly string[]).includes(agentId)) {
    return {
      short: "可读文件",
      detail: "进程级只读查看工作区文件，绝不改文件",
      tone: "ok",
    };
  }
  return {
    short: "按记录答",
    detail: "按当前上下文记录只读作答，不直接读取工作区文件",
    tone: "neutral",
  };
}

export function eligibleSlotProfiles<P extends SlotProfileLike>(
  profiles: readonly P[],
  hiddenProfileIds: readonly string[],
  boundProfileId?: string | null,
): P[] {
  const hidden = new Set(hiddenProfileIds);
  return profiles.filter((p) => !hidden.has(p.id) || (Boolean(boundProfileId) && p.id === boundProfileId));
}

export function pickPreferredProfileForAgent<P extends SlotProfileLike>(
  profiles: readonly P[],
  agentId: string,
  defaultProfiles?: Record<string, string> | null,
): P | null {
  const same = profiles.filter((p) => p.agent === agentId);
  if (same.length === 0) return null;
  const preferredId = defaultProfiles?.[agentId];
  return (preferredId ? same.find((p) => p.id === preferredId) : undefined) ?? same[0];
}

export function formatSlotChipLabel(input: {
  agentId: string | null;
  agentLabel: string | null;
  model: string | null;
  effort: string | null;
  accountType?: string | null;
  officialAliases?: OfficialAliasTable;
  fallbackText?: string;
}): string {
  const m = input.model?.trim() ?? "";
  const formattedModel = !m
    ? ""
    : input.accountType === "official"
      ? officialModelLabel(input.agentId ?? "", m, input.officialAliases ?? {}).text
      : officialModelLabel(input.agentId ?? "", m, {}).text;
  const base = formattedModel || input.agentLabel || input.fallbackText || "默认连接";
  const eff = input.effort?.trim() ?? "";
  return eff ? `${base} · ${eff}` : base;
}

export function applySlotBindingUpdate<
  P extends { taskBindings?: Record<string, ProjectAgentBinding> | null },
>(
  project: P,
  slot: string,
  next: { profileId: string; model: string; effort: string | null } | null,
): P {
  const nextBindings: Record<string, ProjectAgentBinding> = {
    ...(project.taskBindings ?? {}),
  };
  if (next && next.profileId) {
    const cleanEffort = next.effort?.trim() || null;
    nextBindings[slot] = {
      profile: next.profileId,
      model: next.model.trim() || null,
      ...(cleanEffort ? { effort: cleanEffort } : {}),
    };
  } else {
    delete nextBindings[slot];
  }
  return {
    ...project,
    taskBindings: nextBindings,
  };
}
