/**
 * 输入框 `@引用旧对话`（跨会话带结论）纯逻辑（tests/session-mention.test.ts）：
 * - 按同项目优先、近期更新优先筛选可引用的历史对话，自动排除内部会话与当前对话自身；
 * - 从后端已脱敏的会话分页消息中抽取最近几轮实质问答摘要，拼成紧凑的引用上下文块注入发送正文；
 * - 选中历史对话后自动剥离输入框里打出的 `@查询` 字串，改为芯片呈现，避免污染原话。
 */
import { isSystemInjectedTurn } from "./chat-outline.ts";
import { userSaid } from "./chat-relay.ts";
import { samePath } from "./path-utils.ts";
import { sessionDisplayTitle } from "./quick-chat.ts";
import { AGENTS, type ChatMessageDto, type SessionMetaDto } from "./types.ts";

export const MAX_LINKED_SESSIONS = 3;

export interface LinkedSessionRef {
  /** 唯一键 `${agent}:${sessionId}` */
  key: string;
  agent: string;
  sessionId: string;
  title: string;
  filePath: string;
  projectLabel: string;
  /** 已拉取并整理好的精简问答摘要；null = 拉取中或无正文 */
  excerpt: string | null;
  loading?: boolean;
}

export function sessionRefKey(agent: string, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

function projectBaseName(path: string | null | undefined): string {
  const cleaned = (path ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  return cleaned.split(/[\\/]/).pop() ?? cleaned;
}

/**
 * 在历史会话列表中匹配 `@query` 候选：
 * - 跳过 Mesa 内部会话、无文件路径会话、已归档会话以及当前正在聊的会话；
 * - 同项目会话排在最前，其余按更新时间降序；
 * - query 为空时返回最近 limit 条，有词时匹配标题、摘要、标签或目录名。
 */
export function matchSessionMentions(
  sessions: readonly SessionMetaDto[],
  query: string,
  opts: {
    cwd?: string | null;
    excludeSessionId?: string | null;
    excludeKeys?: ReadonlySet<string>;
    isWindows?: boolean;
    limit?: number;
  } = {},
): SessionMetaDto[] {
  const q = query.trim().toLowerCase();
  const limit = opts.limit ?? (q ? 5 : 3);
  const cwd = opts.cwd?.trim() || null;
  const excludeId = opts.excludeSessionId?.trim() || null;
  const isWin = Boolean(opts.isWindows);

  const scored: Array<{ s: SessionMetaDto; sameProj: boolean; ts: number }> = [];
  for (const s of sessions) {
    if (s.internal || s.archived || !s.filePath) continue;
    if (excludeId && s.sessionId === excludeId) continue;
    if (opts.excludeKeys?.has(sessionRefKey(s.agent, s.sessionId))) continue;

    const title = sessionDisplayTitle(s);
    const summary = s.summary ?? "";
    const projName = projectBaseName(s.projectPath);
    if (q) {
      const hay = `${title}\n${summary}\n${projName}\n${(s.tags ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const sameProj = Boolean(
      cwd &&
        ((s.projectPath && samePath(s.projectPath, cwd, isWin)) ||
          (s.cwd && samePath(s.cwd, cwd, isWin))),
    );
    const ts = s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0;
    scored.push({ s, sameProj, ts });
  }

  scored.sort((a, b) => {
    if (a.sameProj !== b.sameProj) return a.sameProj ? -1 : 1;
    return b.ts - a.ts;
  });
  return scored.slice(0, limit).map((x) => x.s);
}

/** 从输入框文本中抹掉刚触发的 `@query`，返回新文本与光标位 */
export function removeMentionToken(
  value: string,
  caret: number,
  mention: { start: number; query: string },
): { value: string; caret: number } {
  const end = Math.max(caret, mention.start + 1 + mention.query.length);
  const before = value.slice(0, mention.start);
  const after = value.slice(end);
  const needsGap = before.length > 0 && after.length > 0 && !/\s$/.test(before) && !/^\s/.test(after);
  const next = before + (needsGap ? " " : "") + after;
  return { value: next, caret: before.length };
}

function clipMiddle(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return text.trim();
  const keepHead = Math.floor(maxChars * 0.45);
  const keepTail = Math.max(40, maxChars - keepHead - 8);
  return `${chars.slice(0, keepHead).join("")}\n…（略）…\n${chars.slice(chars.length - keepTail).join("")}`;
}

/**
 * 从已脱敏的会话消息中提取末尾若干轮核心问答，控制在 maxChars 以内，
 * 优先保留最后几轮的提问与最终结论。
 */
export function extractSessionExcerpt(
  messages: readonly ChatMessageDto[],
  maxChars = 2200,
): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const raw = m.blocks
      .filter((b) => b.kind === "text")
      .map((b) => (m.role === "user" ? userSaid(b.text) : b.text).trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!raw) continue;
    if (m.role === "user" && isSystemInjectedTurn(raw)) continue;
    const tag = m.role === "user" ? "问" : "答";
    const body = clipMiddle(raw, m.role === "assistant" ? 720 : 280);
    lines.push(`${tag}：${body}`);
  }
  if (lines.length === 0) return "";

  const picked: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0 && picked.length < 8; i--) {
    const entry = lines[i]!;
    if (used > 0 && used + entry.length + 2 > maxChars) break;
    picked.unshift(entry);
    used += entry.length + 2;
  }
  return picked.join("\n\n");
}

function agentDisplayName(agentId: string): string {
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

/** 把选中的旧对话引用拼成紧凑上下文块，放在本次提问之前 */
export function formatSessionMentionsContext(
  refs: readonly { title: string; agent: string; excerpt: string | null }[],
): string {
  const blocks: string[] = [];
  for (const r of refs) {
    const body = (r.excerpt ?? "").trim();
    if (!body) continue;
    blocks.push(`--- 历史对话：${r.title}（${agentDisplayName(r.agent)}） ---\n${body}`);
  }
  if (blocks.length === 0) return "";
  return `〔引用历史对话上下文，仅供承接结论参考〕\n${blocks.join("\n\n")}\n---`;
}
