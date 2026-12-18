/**
 * 主对话输入框诊断/追问预填轻量总线（T19d / R5，验收 A42、A43）：
 * - 项目助手桌面独立对话面板退场后，报错「问问为什么」、评审预读、快捷键与命令面板统一带入目标项目主对话，
 *   将整理好的问题与现场上下文预填进主对话输入框（绝不自动发送、零隐式收费调用）。
 */

import { pathKey } from "./path-utils.ts";

const pendingByProjectKey = new Map<string, string>();
const prefillListeners = new Set<() => void>();

export function requestMainChatPrefill(
  projectRoot: string,
  text: string,
  isWindows = false,
): void {
  const key = pathKey(projectRoot, isWindows);
  const trimmed = text.trim();
  if (!key || !trimmed) return;
  pendingByProjectKey.set(key, trimmed);
  for (const fn of prefillListeners) {
    fn();
  }
}

export function consumeMainChatPrefill(
  projectRoot: string,
  isWindows = false,
): string | null {
  const key = pathKey(projectRoot, isWindows);
  if (!key) return null;
  const val = pendingByProjectKey.get(key) ?? null;
  if (val !== null) {
    pendingByProjectKey.delete(key);
  }
  return val;
}

export function subscribeMainChatPrefill(listener: () => void): () => void {
  prefillListeners.add(listener);
  return () => {
    prefillListeners.delete(listener);
  };
}
