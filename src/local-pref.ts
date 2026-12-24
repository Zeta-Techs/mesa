import { useCallback, useSyncExternalStore } from "react";

/**
 * 本机偏好（localStorage 里的一个字符串）：同一项在两处能改时用，一处改了另一处当场跟着变。
 * 只管读写与通知，取值怎么解释由各自的 parse 函数定；读写失败按没存过处理。
 */
const listeners = new Set<() => void>();

export function readLocalPref(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeLocalPref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 存不进就只在这次有效的地方生效 */
  }
  for (const fn of [...listeners]) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useLocalPref(key: string): [string, (value: string) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => readLocalPref(key),
    () => "",
  );
  return [value, useCallback((next: string) => writeLocalPref(key, next), [key])];
}

/** 提交信息的风格偏好（自由文本，空 = 默认）：状态栏提交菜单与 设置 → AI 与 Agent 两处能改 */
export const COMMIT_STYLE_KEY = "ccode.commitStyle";
