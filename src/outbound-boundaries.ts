import { appendOpinionToMainComposerDraft, type ComposerDraft, type StorageLike } from "./composer-drafts.ts";
import { formatGuestCommentForAi, type GuestCommentDto } from "./guest-share.ts";

export type OutboundBoundaryKind =
  | "offline_delivery"
  | "guest_readonly_review"
  | "personal_mobile"
  | "diagnostic_feedback";

export interface OutboundBoundarySpec {
  kind: OutboundBoundaryKind;
  label: string;
  deliveryForm: string;
  recipientCapabilities: string;
  authorControls: string;
  defaultIncludesResearchContent: boolean;
}

export const OUTBOUND_BOUNDARIES: readonly OutboundBoundarySpec[] = [
  {
    kind: "offline_delivery",
    label: "离线交付包",
    deliveryForm: "复现包 zip / 研究过程报告 HTML / 离线说明",
    recipientCapabilities: "无需安装 Mesa 离线阅读获准原件、核对 SHA-256 与回溯证据",
    authorControls: "导出前预览五档清单；已发出的本地副本不能远程收回",
    defaultIncludesResearchContent: true,
  },
  {
    kind: "guest_readonly_review",
    label: "导师与同门只读评阅",
    deliveryForm: "限时只读链接（默认固定版本，支持单选可分享文本）",
    recipientCapabilities: "仅查看获准文本，按开关提交带版本标记的待处理批注",
    authorControls: "先看真实出站预览、设有效期、随时撤销、批注逐条确认仅带回草稿",
    defaultIncludesResearchContent: true,
  },
  {
    kind: "personal_mobile",
    label: "个人手机工作台",
    deliveryForm: "配对设备加密回环/隧道（仅作者本人）",
    recipientCapabilities: "查看本人项目进展、答复允许的轻操作与单次请求接续",
    authorControls: "跨端同一 operationId 对账，桌面专属高危写回/审批绝不下放",
    defaultIncludesResearchContent: true,
  },
  {
    kind: "diagnostic_feedback",
    label: "向维护方诊断反馈",
    deliveryForm: "本机可读的精简诊断预览与可选导出包",
    recipientCapabilities: "仅收到作者明确勾选并点击发送的非私密运行环境摘要",
    authorControls: "可按段剔除字段、保存本地或取消（取消零外发；默认不含日志与研究内容）",
    defaultIncludesResearchContent: false,
  },
];

export interface CompactDiagnosticsSectionDto {
  id: string;
  label: string;
  included: boolean;
  previewJson: string;
}

export interface CompactDiagnosticsPreviewDto {
  mode: string;
  generatedAt: string;
  includesRawLogs: boolean;
  includesResearchContent: boolean;
  sections: CompactDiagnosticsSectionDto[];
  combinedJson: string;
}

const SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/g;

const HOST_PATH_RE =
  /(?:[A-Za-z]:[\\/][^\s"'`，。；）)\]}]+|\\\\[A-Za-z0-9_.-]+\\[^\s"'`，。；）)\]}]+|\/(?:Users|home|private\/var)\/[^\s"'`，。；）)\]}]+|~[\\/][^\s"'`，。；）)\]}]+)/g;

/** 前端同口径精简诊断清洗：抹除私密标题/项目名、本机绝对路径与常见/已知密钥。 */
export function scrubCompactDiagnosticText(
  raw: string,
  privateTitles: readonly string[] = [],
  knownSecrets: readonly string[] = [],
): string {
  let out = raw.replace(SECRET_TOKEN_RE, "[REDACTED]");
  for (const sec of [...knownSecrets].filter((s) => s.trim().length >= 6).sort((a, b) => b.length - a.length)) {
    out = out.split(sec).join("[REDACTED]");
  }
  for (const title of [...privateTitles].map((t) => t.trim()).filter((t) => t.length >= 2).sort((a, b) => b.length - a.length)) {
    out = out.split(title).join("[已隐去私密标题]");
  }
  out = out.replace(HOST_PATH_RE, "[已隐去本机路径]");
  return out;
}

export interface CancelOutboundReceipt {
  cancelled: true;
  networkRequests: 0;
  externalLaunches: 0;
  filesSent: 0;
}

/** 取消诊断预览或关闭反馈窗口时严禁产生任何外发请求、邮件唤起或后台上传（V37B）。 */
export function cancelOutboundFeedback(): CancelOutboundReceipt {
  return {
    cancelled: true,
    networkRequests: 0,
    externalLaunches: 0,
    filesSent: 0,
  };
}

/**
 * 作者确认勾选的导师/同门批注后，仅将所选批注追加进主对话输入草稿（V37A）：
 * - 未勾选批注绝不带入；
 * - 固定 `autoSend = false`、`toolsTriggered = 0`（外来批注文本绝不能直接触发工具或自动发送）。
 */
export function bringSelectedGuestCommentsToDraft(
  input: {
    projectName: string;
    projectRoot: string;
    draftKey: string;
    allComments: readonly GuestCommentDto[];
    selectedCommentIds: readonly string[];
  },
  storage?: StorageLike | null,
): {
  draft: ComposerDraft | null;
  includedIds: string[];
  excludedIds: string[];
  autoSend: false;
  toolsTriggered: 0;
} {
  const selectedSet = new Set(input.selectedCommentIds);
  const chosen = input.allComments.filter((c) => selectedSet.has(c.id));
  const excludedIds = input.allComments.filter((c) => !selectedSet.has(c.id)).map((c) => c.id);
  if (chosen.length === 0) {
    return {
      draft: null,
      includedIds: [],
      excludedIds,
      autoSend: false,
      toolsTriggered: 0,
    };
  }
  const combinedText = chosen
    .map((c) => {
      const ver = c.sourceVersion ? `（基于版本 ${c.sourceVersion}）` : "";
      return formatGuestCommentForAi(`${input.projectName}${ver}`, c);
    })
    .join("\n\n");
  const res = appendOpinionToMainComposerDraft(
    {
      draftKey: input.draftKey,
      projectRoot: input.projectRoot,
      sourceLabel: `导师/同门批注 ${chosen.length} 条`,
      opinionText: combinedText,
    },
    storage,
  );
  return {
    draft: res.draft,
    includedIds: chosen.map((c) => c.id),
    excludedIds,
    autoSend: false,
    toolsTriggered: 0,
  };
}
