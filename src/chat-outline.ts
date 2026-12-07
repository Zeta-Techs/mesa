/**
 * 长对话问答快速跳转目录纯逻辑（tests/chat-outline.test.ts）：
 * - 对话轮次少于 CHAT_OUTLINE_MIN_TURNS 时不露面，保持短对话安静；
 * - 抽取每轮用户真实提问文本（经 userSaid 剥掉 Mesa 内部前缀），支持按轮号或关键词即时筛选定位。
 */
import type { ChatMessageDto } from "./types.ts";
import { userSaid } from "./chat-relay.ts";

/** 对话达到这么多轮提问后才显示轻量跳转目录 */
export const CHAT_OUTLINE_MIN_TURNS = 4;

export interface ChatOutlineItem {
  /** 第几轮用户提问（从 1 开始） */
  turn: number;
  /** 对应 messages 数组里的精确下标，直接传给 focusMessage 跳转 */
  messageIndex: number;
  /** 单行简短标题（最多 42 字） */
  label: string;
  /** 清洗后的完整提问纯文本（用于筛选与悬停提示） */
  fullText: string;
  timestamp: string | null;
}

function compactTitle(raw: string, maxChars = 42): string {
  const single = raw.replace(/\s+/g, " ").trim();
  const chars = Array.from(single);
  if (chars.length <= maxChars) return single;
  return `${chars.slice(0, maxChars).join("")}…`;
}

export function extractChatOutline(messages: readonly ChatMessageDto[]): ChatOutlineItem[] {
  const items: ChatOutlineItem[] = [];
  let turn = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const text = m.blocks
      .filter((b) => b.kind === "text")
      .map((b) => userSaid(b.text).trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    if (!text) continue;
    turn += 1;
    items.push({
      turn,
      messageIndex: i,
      label: compactTitle(text),
      fullText: text,
      timestamp: m.timestamp ?? null,
    });
  }
  return items;
}

/** 支持按轮号（如 3 或 #3）或关键字筛选目录项 */
export function filterChatOutline(items: readonly ChatOutlineItem[], query: string): ChatOutlineItem[] {
  const q = query.trim();
  if (!q) return [...items];
  const turnMatch = /^#?(\d+)$/.exec(q);
  if (turnMatch) {
    const n = Number(turnMatch[1]);
    const exact = items.filter((it) => it.turn === n);
    if (exact.length > 0) return exact;
  }
  const lower = q.toLowerCase();
  return items.filter(
    (it) => it.fullText.toLowerCase().includes(lower) || String(it.turn) === q,
  );
}
