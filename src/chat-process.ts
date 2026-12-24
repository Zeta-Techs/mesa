/**
 * 过程详细程度（设置 → 聊天，2026-12-24）：思考和工具调用在页面上留多少，从少到多四档。
 * 只定「默认」：每一行照旧能单独点开或收起，点过的以人点的为准。
 * brief 另管进行中：不列步骤，只留底部那一行「正在做什么」；其余三档进行中都逐步列出。
 * 档位与 settings.rs KNOWN_CHAT_PROCESS 同表（tests/chat-process.test.ts 对账）
 */
import type { ContextMenuItem } from "./context-menu.ts";

export const CHAT_PROCESS_LEVELS = ["brief", "normal", "thinking", "full"] as const;
export type ChatProcessLevel = (typeof CHAT_PROCESS_LEVELS)[number];
export const CHAT_PROCESS_LABEL: Record<ChatProcessLevel, string> = {
  brief: "简洁",
  normal: "常规",
  thinking: "显示思考",
  full: "详尽",
};
/** 设置行里跟着所选档位换的一句说明 */
export const CHAT_PROCESS_HINT: Record<ChatProcessLevel, string> = {
  brief: "进行中只显示正在做什么，不列步骤；做完收成一行",
  normal: "进行中逐步列出；做完收成「已工作 2 分钟」一行",
  thinking: "做完后步骤留在页面上，思考正文直接可读",
  full: "在「显示思考」之上，再铺开每条命令的输出和每处改动",
};

export function normalizeChatProcess(v: unknown): ChatProcessLevel {
  return CHAT_PROCESS_LEVELS.find((l) => l === v) ?? "normal";
}

/** 过程里各种行默认是不是开着：turn = 整轮过程，thinking = 思考正文，detail = 工具的输入输出 */
export function processOpenByDefault(level: ChatProcessLevel, what: "turn" | "thinking" | "detail"): boolean {
  if (level === "full") return true;
  return level === "thinking" && what !== "detail";
}

/** 进行中也不列步骤（只留状态行与正文） */
export function hidesLiveSteps(level: ChatProcessLevel): boolean {
  return level === "brief";
}

/** 聊天标题 ⋯ 里的换档组：和设置里是同一项，改了对所有对话生效 */
export function chatProcessMenuItems(level: ChatProcessLevel, pick: (level: ChatProcessLevel) => void): ContextMenuItem[] {
  return [
    { separator: true },
    { header: "过程详细程度" },
    ...CHAT_PROCESS_LEVELS.map((l) => ({
      label: CHAT_PROCESS_LABEL[l],
      title: CHAT_PROCESS_HINT[l],
      checked: l === level,
      onSelect: () => pick(l),
    })),
  ];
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
