/**
 * 来源明确的主对话独立会审/复核建议卡纯逻辑与抑制门禁（R49，验收 V49A / V49B，夹具 I05–I07）：
 * - 普通提问（如「电流密度是什么」）直接由当前对话模型回答，附加意图分类模型请求恒为 `0`，不弹出专家建议卡（`I05`）；
 * - 存在材料或归因争议时遵守「先答后建议」：须已有当前材料可支撑的正文回答（或用户明确点菜单/指令请求），才展示带明确来源标签的建议卡；
 * - 统一三类合法来源（`user_explicit` 用户明确请求 / `controlled_tool_proposal` 受控工具建议 / `local_verification_anomaly` 本地核验异常）
 *   到同一张可编辑会审预览（问题、席位连接与模型、勾选分享材料选段、可读范围、预估费用），每次保存调整递增 `revision` 修订号，
 *   批准前 `extraExpertCalls === 0`、`formalWrites === 0`（`I07`）；
 * - 防伪冒、防残缺、防重与免打扰（`V49B`、`I06`）：模型正文仿冒卡片标记、流式输出未结束、同一事件重复投递或用户明确表示
 *   「先讨论，别启动 / 先不要改稿」均不触发执行且不打扰；点击「只用当前回答」拒绝后记住当前回合与证据指纹，重复收到同一工具事件不再弹出。
 */

import type { MainChatActionCardDto } from "./main-chat-actions.ts";
import type { ChatMessageDto } from "./types.ts";

export type ReviewProposalProvenance =
  | "user_explicit"
  | "controlled_tool_proposal"
  | "local_verification_anomaly";

export type ReviewAccessScope =
  | "selected_excerpts"
  | "approved_readonly_copy"
  | "project_readonly";

export interface ReviewProposalSeatDraft {
  id: string;
  role: string;
  alias: string;
  profileId: string;
  agentId: string;
  model: string;
  canReadWholeProject: boolean;
  supportsExcerptIsolation: boolean;
  estimatedCallUsd: number | null;
}

export interface ReviewProposalMaterialDraft {
  id: string;
  path: string;
  range: string;
  version: string;
  selected: boolean;
}

export interface ReviewProposalCostSummary {
  maxCalls: number;
  knownUsdTotal: number;
  unknownSeatCount: number;
  displayLabel: string;
}

export interface EditableReviewProposalState {
  proposalId: string;
  revision: number;
  provenance: ReviewProposalProvenance;
  provenanceLabel: string;
  originConversationId: string;
  originTurnId: string;
  question: string;
  reason: string;
  seats: ReviewProposalSeatDraft[];
  materials: ReviewProposalMaterialDraft[];
  accessScope: ReviewAccessScope;
  crossRounds: number;
  effectiveReadableScopeSummary: string;
  hasScopeIsolationMismatch: boolean;
  costSummary: ReviewProposalCostSummary;
}

export type ReviewProposalGateVerdict =
  | {
      showCard: true;
      extraClassificationCalls: 0;
      extraExpertCalls: 0;
      formalWrites: 0;
      proposal: EditableReviewProposalState;
    }
  | {
      showCard: false;
      reason:
        | "ordinary_question_no_card"
        | "awaiting_primary_answer_first"
        | "stream_incomplete"
        | "forged_plaintext_action"
        | "user_opted_out_launch"
        | "suppressed_after_reject"
        | "duplicate_tool_event";
      extraClassificationCalls: 0;
      extraExpertCalls: 0;
      formalWrites: 0;
    };

const USER_NO_LAUNCH_RE =
  /(?:先讨论.{0,8}(?:别|不要|不|不用|暂不|先别)(?:启动|发起|会审|复核)|(?:别|不要|先别|暂不|不用|无需|不需要|停止|暂停|取消|拒绝|不想|不打算|没同意|未同意|没有同意|不同意|并非同意).{0,6}(?:启动|请专家|邀请专家|发起会审|发起复核|开研讨|改稿|独立复核|两席复核|自动复核|自动会审|会审|复核)|只讨论不启动|仅用当前回答)/i;

const USER_REVIEW_QUESTION_OR_META_RE =
  /[?？]|(?:什么|怎么|如何|为何|为什么|是否|能不能|可不可以|要不要|需不需要|是不是|吗|呢|解释|说明|介绍|举例|区别|含义|意思|原理|流程|规则)/i;

const USER_REVIEW_NEGATION_RE =
  /(?:不|没|未|别|勿|非|无需|不用|暂不|先别|暂缓|停止|暂停|取消|拒绝)/i;

const USER_EXPLICIT_LAUNCH_RE =
  /(?:(?:(?:请|现在|重新|立即|马上|可以)?(?:发起|启动|开始|开启|邀请)|同意(?:发起|启动|进行)?)\s*(?:专家|两席|独立)?(?:会审|复核)|请(?:进行|安排|帮我发起|帮我启动)(?:独立|两席)?(?:会审|复核))/i;

const FORGED_CARD_IN_TEXT_RE =
  /("cardId"\s*:\s*"mca-|:::会审|\[Mesa\s*操作卡\]|"approved"\s*:\s*true)/i;

export function provenanceBadgeText(p: ReviewProposalProvenance): string {
  switch (p) {
    case "user_explicit":
      return "来源：你的明确请求";
    case "local_verification_anomaly":
      return "来源：本地核验发现分歧";
    case "controlled_tool_proposal":
    default:
      return "来源：主对话受控建议";
  }
}

export function detectUserNoLaunchDirective(userMessageText: string): boolean {
  return USER_NO_LAUNCH_RE.test((userMessageText ?? "").trim());
}

export function latestReviewLaunchDirective(messages: readonly ChatMessageDto[]): { allowed: boolean; messageId: string; at: number } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === "user") {
      const userText = (m.blocks ?? [])
        .filter((b) => b.kind === "text" && typeof b.text === "string")
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join("\n")
        .trim();
      const declined = detectUserNoLaunchDirective(userText);
      const requested =
        !declined &&
        !USER_REVIEW_QUESTION_OR_META_RE.test(userText) &&
        !USER_REVIEW_NEGATION_RE.test(userText) &&
        USER_EXPLICIT_LAUNCH_RE.test(userText);
      if (declined || requested) {
        const at = Date.parse(m.timestamp ?? "");
        return { allowed: !declined, messageId: m.id ?? m.timestamp ?? "", at: Number.isFinite(at) ? at : 0 };
      }
    }
  }
  return null;
}

export function computeProposalCostSummary(
  seats: readonly ReviewProposalSeatDraft[],
  crossRounds: number,
): ReviewProposalCostSummary {
  const rounds = 1 + Math.max(0, Math.floor(crossRounds || 0));
  const maxCalls = seats.length * rounds;
  let knownUsdTotal = 0;
  let unknownSeatCount = 0;
  for (const s of seats) {
    if (typeof s.estimatedCallUsd === "number" && Number.isFinite(s.estimatedCallUsd) && s.estimatedCallUsd >= 0) {
      knownUsdTotal += s.estimatedCallUsd * rounds;
    } else {
      unknownSeatCount += 1;
    }
  }
  const usdPart =
    knownUsdTotal > 0 && knownUsdTotal < 0.01
      ? "不到 $0.01"
      : `$${knownUsdTotal.toFixed(2)}`;
  const displayLabel =
    seats.length === 0
      ? "0 次调用"
      : unknownSeatCount === seats.length
        ? `最多 ${maxCalls} 次调用 · 价格未配置（不记为免费）`
        : unknownSeatCount > 0
          ? `最多 ${maxCalls} 次调用 · 已知部分约 ${usdPart}（另有 ${unknownSeatCount} 席价格未知）`
          : `最多 ${maxCalls} 次调用 · 预估约 ${usdPart}`;
  return {
    maxCalls,
    knownUsdTotal: Number(knownUsdTotal.toFixed(6)),
    unknownSeatCount,
    displayLabel,
  };
}

export function computeEffectiveReadableScope(
  seats: readonly ReviewProposalSeatDraft[],
  materials: readonly ReviewProposalMaterialDraft[],
  accessScope: ReviewAccessScope,
): { summary: string; hasIsolationMismatch: boolean } {
  const activeMats = materials.filter((m) => m.selected);
  const matDesc =
    activeMats.length > 0
      ? activeMats
          .map((m) => `${m.path}${m.range ? `(${m.range})` : ""}@${m.version || "current"}`)
          .join("、")
      : "仅问题正文（未附带任何项目文件摘录）";

  if (accessScope === "selected_excerpts") {
    const unisolatable = seats.filter((s) => s.canReadWholeProject && !s.supportsExcerptIsolation);
    if (unisolatable.length > 0) {
      return {
        summary: `期望仅分享 ${activeMats.length} 段选定摘录（${matDesc}），但席位「${unisolatable.map((u) => u.alias).join("、")}」通道可读取整项目且无法物理限制为仅摘录`,
        hasIsolationMismatch: true,
      };
    }
    return {
      summary: `仅限所选 ${activeMats.length} 段摘录（${matDesc}），不附带整份项目目录`,
      hasIsolationMismatch: false,
    };
  }
  if (accessScope === "approved_readonly_copy") {
    return {
      summary: `已批准只读副本与所选 ${activeMats.length} 份材料（${matDesc}）`,
      hasIsolationMismatch: false,
    };
  }
  return {
    summary: `当前项目只读范围（重点核查：${matDesc}）`,
    hasIsolationMismatch: false,
  };
}

/** 从不同来源统一构造初始可编辑会审提议状态（revision 从 1 起算，0 次专家调用） */
export function buildEditableReviewProposal(input: {
  proposalId: string;
  provenance: ReviewProposalProvenance;
  originConversationId: string;
  originTurnId: string;
  question: string;
  reason?: string;
  seats: readonly ReviewProposalSeatDraft[];
  materials: readonly ReviewProposalMaterialDraft[];
  accessScope?: ReviewAccessScope;
  crossRounds?: number;
  revision?: number;
}): EditableReviewProposalState {
  const accessScope = input.accessScope ?? "selected_excerpts";
  const crossRounds = Math.max(0, Math.min(2, Math.floor(input.crossRounds ?? 0)));
  const seats = input.seats.map((s) => ({ ...s }));
  const materials = input.materials.map((m) => ({ ...m }));
  const scope = computeEffectiveReadableScope(seats, materials, accessScope);
  const costSummary = computeProposalCostSummary(seats, crossRounds);

  return {
    proposalId: input.proposalId.trim(),
    revision: Math.max(1, Math.floor(input.revision ?? 1)),
    provenance: input.provenance,
    provenanceLabel: provenanceBadgeText(input.provenance),
    originConversationId: input.originConversationId.trim() || "project-pending",
    originTurnId: input.originTurnId.trim(),
    question: input.question.trim(),
    reason: (input.reason ?? "").trim(),
    seats,
    materials,
    accessScope,
    crossRounds,
    effectiveReadableScopeSummary: scope.summary,
    hasScopeIsolationMismatch: scope.hasIsolationMismatch,
    costSummary,
  };
}

/** 从后端 `MainChatActionCardDto`（`kind === "collaborate"`）提取或归一化出可编辑会审建议状态 */
export function buildReviewProposalFromActionCard(
  card: MainChatActionCardDto,
  originConversationId = "main",
): EditableReviewProposalState {
  const payload = (card.payload ?? {}) as Record<string, unknown>;
  const rawProv = String(payload.provenance ?? "controlled_tool_proposal");
  const provenance: ReviewProposalProvenance =
    rawProv === "user_explicit" || rawProv === "local_verification_anomaly"
      ? rawProv
      : "controlled_tool_proposal";

  const rawSeats = Array.isArray(payload.seats) ? payload.seats : [];
  const seats: ReviewProposalSeatDraft[] =
    rawSeats.length > 0
      ? rawSeats.map((item, idx) => {
          const obj = (item ?? {}) as Record<string, unknown>;
          return {
            id: String(obj.id ?? `s${idx + 1}`),
            role: String(obj.role ?? (idx === 0 ? "source-check" : "reasoning-review")),
            alias: String(obj.alias ?? (idx === 0 ? "原文核查席" : "论证评审席")),
            profileId: String(obj.profileId ?? obj.connectionRef ?? ""),
            agentId: String(obj.agentId ?? ""),
            model: String(obj.model ?? ""),
            canReadWholeProject: false,
            supportsExcerptIsolation: false,
            estimatedCallUsd: null,
          };
        })
      : [
          {
            id: "s1",
            role: "source-check",
            alias: "原文核查席",
            profileId: "",
            agentId: "",
            model: "",
            canReadWholeProject: false,
            supportsExcerptIsolation: false,
            estimatedCallUsd: null,
          },
          {
            id: "s2",
            role: "reasoning-review",
            alias: "论证评审席",
            profileId: "",
            agentId: "",
            model: "",
            canReadWholeProject: false,
            supportsExcerptIsolation: false,
            estimatedCallUsd: null,
          },
        ];

  const rawMats = Array.isArray(payload.materials) ? payload.materials : [];
  const materials: ReviewProposalMaterialDraft[] =
    rawMats.length > 0
      ? rawMats.map((m, idx) => {
          const obj = (m ?? {}) as Record<string, unknown>;
          return {
            id: String(obj.id ?? `mat-${idx + 1}`),
            path: String(obj.path ?? ""),
            range: String(obj.range ?? ""),
            version: String(obj.version ?? card.currentRevision ?? "v1"),
            selected: obj.selected !== false,
          };
        })
      : card.targetRef
        ? [
            {
              id: "mat-1",
              path: card.targetRef,
              range: "",
              version: card.currentRevision ?? card.sourceRevision ?? "v1",
              selected: true,
            },
          ]
        : [];

  const cardOriginConv =
    typeof payload.originConversationId === "string" && payload.originConversationId.trim()
      ? payload.originConversationId.trim()
      : "";
  const cardOriginTurn =
    typeof payload.originTurnId === "string" && payload.originTurnId.trim()
      ? payload.originTurnId.trim()
      : "";

  return buildEditableReviewProposal({
    proposalId: card.cardId,
    provenance,
    originConversationId: cardOriginConv || originConversationId,
    originTurnId: cardOriginTurn,
    question: card.proposedChanges || card.title,
    reason: typeof payload.reason === "string" ? payload.reason : "",
    seats,
    materials,
    accessScope:
      payload.access === "approved_readonly_copy" || payload.access === "project_readonly"
        ? payload.access
        : "selected_excerpts",
    crossRounds: typeof payload.crossRounds === "number" ? payload.crossRounds : 0,
  });
}

/**
 * 权威解析会审建议的消息/会话归属（B02）：
 * - 绝不按时间戳猜当前会话的「最后一句用户消息」，避免连发消息或切换会话后错绑归属；
 * - 若卡片记录了其他会话 ID，禁止自动派发并保留原会话归属；
 * - 若当前会话已有用户消息但卡片缺少权威 `originTurnId`，落入项目待认领区（`originTurnId: null`）且暂停自动派发。
 */
export function resolveReviewProposalOrigin(
  card: MainChatActionCardDto,
  currentConversationId: string,
  messages?: readonly { id?: string | null; role?: string; timestamp?: string | null }[] | null,
): {
  binding: "bound" | "other_conversation" | "unclaimed";
  originConversationId: string;
  originTurnId: string | null;
  allowAutoDispatch: boolean;
  reason: string | null;
} {
  const payload = (card.payload ?? {}) as Record<string, unknown>;
  const cardOriginConv =
    typeof payload.originConversationId === "string" && payload.originConversationId.trim()
      ? payload.originConversationId.trim()
      : null;
  const cardOriginTurn =
    typeof payload.originTurnId === "string" && payload.originTurnId.trim()
      ? payload.originTurnId.trim()
      : null;
  const activeConv = currentConversationId.trim();

  if (cardOriginConv && activeConv && cardOriginConv !== activeConv) {
    return {
      binding: "other_conversation",
      originConversationId: cardOriginConv,
      originTurnId: cardOriginTurn,
      allowAutoDispatch: false,
      reason: "该会审建议来自其他会话，已停留在项目待认领区，未绑定到当前会话。",
    };
  }

  if (cardOriginTurn) {
    return {
      binding: "bound",
      originConversationId: cardOriginConv ?? (activeConv || "project-pending"),
      originTurnId: cardOriginTurn,
      allowAutoDispatch: true,
      reason: null,
    };
  }

  const hasUserMessages = Boolean(
    messages?.some((m) => m.role === "user" && typeof m.id === "string" && m.id.trim().length > 0),
  );
  if (hasUserMessages) {
    return {
      binding: "unclaimed",
      originConversationId: cardOriginConv ?? "project-pending",
      originTurnId: null,
      allowAutoDispatch: false,
      reason: "该会审建议缺少原消息归属，已移入项目待认领区，不会自动派发或绑定到最新消息。",
    };
  }

  return {
    binding: "bound",
    originConversationId: cardOriginConv ?? (activeConv || "project-pending"),
    originTurnId: null,
    allowAutoDispatch: true,
    reason: null,
  };
}

/**
 * 用户在批准前调整席位模型、删减不想分享的材料选段、修改问题或可读范围（`I07`）：
 * 仅在有实质变更时递增 `revision`，实时刷新费用与实际可读范围，全程 `extraExpertCalls = 0`、`formalWrites = 0`。
 */
export function applyReviewProposalAdjustment(
  current: EditableReviewProposalState,
  patch: {
    question?: string;
    accessScope?: ReviewAccessScope;
    crossRounds?: number;
    replaceSeat?: {
      seatId: string;
      profileId?: string;
      agentId?: string;
      model?: string;
      canReadWholeProject?: boolean;
      supportsExcerptIsolation?: boolean;
      estimatedCallUsd?: number | null;
    };
    toggleMaterialId?: string;
    removeMaterialId?: string;
  },
): {
  next: EditableReviewProposalState;
  changed: boolean;
  extraExpertCalls: 0;
  formalWrites: 0;
} {
  let changed = false;
  let question = current.question;
  if (typeof patch.question === "string" && patch.question.trim() && patch.question.trim() !== current.question) {
    question = patch.question.trim();
    changed = true;
  }

  let accessScope = current.accessScope;
  if (patch.accessScope && patch.accessScope !== current.accessScope) {
    accessScope = patch.accessScope;
    changed = true;
  }

  let crossRounds = current.crossRounds;
  if (typeof patch.crossRounds === "number") {
    const clamped = Math.max(0, Math.min(2, Math.floor(patch.crossRounds)));
    if (clamped !== current.crossRounds) {
      crossRounds = clamped;
      changed = true;
    }
  }

  const seats = current.seats.map((s) => {
    if (!patch.replaceSeat || s.id !== patch.replaceSeat.seatId) return s;
    const rs = patch.replaceSeat;
    const updated: ReviewProposalSeatDraft = {
      ...s,
      profileId: rs.profileId ?? s.profileId,
      agentId: rs.agentId ?? s.agentId,
      model: rs.model ?? s.model,
      canReadWholeProject: rs.canReadWholeProject ?? s.canReadWholeProject,
      supportsExcerptIsolation: rs.supportsExcerptIsolation ?? s.supportsExcerptIsolation,
      estimatedCallUsd:
        rs.estimatedCallUsd !== undefined ? rs.estimatedCallUsd : s.estimatedCallUsd,
    };
    if (JSON.stringify(updated) !== JSON.stringify(s)) {
      changed = true;
    }
    return updated;
  });

  let materials = current.materials.map((m) => {
    if (patch.toggleMaterialId && m.id === patch.toggleMaterialId) {
      changed = true;
      return { ...m, selected: !m.selected };
    }
    return m;
  });
  if (patch.removeMaterialId) {
    const filtered = materials.filter((m) => m.id !== patch.removeMaterialId);
    if (filtered.length !== materials.length) {
      materials = filtered;
      changed = true;
    }
  }

  if (!changed) {
    return { next: current, changed: false, extraExpertCalls: 0, formalWrites: 0 };
  }

  const next = buildEditableReviewProposal({
    proposalId: current.proposalId,
    provenance: current.provenance,
    originConversationId: current.originConversationId,
    originTurnId: current.originTurnId,
    question,
    reason: current.reason,
    seats,
    materials,
    accessScope,
    crossRounds,
    revision: current.revision + 1,
  });
  return { next, changed: true, extraExpertCalls: 0, formalWrites: 0 };
}

// ── 拒绝免打扰与同回合重复提议抑制器（I06 / V49B） ──

export function buildReviewProposalSuppressionKey(input: {
  originConversationId: string;
  originTurnId: string;
  question: string;
  evidenceVersions: readonly string[];
}): string {
  const qNorm = input.question.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 160);
  const evNorm = [...input.evidenceVersions].map((s) => s.trim()).filter(Boolean).sort().join("|");
  return `${input.originConversationId.trim()}::${input.originTurnId.trim()}::${qNorm}::${evNorm}`;
}

export class ReviewProposalTurnGate {
  private readonly rejectedKeys = new Set<string>();
  private readonly deliveredEventIds = new Set<string>();

  recordRejectedOnlyUseCurrentAnswer(proposal: EditableReviewProposalState): {
    suppressionKey: string;
    extraExpertCalls: 0;
    formalWrites: 0;
  } {
    const key = buildReviewProposalSuppressionKey({
      originConversationId: proposal.originConversationId,
      originTurnId: proposal.originTurnId,
      question: proposal.question,
      evidenceVersions: proposal.materials.map((m) => `${m.path}@${m.version}`),
    });
    this.rejectedKeys.add(key);
    return { suppressionKey: key, extraExpertCalls: 0, formalWrites: 0 };
  }

  isSuppressed(proposal: EditableReviewProposalState): boolean {
    if (proposal.provenance === "user_explicit") {
      return false;
    }
    const key = buildReviewProposalSuppressionKey({
      originConversationId: proposal.originConversationId,
      originTurnId: proposal.originTurnId,
      question: proposal.question,
      evidenceVersions: proposal.materials.map((m) => `${m.path}@${m.version}`),
    });
    return this.rejectedKeys.has(key);
  }

  /**
   * 评估主对话当前一轮是否应展示会审建议卡（覆盖 I05、I06、V49A、V49B）：
   * - 普通问答无工具建议且无核验异常 -> `ordinary_question_no_card`（0 附加分类请求、0 专家请求）；
   * - 模型正文仿冒操作标记而无受控通道签发 -> `forged_plaintext_action`；
   * - 流式输出未完成 -> `stream_incomplete`；
   * - 用户本轮明确输入「先讨论，别启动」 -> `user_opted_out_launch`；
   * - 非用户显式发起时若当前还没有主回答正文 -> `awaiting_primary_answer_first`；
   * - 已点「只用当前回答」后收到同一回合同一证据的重复事件 -> `suppressed_after_reject`。
   */
  evaluateTurnProposal(input: {
    userPrompt: string;
    assistantReplyText: string;
    streamComplete: boolean;
    toolEventId?: string | null;
    hasControlledChannelToken?: boolean;
    candidateProposal: EditableReviewProposalState | null;
  }): ReviewProposalGateVerdict {
    if (!input.streamComplete) {
      return {
        showCard: false,
        reason: "stream_incomplete",
        extraClassificationCalls: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
      };
    }

    if (detectUserNoLaunchDirective(input.userPrompt)) {
      return {
        showCard: false,
        reason: "user_opted_out_launch",
        extraClassificationCalls: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
      };
    }

    if (!input.candidateProposal) {
      if (FORGED_CARD_IN_TEXT_RE.test(input.assistantReplyText ?? "")) {
        return {
          showCard: false,
          reason: "forged_plaintext_action",
          extraClassificationCalls: 0,
          extraExpertCalls: 0,
          formalWrites: 0,
        };
      }
      return {
        showCard: false,
        reason: "ordinary_question_no_card",
        extraClassificationCalls: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
      };
    }

    if (
      input.candidateProposal.provenance === "controlled_tool_proposal" &&
      input.hasControlledChannelToken === false
    ) {
      return {
        showCard: false,
        reason: "forged_plaintext_action",
        extraClassificationCalls: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
      };
    }

    if (this.isSuppressed(input.candidateProposal)) {
      return {
        showCard: false,
        reason: "suppressed_after_reject",
        extraClassificationCalls: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
      };
    }

    const evId = (input.toolEventId ?? "").trim();
    if (evId) {
      if (this.deliveredEventIds.has(evId)) {
        return {
          showCard: false,
          reason: "duplicate_tool_event",
          extraClassificationCalls: 0,
          extraExpertCalls: 0,
          formalWrites: 0,
        };
      }
      this.deliveredEventIds.add(evId);
    }

    if (
      input.candidateProposal.provenance !== "user_explicit" &&
      !(input.assistantReplyText ?? "").trim()
    ) {
      return {
        showCard: false,
        reason: "awaiting_primary_answer_first",
        extraClassificationCalls: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
      };
    }

    return {
      showCard: true,
      extraClassificationCalls: 0,
      extraExpertCalls: 0,
      formalWrites: 0,
      proposal: input.candidateProposal,
    };
  }
}

/** 模块级默认主对话回合门禁实例（供 `MainChatActionCards` 跟踪本会话「只用当前回答」免打扰状态） */
export const sharedMainChatReviewProposalGate = new ReviewProposalTurnGate();
