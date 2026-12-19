export interface GuestCommentDto {
  id: string;
  author: string;
  refTitle?: string;
  body: string;
  createdAt: string;
  status: "pending" | "applied" | "replied" | "deferred" | "dismissed" | string;
  sourceVersion?: string | null;
}

export interface GuestShareDto {
  id: string;
  label: string;
  projectPath: string;
  projectName: string;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
  allowComments: boolean;
  scopedFiles?: string[];
  updateMode?: "pinned" | "live" | string;
  versionTag?: string | null;
  includeRecentQa?: boolean;
  fixedSnapshotMissing?: boolean;
  pendingComments: number;
  comments: GuestCommentDto[];
}

export interface GuestOutboundFilePreviewDto {
  path: string;
  text: string;
  truncated: boolean;
}

export interface GuestOutboundPreviewDto {
  availableFiles: string[];
  scopeMode: "scoped" | "project" | string;
  updateMode: "pinned" | "live" | string;
  versionTag: string | null;
  approvalDigest: string | null;
  recentQa: { at: string; question: string; answer: string }[];
  filePreviews: GuestOutboundFilePreviewDto[];
}

export interface GuestShareCreatedDto {
  share: GuestShareDto;
  shareUrl: string;
  isPublicUrl: boolean;
  qrSvg: string | null;
}

export const GUEST_TTL_OPTIONS: readonly { hours: number; label: string }[] = [
  { hours: 24, label: "24 小时" },
  { hours: 72, label: "3 天" },
  { hours: 24 * 7, label: "7 天" },
  { hours: 24 * 30, label: "30 天" },
];

export function formatShareRemaining(expiresAt: string, nowMs = Date.now()): string {
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return "有效期未知";
  const diffMs = ts - nowMs;
  if (diffMs <= 0) return "已过期";
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours < 1) {
    const mins = Math.max(1, Math.ceil(diffMs / 60_000));
    return `剩 ${mins} 分钟`;
  }
  if (hours < 48) return `剩 ${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `剩 ${days} 天`;
}

export function formatGuestCommentStatusLabel(status: string): string {
  switch (status) {
    case "applied":
      return "已采纳";
    case "replied":
      return "已答复";
    case "deferred":
      return "暂缓";
    case "dismissed":
      return "已忽略";
    default:
      return "待处理";
  }
}

/** 把导师/同门的只读围观批注整理成发给 AI 的修改指令（需作者确认后自行发出，绝不自动执行） */
export function formatGuestCommentForAi(
  projectName: string,
  comment: Pick<GuestCommentDto, "author" | "refTitle" | "body">,
): string {
  const target = comment.refTitle ? `针对「${comment.refTitle}」` : "";
  return [
    `【来自只读围观的批注 · ${projectName}】`,
    `${comment.author || "访客"}${target}提出意见：`,
    comment.body.trim(),
    "请先评估这条意见的合理性与改动范围，给我列出修改方案后再动手。",
  ].join("\n");
}
