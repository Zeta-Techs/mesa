/**
 * 科研项目「高级流程编辑」按需展开请求轻量总线（T19b / R5）：
 * - 日常科研步骤推进已迁入主对话、右栏概览、任务书与清单；
 * - 用户从主对话顶栏「更多（⋯）→ 高级流程与项目设置」或「项目设置」点击进入时，
 *   记录一次性展开令牌，使项目管理页自动展开该科研项目的高级流程编辑器。
 */

import { pathKey } from "./path-utils.ts";

const pendingOpenKeys = new Set<string>();
const listeners = new Set<() => void>();

export function requestAdvancedFlowOpen(projectRoot: string, isWindows = false): void {
  const key = pathKey(projectRoot, isWindows);
  if (!key) return;
  pendingOpenKeys.add(key);
  for (const fn of listeners) {
    fn();
  }
}

export function consumeAdvancedFlowOpen(projectRoot: string, isWindows = false): boolean {
  const key = pathKey(projectRoot, isWindows);
  if (!key || !pendingOpenKeys.has(key)) return false;
  pendingOpenKeys.delete(key);
  return true;
}

export function subscribeAdvancedFlowOpen(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
