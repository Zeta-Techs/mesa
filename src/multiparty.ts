/**
 * 聊天层多人对话（第一期）前端纯逻辑与前后端协议镜像（设计稿 docs/design-chat-multiparty.md）。
 *
 * 硬约束：
 * - 第一期只做案 B：用户输入命中 `@已挂成员` 时只问被点名的成员（不进主对话），未命中时只发主对话；
 * - 命中成员按 id 去重，每句每位最多被问 1 轮；
 * - 跳过代码块、行内代码与邮箱里的 `@`，按昵称长度从长到短匹配；
 * - 未带入主对话的只读成员结论，在用户下一句发给主对话时自动拼成有界参考前缀。
 */

import type { ChatMessageDto } from "./types.ts";

export const MAX_MULTIPARTY_MEMBERS = 4;

export interface SourceSessionRef {
  agent: string;
  sessionId: string;
  filePath: string;
  title?: string | null;
}

export interface MultipartyMemberDto {
  id: string;
  name: string;
  agent: string;
  profileId: string;
  model: string;
  effort?: string | null;
  note?: string | null;
  sourceSession?: SourceSessionRef | null;
}

export interface MultipartyRefCheck {
  raw: string;
  path: string;
  loc: string;
  state: "ok" | "missing" | "unseen" | string;
}

export interface MultipartyMessageDto {
  id: string;
  turnId: string;
  role: "user_ask" | "member_reply" | string;
  memberId?: string | null;
  memberName?: string | null;
  memberAgent?: string | null;
  memberModel?: string | null;
  targetNames: string[];
  text: string;
  refs: MultipartyRefCheck[];
  status: "ok" | "error" | "cancelled" | string;
  error?: string | null;
  how?: string | null;
  costUsd?: number | null;
  durationMs?: number | null;
  injectedToHost: boolean;
  createdAt: string;
}

export interface MultipartyStateDto {
  members: MultipartyMemberDto[];
  messages: MultipartyMessageDto[];
}

export interface SpeakingEligibilityDto {
  id: string;
  kind: "profile" | "gateway" | string;
  agent: string;
  name: string;
  eligible: boolean;
  reason?: string | null;
  mode?: "direct" | "readonly" | string | null;
}

export interface MultipartyAskRes {
  turnId: string;
  userMessage: MultipartyMessageDto;
  replies: MultipartyMessageDto[];
}

export interface MultipartyTurnTarget {
  id: string;
  name: string;
  agent: string;
  model: string;
}

export interface MultipartyTurnPlanEvent {
  turnId: string;
  hostAgent: string;
  hostSessionId: string;
  createdAt: string;
  targets: MultipartyTurnTarget[];
}

export interface MultipartyMemberStreamEvent {
  turnId: string;
  hostAgent: string;
  hostSessionId: string;
  memberId: string;
  text?: string | null;
  step?: string | null;
}

export interface MultipartyTurnDoneEvent {
  turnId: string;
  hostAgent: string;
  hostSessionId: string;
}

export interface LiveMemberStream {
  text: string;
  step: string | null;
}

export interface ActiveMultipartyTurn {
  turnId: string;
  question: string;
  createdAt: string;
  targets: MultipartyTurnTarget[];
  streams: Record<string, LiveMemberStream>;
  cancelling?: boolean;
}

export interface MultipartyTurnGroup {
  turnId: string;
  question: string;
  createdAt: string;
  targetNames: string[];
  targets?: MultipartyTurnTarget[];
  replies: MultipartyMessageDto[];
  liveStreams?: Record<string, LiveMemberStream>;
  running: boolean;
  cancelling?: boolean;
}

const ALL_MENTION_WORDS = ["所有人", "大家", "全体", "everyone", "all"];

function stripCodeForMention(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
}

function isEmailPrefixChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9._%+-]/.test(ch));
}

function isTokenTailChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_-]/.test(ch));
}

/**
 * 解析用户发言里 `@` 点名的已挂成员（案 B 核心路由）：
 * - 跳过围栏/行内代码与邮箱里的 `@`；
 * - 按昵称长度从长到短匹配（防 `@Claude` 误吞 `@Claude-Opus`）；
 * - 支持 `@所有人 / @大家 / @全体 / @all`；
 * - 按首次出现顺序去重，保证每句每位成员最多被问 1 轮。
 */
export function parseMultipartyMentions(
  text: string,
  members: readonly MultipartyMemberDto[],
): MultipartyMemberDto[] {
  if (!text.trim() || members.length === 0) return [];
  const cleaned = stripCodeForMention(text);
  const byLen = [...members]
    .filter((m) => m.name.trim().length > 0)
    .sort((a, b) => b.name.trim().length - a.name.trim().length);
  if (byLen.length === 0) return [];

  const matchedIds = new Set<string>();
  const matched: MultipartyMemberDto[] = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] !== "@") continue;
    if (i > 0 && isEmailPrefixChar(cleaned[i - 1])) continue;
    const rest = cleaned.slice(i + 1);
    const restLower = rest.toLowerCase();

    const allWord = ALL_MENTION_WORDS.find((w) => {
      if (!restLower.startsWith(w)) return false;
      const tail = rest[w.length];
      return !/^[a-z]+$/.test(w) || !isTokenTailChar(tail);
    });
    if (allWord) {
      for (const m of members) {
        if (!matchedIds.has(m.id)) {
          matchedIds.add(m.id);
          matched.push(m);
        }
      }
      continue;
    }

    const hit = byLen.find((m) => {
      const name = m.name.trim();
      if (!restLower.startsWith(name.toLowerCase())) return false;
      const tail = rest[name.length];
      // 若昵称以 ASCII 字母/数字结尾，要求后面不紧跟字母/数字/下划线/连字符
      if (/[A-Za-z0-9]$/.test(name) && isTokenTailChar(tail)) return false;
      return true;
    });
    if (hit && !matchedIds.has(hit.id)) {
      matchedIds.add(hit.id);
      matched.push(hit);
    }
  }

  return matched;
}

/** 从主对话消息列表抽取最近几轮纯文本，供只读成员了解主对话背景（有界裁剪） */
export function buildHostRecentTranscript(
  messages: readonly ChatMessageDto[],
  maxMessages = 10,
  maxChars = 12_000,
): string {
  const lines: string[] = [];
  for (const msg of messages.slice(-maxMessages)) {
    const text = msg.blocks
      .filter((b) => b.kind === "text")
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join("\n");
    if (!text) continue;
    const label = msg.role === "user" ? "用户" : "主对话";
    lines.push(`[${label}] ${text}`);
  }
  const joined = lines.join("\n\n").trim();
  if (joined.length <= maxChars) return joined;
  return `…（更早主对话已省略）\n${joined.slice(joined.length - maxChars).trimStart()}`;
}

/**
 * 收集尚未带入主对话的只读成员结论，拼成下一句发给主对话时的有界参考前缀。
 * 返回空 prefix 表示无需注入；调用方在主对话发送成功后将 `consumedIds` 标记为已带入。
 */
export function buildHostContextPrefix(
  messages: readonly MultipartyMessageDto[],
  maxChars = 8_000,
): { prefix: string; consumedIds: string[] } {
  const pending = messages.filter(
    (m) =>
      m.role === "member_reply" &&
      !m.injectedToHost &&
      m.status === "ok" &&
      m.text.trim().length > 0,
  );
  if (pending.length === 0) return { prefix: "", consumedIds: [] };

  const consumedIds = pending.map((m) => m.id);
  const chunks = pending.map((m) => {
    const who = m.memberName?.trim() || "只读成员";
    const model = m.memberModel?.trim() ? `（${m.memberModel.trim()}）` : "";
    return `【${who}${model}】\n${m.text.trim()}`;
  });
  let body = chunks.join("\n\n");
  if (body.length > maxChars) {
    body = `…（较早成员意见已压缩）\n${body.slice(body.length - maxChars).trimStart()}`;
  }
  const prefix =
    `[以下为本对话中只读成员刚给出的补充意见，供你参考并结合我的下一句话综合判断]\n` +
    `${body}\n` +
    `[以上为成员补充意见结束]\n\n`;
  return { prefix, consumedIds };
}

/** 将已落库的多人问答消息与正在进行的活跃轮次合并成按轮次分组的时间线列表 */
export function groupMultipartyTurns(
  messages: readonly MultipartyMessageDto[],
  activeTurn: ActiveMultipartyTurn | null,
): MultipartyTurnGroup[] {
  const order: string[] = [];
  const map = new Map<string, MultipartyTurnGroup>();

  for (const msg of messages) {
    let group = map.get(msg.turnId);
    if (!group) {
      group = {
        turnId: msg.turnId,
        question: "",
        createdAt: msg.createdAt,
        targetNames: [],
        replies: [],
        running: false,
      };
      map.set(msg.turnId, group);
      order.push(msg.turnId);
    }
    if (msg.role === "user_ask") {
      group.question = msg.text;
      group.targetNames = msg.targetNames;
      group.createdAt = msg.createdAt;
    } else {
      group.replies.push(msg);
      if (msg.memberName && !group.targetNames.includes(msg.memberName)) {
        group.targetNames = [...group.targetNames, msg.memberName];
      }
    }
  }

  const out = order.map((id) => map.get(id)!);
  if (activeTurn && !map.has(activeTurn.turnId)) {
    out.push({
      turnId: activeTurn.turnId,
      question: activeTurn.question,
      createdAt: activeTurn.createdAt,
      targetNames: activeTurn.targets.map((t) => t.name),
      targets: activeTurn.targets,
      replies: [],
      liveStreams: activeTurn.streams,
      running: true,
      cancelling: activeTurn.cancelling,
    });
  }
  return out;
}

/** 生成房间内不重复的短成员 ID（m1, m2, ...） */
export function nextMemberId(existing: readonly MultipartyMemberDto[]): string {
  const used = new Set(existing.map((m) => m.id));
  for (let i = 1; i <= 99; i += 1) {
    const id = `m${i}`;
    if (!used.has(id)) return id;
  }
  return `m-${Date.now()}`;
}

/** 确保新拉入成员昵称在房间内唯一（忽略大小写），重名自动补序号 */
export function dedupeMemberNickname(
  rawName: string,
  existing: readonly MultipartyMemberDto[],
): string {
  const base = rawName.trim().replace(/\s+/g, "-") || "成员";
  const used = new Set(existing.map((m) => m.name.trim().toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i <= 20; i += 1) {
    const cand = `${base}-${i}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
  return `${base}-${Date.now().toString().slice(-3)}`;
}
