import { IS_MAC } from "./hotkeys.ts";

/**
 * 聊天输入框的发送键（设置 → 聊天，2026-12-24）：Enter 发送，或 ⌘/Ctrl+Enter 发送、Enter 换行。
 * 「停下当前这轮并立即发送」始终比发送键多按一个修饰键：前者 ⌘/Ctrl+Enter，后者 ⌘/Ctrl+Shift+Enter。
 * 档位与 settings.rs KNOWN_SEND_KEYS 同表（tests/send-key.test.ts 对账）
 */
export const SEND_KEYS = ["enter", "mod-enter"] as const;
export type SendKey = (typeof SEND_KEYS)[number];

export function normalizeSendKey(v: unknown): SendKey {
  return SEND_KEYS.find((k) => k === v) ?? "enter";
}

interface EnterEvent {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}

/** 这一下回车是什么意思；null = 不是发送（换行或别的键），交给输入框自己处理 */
export function composerEnterAction(e: EnterEvent, sendKey: SendKey, running: boolean): "send" | "immediate" | null {
  if (e.key !== "Enter") return null;
  const mod = e.metaKey || e.ctrlKey;
  if (sendKey === "enter") {
    if (e.shiftKey) return null;
    return mod && running ? "immediate" : "send";
  }
  if (!mod) return null;
  return e.shiftKey && running ? "immediate" : "send";
}

const MOD = IS_MAC ? "⌘" : "Ctrl+";

export const sendKeyLabel = (k: SendKey, mod = MOD): string => (k === "enter" ? "Enter" : `${mod}Enter`);
export const newlineKeyLabel = (k: SendKey): string => (k === "enter" ? "Shift+Enter" : "Enter");
export const immediateKeyLabel = (k: SendKey, mod = MOD): string =>
  k === "enter" ? `${mod}Enter` : `${mod}${mod === "⌘" ? "⇧" : "Shift+"}Enter`;

/** 按钮悬停说明：「Enter 发送 · Shift+Enter 换行」 */
export const sendKeyHint = (k: SendKey, mod = MOD): string =>
  `${sendKeyLabel(k, mod)} 发送 · ${newlineKeyLabel(k)} 换行`;

/** 排队说明里写的「Enter 也是」换成当前的发送键 */
export const withSendKey = (text: string, k: SendKey, mod = MOD): string =>
  text.replace("Enter 也是", `${sendKeyLabel(k, mod)} 也是`);
