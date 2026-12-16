/**
 * 聊天模型菜单方案 1（左轨双区 + 右上角 ★|🔍 合体速达 + 配置微卡 + 底部星光尘轨）的纯逻辑模块：
 * - 收藏搭配（localStorage 持久化 + 多标签事件同步）
 * - 左栏 Agent 图标轨主/扩展分组
 * - 配置微卡实时余量/余额摘要（复用 chat-quota.ts，无数据时返回 null 不虚构）
 * - 跨 Agent / 配置 / 模型全库检索
 */
import type { LaunchCombo } from "./launch-combos.ts";
import { resolveChatQuotaView, walletRingRemainPct, type ChatQuotaTone } from "./chat-quota.ts";
import { formatBalanceAmount } from "./gateway-balance.ts";
import { connectionModels } from "./model-history.ts";
import {
  chatEligibleModelsForProfile,
  isProfileChatCandidate,
} from "./chat-model-eligibility.ts";
import { vendorForOfficialAgent, vendorForProfile, type VendorId } from "./vendor-icon.ts";
import { AGENTS } from "./types.ts";
import type {
  DetectResult,
  EffortUnavailableReason,
  Gateway,
  GatewayBalanceDto,
  PlanQuotaDto,
  Profile,
} from "./types.ts";

export const FAVORITE_COMBO_LIMIT = 8;
const FAVORITE_STORAGE_KEY = "ccode.chatFavoriteCombos";
export const FAVORITE_CHANGED_EVENT = "ccode-chat-favorites-changed";
const AGENT_ORDER_STORAGE_KEY = "ccode.chatAgentOrder";
export const AGENT_ORDER_CHANGED_EVENT = "ccode-chat-agent-order-changed";

const DEFAULT_AGENT_IDS: readonly string[] = AGENTS.map((a) => a.id);

/** 将自定义 Agent 顺序归一化：去掉未知/重复项，并按默认顺序补齐后续新增的 Agent */
export function normalizeAgentOrder(order?: readonly string[] | null): string[] {
  const known = new Set(DEFAULT_AGENT_IDS);
  const result: string[] = [];
  const seen = new Set<string>();
  if (order) {
    for (const id of order) {
      if (known.has(id) && !seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
    }
  }
  for (const id of DEFAULT_AGENT_IDS) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/** 当前顺序是否与内置默认顺序不同 */
export function isCustomAgentOrder(order?: readonly string[] | null): boolean {
  if (!order || order.length === 0) return false;
  const norm = normalizeAgentOrder(order);
  return norm.some((id, idx) => id !== DEFAULT_AGENT_IDS[idx]);
}

/**
 * 在可见左轨列表内把 fromIdx 拖到 toIdx，并映射回完整 Agent 顺序表（未显示的扩展项相对位置不受影响）
 */
export function reorderRailAgentIds(
  currentOrder: readonly string[] | null | undefined,
  visibleIds: readonly string[],
  fromIdx: number,
  toIdx: number,
): string[] {
  const full = normalizeAgentOrder(currentOrder);
  if (
    fromIdx === toIdx ||
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= visibleIds.length ||
    toIdx >= visibleIds.length
  ) {
    return full;
  }
  const nextVisible = [...visibleIds];
  const [moved] = nextVisible.splice(fromIdx, 1);
  nextVisible.splice(toIdx, 0, moved);
  const visibleSet = new Set(visibleIds);
  let cursor = 0;
  return full.map((id) => (visibleSet.has(id) ? nextVisible[cursor++] : id));
}

/** 在可见左轨列表内按方向微调（置顶 / 上移 / 下移） */
export function moveRailAgentBy(
  currentOrder: readonly string[] | null | undefined,
  visibleIds: readonly string[],
  agentId: string,
  dir: "top" | "up" | "down",
): string[] {
  const fromIdx = visibleIds.indexOf(agentId);
  if (fromIdx < 0) return normalizeAgentOrder(currentOrder);
  const toIdx =
    dir === "top"
      ? 0
      : dir === "up"
        ? Math.max(0, fromIdx - 1)
        : Math.min(visibleIds.length - 1, fromIdx + 1);
  return reorderRailAgentIds(currentOrder, visibleIds, fromIdx, toIdx);
}

export function readAgentOrder(): string[] {
  try {
    const raw = localStorage.getItem(AGENT_ORDER_STORAGE_KEY);
    if (!raw) return [...DEFAULT_AGENT_IDS];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? normalizeAgentOrder(parsed.filter((x): x is string => typeof x === "string"))
      : [...DEFAULT_AGENT_IDS];
  } catch {
    return [...DEFAULT_AGENT_IDS];
  }
}

export function writeAgentOrder(order: readonly string[] | null): void {
  const normalized = order ? normalizeAgentOrder(order) : null;
  const custom = normalized && isCustomAgentOrder(normalized);
  try {
    if (!custom) localStorage.removeItem(AGENT_ORDER_STORAGE_KEY);
    else localStorage.setItem(AGENT_ORDER_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // 本地存储不可用时退回当前内存态
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new window.CustomEvent(AGENT_ORDER_CHANGED_EVENT));
  }
}

export function sameFavoriteTarget(
  a: Pick<LaunchCombo, "agentId" | "profileId" | "model">,
  b: Pick<LaunchCombo, "agentId" | "profileId" | "model">,
): boolean {
  return a.agentId === b.agentId && a.profileId === b.profileId && a.model.trim() === b.model.trim();
}

export function isFavoriteTarget(
  list: readonly LaunchCombo[],
  target: Pick<LaunchCombo, "agentId" | "profileId" | "model">,
): boolean {
  return list.some((item) => sameFavoriteTarget(item, target));
}

/** 切换某套搭配的收藏状态：已收藏则移除，未收藏则置顶并封顶 limit */
export function toggleFavoriteCombo(
  list: readonly LaunchCombo[],
  combo: LaunchCombo,
  limit = FAVORITE_COMBO_LIMIT,
): LaunchCombo[] {
  const normalized: LaunchCombo = {
    agentId: combo.agentId,
    profileId: combo.profileId,
    model: combo.model.trim(),
    effort: combo.effort,
  };
  if (isFavoriteTarget(list, normalized)) {
    return list.filter((item) => !sameFavoriteTarget(item, normalized));
  }
  return [normalized, ...list.filter((item) => !sameFavoriteTarget(item, normalized))].slice(0, limit);
}

/** 滤掉已删除或隐藏连接的收藏项，避免点出失效配置 */
export function filterValidFavorites(
  list: readonly LaunchCombo[],
  profiles: readonly Pick<Profile, "id" | "agent">[],
  hiddenProfiles: readonly string[] = [],
): LaunchCombo[] {
  const hidden = new Set(hiddenProfiles);
  const valid = new Map(profiles.filter((p) => !hidden.has(p.id)).map((p) => [p.id, p.agent]));
  return list.filter((c) => valid.get(c.profileId) === c.agentId);
}

export function readFavoriteCombos(): LaunchCombo[] {
  try {
    const raw = localStorage.getItem(FAVORITE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (c): c is LaunchCombo =>
          Boolean(
            c &&
              typeof c === "object" &&
              typeof (c as LaunchCombo).agentId === "string" &&
              typeof (c as LaunchCombo).profileId === "string" &&
              typeof (c as LaunchCombo).model === "string",
          ),
      )
      .map((c) => ({
        agentId: c.agentId,
        profileId: c.profileId,
        model: c.model.trim(),
        effort: typeof c.effort === "string" ? c.effort : "",
      }))
      .slice(0, FAVORITE_COMBO_LIMIT);
  } catch {
    return [];
  }
}

export function writeFavoriteCombos(list: readonly LaunchCombo[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(FAVORITE_STORAGE_KEY);
    else localStorage.setItem(FAVORITE_STORAGE_KEY, JSON.stringify(list.slice(0, FAVORITE_COMBO_LIMIT)));
  } catch {
    // 本地存储不可用时退回仅本次会话内存态
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new window.CustomEvent(FAVORITE_CHANGED_EVENT));
  }
}

export interface RailAgentItem {
  id: string;
  label: string;
  installed: boolean;
  profileCount: number;
}

/**
 * 左栏图标轨分组：
 * - primary：已安装、已有可用配置、或当前正选中的 Agent（始终露在左轨）
 * - extra：未安装且无配置的 Agent（折叠在左轨底部「···」里，保持首屏克制不拥挤）
 */
export function partitionRailAgents(input: {
  agents: readonly Pick<DetectResult, "id" | "binaryPath">[];
  profiles: readonly Pick<Profile, "id" | "agent">[];
  hiddenProfiles?: readonly string[];
  currentAgentId: string;
  agentOrder?: readonly string[] | null;
}): { primary: RailAgentItem[]; extra: RailAgentItem[] } {
  const hidden = new Set(input.hiddenProfiles ?? []);
  const installedSet = new Set(input.agents.filter((a) => a.binaryPath != null).map((a) => a.id));
  const countByAgent = new Map<string, number>();
  for (const p of input.profiles) {
    if (hidden.has(p.id)) continue;
    countByAgent.set(p.agent, (countByAgent.get(p.agent) ?? 0) + 1);
  }

  const orderedIds = normalizeAgentOrder(input.agentOrder);
  const byId = new Map<string, (typeof AGENTS)[number]>(AGENTS.map((a) => [a.id, a]));
  const primary: RailAgentItem[] = [];
  const extra: RailAgentItem[] = [];
  for (const id of orderedIds) {
    const a = byId.get(id);
    if (!a) continue;
    const installed = installedSet.has(a.id);
    const profileCount = countByAgent.get(a.id) ?? 0;
    const item: RailAgentItem = { id: a.id, label: a.label, installed, profileCount };
    if (installed || profileCount > 0 || a.id === input.currentAgentId) {
      primary.push(item);
    } else {
      extra.push(item);
    }
  }
  // 极端空环境（本机一个也没装且 currentAgentId 不在表内）：保留全部在 primary，避免空轨
  if (primary.length === 0) return { primary: extra, extra: [] };
  return { primary, extra };
}

export interface ProfileCardQuota {
  /** 胶囊内紧凑读数（如 82% / ¥4,916 / $12.4 / 不限） */
  shortText: string;
  /** 悬停提示用的完整读数（保留两位小数，如 ¥4,916.46） */
  fullText: string;
  /** 真实百分比余量（0–100，仅订阅套餐或有限额密钥提供，账户大额钱包返回 null 避免画出误导性窄条） */
  remainPct: number | null;
  tone: ChatQuotaTone;
}

/** 紧凑金额格式：≥100 省略小数省宽度，10–99 保留 1 位小数，<10 保留原精度 */
function compactWalletAmount(value: number, currency: string): string {
  if (!Number.isFinite(value)) return formatBalanceAmount(value, currency);
  const full = formatBalanceAmount(value, currency);
  const abs = Math.abs(value);
  if (abs >= 100) {
    return full.replace(/\.\d+$/, "");
  }
  if (abs >= 10) {
    return full.replace(/(\.\d)0+$/, "$1").replace(/\.0+$/, "");
  }
  return full;
}

/** 为配置微卡解析单条连接的余量/余额摘要（无有效数据时返回 null） */
export function profileCardQuota(
  profile: Profile | null | undefined,
  planRows: readonly PlanQuotaDto[],
  walletRows: readonly GatewayBalanceDto[],
  gateways: readonly Gateway[],
): ProfileCardQuota | null {
  const view = resolveChatQuotaView(profile, planRows, walletRows, gateways);
  if (!view) return null;
  if (view.kind === "plan") {
    const text = `${view.remainPct}%`;
    return {
      shortText: text,
      fullText: text,
      remainPct: view.remainPct,
      tone: view.tone,
    };
  }
  if (view.row.unlimited) {
    return { shortText: "不限", fullText: "不限额度", remainPct: 100, tone: "ok" };
  }
  // 只有真上限（限额密钥）才展示百分比进度；账户钱包历史累计占比高时会误画出极窄绿条，只展示金额读数
  const pct = view.ringUsedPct != null ? walletRingRemainPct(view) : null;
  if (view.row.remaining != null && Number.isFinite(view.row.remaining)) {
    return {
      shortText: compactWalletAmount(view.row.remaining, view.row.currency),
      fullText: formatBalanceAmount(view.row.remaining, view.row.currency),
      remainPct: pct,
      tone: view.tone,
    };
  }
  if (view.remainPct != null) {
    const text = `${Math.round(view.remainPct)}%`;
    return {
      shortText: text,
      fullText: text,
      remainPct: Math.round(view.remainPct),
      tone: view.tone,
    };
  }
  return null;
}

/** 为配置微卡解析所属供应商图标；认不出的第三方中转 / 自定义网关返回 null（胶囊内留白，不画首字框） */
export function profileCardVendor(
  profile: Pick<Profile, "agent" | "accountType" | "baseUrl" | "gatewayId"> | null | undefined,
  gateways: readonly Gateway[],
): VendorId | null {
  if (!profile) return null;
  if (profile.accountType === "official") {
    return vendorForOfficialAgent(profile.agent);
  }
  const gw = profile.gatewayId ? gateways.find((g) => g.id === profile.gatewayId) ?? null : null;
  return vendorForProfile(profile.baseUrl, gw);
}

export interface PickerSearchHit {
  agentId: string;
  agentLabel: string;
  profileId: string;
  profileName: string;
  model: string;
  displayModel: string;
  /** 仅用于展示辅助标签 */
  accountType?: Profile["accountType"];
}

export type SearchableProfile = Pick<Profile, "id" | "agent" | "name" | "models" | "accountType">;

/**
 * 跨 Agent / 配置 / 模型全库检索：
 * - 多关键词按空格拆开，全部命中才返回（如 `claude opus`、`官方 sonnet`）
 * - 排序：模型名命中靠前 > 当前 Agent 靠前 > AGENTS 顺序
 */
export function searchPickerEntries(input: {
  query: string;
  profiles: readonly SearchableProfile[];
  hiddenProfiles?: readonly string[];
  /** 限定可检索的 Agent（如接回/运行态只搜当前家或当前+接力家）；不传则全库 */
  allowedAgents?: readonly string[] | null;
  currentAgentId: string;
  currentProfileId?: string | null;
  currentModels?: readonly string[];
  agentOrder?: readonly string[] | null;
  readHistory?: (agentId: string, profileId: string) => string[];
  formatModelLabel?: (agentId: string, profile: SearchableProfile, model: string) => string;
}): PickerSearchHit[] {
  const tokens = input.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];

  const hidden = new Set(input.hiddenProfiles ?? []);
  const allowed = input.allowedAgents ? new Set(input.allowedAgents) : null;
  const agentRank = new Map<string, number>(normalizeAgentOrder(input.agentOrder).map((id, i) => [id, i]));
  const labelOf = (id: string) =>
    id === "direct-api" ? "直连网关" : (AGENTS.find((a) => a.id === id)?.label ?? id);

  const scored: { hit: PickerSearchHit; score: number; rank: number }[] = [];
  const seen = new Set<string>();

  for (const p of input.profiles) {
    if (hidden.has(p.id)) continue;
    if (allowed && !allowed.has(p.agent)) continue;
    if (!isProfileChatCandidate(p, { hiddenProfileIds: input.hiddenProfiles })) continue;
    const extraModels =
      p.agent === input.currentAgentId && p.id === input.currentProfileId && input.currentModels
        ? input.currentModels
        : [];
    const baseModels = extraModels.length > 0 ? [...extraModels, ...p.models] : p.models;
    const history = input.readHistory ? input.readHistory(p.agent, p.id) : [];
    const models = connectionModels(baseModels, history);
    const elig = chatEligibleModelsForProfile({ models });
    if (elig.hasOnlyNonChatModels) continue;
    const list = elig.usesDefaultModel ? [""] : elig.models;
    const agentLabel = labelOf(p.agent);

    for (const m of list) {
      const key = `${p.agent}\t${p.id}\t${m}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const displayModel = m
        ? (input.formatModelLabel ? input.formatModelLabel(p.agent, p, m) : m)
        : "按配置默认";
      const hay = `${agentLabel} ${p.agent} ${p.name} ${m} ${displayModel}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) continue;

      const lowerModel = `${m} ${displayModel}`.toLowerCase();
      let score = 0;
      if (tokens.every((t) => lowerModel.includes(t))) score += 20;
      if (lowerModel.startsWith(tokens[0])) score += 10;
      if (p.agent === input.currentAgentId) score += 5;
      if (p.id === input.currentProfileId) score += 2;

      scored.push({
        hit: {
          agentId: p.agent,
          agentLabel,
          profileId: p.id,
          profileName: p.name,
          model: m,
          displayModel,
          accountType: p.accountType,
        },
        score,
        rank: agentRank.get(p.agent) ?? 99,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.rank - b.rank);
  return scored.map((s) => s.hit);
}

/**
 * 把后端 combo_surface 下发的不可调思考档原因码翻译成简短徽标与一句直白说明，
 * 避免把「不支持思考」「中转丢参」「CLI 未开放」全混写成「自动分配思考深度」。
 */
export function describeUnavailableEffort(
  reason: EffortUnavailableReason | null | undefined,
  agentLabel: string,
  probeNote?: string | null,
): { label: string; note: string } {
  switch (reason) {
    case "not_thinking":
      return {
        label: "不支持",
        note: "当前模型不带思考功能，无需调档",
      };
    case "probe_failed":
      return {
        label: "中转不支持",
        note: probeNote || "实测当前中转不透传思考档参数",
      };
    case "toggle_only":
      return {
        label: "仅开关",
        note: "当前模型只支持开/关思考，没有多档思考强度可调",
      };
    case "protocol_unsupported":
      return {
        label: "协议不支持",
        note: `${agentLabel} 仅自家协议支持传思考档，当前中转协议会忽略`,
      };
    case "grok_undeclared":
      return {
        label: "未登记档位",
        note: "Grok 需在本地 config.toml 声明该模型的档位后才能调档",
      };
    case "persist_only":
      return {
        label: "仅全局生效",
        note: `${agentLabel} 暂不支持单次对话临时调档，需改全局配置（连接页设好后点「设为全局」）`,
      };
    case "cli_unsupported":
      return {
        label: "暂不支持",
        note: `${agentLabel} 当前连接暂不支持手动调思考档`,
      };
    case "model_no_levels":
    default:
      return {
        label: "无分档",
        note: "当前模型没有可选思考档位，按默认策略运行",
      };
  }
}
