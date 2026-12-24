/**
 * 默认显示多少过程（设置 → 聊天，2026-12-24）：一轮做完后，思考和工具调用收起多少。
 * 只定「默认」：每一行照旧能单独点开或收起，点过的以人点的为准。
 * 档位与 settings.rs KNOWN_CHAT_PROCESS 同表（tests/chat-process.test.ts 对账）
 */
export const CHAT_PROCESS_LEVELS = ["compact", "thinking", "full"] as const;
export type ChatProcessLevel = (typeof CHAT_PROCESS_LEVELS)[number];
export const CHAT_PROCESS_LABEL: Record<ChatProcessLevel, string> = {
  compact: "收起",
  thinking: "显示思考",
  full: "全部展开",
};

export function normalizeChatProcess(v: unknown): ChatProcessLevel {
  return CHAT_PROCESS_LEVELS.find((l) => l === v) ?? "compact";
}

/** 过程里各种行默认是不是开着：turn = 整轮过程，thinking = 思考正文，detail = 工具的输入输出 */
export function processOpenByDefault(level: ChatProcessLevel, what: "turn" | "thinking" | "detail"): boolean {
  if (level === "full") return true;
  return level === "thinking" && what !== "detail";
}

/** 展开状态：点开过的、点收起过的各记一份，其余按默认 */
export interface OpenState {
  opened: ReadonlySet<string>;
  closed: ReadonlySet<string>;
}
export const EMPTY_OPEN_STATE: OpenState = { opened: new Set(), closed: new Set() };

export function isOpen(s: OpenState, key: string, byDefault = false): boolean {
  return s.opened.has(key) || (byDefault && !s.closed.has(key));
}

export function setOpen(s: OpenState, keys: readonly string[], open: boolean): OpenState {
  const opened = new Set(s.opened);
  const closed = new Set(s.closed);
  for (const k of keys) {
    (open ? opened : closed).add(k);
    (open ? closed : opened).delete(k);
  }
  return { opened, closed };
}
