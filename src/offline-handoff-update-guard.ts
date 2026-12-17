import { ACP_QUEUE_STORAGE_KEY } from "./acp-queue.ts";
import { readComposerDraft, writeComposerDraft, type ComposerDraft, type StorageLike } from "./composer-drafts.ts";

export interface OfflineReadingAndDraftSnapshot {
  projectRoot: string;
  draftKey: string;
  activeFilePath: string | null;
  fileScrollTop: number;
  draft: ComposerDraft | null;
  unsavedFileEdits: Record<string, string>;
  capturedAt: number;
}

/**
 * 断网或模型不可用时冻结并保留当前本机阅读位置、未发草稿、批注与本地文件编辑（R38 / V38A）：
 * 恢复网络后原样还原项目与输入，绝不自动切换连接/模型，也不在后台自动补发付费调用。
 */
export function captureOfflineWorkspaceSnapshot(
  input: {
    projectRoot: string;
    draftKey: string;
    activeFilePath?: string | null;
    fileScrollTop?: number;
    unsavedFileEdits?: Record<string, string>;
    nowMs?: number;
  },
  storage?: StorageLike | null,
): OfflineReadingAndDraftSnapshot {
  const existing = readComposerDraft(input.draftKey, storage);
  return {
    projectRoot: input.projectRoot,
    draftKey: input.draftKey,
    activeFilePath: input.activeFilePath ?? null,
    fileScrollTop: input.fileScrollTop ?? 0,
    draft: existing ? structuredClone(existing) : null,
    unsavedFileEdits: { ...(input.unsavedFileEdits ?? {}) },
    capturedAt: input.nowMs ?? Date.now(),
  };
}

export function applyOfflineLocalEdit(
  snapshot: OfflineReadingAndDraftSnapshot,
  patch: {
    draftText?: string;
    addAnnotationNote?: string;
    editFile?: { path: string; content: string };
  },
  storage?: StorageLike | null,
): OfflineReadingAndDraftSnapshot {
  const baseDraft = snapshot.draft ?? {
    text: "",
    paths: [],
    projectRoot: snapshot.projectRoot,
    updatedAt: Date.now(),
  };
  const nextAnnotations = [...(baseDraft.annotations ?? [])];
  if (patch.addAnnotationNote?.trim()) {
    const fileLabel = snapshot.activeFilePath ?? "offline-note.md";
    nextAnnotations.push({
      id: `offline-ann-${nextAnnotations.length + 1}`,
      kind: "text",
      fileName: fileLabel.split(/[\\/]/).pop() || fileLabel,
      filePath: snapshot.activeFilePath ?? undefined,
      excerpt: patch.addAnnotationNote.trim(),
      comment: patch.addAnnotationNote.trim(),
      createdAt: Date.now(),
    });
  }
  const updatedDraft: Omit<ComposerDraft, "updatedAt"> = {
    ...baseDraft,
    text: patch.draftText !== undefined ? patch.draftText : baseDraft.text,
    annotations: nextAnnotations.length > 0 ? nextAnnotations : baseDraft.annotations,
    projectRoot: snapshot.projectRoot,
  };
  writeComposerDraft(snapshot.draftKey, updatedDraft, storage);
  const nextEdits = { ...snapshot.unsavedFileEdits };
  if (patch.editFile) {
    nextEdits[patch.editFile.path] = patch.editFile.content;
  }
  return {
    ...snapshot,
    draft: readComposerDraft(snapshot.draftKey, storage),
    unsavedFileEdits: nextEdits,
  };
}

export function restoreWorkspaceAfterReconnect(
  snapshot: OfflineReadingAndDraftSnapshot,
  storage?: StorageLike | null,
): {
  restoredProjectRoot: string;
  restoredFilePath: string | null;
  restoredScrollTop: number;
  restoredDraft: ComposerDraft | null;
  restoredUnsavedFileEdits: Record<string, string>;
  autoSwitchedModelOrAccount: false;
  autoSentPaidRequests: 0;
} {
  if (snapshot.draft) {
    const { updatedAt: _u, ...rest } = snapshot.draft;
    writeComposerDraft(snapshot.draftKey, rest, storage);
  }
  return {
    restoredProjectRoot: snapshot.projectRoot,
    restoredFilePath: snapshot.activeFilePath,
    restoredScrollTop: snapshot.fileScrollTop,
    restoredDraft: readComposerDraft(snapshot.draftKey, storage) ?? snapshot.draft,
    restoredUnsavedFileEdits: { ...snapshot.unsavedFileEdits },
    autoSwitchedModelOrAccount: false,
    autoSentPaidRequests: 0,
  };
}

/** 结合浏览器在线状态保存与恢复断网期间的本地草稿、批注和阅读位置。 */
export function runOfflineWorkspaceGuardCycle(
  input: {
    projectRoot: string;
    draftKey: string;
    activeFilePath?: string | null;
    fileScrollTop?: number;
    offlineEdit?: {
      draftText?: string;
      addAnnotationNote?: string;
      editFile?: { path: string; content: string };
    };
  },
  storage?: StorageLike | null,
) {
  let snap = captureOfflineWorkspaceSnapshot(input, storage);
  if (input.offlineEdit) {
    snap = applyOfflineLocalEdit(snap, input.offlineEdit, storage);
  }
  return restoreWorkspaceAfterReconnect(snap, storage);
}

export function countPersistedQueuedMessages(storage?: StorageLike | null): number {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = store?.getItem(ACP_QUEUE_STORAGE_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as Record<string, { items?: unknown[] }>;
    if (!parsed || typeof parsed !== "object") return 0;
    let count = 0;
    for (const entry of Object.values(parsed)) {
      if (Array.isArray(entry?.items)) count += entry.items.length;
    }
    return count;
  } catch {
    return 0;
  }
}

// ===== 安装前二次重检与稍后提醒（R38 / V38A） =====

export interface PreInstallRecheckInput {
  hostJobBlockReason: string | null;
  activeBackgroundRuns: readonly { agent: string; taskRef: string | null }[];
  queuedMessageCount: number;
  unsavedFileCount: number;
}

export interface PreInstallRecheckDecision {
  canInstallImmediately: boolean;
  hardPostponedByHostJob: boolean;
  needsUserConfirmOrPostpone: boolean;
  reasons: string[];
  summary: string;
}

/**
 * 在 `update.download` 完成后、`prepare_app_exit / update.install` 之前第二次核对现场：
 * - 若下载期间新启动了托管长作业，硬性延后安装（不中断长作业）；
 * - 若存在活动后台运行、待发消息队列或未保存文件，提示用户确认或点「稍后提醒」。
 */
export function evaluatePreInstallRecheck(input: PreInstallRecheckInput): PreInstallRecheckDecision {
  const reasons: string[] = [];
  if (input.hostJobBlockReason?.trim()) {
    reasons.push(input.hostJobBlockReason.trim());
    return {
      canInstallImmediately: false,
      hardPostponedByHostJob: true,
      needsUserConfirmOrPostpone: false,
      reasons,
      summary: `下载完成，但检测到正在运行的托管长作业（${input.hostJobBlockReason.trim()}），已自动延后安装`,
    };
  }
  if (input.activeBackgroundRuns.length > 0) {
    const first = input.activeBackgroundRuns[0];
    const label = first.taskRef || first.agent || "后台任务";
    reasons.push(`有 ${input.activeBackgroundRuns.length} 个后台任务正在运行（如「${label}」）`);
  }
  if (input.queuedMessageCount > 0) {
    reasons.push(`有 ${input.queuedMessageCount} 条待发队列消息尚未送出`);
  }
  if (input.unsavedFileCount > 0) {
    reasons.push(`有 ${input.unsavedFileCount} 份已编辑文件尚未保存落盘`);
  }
  if (reasons.length === 0) {
    return {
      canInstallImmediately: true,
      hardPostponedByHostJob: false,
      needsUserConfirmOrPostpone: false,
      reasons: [],
      summary: "下载完成，当前无长作业、排队消息或未保存文件，可安全安装",
    };
  }
  return {
    canInstallImmediately: false,
    hardPostponedByHostJob: false,
    needsUserConfirmOrPostpone: true,
    reasons,
    summary: `更新包已就绪，但安装前检测到：${reasons.join("；")}`,
  };
}

export const UPDATE_REMIND_LATER_DEFAULT_MS = 30 * 60 * 1000;

export interface PostponedUpdateState {
  postponed: boolean;
  reason: string | null;
  remindAtMs: number | null;
}

export function buildPostponedUpdateState(
  reason: string,
  nowMs = Date.now(),
  delayMs = UPDATE_REMIND_LATER_DEFAULT_MS,
): PostponedUpdateState {
  return {
    postponed: true,
    reason,
    remindAtMs: nowMs + Math.max(60_000, delayMs),
  };
}

// ===== 外部客户端接力两阶段结案（requested_open -> confirmed_taken_over / stay_in_mesa） =====

export type ExternalHandoffStage =
  | "requested_open"
  | "confirmed_taken_over"
  | "stay_in_mesa"
  | "external_failed_returned";

export interface ExternalHandoffRecord {
  handoffId: string;
  clientId: string;
  clientDisplay: string;
  targetKey: string;
  profileId: string | null;
  stage: ExternalHandoffStage;
  originalTodoClosed: boolean;
  canReturnToOriginalTask: boolean;
  requestedAt: number;
  resolvedAt: number | null;
  resolutionNote: string;
}

/** 深链发出瞬间只记为 `requested_open`（已请求系统打开），绝不直接销掉原会话待办（V38A）。 */
export function recordExternalOpenRequested(input: {
  handoffId: string;
  clientId: string;
  clientDisplay: string;
  targetKey: string;
  profileId?: string | null;
  nowMs?: number;
}): ExternalHandoffRecord {
  return {
    handoffId: input.handoffId,
    clientId: input.clientId,
    clientDisplay: input.clientDisplay,
    targetKey: input.targetKey,
    profileId: input.profileId ?? null,
    stage: "requested_open",
    originalTodoClosed: false,
    canReturnToOriginalTask: true,
    requestedAt: input.nowMs ?? Date.now(),
    resolvedAt: null,
    resolutionNote: `已向操作系统请求打开 ${input.clientDisplay}，尚未确认对方已完成登录并接手原对话`,
  };
}

export function resolveExternalHandoffOutcome(
  record: ExternalHandoffRecord,
  outcome: "confirmed_taken_over" | "stay_in_mesa" | "external_failed_returned",
  detail?: string,
  nowMs = Date.now(),
): ExternalHandoffRecord {
  if (outcome === "confirmed_taken_over") {
    return {
      ...record,
      stage: "confirmed_taken_over",
      originalTodoClosed: true,
      canReturnToOriginalTask: true,
      resolvedAt: nowMs,
      resolutionNote: detail?.trim() || `已确认 ${record.clientDisplay} 接手，原接力待办按真实结果结案`,
    };
  }
  return {
    ...record,
    stage: outcome,
    originalTodoClosed: false,
    canReturnToOriginalTask: true,
    resolvedAt: nowMs,
    resolutionNote:
      detail?.trim() ||
      (outcome === "external_failed_returned"
        ? `${record.clientDisplay} 未能成功接手，已保留原任务与草稿继续在 Mesa 处理`
        : "已选择留在 Mesa 原任务继续，不重复启动执行"),
  };
}

// ===== 五类异常留在原任务、零换号、零重复执行守卫（V38B） =====

export type DegradationFaultKind =
  | "auth_failed"
  | "slow_disk"
  | "permission_denied"
  | "quota_exhausted"
  | "client_unobservable";

export interface DegradationGuardOutcome {
  fault: DegradationFaultKind;
  stayOnOriginalTask: true;
  keptProfileId: string | null;
  autoReplacedAccount: false;
  duplicateExecutions: 0;
  preservedDraftText: string;
  userGuidance: string;
}

export function evaluateDegradationStayGuard(input: {
  fault: DegradationFaultKind;
  currentProfileId: string | null;
  draftText: string;
}): DegradationGuardOutcome {
  const guidanceMap: Record<DegradationFaultKind, string> = {
    auth_failed: "当前连接登录或凭证已失效：已保留原任务与草稿，请重新登录当前连接或由你手动重选连接，不自动替换其他账户",
    slow_disk: "磁盘读取响应较慢：已保持原任务现场与输入草稿，等待读取完成或手动取消，不重复触发执行",
    permission_denied: "目标目录或客户端配置写入权限被拒：已停在原任务并保留草稿，请检查目录权限或改用只读查看",
    quota_exhausted: "当前连接额度已用尽：已保留原目标、草稿与已完成进度，可等待额度恢复或手动授权切换连接，不自动扣费换号",
    client_unobservable: "外部客户端运行状态不可观察：原会话与待办仍保留在 Mesa，未确认接手前不销账、不重复执行",
  };
  return {
    fault: input.fault,
    stayOnOriginalTask: true,
    keptProfileId: input.currentProfileId,
    autoReplacedAccount: false,
    duplicateExecutions: 0,
    preservedDraftText: input.draftText,
    userGuidance: guidanceMap[input.fault],
  };
}
