/** 设置页「AI 专用配置」：支持直连网关（gw:<gateway_id>）与 Agent 连接，每个模型各占一个选项。 */

import { modelKind } from "./model-kinds.ts";
import { isCodingPlanUrl } from "./p5-group.ts";

export const DIRECT_GATEWAY_PREFIX = "gw:";
export const DIRECT_API_AGENT_ID = "direct-api";

export interface DirectGatewaySlotProfile {
  id: string;
  agent: typeof DIRECT_API_AGENT_ID;
  name: string;
  models: string[];
  gatewayId: string;
}

/** 把网关库里合资格的按量直连网关整理为只读槽位可选条目（id 形态 `gw:<gatewayId>`），排除编程套餐与非对话模型。 */
export function directGatewaySlotProfiles(
  gateways: readonly AiGatewayChoiceSource[] | null | undefined,
): DirectGatewaySlotProfile[] {
  if (!Array.isArray(gateways)) return [];
  const out: DirectGatewaySlotProfile[] = [];
  for (const gw of gateways) {
    if (!gatewayHasDirectSlot(gw)) continue;
    const seen = new Set<string>();
    const models: string[] = [];
    for (const m of gw.models ?? []) {
      if (m.status === "stale") continue;
      const id = m.id.trim();
      if (!id || seen.has(id) || modelKind(id) !== "chat") continue;
      seen.add(id);
      models.push(id);
    }
    if (models.length === 0) continue;
    out.push({
      id: `${DIRECT_GATEWAY_PREFIX}${gw.id}`,
      agent: DIRECT_API_AGENT_ID,
      name: gw.name.trim() || "未命名网关",
      models,
      gatewayId: gw.id,
    });
  }
  return out;
}

export interface AiProfileChoiceSource {
  id: string;
  name: string;
  agent: string;
  models: string[];
}

export interface AiGatewayChoiceSource {
  id: string;
  name: string;
  slots?: {
    anthropic?: string | null;
    openai?: string | null;
    responses?: string | null;
    gemini?: string | null;
  } | null;
  models: { id: string; status?: string | null }[];
}

export interface AiProfileChoice {
  value: string;
  label: string;
  profileId: string;
  model: string;
  group?: string;
}

/** 配置 id 与模型名之间的分隔。两边都可能含普通标点，用不可见分隔符。 */
const SEP = "\u001f";

/** 网关是否具备至少一个可直连的按量协议槽位（排除编程套餐端点与仅 Cursor 槽位）。 */
function gatewayHasDirectSlot(gateway: AiGatewayChoiceSource): boolean {
  const slots = gateway.slots;
  if (!slots) return false;
  const urls = [slots.anthropic, slots.openai, slots.responses, slots.gemini];
  return urls.some((u) => {
    const trimmed = u?.trim() ?? "";
    return trimmed.length > 0 && !isCodingPlanUrl(trimmed);
  });
}

/** 直连网关下拉项：不依赖任何 Agent CLI 绑定，只列有效对话模型。 */
export function aiGatewayChoices(
  gateways: AiGatewayChoiceSource[] | null | undefined,
): AiProfileChoice[] {
  const out: AiProfileChoice[] = [];
  if (!Array.isArray(gateways)) return out;
  for (const gw of gateways) {
    if (!gatewayHasDirectSlot(gw)) continue;
    const seen = new Set<string>();
    const chatModels: string[] = [];
    for (const m of gw.models ?? []) {
      if (m.status === "stale") continue;
      const id = m.id.trim();
      if (!id || seen.has(id) || modelKind(id) !== "chat") continue;
      seen.add(id);
      chatModels.push(id);
    }
    if (chatModels.length === 0) continue;
    const profileId = `${DIRECT_GATEWAY_PREFIX}${gw.id}`;
    const name = gw.name.trim() || "未命名网关";
    for (const model of chatModels) {
      out.push({
        value: `${profileId}${SEP}${model}`,
        label: `${name}（直连 · ${model}）`,
        profileId,
        model,
        group: "直连网关（推荐 · 免启终端，最快）",
      });
    }
  }
  return out;
}

/** agentLabel：把内部 id（claude-code）换成展示名（Claude Code）；不传则原样显示 id */
export function aiProfileChoices(
  profiles: AiProfileChoiceSource[],
  agentLabel: (agentId: string) => string = (id) => id,
): AiProfileChoice[] {
  const out: AiProfileChoice[] = [];
  for (const profile of profiles) {
    const models = profile.models.map((m) => m.trim()).filter(Boolean);
    const agent = agentLabel(profile.agent);
    const head = profile.name.trim()
      ? `${profile.name.trim()}（${agent}`
      : `（${agent}`;
    if (models.length === 0) {
      out.push({
        value: profile.id,
        label: `${head}）`,
        profileId: profile.id,
        model: "",
      });
      continue;
    }
    for (const model of models) {
      out.push({
        value: `${profile.id}${SEP}${model}`,
        label: `${head} · ${model}）`,
        profileId: profile.id,
        model,
      });
    }
  }
  return out;
}

export function parseAiProfileChoice(value: string): {
  profileId: string;
  model: string;
} {
  const at = value.indexOf(SEP);
  if (at < 0) return { profileId: value, model: "" };
  return { profileId: value.slice(0, at), model: value.slice(at + SEP.length) };
}

/** 下拉当前值。配置还没加载到时保留已存的 id/模型，避免闪成「自动」。 */
export function selectedAiProfileChoice(
  profileId: string | null | undefined,
  model: string | null | undefined,
  profiles: AiProfileChoiceSource[],
  gateways?: AiGatewayChoiceSource[],
): string {
  if (!profileId) return "";
  const choices = profileId.startsWith(DIRECT_GATEWAY_PREFIX)
    ? aiGatewayChoices(
        (gateways ?? []).filter((g) => `${DIRECT_GATEWAY_PREFIX}${g.id}` === profileId),
      )
    : aiProfileChoices(profiles.filter((p) => p.id === profileId));
  if (choices.length === 0) {
    const kept = model?.trim() ?? "";
    return kept ? `${profileId}${SEP}${kept}` : profileId;
  }
  const wanted = model?.trim() ?? "";
  return (choices.find((c) => c.model === wanted) ?? choices[0]).value;
}
