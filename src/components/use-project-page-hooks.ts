/**
 * 三种团项目页共用的两个钩子（docs/design-team-project-shell.md §4.3）：
 * - useTodayProjectUsage：概况末尾「今天 N 段对话 · 约 $X」，沿用用量页的统计，每 2 分钟和 refreshKey 变了时重读；
 * - useEmbeddedAssistantSlot：项目助手嵌在页面中间时登记这个项目；别处「打开项目助手（并问一句）」打到这个项目时，
 *   store.openAssistant 不开浮层、改发 embeddedAskReq，这里收下转给中间那份（两份并排、一句问两遍都不会发生，拍板第 67 条）。
 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { pollEvery } from "../polling";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, samePath } from "../path-utils";
import { todayProjectUsage, type TodayUsage } from "../project-group";
import type { UsageStatsDto } from "../types";
import type { AssistantAsk } from "./ProjectAssistantPanel";

/** 按项目路径缓存今日花费，跨项目群切换时首帧对齐目标项目（不带上一个项目的花费、也不等异步返回才突兀顶出） */
const todayUsageCache = new Map<string, TodayUsage | null>();

export function useTodayProjectUsage(projectPath: string, refreshKey: unknown): TodayUsage | null {
  const key = pathKey(projectPath, IS_WINDOWS);
  const [state, setState] = useState<{ key: string; value: TodayUsage | null }>(() => ({
    key,
    value: todayUsageCache.get(key) ?? null,
  }));
  useEffect(() => {
    let alive = true;
    const load = () =>
      invoke<UsageStatsDto>("get_usage_stats", { range: "today" })
        .then((stats) => {
          if (!alive) return;
          const next = todayProjectUsage(stats.byProject, projectPath, IS_WINDOWS);
          todayUsageCache.set(key, next);
          setState((prev) =>
            prev.key === key &&
            prev.value?.sessions === next?.sessions &&
            prev.value?.costUsd === next?.costUsd &&
            prev.value?.subscription === next?.subscription
              ? prev
              : { key, value: next },
          );
        })
        .catch(() => {
          if (!alive) return;
          todayUsageCache.set(key, null);
          setState((prev) => (prev.key === key && prev.value === null ? prev : { key, value: null }));
        });
    void load();
    const stopPoll = pollEvery(() => load(), 120_000);
    return () => {
      alive = false;
      stopPoll();
    };
  }, [key, projectPath, refreshKey]);
  return state.key === key ? state.value : (todayUsageCache.get(key) ?? null);
}

export function useEmbeddedAssistantSlot(
  projectPath: string,
  /** ask = 带着问题来的；null = 只是叫出项目助手（⌘J、「项目助手」入口）：宿主把中间对话切到前面 */
  onAsk: (ask: AssistantAsk | null) => void,
): void {
  // 项目页没在前台时（项目页常驻挂载）不登记：别的页叫出项目助手照旧是浮层
  const onProjectPage = useAppStore((s) => s.page === "workspaces");
  const setEmbeddedAssistantPath = useAppStore((s) => s.setEmbeddedAssistantPath);
  const req = useAppStore((s) => s.embeddedAskReq);
  const setReq = useAppStore((s) => s.setEmbeddedAskReq);
  useEffect(() => {
    if (!onProjectPage) return;
    setEmbeddedAssistantPath(projectPath);
    return () => {
      // 只撤自己登记的：换项目时新的那页可能已经登记
      const cur = useAppStore.getState().embeddedAssistantPath;
      if (cur && samePath(cur, projectPath, IS_WINDOWS)) setEmbeddedAssistantPath(null);
    };
  }, [onProjectPage, projectPath, setEmbeddedAssistantPath]);
  useEffect(() => {
    if (!req || !samePath(req.path, projectPath, IS_WINDOWS)) return;
    onAsk(req.question?.trim() ? { question: req.question, focus: req.focus ?? null, nonce: Date.now() } : null);
    setReq(null);
    // onAsk 由宿主每次渲染新建，不进依赖：只在请求本身变了时收一次
  }, [req, projectPath, setReq]);
}
