/**
 * 聊天页「侧边提问（Side Question / `/btw`）」纯逻辑（tests/chat-aside.test.ts）。
 * - 解析主输入框里直接敲的 `/btw` 或 `/btw 问题`；
 * - 管理当前主对话下的多条独立侧边提问线程（新建、切换、首问自动标题、关闭单条）；
 * - 判定当前对话是否已具备提问上下文，并生成尚未落盘时的兜底对话纯文本；
 * - 汇总后端返回的不同执行路径（原生分叉 / 同家副本 / 只读代答 / 纯文本记录）的中文徽标与说明；
 * - 裁剪送给后端的线程内连续追问历史。
 */
import type { ChatMessageDto, Profile } from "./types.ts";
import { userSaid } from "./chat-relay.ts";
import {
  chatEligibleModelsForProfile,
  isProfileChatCandidate,
  type ChatCandidateFilterOptions,
} from "./chat-model-eligibility.ts";
import {
  formatAsideSourceLabel,
  formatSelectionForAsideWithSource,
  type AsideSourceProvenance,
} from "./aside-fork-relay.ts";

export type { AsideSourceProvenance };

/** 模型选择器只需要连接的这几个字段（也方便纯逻辑单测构造精简样本） */
export type AsideProfileLike = Pick<Profile, "id" | "agent" | "name" | "models"> & {
  lastUsedAt?: string | null;
  accountType?: "api" | "official" | string;
  hasKey?: boolean;
  noAuth?: boolean;
  slotMissing?: boolean;
  connectionStatus?: string;
  modelSyncStatus?: string;
};

/** 支持进程级只读无头调用的 5 家 Agent（与 src-tauri/src/ask_aside.rs NATIVE_INSPECT_AGENTS 同口径） */
export const ASIDE_NATIVE_AGENTS = ["claude-code", "codex", "kimi", "grok", "agy"] as const;

/** 单条线程送给后端的最大追问轮数（与后端 HISTORY_TURNS_CAP 对齐） */
export const ASIDE_HISTORY_LIMIT = 8;

/** 会话尚未落盘时，前端从当前消息流拼兜底文本的字符上限 */
export const ASIDE_FALLBACK_CHAR_CAP = 32_000;

/** 侧边分栏默认宽度与拖拽边界（像素） */
export const ASIDE_PANE_DEFAULT_WIDTH = 400;
export const ASIDE_PANE_MIN_WIDTH = 310;
export const ASIDE_PANE_MAX_WIDTH = 640;
export const ASIDE_PANE_WIDTH_KEY = "ccode.chatAside.width";
export const ASIDE_MODEL_PREF_KEY = "ccode.chatAside.model";
export const ASIDE_CONTEXT_PREF_KEY = "ccode.chatAside.includeParentContext";

/** 侧边提问独立选定的连接与模型（null 表示自动跟随主对话/默认只读策略） */
export interface AsideModelOverride {
  profileId: string;
  model: string | null;
}

export interface AsideModelOption {
  profileId: string;
  model: string | null;
  label: string;
}

export interface AsideModelGroup {
  profileId: string;
  profileName: string;
  agentId: string;
  agentLabel: string;
  /** 是否支持进程级只读查看工作区文件（Claude Code / Codex / Kimi / Grok） */
  canInspectFiles: boolean;
  options: AsideModelOption[];
}

/** 侧边提问后端被主动取消时的标准错误码（与 src-tauri/src/ask_aside.rs ASIDE_CANCELLED 对齐） */
export const ASIDE_CANCELLED = "ASIDE_CANCELLED";

/** 空侧边线程默认标题 */
export const ASIDE_NEW_THREAD_TITLE = "新侧边提问";

export type BtwParseResult =
  | { kind: "open" }
  | { kind: "ask"; question: string };

export interface AsideTurn {
  id: string;
  question: string;
  answer: string;
  how: string;
  costUsd: number | null;
  responderAgent: string | null;
  responderProfile: string | null;
  responderModel?: string | null;
}

export interface AsideError {
  message: string;
  retryQuestion: string | null;
}

export interface AsideThread {
  id: string;
  title: string;
  turns: AsideTurn[];
  pendingQuestion: string | null;
  /** 正在回答时的实时流式正文预览（脱敏后的整段） */
  streamingText?: string;
  /** 正在回答时的当前工具步骤（如「读 src/app.ts」） */
  streamingStep?: string | null;
  error: AsideError | null;
  /** 是否附带主对话上下文（默认 true；false = 独立快问，省上下文且不串话题） */
  includeParentContext?: boolean;
  /** 线程独立选定的连接与模型（R21 · V21A：同一 PDF 多条侧聊各自独立选模，null/未设表示自动跟随） */
  modelOverride?: AsideModelOverride | null;
  /** 发起本线程时的文档/PDF/对话选区来源锚点（R21 · V21A / V21B） */
  source?: AsideSourceProvenance | null;
}

/** 与后端 ask_aside::PersistedAsideThreadDto 一一对应的落盘结构 */
export interface PersistedAsideThreadDto {
  id: string;
  title: string;
  turns: AsideTurn[];
  includeParentContext: boolean;
  modelOverride?: AsideModelOverride | null;
  source?: AsideSourceProvenance | null;
}

export interface AsideTurnPayload {
  question: string;
  answer: string;
}

export interface AsideBadge {
  label: string;
  title: string;
}

export interface AsidePaneSummary {
  open: boolean;
  /** 已有问答或正在提问的线程数（用于顶栏微点提示） */
  activeThreads: number;
  busy: boolean;
}

/** 从侧边对话升级为独立主对话标签时传递给宿主的起手信息 */
export interface AsidePromotePayload {
  title: string;
  seedText: string;
  modelOverride: AsideModelOverride | null;
  originThreadId?: string;
  source?: AsideSourceProvenance | null;
  parentAgentId?: string | null;
  parentSessionId?: string | null;
}

const AGENT_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  kimi: "Kimi Code",
  grok: "Grok Build",
  gemini: "Gemini CLI",
  qwen: "Qwen Code",
  opencode: "OpenCode",
  codebuddy: "CodeBuddy Code",
  cursor: "Cursor CLI",
  agy: "Antigravity CLI",
};

export function displayAsideAgent(agentId: string | null | undefined): string {
  if (!agentId) return "只读连接";
  return AGENT_LABELS[agentId] ?? agentId;
}

/**
 * 整理侧边提问模型选择器列表：
 * - 与主聊、交叉复核、独立会审共用 `isProfileChatCandidate` + `chatEligibleModelsForProfile`（V12A / M09）；
 * - 跳过停用、未安装 CLI、缺密钥/探测失败及仅含出图/向量等非对话模型的连接；
 * - 支持进程级只读查文件的 Agent 排在前面，其余按最近使用时间排在后面；
 * - 每条连接仅展开可对话模型（空名单给一项「默认模型」）。
 */
export function buildAsideModelGroups(
  profiles: readonly AsideProfileLike[],
  hiddenProfileIds: readonly string[],
  installedAgentIds: readonly string[] | null,
  extraFilter?: Omit<ChatCandidateFilterOptions, "hiddenProfileIds" | "installedAgentIds">,
): AsideModelGroup[] {
  const nativeSet = new Set<string>(ASIDE_NATIVE_AGENTS);
  const eligible = profiles.filter((p) =>
    isProfileChatCandidate(p, {
      ...extraFilter,
      hiddenProfileIds,
      installedAgentIds,
    }),
  );
  const sorted = [...eligible].sort((a, b) => {
    const aNative = nativeSet.has(a.agent) ? 0 : 1;
    const bNative = nativeSet.has(b.agent) ? 0 : 1;
    if (aNative !== bNative) return aNative - bNative;
    const ta = a.lastUsedAt ?? "";
    const tb = b.lastUsedAt ?? "";
    if (ta !== tb) return tb.localeCompare(ta);
    return a.name.localeCompare(b.name, "zh-Hans-CN");
  });
  return sorted.map((p) => {
    const elig = chatEligibleModelsForProfile(p);
    const options: AsideModelOption[] = elig.usesDefaultModel
      ? [{ profileId: p.id, model: null, label: "默认模型" }]
      : elig.models.map((m) => ({ profileId: p.id, model: m, label: m }));
    return {
      profileId: p.id,
      profileName: p.name,
      agentId: p.agent,
      agentLabel: displayAsideAgent(p.agent),
      canInspectFiles: nativeSet.has(p.agent),
      options,
    };
  });
}

/** 校验本地记住的侧边提问模型是否仍有效：连接被删或不可对话回退自动跟随，非对话或已删模型回退首个可对话模型 */
export function resolveAsideModelOverride(
  saved: AsideModelOverride | null,
  profiles: readonly AsideProfileLike[],
): AsideModelOverride | null {
  if (!saved || !saved.profileId) return null;
  const prof = profiles.find((p) => p.id === saved.profileId);
  if (!prof || !isProfileChatCandidate(prof)) return null;
  const elig = chatEligibleModelsForProfile(prof);
  if (elig.hasOnlyNonChatModels) return null;
  if (!saved.model) return { profileId: prof.id, model: null };
  if (elig.usesDefaultModel) {
    const check = chatEligibleModelsForProfile({ models: [saved.model] });
    return check.hasOnlyNonChatModels
      ? { profileId: prof.id, model: null }
      : { profileId: prof.id, model: saved.model };
  }
  if (elig.models.includes(saved.model)) {
    return { profileId: prof.id, model: saved.model };
  }
  return { profileId: prof.id, model: elig.models[0] ?? null };
}

/** 创建一条新的空白侧边提问线程（支持按线程预设独立模型与来源锚点） */
export function createAsideThread(
  id: string,
  includeParentContext = true,
  opts?: {
    modelOverride?: AsideModelOverride | null;
    source?: AsideSourceProvenance | null;
  },
): AsideThread {
  return {
    id,
    title: ASIDE_NEW_THREAD_TITLE,
    turns: [],
    pendingQuestion: null,
    streamingText: "",
    streamingStep: null,
    error: null,
    includeParentContext,
    ...(opts?.modelOverride !== undefined ? { modelOverride: opts.modelOverride } : {}),
    ...(opts?.source ? { source: opts.source } : {}),
  };
}

/** 判定某条侧边线程是否附带主对话上下文（缺省为 true） */
export function threadIncludesParentContext(thread: Pick<AsideThread, "includeParentContext">): boolean {
  return thread.includeParentContext !== false;
}

/** 与后端 ask_aside::session_storage_key 对齐的持久化键（主会话切换与删除清理同口径） */
export function buildAsideStorageKey(
  agentId: string | null | undefined,
  sessionId: string | null | undefined,
  sessionFile: string | null | undefined,
): string | null {
  const sid = sessionId?.trim();
  if (sid) {
    const ag = (agentId ?? "").trim().toLowerCase();
    return `session:${ag}:${sid}`;
  }
  const file = sessionFile?.trim();
  if (file) {
    return `file:${file}`;
  }
  return null;
}

/** 过滤出可持久化的非空侧边线程（空白未问答线程不落盘；保留每条线程独立的模型与来源锚点） */
export function toPersistedAsideThreads(threads: readonly AsideThread[]): PersistedAsideThreadDto[] {
  const out: PersistedAsideThreadDto[] = [];
  for (const t of threads) {
    const validTurns = t.turns.filter((turn) => turn.question.trim() !== "" && turn.answer.trim() !== "");
    if (validTurns.length === 0) continue;
    out.push({
      id: t.id,
      title: t.title,
      turns: validTurns,
      includeParentContext: threadIncludesParentContext(t),
      ...(t.modelOverride ? { modelOverride: t.modelOverride } : {}),
      ...(t.source ? { source: t.source } : {}),
    });
  }
  return out;
}

/** 将后端加载的持久化线程还原为前端运行时线程 */
export function hydratePersistedAsideThreads(persisted: readonly PersistedAsideThreadDto[]): AsideThread[] {
  const out: AsideThread[] = [];
  for (const t of persisted) {
    const validTurns = (t.turns ?? []).filter((turn) => turn.question.trim() !== "" && turn.answer.trim() !== "");
    if (validTurns.length === 0) continue;
    out.push({
      id: t.id,
      title: t.title?.trim() || asideThreadTitleFromQuestion(validTurns[0]!.question),
      turns: validTurns,
      pendingQuestion: null,
      streamingText: "",
      streamingStep: null,
      error: null,
      includeParentContext: t.includeParentContext !== false,
      ...(t.modelOverride ? { modelOverride: t.modelOverride } : {}),
      ...(t.source ? { source: t.source } : {}),
    });
  }
  return out;
}

/** 取已加载线程 id 中的最大序号（sq-N），避免新建线程撞 id */
export function maxAsideThreadSeq(threads: readonly Pick<AsideThread, "id">[]): number {
  let max = 0;
  for (const t of threads) {
    const m = /^sq-(\d+)$/.exec(t.id);
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

/** 用第一句提问自动生成简短的侧边页签标题（去换行、超长截断） */
export function asideThreadTitleFromQuestion(question: string, maxChars = 18): string {
  const single = question.replace(/\s+/g, " ").trim();
  if (!single) return ASIDE_NEW_THREAD_TITLE;
  const chars = Array.from(single);
  if (chars.length <= maxChars) return single;
  return `${chars.slice(0, maxChars).join("")}…`;
}

/** 限制分栏拖拽宽度在安全区间，避免把主对话压扁或右栏不可读 */
export function clampAsidePaneWidth(width: number, containerWidth?: number | null): number {
  const cap =
    containerWidth && containerWidth > 0
      ? Math.min(ASIDE_PANE_MAX_WIDTH, Math.max(ASIDE_PANE_MIN_WIDTH, Math.floor(containerWidth * 0.52)))
      : ASIDE_PANE_MAX_WIDTH;
  return Math.max(ASIDE_PANE_MIN_WIDTH, Math.min(cap, Math.round(width)));
}

/**
 * 关闭某条线程后计算剩余列表与下一个活跃线程 id：
 * 若关的是最后一条，返回空列表（由调用方决定收起侧栏或补新空线程）。
 */
export function removeAsideThread(
  threads: readonly AsideThread[],
  activeId: string,
  targetId: string,
): { threads: AsideThread[]; activeId: string | null } {
  const idx = threads.findIndex((t) => t.id === targetId);
  if (idx < 0) return { threads: [...threads], activeId };
  const next = threads.filter((t) => t.id !== targetId);
  if (next.length === 0) return { threads: [], activeId: null };
  if (activeId !== targetId) return { threads: next, activeId };
  const pick = next[Math.min(idx, next.length - 1)]!;
  return { threads: next, activeId: pick.id };
}

/** 汇总所有线程的状态给顶栏按钮（是否亮着、有没有未清空内容、是否在思考） */
export function summarizeAsidePane(open: boolean, threads: readonly AsideThread[]): AsidePaneSummary {
  let activeThreads = 0;
  let busy = false;
  for (const t of threads) {
    if (t.turns.length > 0 || t.pendingQuestion !== null) activeThreads += 1;
    if (t.pendingQuestion !== null) busy = true;
  }
  return { open, activeThreads, busy };
}

/**
 * 识别主输入框里直接发的 `/btw` 或 `/btw 问题`：
 * - 仅 `/btw`（忽略首尾空白、大小写不敏感）→ 打开右侧侧边栏并聚焦；
 * - `/btw 你的问题`（支持空格或换行分隔）→ 打开右侧侧边栏并立刻发问；
 * - 像 `/btwx` 这类非命令边界，或非 `/btw` 开头 → 返回 null，照常作为主对话发送。
 */
export function parseBtwInput(raw: string): BtwParseResult | null {
  const trimmed = raw.trim();
  const m = /^\/btw(?:(?:\s+)([\s\S]*))?$/i.exec(trimmed);
  if (!m) return null;
  const question = (m[1] ?? "").trim();
  return question ? { kind: "ask", question } : { kind: "open" };
}

/** 当前对话是否已具备侧边提问上下文（独立快问模式即使主对话为空也可直接问） */
export function canAskAside(input: {
  sessionId?: string | null;
  filePath?: string | null;
  messageCount: number;
  includeParentContext?: boolean;
}): { ok: true } | { ok: false; reason: string } {
  if (input.includeParentContext === false) return { ok: true };
  const hasSession = Boolean(input.sessionId?.trim() || input.filePath?.trim());
  if (hasSession || input.messageCount > 0) return { ok: true };
  return { ok: false, reason: "先和它聊一句再侧边提问，或切到「仅侧聊」独立快问" };
}

/** 右侧栏空态与底栏默认提示语：说清本对话会怎么答（原生分身 / 副本 / 只读代答 / 独立快问） */
export function asideMethodHint(agentId: string | null | undefined, includeParentContext = true): string {
  if (!includeParentContext) {
    return "不带主对话上下文 · 独立只读快问，原对话一字不动";
  }
  if (agentId === "claude-code") {
    return "只读分身 · 接上记忆不落盘，原对话一字不动";
  }
  if (agentId === "codex") {
    return "Codex 只读分身 / 副本 · 原对话一字不动";
  }
  if (agentId && (ASIDE_NATIVE_AGENTS as readonly string[]).includes(agentId)) {
    return `${displayAsideAgent(agentId)} 只读副本 · 原对话一字不动`;
  }
  return "自动借项目助手或默认只读连接读副本代答 · 原对话一字不动";
}

/** 根据后端返回的执行路径给出短徽标与悬停说明 */
export function asideModeBadge(
  how: string,
  responderAgent?: string | null,
  responderProfile?: string | null,
): AsideBadge {
  const who = responderProfile?.trim() || displayAsideAgent(responderAgent);
  switch (how) {
    case "standalone":
      return {
        label: "独立快问",
        title: `由「${who}」在不附带主对话上下文的情况下独立只读回答（省上下文、不串话题），原对话一字不动`,
      };
    case "fork":
      return {
        label: "只读分身",
        title: `${displayAsideAgent(responderAgent || "claude-code")} 原生无落盘分叉：接上当前对话完整记忆只读回答，原会话一字节不动`,
      };
    case "copy":
      return {
        label: "只读副本",
        title: `由当前连接（${who}）读取本对话最近记录副本只读回答，不写入原会话`,
      };
    case "delegate":
      return {
        label: `${displayAsideAgent(responderAgent)} 代答`,
        title: `借只读连接「${who}」读取当前对话副本并只读核对工作区后代答，原对话一字不动`,
      };
    default:
      return {
        label: "按记录答",
        title: `由「${who}」仅依据当前对话记录纯文本回答（不读写工作区文件），原对话一字不动`,
      };
  }
}

function clipText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join("")}…`;
}

/** 把整条侧边对话的结论整理成可填进主输入框的参考段落（保留来源位置与摘录，不自动发送） */
export function formatAsideThreadForMain(
  thread: Pick<AsideThread, "title" | "turns" | "source">,
): string {
  const valid = thread.turns.filter((t) => t.question.trim() && t.answer.trim());
  if (valid.length === 0) return "";
  const srcLoc = formatAsideSourceLabel(thread.source);
  const srcLine = srcLoc ? `\n**来源**：${srcLoc}` : "";
  if (valid.length === 1) {
    const only = valid[0]!;
    return `以下是刚才在侧边对话里确认过的内容，供主对话参考：${srcLine}\n\n**问**：${only.question.trim()}\n\n${only.answer.trim()}`;
  }
  const heading = thread.title.trim() && thread.title !== ASIDE_NEW_THREAD_TITLE
    ? `以下是刚才在侧边对话「${thread.title.trim()}」里核对过的结论，供主对话参考：${srcLine}`
    : `以下是刚才在侧边对话里核对过的结论，供主对话参考：${srcLine}`;
  const blocks = valid.map((t, idx) => {
    const isLast = idx === valid.length - 1;
    const answer = isLast ? clipText(t.answer, 4000) : clipText(t.answer, 600);
    return `${idx + 1}. **问**：${clipText(t.question, 300)}\n**答**：${answer}`;
  });
  return `${heading}\n\n${blocks.join("\n\n")}`;
}

/** 把侧边对话整理成新开主对话的起手背景（附带原侧聊与文档来源溯源头，填入新标签输入框，不自动发送） */
export function formatAsideThreadForPromote(
  thread: Pick<AsideThread, "id" | "title" | "turns" | "source">,
): string {
  const valid = thread.turns.filter((t) => t.question.trim() && t.answer.trim());
  if (valid.length === 0) return "";
  const srcLoc = formatAsideSourceLabel(thread.source);
  const traceParts = [
    thread.id ? `线程 ${thread.id}` : "",
    srcLoc ? `来源 ${srcLoc}` : "",
  ].filter(Boolean);
  const traceHead =
    traceParts.length > 0 ? `〔源自侧边对话 · ${traceParts.join(" · ")}〕\n` : "";
  const blocks = valid.map((t, idx) => {
    const isLast = idx === valid.length - 1;
    const answer = isLast ? clipText(t.answer, 4000) : clipText(t.answer, 800);
    return `**问**：${clipText(t.question, 400)}\n${answer}`;
  });
  return `${traceHead}以下是刚才在侧边对话里讨论过的背景，请在这个主对话里接手继续推进：\n\n${blocks.join("\n\n")}\n\n`;
}

/** 把划选的文字（可选带 PDF 页码/文件来源）包装成侧边对话的引文草稿，光标停在末尾等用户输入具体问题 */
export function formatSelectionForAside(
  excerpt: string,
  source?: AsideSourceProvenance | null,
): string {
  return formatSelectionForAsideWithSource(excerpt, source);
}

/** 裁剪送给后端的单条线程追问历史，只保留最近 ASIDE_HISTORY_LIMIT 轮有效问答 */
export function toAsideHistory(turns: readonly AsideTurn[]): AsideTurnPayload[] {
  return turns
    .filter((t) => t.question.trim() !== "" && t.answer.trim() !== "")
    .slice(-ASIDE_HISTORY_LIMIT)
    .map((t) => ({ question: t.question.trim(), answer: t.answer.trim() }));
}

/**
 * 当对话刚发完第一句、CLI 会话文件尚未落盘时，把聊天页当前可见的文本消息拼成兜底记录；
 * 后端收到后仍会在 Rust 层做完整敏感信息脱敏。
 */
export function buildFallbackTranscript(messages: readonly ChatMessageDto[]): string | null {
  const parts: string[] = [];
  for (const m of messages) {
    const texts = m.blocks
      .filter((b) => b.kind === "text")
      .map((b) => (m.role === "user" ? userSaid(b.text) : b.text).trim())
      .filter(Boolean);
    if (texts.length === 0) continue;
    const roleLabel = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.role;
    parts.push(`## ${roleLabel}\n${texts.join("\n")}`);
  }
  if (parts.length === 0) return null;
  const full = parts.join("\n\n");
  if (full.length <= ASIDE_FALLBACK_CHAR_CAP) return full;
  return `…（更早的略）\n${full.slice(-ASIDE_FALLBACK_CHAR_CAP)}`;
}
