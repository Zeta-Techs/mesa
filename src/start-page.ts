/**
 * 「启动时进入」（设置 → 通用）的纯逻辑（2026-12-02 P1w §25.5 更新）：
 * 默认落点改为「上次待的地方」（项目群 / 负责人私聊 / 对话），还没有任何项目时落到「专家团」页
 * （推翻 2026-10 默认打开工作台）。
 * 存在 settings.startPage（后端 settings.rs KNOWN_START_PAGES 白名单，两边同步）；未知/旧页面 id 一律回落「上次待的地方」。
 */

import { pathWithin, samePath } from "./path-utils.ts";

export const START_PAGE_OPTIONS = [
  { id: "last-place", label: "上次待的地方" },
  { id: "workbench", label: "专家团" },
  { id: "last-chat", label: "上次的对话" },
  { id: "last-project", label: "上次的项目" },
  { id: "new-chat", label: "新对话" },
] as const;

export type StartPageId = (typeof START_PAGE_OPTIONS)[number]["id"];

/** 「上次的项目」= 最后看的那段对话所在的项目（App 维护） */
export const LAST_PROJECT_KEY = "ccode.lastProject";

/** 「上次待的地方」（P1w §25.5）：记最后停留的项目（含负责人私聊步骤序号）或对话页 */
export const LAST_PLACE_KEY = "ccode.lastPlace";

export type LastPlaceRecord =
  | { kind: "project"; path: string; ownerStepIndex?: number | null }
  | { kind: "chat" };

export function parseLastPlace(raw: string | null | undefined): LastPlaceRecord | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed?.kind === "chat") return { kind: "chat" };
    if (parsed?.kind === "project" && typeof parsed.path === "string" && parsed.path.trim()) {
      const idx =
        typeof parsed.ownerStepIndex === "number" &&
        Number.isInteger(parsed.ownerStepIndex) &&
        parsed.ownerStepIndex >= 0
          ? parsed.ownerStepIndex
          : null;
      return { kind: "project", path: parsed.path, ownerStepIndex: idx };
    }
    return null;
  } catch {
    return null;
  }
}

export function serializeLastPlace(place: LastPlaceRecord): string {
  return JSON.stringify(place);
}

/** 对话目录属于哪个已添加项目：落在多个里（项目套项目）取最深的那个；都不在返回 null（随手聊、主目录里的终端） */
export function projectOfCwd(
  cwd: string,
  projectPaths: readonly string[],
  isWindows = false,
): string | null {
  let best: string | null = null;
  for (const p of projectPaths) {
    if (pathWithin(cwd, p, isWindows) && (!best || p.length > best.length)) best = p;
  }
  return best;
}

export function normalizeStartPage(value: unknown): StartPageId {
  return START_PAGE_OPTIONS.some((o) => o.id === value)
    ? (value as StartPageId)
    : "last-place";
}

export type StartAction =
  /** 专家团页（原工作台位置） */
  | { kind: "workbench" }
  /** 运行页：重启后它只摆回上次正看着的那段（恢复占位，发一句才接回） */
  | { kind: "last-chat" }
  /** 项目页；path 为空 = 不指定，项目页按自己的默认选第一个；ownerStepIndex 有值则直达该负责人私聊 */
  | { kind: "project"; path: string | null; ownerStepIndex?: number | null }
  | { kind: "new-chat" };

/**
 * 去哪：
 * - `last-place`（默认）：还没有项目回专家团；否则回到上次待的地方（项目群 / 负责人私聊 / 对话），找不到则落第一个项目；
 * - `workbench`：专家团页；
 * - `last-chat`：有可恢复对话去运行页，否则回专家团；
 * - `last-project`：有项目回上次项目（或默认第一个），无项目回专家团；
 * - `new-chat`：直接新对话。
 */
export function resolveStartAction(
  value: unknown,
  ctx: {
    hasLastChat: boolean;
    lastProjectPath: string | null;
    projectPaths: readonly string[];
    lastPlace?: LastPlaceRecord | null;
    /** 路径比较方言（Windows 大小写与分隔符不敏感），调用方显式传入 */
    isWindows?: boolean;
  },
): StartAction {
  // 记下的路径可能与项目列表里的写法不同（大小写、分隔符、末尾斜杠），按同一路径找回列表里的那条
  const known = (path: string | null | undefined) =>
    path ? (ctx.projectPaths.find((p) => samePath(p, path, ctx.isWindows ?? false)) ?? null) : null;
  switch (normalizeStartPage(value)) {
    case "last-place": {
      if (ctx.projectPaths.length === 0) return { kind: "workbench" };
      const place = ctx.lastPlace ?? null;
      if (place?.kind === "chat") {
        if (ctx.hasLastChat) return { kind: "last-chat" };
      } else if (place?.kind === "project") {
        const path = known(place.path);
        if (path) {
          return {
            kind: "project",
            path,
            ...(place.ownerStepIndex != null ? { ownerStepIndex: place.ownerStepIndex } : {}),
          };
        }
      }
      const lastProject = known(ctx.lastProjectPath);
      if (lastProject) return { kind: "project", path: lastProject };
      if (ctx.hasLastChat) return { kind: "last-chat" };
      return { kind: "project", path: ctx.projectPaths[0] ?? null };
    }
    case "last-chat":
      return ctx.hasLastChat ? { kind: "last-chat" } : { kind: "workbench" };
    case "last-project": {
      if (ctx.projectPaths.length === 0) return { kind: "workbench" };
      return { kind: "project", path: known(ctx.lastProjectPath) };
    }
    case "new-chat":
      return { kind: "new-chat" };
    default:
      return { kind: "workbench" };
  }
}
