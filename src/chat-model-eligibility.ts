/**
 * 统一聊天模型资格筛选与连接四态就绪推导（R12 · V12A / V12B，关闭 M09 / M13）：
 * - 主对话、侧边提问、交叉复核与独立会审共用同一套聊天模型筛选（先经 splitChatModels 剔除出图/向量/语音/视频模型，再做排序或数量截断）；
 * - 区分「未填模型（沿用 CLI / 连接默认聊天模型）」与「仅绑定非对话模型（0 个可对话模型，绝不自动选为聊天默认）」；
 * - 连接状态拆分为四项独立事实：已配置、本机可启动、最近成功（区分真实对话回复与端点探测）与未知（尚未验证），不把安装或外部历史当作已验证成功。
 */

import { isImageGenModel, nonChatReason, splitChatModels } from "./model-kinds.ts";

export interface ChatProfileLike {
  id: string;
  agent: string;
  name?: string;
  models?: readonly string[] | null;
  accountType?: "api" | "official" | string;
  hasKey?: boolean;
  noAuth?: boolean;
  slotMissing?: boolean;
  connectionStatus?: string;
  modelSyncStatus?: string;
  lastUsedAt?: string | null;
}

export interface ProfileChatModelsResult {
  /** 可用于对话与评审的模型列表（已裁剪空白与非对话模型，并按 maxModels 截断） */
  models: string[];
  /** 连接原始模型列表为空（如官方账号或未指定模型的连接），允许使用 CLI / 连接默认模型 */
  usesDefaultModel: boolean;
  /** 连接显式配置了模型，但全部为出图/向量/语音/视频等非对话模型（不可对话） */
  hasOnlyNonChatModels: boolean;
  /** 被剔除的非对话模型（保留原顺序） */
  excludedNonChat: string[];
}

const HARD_BLOCKED_CONNECTION_STATUSES = new Set([
  "gateway_missing",
  "slot_missing",
  "credential_missing",
  "probe_failed",
  "model_unsynced",
]);

/**
 * 提取单条连接的可对话模型：
 * 1. 先按 `splitChatModels` 过滤非对话模型，再按 `maxModels` 截断（修复 M09 先 slice(0, 40) 后漏筛）；
 * 2. 原始模型列表为空时 `usesDefaultModel = true`；
 * 3. 原始模型非空但过滤后为 0 项时 `hasOnlyNonChatModels = true`，绝不回退成空串默认模型。
 */
export function chatEligibleModelsForProfile(
  profile: Pick<ChatProfileLike, "models">,
  maxModels?: number,
): ProfileChatModelsResult {
  const raw = (profile.models ?? []).map((m) => m.trim()).filter(Boolean);
  if (raw.length === 0) {
    return {
      models: [],
      usesDefaultModel: true,
      hasOnlyNonChatModels: false,
      excludedNonChat: [],
    };
  }
  const { chat, hidden } = splitChatModels(raw);
  if (chat.length === 0) {
    return {
      models: [],
      usesDefaultModel: false,
      hasOnlyNonChatModels: true,
      excludedNonChat: hidden,
    };
  }
  const sliced =
    typeof maxModels === "number" && maxModels > 0 ? chat.slice(0, maxModels) : chat;
  return {
    models: sliced,
    usesDefaultModel: false,
    hasOnlyNonChatModels: false,
    excludedNonChat: hidden,
  };
}

/**
 * 在有序模型槽列表中找出首个可对话模型的下标（连接编辑表单用）：
 * 保证「不能对话」与「默认启动」绝不同时出现在同一行（M09）。
 */
export function firstChatModelIndex(slots: readonly string[]): number {
  for (let i = 0; i < slots.length; i++) {
    const trimmed = slots[i]?.trim() ?? "";
    if (trimmed && !nonChatReason(trimmed)) return i;
  }
  return -1;
}

export interface ChatCandidateFilterOptions {
  hiddenProfileIds?: readonly string[] | null;
  /** 已知本机已安装的 Agent CLI 列表；传 null/undefined 表示当前上下文不按安装态过滤 */
  installedAgentIds?: readonly string[] | null;
  /** 官方账号登录探测表（ready = 已登录，login = 未登录） */
  officialProbe?: Readonly<Record<string, "ready" | "login" | "none" | string>> | null;
  /** 官方账号逐绑定状态（如隔离目录多账号 connected 布尔值） */
  officialConnectedByProfile?: Readonly<Record<string, boolean>> | null;
}

function isOfficialExplicitlyDisconnected(
  profile: Pick<ChatProfileLike, "id" | "agent" | "accountType">,
  opts?: ChatCandidateFilterOptions,
): boolean {
  if (profile.accountType !== "official") return false;
  const byProfile = opts?.officialConnectedByProfile?.[profile.id];
  if (byProfile === false) return true;
  if (byProfile === true) return false;
  const probe = opts?.officialProbe?.[profile.agent];
  return probe === "login";
}

/**
 * 判断一条连接是否可进入主聊检索、侧聊、交叉复核、独立会审的可对话候选集（V12A / V12B）：
 * 排除已停用、缺网关/缺协议槽、缺密钥、最近探测失败、绑定模型已丢失、官方账号显式未登录、
 * 本机未装对应 CLI（当提供 installedAgentIds 时）以及仅含出图/向量等非对话模型的连接。
 */
export function isProfileChatCandidate(
  profile: ChatProfileLike,
  opts?: ChatCandidateFilterOptions,
): boolean {
  if (opts?.hiddenProfileIds?.includes(profile.id)) return false;
  if (profile.slotMissing) return false;
  if (HARD_BLOCKED_CONNECTION_STATUSES.has(profile.connectionStatus ?? "")) return false;
  if (profile.modelSyncStatus === "missing") return false;
  if (profile.accountType !== "official" && profile.hasKey === false && !profile.noAuth) {
    return false;
  }
  if (isOfficialExplicitlyDisconnected(profile, opts)) return false;
  if (opts?.installedAgentIds && !opts.installedAgentIds.includes(profile.agent)) {
    return false;
  }
  const elig = chatEligibleModelsForProfile(profile);
  if (elig.hasOnlyNonChatModels) return false;
  return true;
}

/**
 * 判断一条连接是否允许被自动选为聊天默认（快速开聊自动挑默认、新建连接自动设为默认、向导试聊默认预选）：
 * 在 `isProfileChatCandidate` 基础上，若官方账号探测仍为未登录，或仅有非对话模型、探测失败、缺密钥，一律不自动选为默认（V12B）。
 */
export function isProfileAutoDefaultEligible(
  profile: ChatProfileLike,
  opts?: ChatCandidateFilterOptions,
): boolean {
  return isProfileChatCandidate(profile, opts);
}

/**
 * 当没有任何可用聊天候选连接时，给出具体原因说明（M09：无合适选项时说明原因和可选连接）。
 */
export function explainNoChatCandidate(
  profiles: readonly ChatProfileLike[],
  opts?: ChatCandidateFilterOptions,
): string {
  if (profiles.length === 0) {
    return "尚未添加任何 AI 连接，请先到「Agent 与连接」接入官方账号或服务商 API Key。";
  }
  const visible = profiles.filter((p) => !opts?.hiddenProfileIds?.includes(p.id));
  if (visible.length === 0) {
    return "现有连接均已停用，请先在「Agent 与连接」启用至少一条可对话连接。";
  }
  if (visible.every((p) => chatEligibleModelsForProfile(p).hasOnlyNonChatModels)) {
    return "现有连接仅绑定了出图、向量或语音等非对话模型，无法用于聊天或评审；请编辑连接添加聊天模型或另建聊天连接。";
  }
  if (
    opts?.installedAgentIds &&
    visible.some((p) => !opts.installedAgentIds!.includes(p.agent)) &&
    visible.every(
      (p) =>
        !opts.installedAgentIds!.includes(p.agent) ||
        !isProfileChatCandidate(p, { ...opts, installedAgentIds: null }),
    )
  ) {
    return "已配置的连接在本机缺少对应 Agent CLI 可执行文件，或存在缺密钥/探测失败；请先安装对应 CLI 或修复连接。";
  }
  return "现有连接缺少密钥、尚未登录官方账号或最近探测失败，请先到「Agent 与连接」修复后再试。";
}

export type ConnectionVerificationState = "replied" | "probed" | "failed" | "unknown";

export type ConnectionRepairActionKind =
  | "install_cli"
  | "login_official"
  | "retest_or_edit"
  | "edit_models"
  | "edit_connection"
  | "enable_or_edit";

export interface ConnectionReadinessContext {
  /** 本机已检测到的 Agent CLI id 列表；null/undefined 表示尚未检测完 */
  installedAgents?: readonly string[] | null;
  /** 官方账号是否已登录；null/undefined 表示尚未探测完 */
  officialConnected?: boolean | null;
  /** Mesa 观察到该连接产生真实助手输出（output > 0）的最近时间 */
  verifiedReplyAt?: string | null;
  /** Mesa 曾用该连接发起会话但尚无任何完整回复（output === 0，首条回复中断） */
  interruptedAttempt?: boolean;
  /** 是否存在不属于当前 Mesa 连接的外部终端导入历史 */
  hasExternalHistoryOnly?: boolean;
  /** 最近一次网关探测通过时间 */
  lastProbedAt?: string | null;
  /** 连接是否被用户停用 */
  hidden?: boolean;
}

export interface ConnectionReadiness {
  /** 状态一：已配置 */
  configured: "ready" | "incomplete";
  configuredLabel: string;
  /** 状态二：本机可启动 */
  launchable: "yes" | "no" | "unknown";
  launchableLabel: string;
  /** 状态三 & 四：最近成功 vs 未知（或验证失败） */
  verification: ConnectionVerificationState;
  verificationLabel: string;
  /** 最近一次真实回复或探测通过时间（ISO）；未知为 null */
  lastSucceededAt: string | null;
  /** 模型用途说明（聊天模型 vs 仅出图/非对话） */
  modelPurposeLabel: string;
  /** 计费与认证方式说明 */
  billingLabel: string;
  /** 不可启动或待修复原因与动作类型 */
  blockingReason: string | null;
  repairAction: ConnectionRepairActionKind | null;
}

/**
 * 推导单条连接的四态就绪事实（已配置 / 本机可启动 / 最近成功 / 未知）：
 * 绝不把「已安装 CLI」「刚保存配置」「外部导入历史」或「首条回复中断」当作已验证成功回复（M13 / V12B）。
 */
export function evaluateConnectionReadiness(
  profile: ChatProfileLike,
  ctx: ConnectionReadinessContext = {},
): ConnectionReadiness {
  const elig = chatEligibleModelsForProfile(profile);
  const allRaw = (profile.models ?? []).map((m) => m.trim()).filter(Boolean);
  const allImage = elig.hasOnlyNonChatModels && allRaw.every((m) => isImageGenModel(m));

  const modelPurposeLabel = elig.hasOnlyNonChatModels
    ? allImage
      ? "仅出图模型（不可对话）"
      : "仅非对话模型（不可对话）"
    : elig.excludedNonChat.length > 0
      ? `聊天模型 ${elig.models.length}（另含非对话 ${elig.excludedNonChat.length}）`
      : elig.models.length > 0
        ? `聊天模型 ${elig.models.length}`
        : profile.accountType === "official"
          ? "CLI 默认聊天模型"
          : "默认聊天模型";

  const billingLabel =
    profile.accountType === "official"
      ? "官方账号 / 订阅"
      : profile.noAuth
        ? "免密钥端点"
        : "按量 API";

  const missingEndpoint =
    Boolean(profile.slotMissing) ||
    profile.connectionStatus === "gateway_missing" ||
    profile.connectionStatus === "slot_missing";
  const missingKey =
    profile.accountType !== "official" &&
    (profile.connectionStatus === "credential_missing" ||
      (profile.hasKey === false && !profile.noAuth));
  const modelMissing =
    profile.connectionStatus === "model_unsynced" || profile.modelSyncStatus === "missing";

  const configured: "ready" | "incomplete" =
    missingEndpoint || missingKey || elig.hasOnlyNonChatModels ? "incomplete" : "ready";
  const configuredLabel = configured === "ready" ? "已配置" : "配置待补全";

  let launchable: "yes" | "no" | "unknown" = "yes";
  let launchableLabel = "本机可启动";
  let blockingReason: string | null = null;
  let repairAction: ConnectionRepairActionKind | null = null;

  if (ctx.hidden) {
    launchable = "no";
    launchableLabel = "已停用";
    blockingReason = "该连接当前已被停用";
    repairAction = "enable_or_edit";
  } else if (elig.hasOnlyNonChatModels) {
    launchable = "no";
    launchableLabel = "不可用于聊天";
    blockingReason = "当前仅绑定了出图或向量等非对话模型";
    repairAction = "edit_models";
  } else if (missingEndpoint) {
    launchable = "no";
    launchableLabel = "缺少端点";
    blockingReason = "绑定的网关或协议槽端点缺失";
    repairAction = "edit_connection";
  } else if (missingKey) {
    launchable = "no";
    launchableLabel = "缺少密钥";
    blockingReason = "尚未填写 API 密钥";
    repairAction = "edit_connection";
  } else if (modelMissing) {
    launchable = "no";
    launchableLabel = "模型失效";
    blockingReason = "绑定的模型已不在网关目录中";
    repairAction = "edit_models";
  } else if (profile.connectionStatus === "probe_failed") {
    launchable = "no";
    launchableLabel = "探测失败";
    blockingReason = "最近一次连接测试未通过，请核对密钥或网络";
    repairAction = "retest_or_edit";
  } else if (ctx.installedAgents != null && !ctx.installedAgents.includes(profile.agent)) {
    launchable = "no";
    launchableLabel = "缺少本机 CLI";
    blockingReason = "本机尚未安装对应 Agent CLI（或已卸载）";
    repairAction = "install_cli";
  } else if (profile.accountType === "official" && ctx.officialConnected === false) {
    launchable = "no";
    launchableLabel = "账号未登录";
    blockingReason = "官方账号尚未登录或登录已过期";
    repairAction = "login_official";
  } else if (
    ctx.installedAgents == null ||
    (profile.accountType === "official" && ctx.officialConnected == null)
  ) {
    launchable = "unknown";
    launchableLabel = "启动条件待检测";
  }

  let verification: ConnectionVerificationState = "unknown";
  let verificationLabel = "未知（尚未验证回复）";
  let lastSucceededAt: string | null = null;

  if (
    profile.connectionStatus === "probe_failed" ||
    (profile.accountType === "official" && ctx.officialConnected === false)
  ) {
    verification = "failed";
    verificationLabel =
      profile.accountType === "official" && ctx.officialConnected === false
        ? "验证失败（待登录账号）"
        : "验证失败（探测未通过）";
  } else if (ctx.verifiedReplyAt) {
    verification = "replied";
    verificationLabel = "最近成功（已收到回复）";
    lastSucceededAt = ctx.verifiedReplyAt;
  } else if (profile.connectionStatus === "ready") {
    verification = "probed";
    verificationLabel = "最近成功（探测通过，待首轮对话）";
    lastSucceededAt = ctx.lastProbedAt ?? null;
  } else if (ctx.interruptedAttempt) {
    verification = "unknown";
    verificationLabel = "未知（首条回复中断，未收到完整回复）";
  } else if (ctx.hasExternalHistoryOnly) {
    verification = "unknown";
    verificationLabel = "未知（仅见外部旧历史，本连接未验证）";
  }

  return {
    configured,
    configuredLabel,
    launchable,
    launchableLabel,
    verification,
    verificationLabel,
    lastSucceededAt,
    modelPurposeLabel,
    billingLabel,
    blockingReason,
    repairAction,
  };
}

export interface SessionVerificationSnapshot {
  /** 每个 Mesa 连接最近一次收到真实输出（output > 0）的时间或标记 */
  verifiedReplyAtByProfile: Record<string, string>;
  /** 发起过 Mesa 会话但至今无输出（output <= 0）的连接集合 */
  interruptedProfileIds: string[];
  /** 非内部会话总数（含外部导入历史） */
  userSessionCount: number;
  /** 外部终端产生的历史会话数（profileId 为空） */
  externalHistoryCount: number;
}

/**
 * 从会话元数据提取连接真实回复证据（M13）：
 * - 内部会话（自动起名/摘要 `internal === true`）一律不计；
 * - 外部终端旧历史（`profileId == null`）只记入 `externalHistoryCount`，不冒充 Mesa 当前连接已验证；
 * - 只有 `profileId` 明确且 `tokenUsage.output > 0` 的会话才记为「已收到真实回复」；
 * - `profileId` 明确但 `output <= 0`（如首条回复中断、认证报错即退出）记入 `interruptedProfileIds`。
 */
export function deriveSessionVerificationFacts(
  sessions: readonly {
    internal?: boolean;
    profileId?: string | null;
    updatedAt?: string | null;
    createdAt?: string | null;
    tokenUsage?: { input?: number; output?: number } | null;
  }[],
): SessionVerificationSnapshot {
  const verifiedReplyAtByProfile: Record<string, string> = {};
  const attemptedProfiles = new Set<string>();
  let userSessionCount = 0;
  let externalHistoryCount = 0;

  for (const s of sessions) {
    if (s.internal) continue;
    userSessionCount++;
    const pid = s.profileId?.trim();
    if (!pid) {
      externalHistoryCount++;
      continue;
    }
    attemptedProfiles.add(pid);
    const outTokens = s.tokenUsage?.output ?? 0;
    if (outTokens > 0) {
      const ts = s.updatedAt?.trim() || s.createdAt?.trim() || "verified";
      const prev = verifiedReplyAtByProfile[pid];
      if (!prev || prev === "verified" || (ts !== "verified" && ts > prev)) {
        verifiedReplyAtByProfile[pid] = ts;
      }
    }
  }

  const interruptedProfileIds = [...attemptedProfiles].filter(
    (pid) => !(pid in verifiedReplyAtByProfile),
  );

  return {
    verifiedReplyAtByProfile,
    interruptedProfileIds,
    userSessionCount,
    externalHistoryCount,
  };
}
