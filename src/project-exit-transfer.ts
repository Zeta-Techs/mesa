/**
 * R09（V09A / V09B）：项目归档、退出分层管理、受控复制、跨盘搬迁与跨机移交试读纯逻辑及 DTO。
 * 与 Rust `src-tauri/src/projects/exit_transfer.rs` 及 `transfer_bundle.rs` 契约对齐。
 */

import type { ProjectDto } from "./types";

export type ProjectCopyScope = "settings_only" | "template_and_rules" | "with_materials";

export type ProjectExitModalMode =
  | "archive"
  | "copy"
  | "move"
  | "export"
  | "import"
  | "trash";

export interface ProjectExitInspectionDto {
  canonicalPath: string;
  projectId: string;
  isArchived: boolean;
  archivedAt: string | null;
  activeRuns: string[];
  enabledSchedules: string[];
  pausedSchedules: string[];
  nestedProjects: string[];
  syncFolderKind: string | null;
  externalLinks: string[];
  undeliveredWorkspaces: string[];
  estimatedFileCount: number;
  estimatedBytes: number;
  toolDependencies: string[];
}

export interface ProjectArchiveReceiptDto {
  project: ProjectDto;
  activeRunsKept: string[];
  pausedScheduleNames: string[];
  keptPausedScheduleNames: string[];
  scheduleResumeNote: string | null;
}

export interface ProjectCopyReceiptDto {
  project: ProjectDto;
  copiedFiles: number;
  copiedBytes: number;
  excludedItems: string[];
}

export interface ProjectMoveReceiptDto {
  project: ProjectDto;
  verifiedFiles: number;
  verifiedBytes: number;
  usedCopyVerify: boolean;
  relocatedSchedules: number;
  sourceCleanupWarning: string | null;
  scheduleMigrationError?: string | null;
}

export interface ProjectTransferExportOptionsDto {
  includeDeliverables: boolean;
  includeRawMaterials: boolean;
  includeResearchMemory: boolean;
  includeChatExcerpts: boolean;
  selectedFiles: string[];
}

export interface TransferManifestFileDto {
  relPath: string;
  category: string;
  sizeBytes: number;
  sha256: string;
}

export interface TransferExternalRefDto {
  path: string;
  title: string;
  sourceKind: string;
  portableNote: string;
}

export interface TransferNonPortableItemDto {
  kind: string;
  label: string;
  agent: string | null;
  resumable: boolean;
  reason: string;
}

export interface ProjectTransferExportPreviewDto {
  planDigest: string;
  projectName: string;
  workMode: string;
  totalFiles: number;
  totalBytes: number;
  includedFiles: TransferManifestFileDto[];
  externalReferences: TransferExternalRefDto[];
  excludedObjects: string[];
  toolDependencies: string[];
  nonPortableItems: TransferNonPortableItemDto[];
  pausedScheduleNames: string[];
}

export interface ProjectTransferExportReceiptDto {
  zipPath: string;
  exportedFiles: number;
  exportedBytes: number;
  externalReferenceCount: number;
}

export interface TransferExternalRefCheckDto {
  path: string;
  title: string;
  sourceKind: string;
  existsOnHost: boolean;
  note: string;
}

export interface ProjectTransferImportPreviewDto {
  bundleDigest: string;
  sourceProjectName: string;
  workMode: string;
  exportedAt: string;
  appVersion: string;
  totalFiles: number;
  totalBytes: number;
  integrityOk: boolean;
  canImport: boolean;
  checksumMismatches: string[];
  externalReferences: TransferExternalRefCheckDto[];
  missingExternalCount: number;
  excludedObjects: string[];
  toolDependencies: string[];
  nonResumableSessions: TransferNonPortableItemDto[];
  pausedScheduleNames: string[];
  missingCredentials: string[];
  safetyNote: string;
}

export interface ProjectTransferImportReceiptDto {
  project: ProjectDto;
  restoredFiles: number;
  restoredExternalSources: number;
  nonResumableCount: number;
  pausedSchedulesImported: string[];
  missingCredentials: string[];
}

export const PROJECT_COPY_SCOPES: readonly {
  id: ProjectCopyScope;
  title: string;
  description: string;
}[] = [
  {
    id: "settings_only",
    title: "仅复用项目设置",
    description: "只复制基础模式与配置框架，不带研究步骤、资料文件与外部引用",
  },
  {
    id: "template_and_rules",
    title: "复用模板与已批准规则",
    description: "复制流程步骤、任务书模板、已确认项目规则与研究记忆（排除本地资料）",
  },
  {
    id: "with_materials",
    title: "包含选定本地资料",
    description: "一并复制项目目录下的稿件、笔记、脚本与本地资料，生成全新项目身份",
  },
];

export const DEFAULT_PROJECT_COPY_EXCLUSIONS: readonly string[] = [
  "历史 CLI 对话与项目助手历史问答",
  "运行中任务、独立工作树分支与 .git 历史",
  "旧临时授权与 .ccode/local 私密本机缓存",
  "已启用定时计划（副本默认不启用任何自动计费计划）",
];

export const DEFAULT_TRANSFER_EXPORT_OPTIONS: ProjectTransferExportOptionsDto = {
  includeDeliverables: true,
  includeRawMaterials: false,
  includeResearchMemory: false,
  includeChatExcerpts: false,
  selectedFiles: [],
};

/** 与 Rust `exit_transfer::detect_sync_folder_kind` 镜像同口径识别云同步目录。 */
export function detectSyncFolderKind(path: string): string | null {
  const lower = path.toLowerCase();
  const rules: readonly [string, string][] = [
    ["onedrive", "OneDrive 同步目录"],
    ["icloud", "iCloud 云盘目录"],
    ["mobile documents", "iCloud 云盘目录"],
    ["dropbox", "Dropbox 同步目录"],
    ["nutstore", "坚果云同步目录"],
    ["坚果云", "坚果云同步目录"],
    ["google drive", "Google Drive 同步目录"],
    ["googledrive", "Google Drive 同步目录"],
  ];
  for (const [needle, label] of rules) {
    if (lower.includes(needle) || path.includes(needle)) {
      return label;
    }
  }
  return null;
}

export function isProjectArchived(project: { archivedAt?: string | null } | null | undefined): boolean {
  return Boolean(project?.archivedAt && project.archivedAt.trim().length > 0);
}

export function splitArchivedProjects<T extends { archivedAt?: string | null }>(
  items: readonly T[],
): { active: T[]; archived: T[] } {
  const active: T[] = [];
  const archived: T[] = [];
  for (const item of items) {
    if (isProjectArchived(item)) archived.push(item);
    else active.push(item);
  }
  return { active, archived };
}

export function canExecuteProjectMove(inspection: ProjectExitInspectionDto | null): {
  allowed: boolean;
  blockerReason: string | null;
} {
  if (!inspection) return { allowed: false, blockerReason: "正在预检项目状态…" };
  if (inspection.activeRuns.length > 0) {
    return {
      allowed: false,
      blockerReason: `存在正在运行的写入任务（${inspection.activeRuns.join("；")}），请先停止或待其完成后再移动，或改用「重新定位」`,
    };
  }
  if (inspection.nestedProjects.length > 0) {
    return {
      allowed: false,
      blockerReason: `目录内包含嵌套子项目（${inspection.nestedProjects.join("、")}），无法直接整体搬迁，请先分开子项目或使用「重新定位」`,
    };
  }
  return { allowed: true, blockerReason: null };
}

export function canExecuteProjectTrash(inspection: ProjectExitInspectionDto | null): {
  allowed: boolean;
  blockerReason: string | null;
} {
  if (!inspection) return { allowed: false, blockerReason: "正在预检项目目录范围…" };
  if (inspection.activeRuns.length > 0) {
    return {
      allowed: false,
      blockerReason: `该项目仍有活动任务在运行（${inspection.activeRuns.join("；")}），请先停止活动任务后再移入回收站`,
    };
  }
  if (inspection.nestedProjects.length > 0) {
    return {
      allowed: false,
      blockerReason: `目录内包含嵌套子项目（${inspection.nestedProjects.join("、")}），为防误删子项目源文件已拦截`,
    };
  }
  return { allowed: true, blockerReason: null };
}

export function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
