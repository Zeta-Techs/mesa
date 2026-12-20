import type { SearchProjectScope } from "./cross-project-lit-reuse.ts";
import { pathWithin, samePath } from "./path-utils.ts";
import type { RunCaretState } from "./run-caret";

/**
 * 侧栏「搜索对话和项目」弹层的纯逻辑（2026-10-24 照 Claude 客户端）：
 * 不输入时列最近的对话；输入后先列命中的项目、再列命中的对话。
 * 匹配不分大小写，按空白拆词、每个词都要命中（标题 / 所在文件夹名 / 项目路径任一处）。
 */

export interface RailSearchChat<T> {
  /** agent + sessionId，去重用 */
  key: string;
  /** 侧栏同款短标题（去掉「MMDD|类型|」） */
  title: string;
  /** 完整标题：搜得到类型和日期 */
  fullTitle: string;
  /** 所在文件夹：项目名或「随手聊」 */
  folder: string;
  /** 可选：会话所属完整项目路径（用于同名项目精确隔离，避免仅按文件夹名误匹配） */
  projectPath?: string | null;
  updatedAt: string | null;
  state?: RunCaretState | null;
  /** 是否置顶（跨项目置顶或项目内置顶） */
  pinned?: boolean;
  /** 是否已归档会话 */
  archived?: boolean;
  /** 待发队列消息数 */
  queuedCount?: number;
  /** 待发队列是否已暂停 */
  queuePaused?: boolean;
  /** 是否处于已停止/中断未完态 */
  stopped?: boolean;
  data: T;
}

export interface RailSearchProject<T> {
  key: string;
  name: string;
  path: string;
  data: T;
}

export type RailSearchFilter =
  | "all"
  | "working"
  | "confirm"
  | "queued"
  | "stopped"
  | "pinned"
  | "archived"
  | "unread";

export type RailSearchHit<C, P> =
  | { kind: "chat"; item: RailSearchChat<C> }
  | { kind: "project"; item: RailSearchProject<P> };

/** 不输入时列多少段最近对话；输入后命中的对话最多列多少段 */
export const RAIL_SEARCH_RECENT = 50;
export const RAIL_SEARCH_MAX_CHATS = 100;

function tokensOf(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesAll(fields: string[], tokens: string[]): boolean {
  const hay = fields.map((f) => f.toLowerCase());
  return tokens.every((t) => hay.some((h) => h.includes(t)));
}

function byRecent<C>(a: RailSearchChat<C>, b: RailSearchChat<C>): number {
  return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
}

export function matchesRailChatFilter<C>(c: RailSearchChat<C>, filter: RailSearchFilter, hasQuery: boolean): boolean {
  const isArchived = Boolean(c.archived);
  switch (filter) {
    case "archived":
      return isArchived;
    case "all":
      // 无关键词默认列日常最近未归档对话；输入关键词时一并允许跨项目搜出已归档对话
      return hasQuery ? true : !isArchived;
    case "pinned":
      return !isArchived && Boolean(c.pinned);
    case "queued":
      return !isArchived && (c.queuedCount ?? 0) > 0;
    case "stopped":
      return !isArchived && Boolean(c.stopped || ((c.queuedCount ?? 0) > 0 && c.queuePaused));
    case "working":
    case "confirm":
    case "unread":
      return !isArchived && c.state === filter;
  }
}

function chatProjectPath<C>(c: RailSearchChat<C>): string | null {
  if (c.projectPath) return c.projectPath;
  const raw = (c.data as { cwd?: unknown; projectPath?: unknown } | null | undefined);
  if (typeof raw?.cwd === "string" && raw.cwd.trim()) return raw.cwd;
  if (typeof raw?.projectPath === "string" && raw.projectPath.trim()) return raw.projectPath;
  return null;
}

export function railChatInCurrentProject<C>(
  c: RailSearchChat<C>,
  opts?: { currentProjectRoot?: string | null; currentFolder?: string | null; isWindows?: boolean },
): boolean {
  const root = opts?.currentProjectRoot?.trim() || null;
  const cPath = chatProjectPath(c);
  if (root && cPath) {
    const win = Boolean(opts?.isWindows);
    return samePath(cPath, root, win) || pathWithin(cPath, root, win);
  }
  const curFolder = opts?.currentFolder?.trim().toLowerCase() || null;
  return curFolder ? c.folder.trim().toLowerCase() === curFolder : true;
}

export interface RailSearchOptions {
  /** 当前所在项目名（提供时，当前项目的标题与项目命中排在其他项目前面） */
  currentFolder?: string | null;
  /** 当前所在项目完整路径（优先用于精确隔离同名项目） */
  currentProjectRoot?: string | null;
  isWindows?: boolean;
  /** 搜索范围：`current_project` 仅查当前项目，`all_projects`（默认）查全部项目但当前项目优先 */
  scope?: SearchProjectScope;
}

export function railSearch<C, P>(
  chats: readonly RailSearchChat<C>[],
  projects: readonly RailSearchProject<P>[],
  query: string,
  filter: RailSearchFilter = "all",
  opts?: RailSearchOptions,
): RailSearchHit<C, P>[] {
  const tokens = tokensOf(query);
  const hasQuery = tokens.length > 0;
  const curFolder = opts?.currentFolder?.trim().toLowerCase() || null;
  const curRoot = opts?.currentProjectRoot?.trim() || null;
  const isWindows = Boolean(opts?.isWindows);
  const onlyCurrent = opts?.scope === "current_project" && Boolean(curRoot || curFolder);
  const seen = new Set<string>();
  const unique = chats.filter(
    (c) =>
      (!onlyCurrent || railChatInCurrentProject(c, opts)) &&
      matchesRailChatFilter(c, filter, hasQuery) &&
      !seen.has(c.key) &&
      (seen.add(c.key), true),
  );
  if (!hasQuery) {
    return [...unique]
      .sort(byRecent)
      .slice(0, RAIL_SEARCH_RECENT)
      .map((item) => ({ kind: "chat", item }));
  }
  const projectInCurrent = (p: RailSearchProject<P>) =>
    curRoot
      ? samePath(p.path, curRoot, isWindows)
      : Boolean(curFolder && p.name.trim().toLowerCase() === curFolder);
  const projectPool =
    filter === "all"
      ? onlyCurrent
        ? projects.filter(projectInCurrent)
        : projects
      : [];
  const projectHits = projectPool
    .filter((p) => matchesAll([p.name, p.path], tokens))
    // 当前项目最前，其次名字里就命中的排在只有路径命中的前面
    .map((p, i) => ({
      p,
      i,
      byCurrent: projectInCurrent(p) ? 0 : 1,
      byName: matchesAll([p.name], tokens) ? 0 : 1,
    }))
    .sort((a, b) => a.byCurrent - b.byCurrent || a.byName - b.byName || a.i - b.i)
    .map(({ p }) => ({ kind: "project" as const, item: p }));
  const chatHits = unique
    .filter((c) => matchesAll([c.fullTitle, c.folder], tokens))
    // 当前项目排最前，未归档排在已归档前面，标题命中排在仅文件夹命中前面，同档按最近
    .map((c) => ({
      c,
      byCurrent: (curRoot || curFolder) && railChatInCurrentProject(c, opts) ? 0 : 1,
      byArchived: c.archived ? 1 : 0,
      byTitle: matchesAll([c.fullTitle], tokens) ? 0 : 1,
    }))
    .sort(
      (a, b) =>
        a.byCurrent - b.byCurrent ||
        a.byArchived - b.byArchived ||
        a.byTitle - b.byTitle ||
        byRecent(a.c, b.c),
    )
    .slice(0, RAIL_SEARCH_MAX_CHATS)
    .map(({ c }) => ({ kind: "chat" as const, item: c }));
  return [...projectHits, ...chatHits];
}
