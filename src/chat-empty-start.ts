/**
 * 聊天空态纯逻辑（2026-10-17 居中版式；2026-12-04 用户拍板取消输入框下方整排起手胶囊，
 * 保持新会话界面干净，仅保留问候、目录类型识别与恢复占位提示）。
 */
import { samePath } from "./path-utils.ts";
import { isScratchCwd } from "./quick-chat.ts";
import { normalizeWorkMode, type WorkMode } from "./work-mode.ts";

export type StarterContext = WorkMode | "general";

/** 「~」与空串展开成家目录，其余原样 */
export function resolveChatCwd(cwd: string | null | undefined, home: string): string {
  const raw = (cwd ?? "").trim();
  if (!raw || raw === "~") return home;
  if (raw.startsWith("~/") && home) return `${home.replace(/[\\/]+$/, "")}/${raw.slice(2)}`;
  return raw;
}

/** 目录属于哪类：已登记项目按其工作方式；家目录 / 随手聊目录 / 未登记目录给通用 */
export function starterContextFor(
  cwd: string,
  projects: readonly { path: string; workMode?: string | null }[],
  isWindows = false,
): StarterContext {
  if (!cwd || isScratchCwd(cwd, isWindows)) return "general";
  const hit = projects.find((p) => samePath(p.path, cwd, isWindows));
  return hit ? normalizeWorkMode(hit.workMode) : "general";
}

/** 空态问候（2026-10-17 用户选定「品牌标志 + 问候」）：只按时段，不写身份、不重复输入框占位 */
export function chatGreeting(hour: number): string {
  if (hour >= 5 && hour < 11) return "早上好";
  if (hour >= 11 && hour < 13) return "中午好";
  if (hour >= 13 && hour < 18) return "下午好";
  if (hour >= 18 && hour < 23) return "晚上好";
  return "夜深了";
}

