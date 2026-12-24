/**
 * 长任务 OS 通知的判定纯函数（P3）：与 DOM/Tauri 解耦，供 node --test 直接测。
 * 触发链路在 TerminalPage：watch 各标签 attention 跃迁 → 窗口未聚焦 → 去抖 → 发系统通知。
 * 「待确认」只要系统通知开着、窗口不在前面就发。「一轮做完」每回合都发生，默认不发，
 * 由用户在设置里选（2026-12-24，turnDoneNotify）。
 */

/** 会话尾部注意力状态（与 TabStatus.attention 同型） */
export type AttentionState = "done" | "working" | "confirm" | null;

/** 同一标签两次通知的最小间隔 */
export const NOTIFY_DEBOUNCE_MS = 30_000;

/**
 * 注意力跃迁判定：非待确认 → 待确认时返回 true。
 * prev 为 undefined 表示标签首次出现（基线），一律不通知，防标签创建误报。
 */
export function attentionTransition(
  prev: AttentionState | undefined,
  next: AttentionState,
): boolean {
  if (prev === undefined) return false;
  return next === "confirm" && prev !== "confirm";
}

/** 一轮做完时要不要通知。档位与 settings.rs KNOWN_TURN_DONE_NOTIFY 同表（tests/notify.test.ts 对账） */
export const TURN_DONE_NOTIFY = ["off", "unfocused", "always"] as const;
export type TurnDoneNotify = (typeof TURN_DONE_NOTIFY)[number];
export const TURN_DONE_NOTIFY_LABEL: Record<TurnDoneNotify, string> = {
  off: "不提醒",
  unfocused: "离开窗口时",
  always: "始终",
};

export function normalizeTurnDoneNotify(v: unknown): TurnDoneNotify {
  return TURN_DONE_NOTIFY.find((k) => k === v) ?? "off";
}

/**
 * 这次状态变化该发哪种通知；null = 不发。focused = Mesa 窗口在前面。
 * 做完只认「运行中 → 已回复」：标签刚建立、从断线恢复、答完确认的那些变化都不算一轮做完。
 */
export function notifyKind(
  prev: AttentionState | undefined,
  next: AttentionState,
  turnDone: TurnDoneNotify,
  focused: boolean,
): "confirm" | "done" | null {
  if (attentionTransition(prev, next)) return focused ? null : "confirm";
  if (prev !== "working" || next !== "done" || turnDone === "off") return null;
  return turnDone === "always" || !focused ? "done" : null;
}

/**
 * 按标签去抖：lastAt 为上次发送时间（undefined = 从未发过）。
 * 距上次不足 windowMs 则抑制；恰好满 windowMs 放行。
 */
export function debounceAllows(
  lastAt: number | undefined,
  now: number,
  windowMs: number = NOTIFY_DEBOUNCE_MS,
): boolean {
  return lastAt === undefined || now - lastAt >= windowMs;
}

/** 通知标题：标签名优先，缺省回落 Agent 名 */
export function notifyTitle(tabTitle: string, agentLabel: string): string {
  return tabTitle ? `${agentLabel} · ${tabTitle}` : agentLabel;
}

/** 通知正文 */
export const NOTIFY_BODY = "等待你的确认";
export const NOTIFY_DONE_BODY = "这一轮结束了，可以回来看结果";
