/**
 * 发送前资料与背景本地零费用预览纯逻辑（R11：V11A、V11B）。
 *
 * 严格区分四类信息：
 * 1. 本次实际附带（区分正文、摘要/摘录、文件路径、直传图像、首句自动项目说明）；
 * 2. 工具之后可按权限读取的范围（工作目录、权限档位、已启用技能/MCP、CLI 自行读取目录规则、不可观测第三方内部状态标「不可见」）；
 * 3. 截断与读取异常（6,000 字记忆省略、超长锁定必需规则、来源变化未附带项、配置/记忆读取失败、仍在拉取的历史摘录——任一命中绝不伪称「上下文完整」）；
 * 4. 已排除项及原因（自动背景关闭、非首轮不重复注入、暂存箱草稿隔离、其他收件人隔离、跨项目旧引用拦截）。
 */

import type { ChatAnnotation } from "./chat-annotations.ts";
import type { ChatQuote } from "./chat-navigation.ts";
import { formatByteSize, type ComposerSelectionRange } from "./composer-drafts.ts";
import type { DetailedProjectContextPack } from "./project-context-load.ts";
import { formatOmittedEntriesDetail, shortMemoryRevision } from "./project-memory-lifecycle.ts";
import type { LinkedSessionRef } from "./session-mention.ts";
import type { KnowledgeForAiDto } from "./types.ts";

export interface PreSendAttachmentSummary {
  path: string;
  isImage?: boolean;
  size?: number | null;
}

export interface PreSendPreviewInput {
  recipientLabel: string;
  projectRoot: string | null;
  cwd: string | null;
  agentId?: string | null;
  tone?: "full" | "discuss" | null;
  isFirstTurn?: boolean;
  draftText: string;
  selection?: ComposerSelectionRange | null;
  quote?: ChatQuote | null;
  annotations?: readonly ChatAnnotation[];
  linkedSessions?: readonly LinkedSessionRef[];
  attachments?: readonly PreSendAttachmentSummary[];
  hasStashedDraft?: boolean;
  quarantinedCrossProjectItems?: readonly string[];
  enabledSkillsCount?: number;
  enabledMcpsCount?: number;
  contextPack?: DetailedProjectContextPack | null;
  memoryForAi?: KnowledgeForAiDto | null;
  hasProfileContext?: boolean;
  repoDocNames?: readonly string[];
}

export interface PreSendAttachedItem {
  label: string;
  deliveryForm: "正文" | "摘要与摘录" | "文件路径" | "直传图像" | "自动背景";
  detail: string;
}

export interface PreSendReadableItem {
  label: string;
  detail: string;
}

export interface PreSendTruncationWarning {
  severity: "warn" | "err";
  label: string;
  reason: string;
}

export interface PreSendExcludedItem {
  label: string;
  reason: string;
}

export interface PreSendContextPreviewReport {
  recipientLabel: string;
  isComplete: boolean;
  completenessBadge: string;
  attachedItems: PreSendAttachedItem[];
  readableScopeItems: PreSendReadableItem[];
  truncationsAndWarnings: PreSendTruncationWarning[];
  excludedItems: PreSendExcludedItem[];
}

function summarizeText(raw: string, max = 56): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (!flat) return "（空）";
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

function permissionScopeLabel(tone: "full" | "discuss" | null | undefined): string {
  if (tone === "discuss") return "只讨论（只读，禁止写入项目文件）";
  if (tone === "full") return "完全访问（允许读写工作目录及受控外部命令）";
  return "默认工作区权限（按当前连接与审批策略受控读写）";
}

export function buildPreSendContextPreview(
  input: PreSendPreviewInput,
): PreSendContextPreviewReport {
  const attachedItems: PreSendAttachedItem[] = [];
  const readableScopeItems: PreSendReadableItem[] = [];
  const truncationsAndWarnings: PreSendTruncationWarning[] = [];
  const excludedItems: PreSendExcludedItem[] = [];

  const trimmedText = input.draftText.trim();
  if (trimmedText) {
    const selNote =
      input.selection && input.selection.end > input.selection.start
        ? `（当前选中第 ${input.selection.start + 1}–${input.selection.end} 字）`
        : "";
    attachedItems.push({
      label: `输入文字（${trimmedText.length} 字）${selNote}`,
      deliveryForm: "正文",
      detail: summarizeText(trimmedText, 72),
    });
  }

  if (input.quote) {
    attachedItems.push({
      label: input.quote.sourceLabel
        ? `引用摘录 · ${input.quote.sourceLabel}`
        : "引用摘录",
      deliveryForm: "摘要与摘录",
      detail: summarizeText(input.quote.text, 64),
    });
  }

  const anns = input.annotations ?? [];
  if (anns.length > 0) {
    attachedItems.push({
      label: `待发批注（${anns.length} 条）`,
      deliveryForm: "摘要与摘录",
      detail: anns
        .slice(0, 3)
        .map((a) => `${a.filePath || "对话选段"}：${summarizeText(a.comment || a.excerpt, 28)}`)
        .join("；"),
    });
  }

  const linked = input.linkedSessions ?? [];
  for (const item of linked) {
    if (item.loading) {
      truncationsAndWarnings.push({
        severity: "warn",
        label: `历史对话引用「${item.title}」仍在读取摘要`,
        reason: "摘录尚未加载完成，此时直接发送会等待拉取或仅回退到简短标题摘要。",
      });
    }
    attachedItems.push({
      label: `历史对话引用 · ${item.title}`,
      deliveryForm: "摘要与摘录",
      detail: item.excerpt
        ? summarizeText(item.excerpt, 64)
        : "正在读取已脱敏结论摘要…",
    });
  }

  for (const att of input.attachments ?? []) {
    const baseName = att.path.split(/[\\/]/).pop() || att.path;
    const sizeText = formatByteSize(att.size);
    attachedItems.push({
      label: `${att.isImage ? "图像附件" : "文件引用"} · ${baseName}`,
      deliveryForm: att.isImage ? "直传图像" : "文件路径",
      detail: `${att.path}${sizeText ? `（${sizeText}）` : ""}`,
    });
  }

  const isTaskRecipient = input.recipientLabel.startsWith("步骤任务");
  const isFirstTurn = input.isFirstTurn ?? true;
  const pack = input.contextPack ?? null;
  const mem = input.memoryForAi ?? null;

  if (isTaskRecipient) {
    excludedItems.push({
      label: "主对话首句项目说明",
      reason: `本次消息路由至「${input.recipientLabel}」，直接在目标任务工作区追加补充要求，不重发主对话首句说明包。`,
    });
  } else if (!input.projectRoot && !input.cwd) {
    excludedItems.push({
      label: "项目背景说明",
      reason: "当前为未绑定项目的随手对话，无项目背景注入。",
    });
  } else if (!isFirstTurn) {
    excludedItems.push({
      label: "首句项目背景说明",
      reason: "当前会话已开聊，项目规则与长期知识仅在首轮自动附带，本轮不重复注入。",
    });
  } else if (pack?.injectionMode === "off") {
    excludedItems.push({
      label: "项目背景与长期知识（Mesa 自动附带）",
      reason: "你已在「项目设置 → 新对话附带项目背景」关闭自动附带，本次仅发送你的输入与显式附件。",
    });
  } else if (pack && pack.text.trim()) {
    const memNote = mem
      ? `含有效长期知识 ${mem.included} 条（${shortMemoryRevision(mem.revision)}）`
      : "含目录地图、课题规则与已确认知识";
    attachedItems.push({
      label: "项目背景说明（首句自动附带）",
      deliveryForm: "自动背景",
      detail: `${memNote}${input.hasProfileContext ? " + 个人研究档案" : ""}`,
    });
  }

  if (!input.hasProfileContext && (input.projectRoot || input.cwd)) {
    excludedItems.push({
      label: "个人研究档案（跨项目偏好）",
      reason: "研究档案未开启「附给 AI」或当前尚无已确认偏好条目。",
    });
  }

  if (input.hasStashedDraft) {
    excludedItems.push({
      label: "暂存箱中的草稿",
      reason: "已隔离保存在暂存箱，取回前不会随本次请求发出。",
    });
  }

  excludedItems.push({
    label: "其他收件人与会话的未发草稿",
    reason: "各收件人的正文、选区、附件、引用与批注按独立草稿键隔离，不跨收件人夹带。",
  });

  for (const qItem of input.quarantinedCrossProjectItems ?? []) {
    excludedItems.push({
      label: qItem,
      reason: "检测到项目已切换，旧项目专属引用与批注已被自动拦截，防止跨项目偷带。",
    });
    truncationsAndWarnings.push({
      severity: "warn",
      label: `已拦截跨项目旧引用：${qItem}`,
      reason: "项目目录切换后旧项目引用不再有效，已从当前草稿剥离。",
    });
  }

  if (pack?.configLoadError) {
    truncationsAndWarnings.push({
      severity: "err",
      label: "项目规则档案卡读取失败",
      reason: pack.configLoadError,
    });
  }
  if (pack?.memoryLoadError) {
    truncationsAndWarnings.push({
      severity: "err",
      label: "项目长期知识读取失败（未按「无记忆」处理）",
      reason: pack.memoryLoadError,
    });
  }
  if (pack?.lockedRulesWarning) {
    truncationsAndWarnings.push({
      severity: "warn",
      label: "锁定的必需项目规则超出建议预算",
      reason: pack.lockedRulesWarning,
    });
  }
  if (mem && mem.omitted > 0) {
    const omittedTitles = formatOmittedEntriesDetail(null, mem);
    truncationsAndWarnings.push({
      severity: "warn",
      label: `项目长期知识超出 6,000 字上限，省略了 ${mem.omitted} 条`,
      reason:
        omittedTitles.length > 0
          ? `未附带条目：${omittedTitles.join("；")}`
          : `共 ${mem.omitted} 条旧条目因超出预算未附带`,
    });
  }
  if (mem && mem.stale > 0) {
    truncationsAndWarnings.push({
      severity: "warn",
      label: `${mem.stale} 条长期知识来源文件已变化`,
      reason: "重新确认前已从有效结论剔除，仅提示待重新确认。",
    });
  }

  readableScopeItems.push({
    label: "工作目录与权限范围",
    detail: `${input.cwd || input.projectRoot || "未绑定本地目录"} · ${permissionScopeLabel(input.tone)}`,
  });
  readableScopeItems.push({
    label: "可用技能与工具范围",
    detail: `当前可见技能 ${input.enabledSkillsCount ?? 0} 项 · MCP 服务 ${input.enabledMcpsCount ?? 0} 项（按需调用，发送前不预跑）`,
  });
  const repoDocs = input.repoDocNames ?? [];
  readableScopeItems.push({
    label: "CLI 自行读取目录规则",
    detail:
      repoDocs.length > 0
        ? `检测到目录内 ${repoDocs.join("、")}，各家 CLI 可能按自身机制直接读取（不受 Mesa 自动背景开关拦截）`
        : "若目录内存在 AGENTS.md / CLAUDE.md 等规则文件，将由对应 CLI 按自身机制直接读取",
  });
  readableScopeItems.push({
    label: "第三方 CLI 内部隐藏提示与远端缓存",
    detail: "不可见（外部产品内部系统字段无法由本地直接观测，Mesa 不作虚构承诺）",
  });

  const isComplete = truncationsAndWarnings.length === 0;
  const completenessBadge = isComplete
    ? "上下文核查正常"
    : "上下文不完整（存在截断、读取异常或跨项目拦截）";

  return {
    recipientLabel: input.recipientLabel,
    isComplete,
    completenessBadge,
    attachedItems,
    readableScopeItems,
    truncationsAndWarnings,
    excludedItems,
  };
}
