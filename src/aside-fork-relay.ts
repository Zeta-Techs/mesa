/**
 * 侧聊来源锚点与四类转正动作、原生分叉 vs「依据交接摘要新开」规划、跨模型/跨 Agent 接力预检及单写者守卫纯逻辑
 * （R21 · V21A / V21B）。
 */
import { normSep, pathWithin, samePath, stripVerbatim } from "./path-utils.ts";
import type { StorageLike } from "./composer-drafts.ts";

export interface AsideSourceProvenance {
  kind: "pdf" | "file" | "chat" | "review-excerpt";
  /** 展示名（如 `paper.pdf`、`outline.md`、`主对话`） */
  label: string;
  /** 文件绝对路径或项目内路径（PDF / 文件来源时提供） */
  filePath?: string | null;
  /** PDF 页码（1-based，可选） */
  page?: number | null;
  /** 文本或代码起止行号（1-based，可选） */
  line?: number | null;
  endLine?: number | null;
  /** 发起侧聊时划选的原文摘录 */
  excerpt: string;
  /** 发起侧聊时的文件版本指纹（如 `size:mtimeMs`），用于检测来源过期（V21B） */
  sourceStamp?: string | null;
  /** 发起侧聊时所属的主会话信息（供「独立继续」溯源） */
  parentAgentId?: string | null;
  parentSessionId?: string | null;
}

export interface AsideAskSeedRequest {
  text: string;
  seq: number;
  /** `"seed"` 仅预填侧聊草稿不自动发送（选区「问侧聊」默认）；`"ask"` 立即提问（如 `/btw 问题`） */
  mode?: "seed" | "ask";
  source?: AsideSourceProvenance | null;
}

function clipChars(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join("")}…`;
}

/** 格式化侧聊来源位置短标签（如 `paper.pdf · 第 5 页`、`notes.md:12-20`、`主对话选段`） */
export function formatAsideSourceLabel(source: AsideSourceProvenance | null | undefined): string {
  if (!source) return "";
  const base = source.label.trim() || (source.kind === "pdf" ? "PDF 文档" : source.kind === "chat" ? "主对话选段" : "项目文件");
  if (typeof source.page === "number" && source.page > 0) {
    return `${base} · 第 ${source.page} 页`;
  }
  if (typeof source.line === "number" && source.line > 0) {
    return typeof source.endLine === "number" && source.endLine > source.line
      ? `${base}:${source.line}-${source.endLine}`
      : `${base}:${source.line}`;
  }
  return base;
}

/**
 * 判断侧聊或交接绑定的来源文件是否已过期（V21B）：
 * - 当发起时记录了非空 `sourceStamp`，而当前读取为 `null`（文件被删/移走）或版本戳不一致时判定为过期；
 * - 未绑定文件版本戳（如纯对话消息选段或 `currentStamp === undefined` 尚未完成探测）返回 `false`。
 */
export function isAsideSourceStale(
  source: Pick<AsideSourceProvenance, "filePath" | "sourceStamp"> | null | undefined,
  currentStamp: string | null | undefined,
): boolean {
  const recorded = source?.sourceStamp?.trim();
  if (!recorded || !source?.filePath?.trim()) return false;
  if (currentStamp === undefined) return false;
  return currentStamp === null || currentStamp.trim() !== recorded;
}

/** 将带来源的选段包装为侧聊输入框预填草稿（本次选区优先，不自动发送） */
export function formatSelectionForAsideWithSource(
  excerpt: string,
  source?: AsideSourceProvenance | null,
): string {
  const clipped = clipChars(excerpt || source?.excerpt || "", 1500);
  if (!clipped) return "";
  const quoted = clipped
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
  const loc = formatAsideSourceLabel(source);
  const head = loc ? `关于《${loc}》里的这段内容：` : "关于主对话里的这段内容：";
  const request = source?.kind === "review-excerpt"
    ? "请给这段稿件只读反馈。检查论断、适用条件与证据缺口，保留作者原意，指出需要人工复核的位置。\n\n"
    : "";
  return `${head}\n${quoted}\n\n${request}`;
}

/**
 * 「带回草稿」纯合并函数：将侧聊结论追加到现有主输入框草稿之后，绝不覆盖原草稿，绝不自动发送（V21A / V21B）。
 */
export function mergeAsideIntoMainDraft(
  existingMainDraft: string,
  asideSnippet: string,
): { nextDraft: string; autoSend: false; preservedExisting: boolean } {
  const snippet = asideSnippet.trim();
  const base = existingMainDraft;
  if (!snippet) {
    return { nextDraft: base, autoSend: false, preservedExisting: base.length > 0 };
  }
  if (!base.trim()) {
    return { nextDraft: snippet, autoSend: false, preservedExisting: false };
  }
  return {
    nextDraft: `${base.replace(/\s+$/, "")}\n\n${snippet}`,
    autoSend: false,
    preservedExisting: true,
  };
}

/** 从侧聊线程与答复构造「加入批注」所需的结构化字段（保留文件、PDF 页码与原选段摘录） */
export function buildAsideAnnotationPayload(input: {
  threadTitle: string;
  source?: AsideSourceProvenance | null;
  question: string;
  answer: string;
}): {
  fileName: string;
  filePath?: string;
  page?: number;
  line?: number;
  endLine?: number;
  excerpt: string;
  comment: string;
} {
  const src = input.source;
  const fileName = src?.label?.trim() || "侧边讨论";
  const excerpt = clipChars(src?.excerpt?.trim() || input.question, 600);
  const comment = clipChars(
    `[侧聊结论 · ${input.threadTitle.trim() || "侧边提问"}] ${input.answer.trim()}`,
    1200,
  );
  return {
    fileName,
    ...(src?.filePath ? { filePath: src.filePath } : {}),
    ...(typeof src?.page === "number" && src.page > 0 ? { page: src.page } : {}),
    ...(typeof src?.line === "number" && src.line > 0 ? { line: src.line } : {}),
    ...(typeof src?.endLine === "number" && src.endLine > 0 ? { endLine: src.endLine } : {}),
    excerpt,
    comment,
  };
}

/** 从侧聊线程构造「提议记忆」所需的后端 `project_memory_propose` 参数（仅建待确认候选，不直接写入正式记忆） */
export function buildAsideMemoryProposalInput(input: {
  projectPath: string;
  threadId: string;
  threadTitle: string;
  source?: AsideSourceProvenance | null;
  question: string;
  answer: string;
}): {
  path: string;
  text: string;
  goalName: string;
  scope: "project";
  sourceLabel: string;
  sourceVersion: string | null;
} {
  const loc = formatAsideSourceLabel(input.source);
  const sourceLabel = loc ? `侧聊 · ${loc}` : `侧聊 · ${input.threadTitle.trim() || input.threadId}`;
  return {
    path: input.projectPath,
    text: clipChars(input.answer, 1200),
    goalName: clipChars(input.threadTitle.trim() || input.question, 80),
    scope: "project",
    sourceLabel,
    sourceVersion: input.source?.sourceStamp?.trim() || null,
  };
}

const ASIDE_PROMOTIONS_STORAGE_KEY = "ccode.asidePromotions.v1";
const MAX_PROMOTION_RECORDS = 60;

export interface AsidePromotionRecord {
  promotionId: string;
  newTabId: string;
  originThreadId: string;
  originTitle: string;
  parentAgentId: string | null;
  parentSessionId: string | null;
  source: AsideSourceProvenance | null;
  promotedProfileId: string | null;
  promotedModel: string | null;
  createdAt: string;
}

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/** 登记「独立继续」生成的正式会话身份与原侧聊/PDF 来源之间的双向可回溯记录（V21A） */
export function recordAsidePromotion(
  record: AsidePromotionRecord,
  storage?: StorageLike | null,
): AsidePromotionRecord {
  const store = resolveStorage(storage);
  if (!store) return record;
  try {
    const raw = store.getItem(ASIDE_PROMOTIONS_STORAGE_KEY);
    const prev = raw ? (JSON.parse(raw) as unknown) : [];
    const list = Array.isArray(prev)
      ? prev.filter(
          (r): r is AsidePromotionRecord =>
            Boolean(r && typeof r === "object" && typeof (r as AsidePromotionRecord).promotionId === "string"),
        )
      : [];
    const filtered = list.filter((r) => r.newTabId !== record.newTabId && r.promotionId !== record.promotionId);
    filtered.push(record);
    const trimmed = filtered.length > MAX_PROMOTION_RECORDS ? filtered.slice(-MAX_PROMOTION_RECORDS) : filtered;
    store.setItem(ASIDE_PROMOTIONS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    /* localStorage 不可写时仅保留内存与起手溯源抬头 */
  }
  return record;
}

/** 按新会话标签 ID 或溯源编号反查「独立继续」的原侧聊线程、原主会话与 PDF 页码（V21A） */
export function findAsidePromotionOrigin(
  query: { newTabId?: string | null; promotionId?: string | null },
  storage?: StorageLike | null,
): AsidePromotionRecord | null {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(ASIDE_PROMOTIONS_STORAGE_KEY);
    if (!raw) return null;
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const rec = list[i] as AsidePromotionRecord | undefined;
      if (!rec || typeof rec !== "object") continue;
      if (query.promotionId && rec.promotionId === query.promotionId) return rec;
      if (query.newTabId && rec.newTabId === query.newTabId) return rec;
    }
    return null;
  } catch {
    return null;
  }
}

export interface ActiveDirectorySessionInfo {
  id: string;
  cwd: string | null | undefined;
  running: boolean;
  shell?: boolean;
  readonly?: boolean;
  permission?: "discuss" | "write_tree" | null;
  permissionMode?: string | null;
  title?: string | null;
}

/**
 * 同目录单写者并发守卫（V21B：不让两位写者同时开工）：
 * 检查目标目录（含同一路径或父子包含路径）是否已有另一段正在运行且非只读的写者会话。
 */
export function checkSingleWriterGuard(input: {
  targetCwd: string | null | undefined;
  sessions: readonly ActiveDirectorySessionInfo[];
  excludeTabId?: string | null;
  isWindows?: boolean;
}): {
  blocked: boolean;
  conflictingIds: string[];
  conflictingTitles: string[];
  reason: string | null;
} {
  const cwd = input.targetCwd?.trim() ?? "";
  if (!cwd) {
    return { blocked: false, conflictingIds: [], conflictingTitles: [], reason: null };
  }
  const win = Boolean(input.isWindows);
  const conflictingIds: string[] = [];
  const conflictingTitles: string[] = [];
  for (const s of input.sessions) {
    if (!s.running || s.shell) continue;
    if (input.excludeTabId && s.id === input.excludeTabId) continue;
    const isReadOnly = Boolean(s.readonly || s.permission === "discuss");
    if (isReadOnly) continue;
    const scwd = s.cwd?.trim() ?? "";
    if (!scwd) continue;
    if (samePath(scwd, cwd, win) || pathWithin(scwd, cwd, win) || pathWithin(cwd, scwd, win)) {
      conflictingIds.push(s.id);
      conflictingTitles.push(s.title?.trim() || s.id);
    }
  }
  if (conflictingIds.length === 0) {
    return { blocked: false, conflictingIds: [], conflictingTitles: [], reason: null };
  }
  const who = conflictingTitles.slice(0, 2).join("、");
  return {
    blocked: true,
    conflictingIds,
    conflictingTitles,
    reason: `当前目录已有可写会话（${who}）正在执行，不能让两位写者同时在同一目录开工；请先等待或停止原写入，或以只读讨论方式准备草稿。`,
  };
}

export type NormalizedPermissionTier = "discuss" | "ask" | "auto" | "full";

export function normalizePermissionTier(input: {
  readonly?: boolean;
  permission?: "discuss" | "write_tree" | null;
  permissionMode?: string | null;
}): NormalizedPermissionTier {
  if (input.readonly || input.permission === "discuss") return "discuss";
  if (input.permissionMode === "full") return "full";
  if (input.permissionMode === "auto") return "auto";
  return "ask";
}

const PERMISSION_TIER_LABELS: Record<NormalizedPermissionTier, string> = {
  discuss: "只读讨论（不改文件）",
  ask: "可写 · 每次询问确认",
  auto: "可写 · 自动批准常规编辑",
  full: "完全访问（免确认）",
};

/** 对比原会话与接手方权限档位：只要不一致就返回明确的中文提示（V21B） */
export function describePermissionTransition(
  fromTier: NormalizedPermissionTier,
  toTier: NormalizedPermissionTier,
): string | null {
  if (fromTier === toTier) return null;
  return `接手方权限变化：原会话为「${PERMISSION_TIER_LABELS[fromTier]}」，新会话将以「${PERMISSION_TIER_LABELS[toTier]}」运行。`;
}

export interface HandoffBriefManifest {
  excerpts: string[];
  files: string[];
  decisions: string[];
}

/** 从 `build_handoff_brief` 生成的摘要文本中提取携带的摘录、关联文件与已定决定，供「依据交接摘要新开」预检展示 */
export function extractHandoffBriefManifest(summaryText: string): HandoffBriefManifest {
  const files = new Set<string>();
  const decisions: string[] = [];
  const excerpts: string[] = [];
  const lines = (summaryText ?? "").split(/\r?\n/);
  const pathRe = /(?:^|[\s`"'（(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8})(?:$|[\s`"'）),.;:，。；：])/g;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let m: RegExpExecArray | null;
    pathRe.lastIndex = 0;
    while ((m = pathRe.exec(line)) !== null) {
      if (m[1]) files.add(m[1]);
    }
    if (/^(?:[-*]\s*)?(?:决定|结论|已确认|采用|约定)[:：]/.test(line)) {
      decisions.push(clipChars(line.replace(/^[-*]\s*/, ""), 120));
    } else if (line.startsWith(">") || (/^[-*]\s+/.test(line) && excerpts.length < 4)) {
      excerpts.push(clipChars(line.replace(/^(?:>|[-*])\s*/, ""), 140));
    }
  }
  if (excerpts.length === 0 && summaryText.trim()) {
    excerpts.push(clipChars(summaryText.replace(/\s+/g, " "), 160));
  }
  return {
    excerpts: excerpts.slice(0, 4),
    files: Array.from(files).slice(0, 8),
    decisions: decisions.slice(0, 4),
  };
}

export interface ForkExecutionPlan {
  mode: "native_fork" | "handoff_summary";
  modeBadge: "原生分叉" | "依据交接摘要新开";
  autoStart: boolean;
  autoSend: false;
  rewindsFiles: false;
  targetPermission: NormalizedPermissionTier;
  requiresPreflightConfirm: boolean;
  warnings: string[];
}

/**
 * 规划「从这里分叉 / 分叉成新对话」执行方式（design-mesa-next.md §07 + V21B）：
 * - 原生整段支持且无并发写者时采用 `native_fork`（`原生分叉`）；
 * - 历史中途分叉（`untilText`）或目标 CLI/通道不支持原生分叉时，明确标记 `handoff_summary`（`依据交接摘要新开`），
 *   绝不伪装成原生分叉、绝不自动发送（`autoStart: false`）、绝不回退工作区文件；
 * - 若来源已过期、权限档位变化或同目录已有活动写者，全部列入 `warnings` 并要求先提示确认，同时阻止双写者并发开工。
 */
export function planForkExecution(input: {
  agentId: string;
  agentLabel: string;
  untilText?: string | null;
  targetNativeFork?: boolean;
  /** 原生模式下能不能经协议分叉 */
  targetChannelFork?: boolean;
  forkWillRunNative?: boolean;
  cwd: string;
  sourcePermission: NormalizedPermissionTier;
  sourceStale?: boolean;
  activeSessions: readonly ActiveDirectorySessionInfo[];
  excludeTabId?: string | null;
  isWindows?: boolean;
}): ForkExecutionPlan {
  const nativeSupported =
    input.untilText == null &&
    Boolean(input.forkWillRunNative ? input.targetChannelFork : input.targetNativeFork);
  const mode: ForkExecutionPlan["mode"] = nativeSupported ? "native_fork" : "handoff_summary";
  const modeBadge: ForkExecutionPlan["modeBadge"] =
    mode === "native_fork" ? "原生分叉" : "依据交接摘要新开";

  const writerGuard = checkSingleWriterGuard({
    targetCwd: input.cwd,
    sessions: input.activeSessions,
    excludeTabId: input.excludeTabId,
    isWindows: input.isWindows,
  });

  const targetPermission: NormalizedPermissionTier =
    mode === "handoff_summary" || writerGuard.blocked ? "discuss" : input.sourcePermission;

  const warnings: string[] = [];
  if (mode === "handoff_summary") {
    if (input.untilText != null) {
      warnings.push(
        `从历史中途节点另聊不使用 CLI 整段分叉，将「依据交接摘要新开」对话（保留原会话、不会回退工作区文件）。`,
      );
    } else {
      warnings.push(
        `${input.agentLabel} 当前通道不支持原生会话分叉，将「依据交接摘要新开」对话（不会回退工作区文件）。`,
      );
    }
  }
  if (input.sourceStale) {
    warnings.push("原对话关联的文件或会话记录在此节点后已有更新（来源过期），继续前请核对摘要与磁盘现况。");
  }
  const permDiff = describePermissionTransition(input.sourcePermission, targetPermission);
  if (permDiff) {
    warnings.push(permDiff);
  }
  if (writerGuard.blocked && writerGuard.reason) {
    warnings.push(writerGuard.reason);
  }

  const autoStart = mode === "native_fork" && !writerGuard.blocked && !input.sourceStale;
  return {
    mode,
    modeBadge,
    autoStart,
    autoSend: false,
    rewindsFiles: false,
    targetPermission,
    requiresPreflightConfirm: warnings.length > 0,
    warnings,
  };
}

/** 构造「依据交接摘要新开」填入新会话输入框的草稿正文（明确标识、列出携带内容、不自动发送） */
export function formatHandoffSummaryForkDraft(input: {
  briefRelPath: string;
  sourceTitle?: string | null;
  manifest: HandoffBriefManifest;
}): string {
  const titlePart = input.sourceTitle?.trim() ? `（源自「${input.sourceTitle.trim()}」）` : "";
  const lines: string[] = [
    `〔依据交接摘要新开〕${titlePart}（不会回退工作区文件）`,
    `- 交接简报：\`${input.briefRelPath}\``,
  ];
  if (input.manifest.files.length > 0) {
    lines.push(`- 携带关联文件：${input.manifest.files.join("、")}`);
  }
  if (input.manifest.decisions.length > 0) {
    lines.push(`- 已确认决定：${input.manifest.decisions.join("；")}`);
  }
  if (input.manifest.excerpts.length > 0) {
    lines.push(`- 关键摘录：${input.manifest.excerpts[0]}`);
  }
  lines.push("", `请先阅读 \`${input.briefRelPath}\` 交接摘要，在此基础上继续讨论：`);
  return lines.join("\n");
}

/** 将简报路径按平台方言换算为相对项目根的 `/` 分隔路径（超出项目根则保留原路径） */
export function toRelativeBriefPath(filePath: string, cwd: string, isWindows = false): string {
  const normalize = (value: string) => normSep(stripVerbatim(value)).replace(/\/+$/, "");
  const root = normalize(cwd);
  const target = normalize(filePath);
  return target !== root && pathWithin(target, root, isWindows)
    ? target.slice(root.length + 1)
    : target;
}

/** 构造「依据交接摘要新开」预检确认弹窗文案（列出原因、权限变化、携带内容且声明不自动发送与不回退文件） */
export function buildHandoffForkConfirmPrompt(
  plan: ForkExecutionPlan,
  manifest: HandoffBriefManifest,
): string {
  const carriedLines = [
    manifest.files.length > 0 ? `携带文件：${manifest.files.join("、")}` : "",
    manifest.decisions.length > 0 ? `已确认决定：${manifest.decisions.join("；")}` : "",
    manifest.excerpts.length > 0 ? `关键摘录：${manifest.excerpts[0]}` : "",
  ].filter(Boolean);
  return `依据交接摘要新开\n\n${[
    ...plan.warnings,
    ...carriedLines,
    "新会话将预填交接草稿，不会自动发送，也不会回退任何工作区文件。",
  ].join("\n")}`;
}

export interface RelayPreflightSummary {
  canProceedNow: boolean;
  autoSend: false;
  originalReadable: true;
  permissionWarning: string | null;
  staleWarning: string | null;
  writerWarning: string | null;
  remainingGoal: string;
  confirmedInputs: string[];
  openQuestions: string[];
  fileScope: string[];
  noticeDetail: string;
}

/**
 * 换模型或换 Agent 接力预检（design-mesa-next.md §07 + V21B）：
 * - 汇总剩余目标、已确认输入、未解决问题、文件范围与权限变化；
 * - 旧执行仍在写入或同目录存在另一活动写者时硬性拦截，必须先交接/停下旧写入再启动新写者；
 * - 原会话始终保留可读。
 */
export function evaluateRelayPreflight(input: {
  sourceAgentLabel: string;
  targetAgentLabel: string;
  mode: "new" | "resume";
  cwd: string | null | undefined;
  sourceBusy?: boolean;
  sourcePermission: NormalizedPermissionTier;
  targetPermission: NormalizedPermissionTier;
  sourceStale?: boolean;
  activeSessions?: readonly ActiveDirectorySessionInfo[];
  sourceTabId?: string | null;
  remainingGoal?: string | null;
  confirmedInputs?: readonly string[];
  openQuestions?: readonly string[];
  fileScope?: readonly string[];
  isWindows?: boolean;
}): RelayPreflightSummary {
  const writerGuard =
    input.targetPermission === "discuss"
      ? { blocked: false, conflictingIds: [], conflictingTitles: [], reason: null }
      : checkSingleWriterGuard({
          targetCwd: input.cwd,
          sessions: input.activeSessions ?? [],
          excludeTabId: input.sourceTabId,
          isWindows: input.isWindows,
        });

  const busyReason = input.sourceBusy
    ? `${input.sourceAgentLabel} 仍在执行当前回合，请等本轮结束或先停止旧写入后再交接启动。`
    : null;
  const writerWarning = busyReason ?? writerGuard.reason;
  const permissionWarning = describePermissionTransition(input.sourcePermission, input.targetPermission);
  const staleWarning = input.sourceStale
    ? "交接依赖的来源材料已发生外部变更，接手前请刷新核对最新文件版本。"
    : null;

  const remainingGoal = input.remainingGoal?.trim() || "沿当前会话上下文继续推进剩余任务";
  const confirmedInputs = (input.confirmedInputs ?? []).filter((s) => s.trim().length > 0).slice(0, 6);
  const openQuestions = (input.openQuestions ?? []).filter((s) => s.trim().length > 0).slice(0, 4);
  const fileScope = (input.fileScope ?? []).filter((s) => s.trim().length > 0).slice(0, 8);

  const detailParts: string[] = [
    input.mode === "resume"
      ? `方式：接回 ${input.targetAgentLabel} 原会话并补齐中间进展（原 ${input.sourceAgentLabel} 会话仍可读）`
      : `方式：依据交接简报新开 ${input.targetAgentLabel} 会话接手（原 ${input.sourceAgentLabel} 会话仍可读）`,
    `剩余目标：${remainingGoal}`,
  ];
  if (confirmedInputs.length > 0) detailParts.push(`已确认输入：${confirmedInputs.join("、")}`);
  if (openQuestions.length > 0) detailParts.push(`未解决问题：${openQuestions.join("；")}`);
  if (fileScope.length > 0) detailParts.push(`文件范围：${fileScope.join("、")}`);
  if (permissionWarning) detailParts.push(`⚠ ${permissionWarning}`);
  if (staleWarning) detailParts.push(`⚠ ${staleWarning}`);
  if (writerWarning) detailParts.push(`⛔ ${writerWarning}`);

  return {
    canProceedNow: !writerWarning,
    autoSend: false,
    originalReadable: true,
    permissionWarning,
    staleWarning,
    writerWarning,
    remainingGoal,
    confirmedInputs,
    openQuestions,
    fileScope,
    noticeDetail: detailParts.join("\n"),
  };
}
