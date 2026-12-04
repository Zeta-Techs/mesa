/**
 * 项目助手常驻侧栏（2026-11-05 用户拍板「右侧常驻侧栏」）的纯逻辑：宽度夹紧、够不够宽常驻、提问时「用户此刻在看哪」。
 * 宿主 ProjectAssistantHost 量主区宽度、读 store，这里只算；配 tests/assistant-dock.test.ts。
 */
import { PROJECT_AGENTS_LABEL, projectTaskLabel, type ProjectSurfaceTab } from "./project-surface.ts";
import { pathKey, samePath } from "./path-utils.ts";
import { projectOfCwd } from "./start-page.ts";
import type { ProjectKind } from "./project-kind.ts";

export const ASSISTANT_WIDTH_DEFAULT = 420;
export const ASSISTANT_WIDTH_MIN = 340;
export const ASSISTANT_WIDTH_MAX = 640;
/** 常驻时主区至少还要留这么宽，不然退回浮层抽屉（页面被挤得没法看） */
export const DOCK_MIN_MAIN_PX = 720;
export const ASSISTANT_WIDTH_KEY = "ccode.assistant.width";
/** 最近一次成功打开过项目助手的团项目路径，供快捷键与顶栏快速回找 */
export const LAST_ASSISTANT_PROJECT_KEY = "ccode.assistant.lastProject";

/** 拖出来的宽度夹进 340–640；负数 = 双击恢复默认 */
export function clampAssistantWidth(width: number): number {
  if (!Number.isFinite(width) || width < 0) return ASSISTANT_WIDTH_DEFAULT;
  return Math.round(Math.min(ASSISTANT_WIDTH_MAX, Math.max(ASSISTANT_WIDTH_MIN, width)));
}

/** 主区（加上侧栏现在占的宽）减去侧栏宽，还够不够看 */
export function canDockAssistant(mainWithDock: number, width: number): boolean {
  return mainWithDock - width >= DOCK_MIN_MAIN_PX;
}

const PAGE_LABEL: Record<string, string> = {
  workbench: "专家团",
  workspaces: "项目页",
  terminal: "对话页",
  sessions: "对话管理",
  stats: "用量页",
  settings: "设置页",
  profiles: "连接页",
  skills: "技能页",
  mcp: "MCP 页",
};

function tabLabel(tab: ProjectSurfaceTab, workMode: string | null | undefined): string {
  if (tab === "group") return "项目群";
  if (tab === "tasks") return projectTaskLabel(workMode);
  if (tab === "schedules") return "定时任务";
  if (tab === "files") return "文件";
  return PROJECT_AGENTS_LABEL;
}

/**
 * 提问时附上的「用户此刻在看哪」：「项目页 · HER催化综述 ·「定时任务」页签」「工作台」。
 * 只在看的就是这个项目时写页签与聚焦的步骤；看着别的项目时写明是别的项目，免得 AI 把截图当成这个项目的
 */
export function assistantWhere(input: {
  page: string;
  assistantProject: string;
  /** 项目页此刻展示的项目（store.contextLabel）；不在项目页时可能是上次看的 */
  viewing: { project: string; samePath: boolean; step: string | null } | null;
  tab: ProjectSurfaceTab | null;
  workMode?: string | null;
}): string {
  const page = PAGE_LABEL[input.page] ?? input.page;
  if (input.page !== "workspaces" || !input.viewing) return page;
  if (!input.viewing.samePath) return `${page} · 别的项目「${input.viewing.project}」（不是正在问的「${input.assistantProject}」）`;
  const parts = [page, `「${input.viewing.project}」`];
  if (input.tab) parts.push(`「${tabLabel(input.tab, input.workMode)}」页签`);
  if (input.viewing.step) parts.push(`聚焦在步骤「${input.viewing.step}」`);
  return parts.join(" · ");
}

/**
 * 快捷键 / 命令面板「项目助手」问哪个项目（2026-11-08 兼容入口；新调用优先用 resolveAssistantTarget）：
 * 项目页上次看的那个；没看过时只有一个项目就是它；都没有返回 null。
 */
export function assistantShortcutTarget(viewing: string | null | undefined, projectPaths: readonly string[]): string | null {
  if (viewing) return viewing;
  return projectPaths.length === 1 ? projectPaths[0] : null;
}

export interface ResolveAssistantTargetInput {
  page: string;
  /** 项目页此刻/上次看的项目路径 */
  viewingPath: string | null | undefined;
  /** 对话页当前聚焦标签的工作目录 */
  activeTabCwd?: string | null;
  /** 最近一次成功打开过项目助手的团项目路径 */
  lastAssistantPath?: string | null;
  /** 上次进过的项目路径（LAST_PROJECT_KEY） */
  lastProjectPath?: string | null;
  /** 全部已登记项目路径 */
  projectPaths: readonly string[];
  /** 各项目类型（pathKey → ProjectKind）；缺省视为未知，不按纯对话排除 */
  projectKinds?: Readonly<Record<string, ProjectKind>>;
  isWindows?: boolean;
}

export interface AssistantTargetResolution {
  /** 命中的团项目路径；多个团项目且无历史记录时为 null */
  path: string | null;
  /** 当前所在上下文是否明确对应这个团项目（或在唯一团项目场景下无须挑选） */
  direct: boolean;
  /** 全部可用项目助手的团项目（已过滤纯对话文件夹，去重保序） */
  teamProjects: string[];
  /** 命中来源或未命中原因 */
  reason:
    | "active-chat"
    | "viewing"
    | "last-assistant"
    | "last-project"
    | "sole-team"
    | "pick-team"
    | "no-team"
    | "no-project";
}

/**
 * 统一解析「问项目助手」该问哪个团项目（2026-12-04 修复跳转）：
 * 1. 先排掉纯对话文件夹（projectKinds === "chat" 没有项目助手）；
 * 2. 对话页正在某个团项目里聊 → 直接问它；项目页正在看某个团项目 → 直接问它；
 * 3. 只有一个团项目 → 无论此刻在哪个页面都直接问它；
 * 4. 多个团项目但不在其中任何一个里 → 按「项目页看过 → 上次问过 → 上次进过」给出推荐，
 *    同时把 direct 标为 false，方便顶栏按钮先弹小列表让用户选、快捷键则秒开推荐项而不误跳到专家团页。
 */
export function resolveAssistantTarget(input: ResolveAssistantTargetInput): AssistantTargetResolution {
  const isWindows = input.isWindows ?? false;
  const seen = new Set<string>();
  const allProjects: string[] = [];
  for (const p of input.projectPaths) {
    const trimmed = p.trim();
    if (!trimmed) continue;
    const key = pathKey(trimmed, isWindows);
    if (seen.has(key)) continue;
    seen.add(key);
    allProjects.push(trimmed);
  }
  if (allProjects.length === 0) {
    return { path: null, direct: false, teamProjects: [], reason: "no-project" };
  }
  const teamProjects = allProjects.filter(
    (p) => input.projectKinds?.[pathKey(p, isWindows)] !== "chat",
  );
  if (teamProjects.length === 0) {
    return { path: null, direct: false, teamProjects: [], reason: "no-team" };
  }
  const findTeam = (candidate: string | null | undefined): string | null => {
    if (!candidate?.trim()) return null;
    return teamProjects.find((p) => samePath(p, candidate, isWindows)) ?? null;
  };

  if (input.page === "terminal" && input.activeTabCwd?.trim()) {
    const hit = projectOfCwd(input.activeTabCwd, teamProjects, isWindows);
    if (hit) return { path: hit, direct: true, teamProjects, reason: "active-chat" };
  }
  if (input.page === "workspaces") {
    const hit = findTeam(input.viewingPath);
    if (hit) return { path: hit, direct: true, teamProjects, reason: "viewing" };
  }
  if (teamProjects.length === 1) {
    return { path: teamProjects[0], direct: true, teamProjects, reason: "sole-team" };
  }

  const fromViewing = findTeam(input.viewingPath);
  if (fromViewing) return { path: fromViewing, direct: false, teamProjects, reason: "viewing" };
  const fromLastAssistant = findTeam(input.lastAssistantPath);
  if (fromLastAssistant) return { path: fromLastAssistant, direct: false, teamProjects, reason: "last-assistant" };
  const fromLastProject = findTeam(input.lastProjectPath);
  if (fromLastProject) return { path: fromLastProject, direct: false, teamProjects, reason: "last-project" };

  return { path: null, direct: false, teamProjects, reason: "pick-team" };
}

/** 路径取展示用项目名（末段目录名） */
export function assistantProjectDisplayName(projectPath: string): string {
  return projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;
}

/** 问答记录按天分隔的标签（本机时区）：今天 / 昨天 / 同年「11月6日 周四」/ 跨年带年份 */
export function assistantDayLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return "今天";
  if (diff === 1) return "昨天";
  const week = "日一二三四五六"[d.getDay()];
  const md = `${d.getMonth() + 1}月${d.getDate()}日 周${week}`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

/** 两条记录是不是同一天（本机时区）：分隔线只在换天时画 */
export function sameLocalDay(a: string, b: string): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}
