/**
 * 多栏协作桌（真多输入框 + Agent 自主跨栏指挥）纯逻辑与后端协议镜像（设计稿 docs/design-collab-desk.md）。
 *
 * 与 `src-tauri/src/desk_broker.rs` 共用同一套 camelCase DTO 字段。
 */

import type { ChatMessageDto, Profile } from "./types.ts";
import { PEER_ARRIVAL_BLOCK_RE } from "./project-peer-coord.ts";
import { formatCostAccountingBreakdown, type CostAccountingSummaryDto } from "./cost-accounting.ts";

export const MAX_DESK_PANES = 4;
export const DEFAULT_DESK_MAX_ROUNDS = 20;
export const UNLIMITED_DESK_ROUNDS = 999;
export const DESK_ROUND_CAP_PRESETS = [20, 50, UNLIMITED_DESK_ROUNDS] as const;
/** 单桌累计 API 花费上限快捷档（0 表示不限，其余为美元） */
export const DESK_BUDGET_USD_PRESETS = [0, 2, 5, 10] as const;
/** 默认思考档静默卡死预警基线（90 秒；高思考档通过 deskStallWarnMsForEffort 按档放大） */
export const DESK_STALL_WARN_MS = 90_000;

/** 按思考档位计算协作桌静默预警阈值，避免 high/xhigh/max 深度思考在 90 秒被误报卡死 */
export function deskStallWarnMsForEffort(effort?: string | null): number {
  const norm = (effort ?? "").trim().toLowerCase();
  if (norm === "max" || norm === "ultra") return 600_000;
  if (norm === "xhigh" || norm === "extra" || norm === "extra_high") return 480_000;
  if (norm === "high") return 240_000;
  if (norm === "medium") return 120_000;
  return DESK_STALL_WARN_MS;
}
/** 多个同伴在短时间内先后完工时合并为一条回信的聚合防抖窗口（1.5 秒） */
export const DESK_AUTO_REPLY_DEBOUNCE_MS = 1_500;
/** 自动推送回指挥栏的单条回信正文上限，避免长输出撑爆指挥上下文（完整内容可用 desk read 查阅） */
export const DESK_AUTO_REPLY_MAX_CHARS = 4_000;
const DESK_SAVED_PRESETS_KEY = "ccode.collabDesk.savedPresets.v1";
const MAX_SAVED_DESK_PRESETS = 6;

export type DeskMode = "confirm" | "auto";

export interface DeskPaneConfig {
  tabId: string;
  alias: string;
  /** 用户是否手工改过昵称（未手改时，开局前换 Agent 自动跟着换默认简称） */
  customAlias?: boolean;
  canCommand: boolean;
  blind?: boolean;
  branch?: string | null;
  /** 可选：来自攻关编队的该栏岗位职责说明（首句自动带入一次） */
  roleInstruction?: string | null;
}

export type DeskReadonlyLevel = "hard" | "soft" | "writable";

export interface DeskMechanicalVerdict {
  status: "passed" | "failed" | "unverifiable" | string;
  header: string;
  scopeViolations?: string[];
  verifyExitCode?: number | null;
  verifyOutput?: string;
}

export interface DeskPaneSnapshot {
  tabId: string;
  alias: string;
  canCommand: boolean;
  agentId: string;
  model: string;
  effort?: string | null;
  cwd: string;
  branch: string | null;
  permissionTier?: string;
  nativeMode?: boolean;
  isolatedWorktree?: boolean;
  profileId?: string | null;
  sessionId?: string | null;
  quotaBlocked?: string | null;
  running: boolean;
  busy: boolean;
  awaitingConfirm: boolean;
  lastReply: string;
  visible?: boolean;
  runId?: string | null;
  generation?: number;
  grantRevision?: number;
  reviewReadonly?: boolean;
  blindReviewRound?: string | null;
  blindSubmitted?: boolean;
}

export interface DeskStateSnapshot {
  active: boolean;
  deskId: string;
  mode: DeskMode;
  allowAllCommand: boolean;
  paused: boolean;
  roundCount: number;
  maxRounds: number;
  budgetUsd?: number | null;
  syncRevision?: number;
  panes: DeskPaneSnapshot[];
}

export interface DeskPendingDelivery {
  deliveryId: string;
  deskId: string;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  targetRunId?: string | null;
  targetGeneration?: number | null;
  message: string;
  scope?: string[];
  verify?: string | null;
  roundNumber: number;
  maxRounds: number;
  wait: boolean;
  notifyOnFinish?: boolean;
  batch?: string | null;
}

export interface PersistedDeskDeliveryDto {
  id: string;
  runId?: string | null;
  deskId: string;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  targetAgent: string;
  targetCwd: string;
  scope?: string[];
  verifyCmd?: string | null;
  message: string;
  approved: boolean;
  roundNumber: number;
  maxRounds: number;
  batch?: string | null;
  savedAt: string;
}

export interface DeskPendingQuestion {
  questionId: string;
  deskId: string;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  question: string;
  autoForward?: boolean;
  forwarded?: boolean;
  roundNumber: number;
  maxRounds: number;
}

export interface DeskQuestionLateAnswerPayload {
  deskId: string;
  questionId: string;
  toTabId: string;
  fromAlias: string;
  question: string;
  answer: string;
}

export interface DeskActiveDelivery {
  deliveryId: string;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  roundNumber: number;
  maxRounds: number;
  startedAt: number;
  baselineMsgCount: number;
  /** 派发瞬间目标栏消息数组长度：完工抽取回复只从该位置之后找，避免本轮只调工具未写文字时误把上一轮旧回复送回 */
  baselineConvLen?: number;
  seenWorking: boolean;
  notifyOnFinish?: boolean;
  batch?: string | null;
}

export interface DeskReplyItem {
  deliveryId: string;
  deskId: string;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  roundNumber: number;
  maxRounds: number;
  batch?: string | null;
  ok: boolean;
  status: string;
  reply: string;
  changedFiles: string;
  verdict?: DeskMechanicalVerdict | null;
  error?: string | null;
  elapsedMs: number;
}

export interface DeskReplyReadyPayload {
  deskId: string;
  toTabId: string;
  toAlias: string;
  batch?: string | null;
  items: DeskReplyItem[];
}

export type DeskHistoryStatus =
  | "completed"
  | "dispatched"
  | "question"
  | "rejected"
  | "paused"
  | "error"
  | "timeout";

export interface DeskHistoryEntry {
  deliveryId: string;
  deskId: string;
  roundNumber: number;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  status: DeskHistoryStatus;
  messagePreview: string;
  replyPreview: string;
  changedFiles: string;
  verdictStatus?: string | null;
  verdictHeader?: string | null;
  error?: string | null;
  elapsedMs: number;
  finishedAt: number;
}

/** 将跨栏耗时毫秒格式化为简洁中文读数（如 0.4s / 12.3s / 1m 8s） */
export function formatDeskElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "<1s";
  if (ms < 1000) return `${Math.max(0.1, ms / 1000).toFixed(1)}s`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const m = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

const AGENT_SHORT_ALIASES: Record<string, string> = {
  agy: "Agy",
  "claude-code": "Claude",
  codex: "Codex",
  gemini: "Gemini",
  kimi: "Kimi",
  qwen: "Qwen",
  grok: "Grok",
  opencode: "OpenCode",
  codebuddy: "CodeBuddy",
  cursor: "Cursor",
};

/** 把栏位昵称去重：与同桌已有昵称重名（忽略大小写）时自动补 `-2` / `-3` 后缀 */
export function dedupeDeskAlias(desired: string, existingAliases: readonly string[]): string {
  const base = desired.trim() || "对话";
  const used = new Set(existingAliases.map((s) => s.trim().toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i <= 20; i += 1) {
    const cand = `${base}-${i}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
  return `${base}-${Date.now().toString().slice(-3)}`;
}

/** 为协作桌栏位生成简短不重复的默认昵称（如 Agy / Claude / Codex） */
export function defaultPaneAlias(
  agentId: string | null | undefined,
  fallbackTitle: string | null | undefined,
  existingAliases: readonly string[],
): string {
  const base =
    (agentId && AGENT_SHORT_ALIASES[agentId]) ||
    (fallbackTitle?.trim().replace(/\s+/g, "-").slice(0, 12) || "对话");
  return dedupeDeskAlias(base, existingAliases);
}

/** 抽取某栏对话流中最新一条助手正文回复（供跨栏回传与 read 接口；传 sinceIndex 时仅从该下标之后查找） */
export function extractLatestAssistantReply(
  messages: readonly ChatMessageDto[],
  sinceIndex = 0,
): string {
  const floor = Math.max(0, sinceIndex);
  for (let i = messages.length - 1; i >= floor; i -= 1) {
    const m = messages[i];
    if (m.role !== "assistant" || m.queued) continue;
    const text = m.blocks
      .filter((b) => b.kind === "text")
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (text) return text;
  }
  return "";
}

/** 计算对话消息流中已落盘的助手回复条数（判断目标栏是否产出了新一轮回答） */
export function countAssistantReplies(messages: readonly ChatMessageDto[]): number {
  let n = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || m.queued) continue;
    if (m.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0)) {
      n += 1;
    }
  }
  return n;
}

const HARD_NATIVE_AGENTS = new Set([
  "claude-code",
  "codex",
  "opencode",
  "agy",
  "kimi",
  "gemini",
  "codebuddy",
  "grok",
  "cursor",
  "qwen",
]);
const HARD_TERMINAL_AGENTS = new Set(["claude-code", "codex", "grok"]);

/** 与后端 `agent_dispatch::classify_readonly_capability` 镜像的只读强制等级判定 */
export function classifyPaneReadonlyLevel(
  agentId: string,
  permissionTier = "ask",
  nativeMode = true,
): DeskReadonlyLevel {
  if (permissionTier !== "discuss") return "writable";
  if (nativeMode) return HARD_NATIVE_AGENTS.has(agentId) ? "hard" : "soft";
  return HARD_TERMINAL_AGENTS.has(agentId) ? "hard" : "soft";
}

/**
 * 为具备跨栏指挥权的栏位拼接首句协作简报（仅在当前协作桌首次发话时自动附带一次），
 * 让 Agent 立刻清楚同桌有哪些栏位以及如何用 `$MESA_DESK_TOOL desk send` 指挥同伴并同步拿到结果。
 */
export function buildDeskBriefingPrompt(
  me: DeskPaneConfig,
  allPanes: readonly DeskPaneSnapshot[],
  mode: DeskMode,
  allowAllCommand: boolean,
  isWindows = false,
): string {
  if (!allowAllCommand && !me.canCommand) return "";
  const peers = allPanes.filter((p) => p.tabId !== me.tabId);
  if (peers.length === 0) return "";
  const peerLines = peers.map((p) => {
    const modelPart = p.model ? `/${p.model}` : "";
    const ro = classifyPaneReadonlyLevel(
      p.agentId,
      p.permissionTier ?? "ask",
      p.nativeMode ?? true,
    );
    const permPart =
      ro === "hard"
        ? "只读顾问"
        : ro === "soft"
          ? "只读(软)"
          : p.isolatedWorktree || p.branch?.startsWith("desk/")
            ? `可写·独立分支 ${p.branch ?? ""}`.trim()
            : p.branch
              ? `可写·共享目录(${p.branch})`
              : "可写";
    const rolePart = allowAllCommand || p.canCommand ? " · 可指挥" : "";
    return `- 「${p.alias}」（${p.agentId}${modelPart} · ${permPart}${rolePart}）`;
  });
  const toolCmd = isWindows ? `& $env:MESA_DESK_TOOL` : `"$MESA_DESK_TOOL"`;
  const winBashNote = isWindows
    ? `（上面是 PowerShell 写法；如果你的命令工具是 Git Bash，如 Claude Code，请把 \`& $env:MESA_DESK_TOOL\` 换成 \`"$MESA_DESK_TOOL"\`）\n`
    : "";
  const dutyLine = me.roleInstruction?.trim()
    ? `你的本栏岗位职责：${me.roleInstruction.trim()}\n`
    : "";
  void mode;
  return (
    `[Mesa 多栏协作桌环境：你当前位于「${me.alias}」栏，拥有跨栏指挥权]\n` +
    dutyLine +
    `同桌同伴（各自独立完整对话）：${peerLines.join("；")}\n` +
    `跨栏命令：查状态 ${toolCmd} desk list ｜ 看结论/改动片段 ${toolCmd} desk read <昵称> [--diff [--file <路径>]] ｜ 异步派活（立即返回、完工自动核验并回信） ${toolCmd} desk send <昵称> "<消息>" [--scope <允许路径>] [--verify "<验收命令>"] [--batch <批次名>] ｜ 答复同伴提问 ${toolCmd} desk answer <单号> "<答复>"\n` +
    winBashNote +
    `派施工任务建议带上 --scope（如 src/a.ts,tests/a.test.ts）与 --verify（如 "npm run typecheck"），对方完工后 Mesa 会独立核查越界与运行验收命令并把结论置顶送回（严禁在消息中放 API 密钥）；发完直接结束本轮等待自动回信，切勿设闹钟或循环轮询。\n` +
    `[协作桌环境说明结束]\n\n`
  );
}

/** 为带有攻关编队岗位说明的非指挥栏在首句附带简洁职责声明（仅附带一次） */
export function buildPaneRoleBriefing(alias: string, roleInstruction?: string | null): string {
  const duty = roleInstruction?.trim();
  if (!duty) return "";
  return `[Mesa 多栏协作桌 · 你当前负责「${alias}」岗位：${duty}]\n\n`;
}

/** 包装跨栏送达目标栏的消息抬头，让用户与目标 Agent 一眼看清来源、允许范围与验收标准 */
export function formatIncomingDeskMessage(
  fromAlias: string,
  roundNumber: number,
  maxRounds: number,
  message: string,
  contract?: { scope?: readonly string[] | null; verify?: string | null; isWindows?: boolean },
): string {
  const countLabel =
    maxRounds >= UNLIMITED_DESK_ROUNDS
      ? `第 ${roundNumber} 次`
      : `第 ${roundNumber}/${maxRounds} 次`;
  const contractParts: string[] = [];
  if (contract?.scope && contract.scope.length > 0) {
    contractParts.push(`允许修改范围：${contract.scope.join(", ")}`);
  }
  if (contract?.verify?.trim()) {
    contractParts.push(`完工验收命令：${contract.verify.trim()}（请勿自行 git commit/push）`);
  }
  const askCmd = contract?.isWindows ? `& $env:MESA_DESK_TOOL` : `"$MESA_DESK_TOOL"`;
  contractParts.push(`遇需求歧义可中途提问：${askCmd} desk ask "<问题>"`);
  const contractLine = `[派活约束 · ${contractParts.join(" ｜ ")}]\n`;
  return `[来自同桌「${fromAlias}」的跨栏指令 · ${countLabel}]\n${contractLine}${message.trim()}`;
}

export function formatDeskQuestionForCommander(
  q: Pick<DeskPendingQuestion, "questionId" | "fromAlias" | "question">,
  isWindows = false,
): string {
  const toolCmd = isWindows ? `& $env:MESA_DESK_TOOL` : `"$MESA_DESK_TOOL"`;
  return (
    `[同伴中途提问 · 来自「${q.fromAlias}」 · 单号 ${q.questionId}]\n` +
    `${q.question.trim()}\n\n` +
    `「${q.fromAlias}」正在当前回合等待答复；请直接运行 \`${toolCmd} desk answer ${q.questionId} "<你的明确答复>"\` 唤醒它继续干活（若需用户拍板，请先向用户确认再运行该命令）。`
  );
}

export function formatDeskLateAnswerMessage(p: DeskQuestionLateAnswerPayload): string {
  return `[同桌回信 · 来自「${p.fromAlias}」 · 答复提问 #${p.questionId}]\n针对你刚才的提问「${p.question.trim()}」，答复如下：\n${p.answer.trim()}`;
}

export interface ParsedDeskUserText {
  /** 剥掉内部协作桌简报与来信抬头后的干净正文 */
  body: string;
  /** 原文是否包含内部协作桌简报（仅用于调试或轻标记，正文绝不露出原提示词） */
  hadBriefing: boolean;
  /** 若该条来自同桌同伴的跨栏指令，抽出干净的来源与次数标签 */
  incoming: { fromAlias: string; roundLabel: string } | null;
  /** 若该条为异步完工后自动送回指挥栏的回信，抽出紧凑头部摘要 */
  autoReply: { title: string; summary: string; isBatch: boolean } | null;
}

const DESK_BRIEF_BLOCK_RE = /^\[Mesa 多栏协作桌环境：[\s\S]*?\[协作桌环境说明结束\]\s*/;
const DESK_ROLE_PREFIX_RE = /^\[Mesa 多栏协作桌 · 你当前负责「[^」]+」岗位：[^\]]*\]\s*/;
const DESK_INCOMING_PREFIX_RE = /^\[来自同桌「([^」]+)」的跨栏指令 · ([^\]]+)\]\s*/;
const DESK_CONTRACT_PREFIX_RE = /^\[派活约束 · [^\]]+\]\s*/;
const DESK_QUESTION_PREFIX_RE = /^\[同伴中途提问 · 来自「([^」]+)」 · 单号 ([^\]]+)\]\s*/;
const DESK_QUESTION_FOOTER_RE = /\n+「[^」]+」正在当前回合等待答复；请直接运行 `[^`]+`[\s\S]*$/;
const DESK_SINGLE_REPLY_PREFIX_RE = /^\[同桌回信 · 来自「([^」]+)」 · ([^\]]+)\]\s*/;
const DESK_BATCH_REPLY_PREFIX_RE = /^\[同桌汇总回信 · ([^\]]+)\]\s*/;

/**
 * 清洗用户在多栏协作桌里看到的气泡 / 待发队列 / 提问刻度文字：
 * - 隐藏系统自动拼在首句前的 `[Mesa 多栏协作桌环境：...]` 与 `[Mesa 多栏协作桌 · 你当前负责...]`；
 * - 将 `[来自同桌「X」的跨栏指令 · 第 N 次]` 拆成结构化来源标签，正文干干净净展示；
 * - 将异步完工自动回信 `[同桌回信 · ...]` / `[同桌汇总回信 · ...]` 拆成结构化回信卡片元信息。
 */
export function parseDeskDecoratedUserText(raw: string): ParsedDeskUserText {
  let rest = raw;
  let hadBriefing = false;
  // 兼容极端情况下曾被前置过多次简报或角色说明的历史会话
  for (let i = 0; i < 4; i += 1) {
    const before = rest;
    if (DESK_BRIEF_BLOCK_RE.test(rest)) {
      rest = rest.replace(DESK_BRIEF_BLOCK_RE, "");
      hadBriefing = true;
    }
    if (DESK_ROLE_PREFIX_RE.test(rest)) {
      rest = rest.replace(DESK_ROLE_PREFIX_RE, "");
      hadBriefing = true;
    }
    if (PEER_ARRIVAL_BLOCK_RE.test(rest)) {
      rest = rest.replace(PEER_ARRIVAL_BLOCK_RE, "");
      hadBriefing = true;
    }
    if (rest === before) break;
  }
  let incoming: { fromAlias: string; roundLabel: string } | null = null;
  let autoReply: { title: string; summary: string; isBatch: boolean } | null = null;
  const m = DESK_INCOMING_PREFIX_RE.exec(rest);
  if (m) {
    incoming = { fromAlias: m[1]!, roundLabel: m[2]! };
    rest = rest.slice(m[0].length).replace(DESK_CONTRACT_PREFIX_RE, "");
  } else {
    const qm = DESK_QUESTION_PREFIX_RE.exec(rest);
    if (qm) {
      incoming = { fromAlias: qm[1]!, roundLabel: `中途提问 #${qm[2]!}` };
      rest = rest.slice(qm[0].length).replace(DESK_QUESTION_FOOTER_RE, "");
    } else {
      const sr = DESK_SINGLE_REPLY_PREFIX_RE.exec(rest);
      if (sr) {
        autoReply = { title: `收到「${sr[1]!}」回信`, summary: sr[2]!, isBatch: false };
        rest = rest.slice(sr[0].length);
      } else {
        const br = DESK_BATCH_REPLY_PREFIX_RE.exec(rest);
        if (br) {
          autoReply = { title: "收到同桌汇总回信", summary: br[1]!, isBatch: true };
          rest = rest.slice(br[0].length);
        }
      }
    }
  }
  return {
    body: rest.trim() || (hadBriefing ? "" : raw),
    hadBriefing,
    incoming,
    autoReply,
  };
}

function clipAutoReplyText(raw: string, alias: string, cap = DESK_AUTO_REPLY_MAX_CHARS): string {
  const clean = raw.trim();
  if (clean.length <= cap) return clean;
  return `${clean.slice(0, cap)}\n…（回复较长已截断，完整内容可用 "$MESA_DESK_TOOL" desk read ${alias} 查看）`;
}

function replyStatusLabel(item: DeskReplyItem): string {
  if (item.ok) return "已完成";
  if (item.status === "rejected") return "用户已拒绝";
  return "未完成/已中止";
}

/** 将一条或多条异步完工回信格式化为自动送回指挥栏的结构化消息 */
export function formatDeskAutoReplyMessage(
  items: readonly DeskReplyItem[],
  batch?: string | null,
): string {
  if (items.length === 0) return "";
  if (items.length === 1) {
    const it = items[0]!;
    const elapsed = formatDeskElapsed(it.elapsedMs);
    const stLabel = replyStatusLabel(it);
    const countLabel =
      it.maxRounds >= UNLIMITED_DESK_ROUNDS
        ? `第 ${it.roundNumber} 次`
        : `第 ${it.roundNumber}/${it.maxRounds} 次`;
    const parts = [
      `[同桌回信 · 来自「${it.targetAlias}」 · ${countLabel} · ${elapsed} · ${stLabel}]`,
    ];
    if (it.error) {
      parts.push(`原因：${it.error}`);
    }
    if (it.reply.trim()) {
      parts.push(clipAutoReplyText(it.reply, it.targetAlias));
    } else if (!it.error) {
      parts.push("（对方已完成本轮，未输出文字结论）");
    }
    if (it.changedFiles.trim()) {
      parts.push(`[对方工作区改动]\n${it.changedFiles.trim()}`);
    }
    return parts.join("\n\n");
  }

  const names = items.map((x) => x.targetAlias).join("、");
  const batchTag = batch ? ` · 批次 ${batch}` : "";
  const lines = [`[同桌汇总回信 · ${items.length} 位同伴已交差（${names}）${batchTag}]`];
  for (const it of items) {
    const elapsed = formatDeskElapsed(it.elapsedMs);
    const stLabel = replyStatusLabel(it);
    lines.push(`### 「${it.targetAlias}」（第 ${it.roundNumber} 次 · ${elapsed} · ${stLabel}）`);
    if (it.error) lines.push(`原因：${it.error}`);
    if (it.reply.trim()) {
      lines.push(clipAutoReplyText(it.reply, it.targetAlias, Math.floor(DESK_AUTO_REPLY_MAX_CHARS / Math.max(1, items.length / 1.5))));
    } else if (!it.error) {
      lines.push("（已完成本轮，未输出文字结论）");
    }
    if (it.changedFiles.trim()) {
      lines.push(`[工作区改动]\n${it.changedFiles.trim()}`);
    }
  }
  return lines.join("\n\n");
}

/** 抽取某栏最近一条用户/跨栏发出的指令（剥除内部协作简报，用于卡死急救「换模型重跑这句」） */
export function extractLatestUserPrompt(messages: readonly ChatMessageDto[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const raw = m.blocks
      .filter((b) => b.kind === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (!raw) continue;
    const parsed = parseDeskDecoratedUserText(raw);
    if (parsed.incoming) {
      return `[来自同桌「${parsed.incoming.fromAlias}」的跨栏指令 · ${parsed.incoming.roundLabel}]\n${parsed.body}`;
    }
    if (parsed.body.trim()) return parsed.body.trim();
  }
  return "";
}

/** 计算某栏输出进展指纹（用于 90 秒静默卡死检测，任何正文/思考/工具变动都会刷新时间戳） */
export function paneActivityFingerprint(
  messages: readonly ChatMessageDto[],
  liveReply: string | readonly string[] | null | undefined,
  liveThinking: string | null | undefined,
  turnStatus: string | null | undefined,
  liveToolSig: number | string,
): string {
  const last = messages[messages.length - 1];
  const lastLen = last
    ? last.blocks.reduce(
        (acc, b) => acc + ("text" in b && typeof b.text === "string" ? b.text.length : 1),
        0,
      )
    : 0;
  const replyLen = Array.isArray(liveReply)
    ? liveReply.reduce((a, line) => a + line.length, 0)
    : typeof liveReply === "string"
      ? liveReply.length
      : 0;
  return `${messages.length}:${last?.role ?? ""}:${lastLen}:${replyLen}:${liveThinking?.length ?? 0}:${turnStatus ?? ""}:${liveToolSig}`;
}

/** 将协作桌跨栏上限格式化为简洁中文标签 */
export function formatDeskCapLabel(maxRounds: number): string {
  return maxRounds >= UNLIMITED_DESK_ROUNDS ? "不限" : `${maxRounds} 次`;
}

export function formatDeskBudgetLabel(usd: number | null | undefined): string {
  return !usd || usd <= 0 ? "不限" : `$${usd}`;
}

/** 识别某栏当前是否处于额度已满或鉴权被拒状态，供派活前在 Rust 层提前拦截撞墙 */
export function detectPaneQuotaBlock(opts: {
  connIssue?: { kind: string; retrying: boolean; text: string } | null;
  quotaLimitHint?: { currentName: string } | null;
}): string | null {
  if (
    opts.connIssue &&
    !opts.connIssue.retrying &&
    (opts.connIssue.kind === "quota" || opts.connIssue.kind === "auth")
  ) {
    return opts.connIssue.text || "连接额度已耗尽或鉴权失败";
  }
  if (opts.quotaLimitHint?.currentName) {
    return `「${opts.quotaLimitHint.currentName}」套餐额度已满`;
  }
  return null;
}

/** 栏头「把最新回复转给同伴」的一键包装文案 */
export function buildManualForwardText(
  fromAlias: string,
  replyText: string,
  intent: "review" | "work" | "plain",
): string {
  const body = replyText.trim();
  if (!body) return "";
  if (intent === "review") {
    return `以下是同桌「${fromAlias}」刚给出的内容，请你审阅并指出风险、漏洞或改进建议：\n\n${body}`;
  }
  if (intent === "work") {
    return `以下是同桌「${fromAlias}」定下的方案，请你按此落实修改并跑对应验证，完成后汇报改动与结果：\n\n${body}`;
  }
  return `[转自同桌「${fromAlias}」]\n${body}`;
}

export interface DeskLaunchSlotDraft {
  id: string;
  alias: string;
  roleLabel: string;
  /** 可选：来自专家团预设的该栏岗位职责说明 */
  roleInstruction?: string;
  canCommand: boolean;
  blind?: boolean;
  permission: "discuss" | "ask" | "auto";
  agentId: string;
  profileId: string;
  model: string;
  /** 开局可选思考档位（"" = 默认，low / medium / high / xhigh） */
  effort?: string;
  /** 可选：为动手栏新建独立 Git 分支工作树 */
  isolateWorktree: boolean;
  /** 若选择直接拉入已打开的标签则填 tabId，否则新开标签 */
  existingTabId: string | null;
}

export interface SavedDeskPreset {
  id: string;
  name: string;
  mode: DeskMode;
  allowAllCommand: boolean;
  slots: Array<{
    alias: string;
    roleLabel: string;
    roleInstruction?: string;
    canCommand: boolean;
    blind?: boolean;
    permission: "discuss" | "ask" | "auto";
    agentId: string;
    profileId: string;
    model: string;
    effort?: string;
    isolateWorktree: boolean;
  }>;
  savedAt: number;
}

/**
 * 为「一键开协作桌」自动预填推荐的三栏（或两栏）配置：
 * 优先按 Agy（指挥）→ Claude（审稿只读）→ Codex（独立分支动手）配齐，缺哪家自动顺延到已有连接。
 */
export function buildPresetDeskSlots(
  profiles: readonly Profile[],
  count: 2 | 3,
): DeskLaunchSlotDraft[] {
  const usable = profiles.filter((p) => !p.slotMissing);
  const usedAgents = new Set<string>();
  const pickFor = (preferredAgents: string[], fallbackIdx: number): Profile | null => {
    for (const ag of preferredAgents) {
      const hit = usable.find((p) => p.agent === ag && !usedAgents.has(p.agent));
      if (hit) {
        usedAgents.add(hit.agent);
        return hit;
      }
    }
    const crossVendor = usable.find((p) => !usedAgents.has(p.agent));
    if (crossVendor) {
      usedAgents.add(crossVendor.agent);
      return crossVendor;
    }
    for (const ag of preferredAgents) {
      const hit = usable.find((p) => p.agent === ag);
      if (hit) return hit;
    }
    return usable[fallbackIdx % Math.max(1, usable.length)] ?? null;
  };

  const p1 = pickFor(["agy", "claude-code", "codex", "gemini"], 0);
  const p2 = pickFor(["claude-code", "gemini", "kimi", "codex"], 1);
  const p3 = pickFor(["codex", "claude-code", "opencode", "qwen"], 2);

  const aliases: string[] = [];
  const makeSlot = (
    id: string,
    prof: Profile | null,
    roleLabel: string,
    canCommand: boolean,
    permission: "discuss" | "ask" | "auto",
    isolateWorktree: boolean,
  ): DeskLaunchSlotDraft => {
    const agentId = prof?.agent ?? "claude-code";
    const alias = defaultPaneAlias(agentId, roleLabel, aliases);
    aliases.push(alias);
    // agy 在非原生终端模式下 --mode plan 仅为软只读，只读槽位落到 agy 时默认勾选独立分支做物理兜底
    const shouldIsolate = isolateWorktree || (permission === "discuss" && agentId === "agy");
    return {
      id,
      alias,
      roleLabel,
      canCommand,
      permission,
      agentId,
      profileId: prof?.id ?? "",
      model: prof?.models?.[0] ?? "",
      isolateWorktree: shouldIsolate,
      existingTabId: null,
    };
  };

  if (count === 2) {
    return [
      makeSlot("s1", p1, "主指挥", true, "auto", false),
      makeSlot("s2", p2, "商讨审稿", false, "discuss", false),
    ];
  }
  return [
    makeSlot("s1", p1, "主指挥", true, "auto", false),
    makeSlot("s2", p2, "审稿把关", false, "discuss", false),
    makeSlot("s3", p3, "动手施工", false, "auto", true),
  ];
}

/** 校验并裁剪协作桌栏位列表（保留 1..MAX_DESK_PANES 个有效且不重复的 tabId） */
export function sanitizeDeskPaneIds(
  activeId: string,
  extraTabIds: readonly string[],
  openTabIds: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (!id || seen.has(id) || !openTabIds.has(id) || out.length >= MAX_DESK_PANES) return;
    seen.add(id);
    out.push(id);
  };
  push(activeId);
  for (const id of extraTabIds) push(id);
  return out;
}

export interface DeskTacticalPreset {
  id: string;
  name: string;
  tagline: string;
  roles: Array<{
    alias: string;
    roleLabel: string;
    roleInstruction: string;
    canCommand: boolean;
    permission: "discuss" | "ask" | "auto";
    preferredAgents: string[];
    isolateWorktree: boolean;
  }>;
}

/**
 * 多栏协作桌专属的即时「现场攻关编队」（与长期科研/项目流程的「专家团 / 项目群」严格分界，不塞长流程步骤）。
 */
export const DESK_TACTICAL_PRESETS: readonly DeskTacticalPreset[] = [
  {
    id: "code-squad",
    name: "代码攻关 4 栏",
    tagline: "架构统筹 + 独立分支开发 + 只读审查 + 独立分支测验",
    roles: [
      {
        alias: "架构统筹",
        roleLabel: "统筹 · 只读",
        roleInstruction: "负责拆解需求、把关模块边界并统筹分工；先定方案再派同伴栏施工，不直接改代码。",
        canCommand: true,
        permission: "discuss",
        preferredAgents: ["agy", "claude-code", "codex", "gemini"],
        isolateWorktree: false,
      },
      {
        alias: "全栈开发",
        roleLabel: "施工 · 独立分支",
        roleInstruction: "按商定方案在独立分支完成干净、最小必要的代码改动并跑基础检查，汇报改了哪些文件。",
        canCommand: false,
        permission: "auto",
        preferredAgents: ["codex", "claude-code", "opencode", "qwen"],
        isolateWorktree: true,
      },
      {
        alias: "代码审查",
        roleLabel: "审查 · 只读",
        roleInstruction: "只读审阅方案与改动，按严重度列出逻辑漏洞、回归风险与具体文件行号，不修改任何文件。",
        canCommand: false,
        permission: "discuss",
        preferredAgents: ["claude-code", "gemini", "kimi", "agy"],
        isolateWorktree: false,
      },
      {
        alias: "测试把关",
        roleLabel: "测验 · 独立分支",
        roleInstruction: "在独立分支围绕核心路径与边界条件补可复现测试并真实运行验证，如实报告通过与失败项。",
        canCommand: false,
        permission: "auto",
        preferredAgents: ["codex", "qwen", "claude-code", "agy"],
        isolateWorktree: true,
      },
    ],
  },
  {
    id: "research-blind-audit",
    name: "科研写稿与盲核 3 栏",
    tagline: "主笔写稿 + 异构模型盲审引用/统计（bib-check / stats-check）+ 独立分支编译复现",
    roles: [
      {
        alias: "论文主笔",
        roleLabel: "主笔 · 统筹",
        roleInstruction:
          "负责论文或本子章节撰写与修改；成段后用 desk send 派「盲核审稿」盲审改动（只给文件路径与 desk read --diff，不附自我吹捧，避免带偏审稿），并派「编译复现」在独立分支带 --verify \"quarto render\" 或复现实验脚本做机械核验。",
        canCommand: true,
        permission: "auto",
        preferredAgents: ["claude-code", "agy", "codex", "gemini"],
        isolateWorktree: false,
      },
      {
        alias: "盲核审稿",
        roleLabel: "盲审 · 只读",
        roleInstruction:
          "跨厂商独立盲审：先只读文稿、references.bib、原始数据表与 desk read --diff 代码/正文差异（不采信作者口头自评），严格对照 bib-check（正文引用与 bib 双向闭环、零幻觉文献）与 stats-check（分析单元、检验前提、p 值/效应量、图注数字前后一致）逐条指出硬伤与行号，绝不改文件。",
        canCommand: false,
        permission: "discuss",
        preferredAgents: ["agy", "gemini", "kimi", "codex", "claude-code"],
        isolateWorktree: false,
      },
      {
        alias: "编译复现",
        roleLabel: "复现 · 独立分支",
        roleInstruction:
          "在独立分支真实运行 quarto render / LaTeX 编译及统计作图脚本，核验图表、表格与正文数值能否无报错复现；只汇报真实退出码、报错日志与产物检查结论，严禁编造结果。",
        canCommand: false,
        permission: "auto",
        preferredAgents: ["codex", "opencode", "qwen", "claude-code"],
        isolateWorktree: true,
      },
    ],
  },
  {
    id: "debate-ship",
    name: "辩论 + 施工 3 栏",
    tagline: "主指挥与挑刺顾问先碰透方案，定完立刻派施工栏在独立分支落地",
    roles: [
      {
        alias: "主指挥",
        roleLabel: "统筹",
        roleInstruction: "先与方案挑刺栏充分讨论权衡，方案敲定后分派给施工栏实现，收尾复核后向用户汇总。",
        canCommand: true,
        permission: "auto",
        preferredAgents: ["agy", "claude-code", "codex", "gemini"],
        isolateWorktree: false,
      },
      {
        alias: "方案挑刺",
        roleLabel: "挑刺 · 只读",
        roleInstruction: "只读找方案盲区、反例、性能瓶颈与更简单替代法，直给结论和证据，不改文件。",
        canCommand: false,
        permission: "discuss",
        preferredAgents: ["claude-code", "gemini", "kimi", "codex"],
        isolateWorktree: false,
      },
      {
        alias: "分支施工",
        roleLabel: "施工 · 独立分支",
        roleInstruction: "按敲定方案在独立 Git 分支落地修改并运行验证命令，完成后汇报改动文件与验证结果。",
        canCommand: false,
        permission: "auto",
        preferredAgents: ["codex", "claude-code", "opencode", "qwen"],
        isolateWorktree: true,
      },
    ],
  },
  {
    id: "doc-polish",
    name: "文稿共创 3 栏",
    tagline: "主笔统筹 + 事实核查 + 逻辑润色，适合即时赶方案或汇报材料",
    roles: [
      {
        alias: "主笔统筹",
        roleLabel: "统筹",
        roleInstruction: "负责把握文章主线与成稿，按需请核查栏查依据、请逻辑把关栏挑毛病后再定稿。",
        canCommand: true,
        permission: "auto",
        preferredAgents: ["claude-code", "agy", "gemini", "kimi"],
        isolateWorktree: false,
      },
      {
        alias: "事实核查",
        roleLabel: "核查 · 只读",
        roleInstruction: "只读核对项目内原始材料、数字口径、引用出处与前后一致性，拿不准的标待核实。",
        canCommand: false,
        permission: "discuss",
        preferredAgents: ["gemini", "agy", "claude-code", "kimi"],
        isolateWorktree: false,
      },
      {
        alias: "逻辑把关",
        roleLabel: "把关 · 只读",
        roleInstruction: "只读检查结构是否结论先行、论证有无跳步、用词是否准确简洁，逐段给修改建议。",
        canCommand: false,
        permission: "discuss",
        preferredAgents: ["codex", "claude-code", "kimi", "agy"],
        isolateWorktree: false,
      },
    ],
  },
];

/** 按现场攻关编队预设生成 2～4 栏配置草稿 */
export function buildTacticalDeskSlots(
  presetId: string,
  profiles: readonly Profile[],
): DeskLaunchSlotDraft[] {
  const preset = DESK_TACTICAL_PRESETS.find((p) => p.id === presetId) ?? DESK_TACTICAL_PRESETS[0];
  const usable = profiles.filter((p) => !p.slotMissing);
  const usedAgents = new Set<string>();
  const pickFor = (preferred: string[], idx: number): Profile | null => {
    for (const ag of preferred) {
      const hit = usable.find((p) => p.agent === ag && !usedAgents.has(p.agent));
      if (hit) {
        usedAgents.add(hit.agent);
        return hit;
      }
    }
    const crossVendor = usable.find((p) => !usedAgents.has(p.agent));
    if (crossVendor) {
      usedAgents.add(crossVendor.agent);
      return crossVendor;
    }
    for (const ag of preferred) {
      const hit = usable.find((p) => p.agent === ag);
      if (hit) return hit;
    }
    return usable[idx % Math.max(1, usable.length)] ?? null;
  };
  return preset.roles.slice(0, MAX_DESK_PANES).map((r, idx) => {
    const prof = pickFor(r.preferredAgents, idx);
    const agentId = prof?.agent ?? "claude-code";
    const shouldIsolate = r.isolateWorktree || (r.permission === "discuss" && agentId === "agy");
    return {
      id: `tac-${preset.id}-${idx}`,
      alias: r.alias,
      roleLabel: r.roleLabel,
      roleInstruction: r.roleInstruction,
      canCommand: r.canCommand,
      permission: r.permission,
      agentId,
      profileId: prof?.id ?? "",
      model: prof?.models?.[0] ?? "",
      isolateWorktree: shouldIsolate,
      existingTabId: null,
    };
  });
}

/** 读取用户保存在本机的常用协作桌配置（不含任何密钥） */
export function loadSavedDeskPresets(): SavedDeskPreset[] {
  try {
    const raw = localStorage.getItem(DESK_SAVED_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is SavedDeskPreset =>
          Boolean(x && typeof x.id === "string" && typeof x.name === "string" && Array.isArray(x.slots) && x.slots.length >= 2),
      )
      .slice(0, MAX_SAVED_DESK_PRESETS);
  } catch {
    return [];
  }
}

/** 新增或按名称覆盖保存一套常用协作桌配置 */
export function saveDeskPreset(
  name: string,
  mode: DeskMode,
  allowAllCommand: boolean,
  slots: readonly DeskLaunchSlotDraft[],
): SavedDeskPreset[] {
  const cleanName = name.trim().slice(0, 24);
  if (!cleanName || slots.length < 2) return loadSavedDeskPresets();
  const existing = loadSavedDeskPresets();
  const nextEntry: SavedDeskPreset = {
    id: `preset-${Date.now().toString(36)}`,
    name: cleanName,
    mode,
    allowAllCommand,
    slots: slots.slice(0, MAX_DESK_PANES).map((s) => ({
      alias: s.alias.trim() || "对话",
      roleLabel: s.roleLabel,
      roleInstruction: s.roleInstruction,
      canCommand: s.canCommand,
      permission: s.permission,
      agentId: s.agentId,
      profileId: s.profileId,
      model: s.model,
      effort: s.effort || undefined,
      isolateWorktree: s.isolateWorktree,
    })),
    savedAt: Date.now(),
  };
  const deduped = existing.filter((p) => p.name.toLowerCase() !== cleanName.toLowerCase());
  const next = [nextEntry, ...deduped].slice(0, MAX_SAVED_DESK_PRESETS);
  try {
    localStorage.setItem(DESK_SAVED_PRESETS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

/** 删除一套已保存的常用协作桌 */
export function deleteSavedDeskPreset(presetId: string): SavedDeskPreset[] {
  const next = loadSavedDeskPresets().filter((p) => p.id !== presetId);
  try {
    localStorage.setItem(DESK_SAVED_PRESETS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

/** 将已保存的常用桌还原为可编辑的栏位草稿（自动兼容已删连接的平滑回落） */
export function applySavedPresetToSlots(
  preset: SavedDeskPreset,
  profiles: readonly Profile[],
): DeskLaunchSlotDraft[] {
  const usable = profiles.filter((p) => !p.slotMissing);
  const usedBlindAgents = new Set<string>();
  const usedBlindModels = new Set<string>();
  return preset.slots.slice(0, MAX_DESK_PANES).map((s, idx) => {
    let matched =
      usable.find((p) => p.id === s.profileId) ??
      usable.find((p) => p.agent === s.agentId) ??
      usable[idx % Math.max(1, usable.length)] ??
      null;
    if (s.blind && matched && usedBlindAgents.has(matched.agent)) {
      matched = usable.find((p) => !usedBlindAgents.has(p.agent)) ?? matched;
    }
    if (s.blind && matched) usedBlindAgents.add(matched.agent);
    let model =
      matched && s.model && matched.models.includes(s.model)
        ? s.model
        : matched?.models?.[0] || s.model || "";
    if (s.blind && matched) {
      if (usedBlindModels.has(model)) {
        model = matched.models.find((option) => !usedBlindModels.has(option)) ?? model;
      }
      usedBlindModels.add(model);
    }
    return {
      id: `saved-${idx}-${Date.now().toString(36)}`,
      alias: s.alias,
      roleLabel: s.roleLabel,
      roleInstruction: s.roleInstruction,
      canCommand: !s.blind && s.canCommand,
      blind: s.blind,
      permission: s.permission,
      agentId: matched?.agent ?? s.agentId,
      profileId: matched?.id ?? "",
      model,
      effort: s.effort ?? "",
      isolateWorktree: s.isolateWorktree,
      existingTabId: null,
    };
  });
}

/** 纯函数汇总生成「收桌决策纪要」Markdown（零额外 AI 调用，仅在用户主动点保存时落盘）。 */
export function buildDeskSummaryMarkdown(opts: {
  panes: readonly DeskPaneSnapshot[]; history: readonly DeskHistoryEntry[]; roundCount: number;
  costUsd?: number | null; costSummary?: CostAccountingSummaryDto | null; now?: Date;
}): string {
  const d = opts.now ?? new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const breakdown = opts.costSummary ? formatCostAccountingBreakdown(opts.costSummary) : null;
  const costNote = breakdown
    ? ` · ${[breakdown.apiLabel, breakdown.officialLabel, breakdown.unknownWarning].filter(Boolean).join(" / ")}`
    : opts.costUsd != null && opts.costUsd > 0 ? ` · 估算 API 花费：$${opts.costUsd.toFixed(2)}` : "";

  const lines: string[] = [
    "# 多栏协作桌决策与验收纪要",
    "",
    `- 生成时间：${ts}`,
    `- 跨栏互动：${opts.roundCount} 次${costNote}`,
    "",
    "## 一、参与栏位与分工",
  ];

  for (const p of opts.panes) {
    const ro = classifyPaneReadonlyLevel(p.agentId, p.permissionTier ?? "ask", p.nativeMode ?? true);
    const perm = ro === "writable" ? "可写" : "只读";
    const role = p.canCommand ? "指挥" : "同伴";
    const br = p.branch ? ` · 分支 \`${p.branch}\`` : "";
    const model = p.model ? `/${p.model}` : "";
    lines.push(`- **${p.alias}**（\`${p.agentId}${model}\` · ${role} · ${perm}${br}）`);
  }

  lines.push("", "## 二、跨栏派活与机械核验记录");
  if (opts.history.length === 0) {
    lines.push("- 本桌暂无跨栏派发或提问记录。");
  } else {
    for (const h of opts.history) {
      lines.push(`- **#${h.roundNumber} ${h.fromAlias} → ${h.targetAlias}**（状态：${h.status}）`);
      if (h.messagePreview?.trim()) lines.push(`  - 指令：${h.messagePreview.trim().replace(/\r?\n/g, " ")}`);
      if (h.verdictHeader?.trim()) lines.push(`  - 机械核验：${h.verdictHeader.trim()}`);
      if (h.changedFiles?.trim()) lines.push(`  - 增量改动：${h.changedFiles.trim().replace(/\r?\n/g, "；")}`);
      if (h.replyPreview?.trim()) lines.push(`  - 结论摘要：${h.replyPreview.trim().replace(/\r?\n/g, " ")}`);
    }
  }

  const panesWithReplies = opts.panes.filter((p) => p.lastReply && p.lastReply.trim().length > 0);
  if (panesWithReplies.length > 0) {
    lines.push("", "## 三、各栏最新结论摘录");
    for (const p of panesWithReplies) {
      const clipped =
        p.lastReply.trim().length > 800
          ? `${p.lastReply.trim().slice(0, 800)}…`
          : p.lastReply.trim();
      lines.push(`### ${p.alias}`, "", clipped, "");
    }
  }

  return lines.join("\n").trimEnd();
}
