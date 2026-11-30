/**
 * 每轮改动摘要卡（Turn Diff Card，Topic 4 / P1-B）纯逻辑：
 * 从已完成助手回合的 ProcessItem 列表中聚合本轮编辑 / 新建 / 删除的文件、
 * 合并同一文件的多处改动、统计 + / − 行数并生成供右侧预览/改动面板跳转的元数据。
 */
import type { ProcessItem, ProcessTool } from "./conversation-tools.ts";
import { normSep, pathKey, pathWithin, relativeUnder, stripVerbatim } from "./path-utils.ts";
import { activityFile, type DiffLine } from "./tool-activity.ts";

export interface TurnFileChange {
  /** 归一化路径键（用于去重和 React key） */
  key: string;
  /** 原始路径（无路径时回落文件名） */
  path: string;
  /** 文件名 */
  name: string;
  /** 相对目录（带尾斜杠或空串） */
  dir: string | null;
  kind: "edit" | "write" | "delete";
  added: number;
  removed: number;
  /** 合并后的差异行（可能为 null，例如某些工具只报了文件写入未报内容） */
  diff: DiffLine[] | null;
  /** 本轮修改次数 */
  edits: number;
  /** 可用于 onOpenFile 的预览定位信息 */
  preview: { path: string; root: string; line: number | null } | null;
}

export interface TurnDiffSummary {
  files: TurnFileChange[];
  totalAdded: number;
  totalRemoved: number;
}

function countDiff(lines: readonly DiffLine[] | null): { added: number; removed: number } {
  if (!lines) return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.op === "+") added += 1;
    else if (l.op === "-") removed += 1;
  }
  return { added, removed };
}

function collectTools(items: readonly ProcessItem[]): ProcessTool[] {
  const out: ProcessTool[] = [];
  for (const item of items) {
    if (item.kind === "tool") out.push(item.tool);
    else if (item.kind === "explore") out.push(...item.tools);
  }
  return out;
}

/** 聚合一轮助手过程中的全部成功文件改动；没有文件改动返回 null */
export function summarizeTurnDiff(
  items: readonly ProcessItem[],
  cwd: string | null,
  isWindows = false,
): TurnDiffSummary | null {
  const tools = collectTools(items);
  const byKey = new Map<string, TurnFileChange>();
  const order: string[] = [];

  for (const t of tools) {
    if (t.status !== "ok") continue;
    const kind = t.activity.kind;
    if (kind !== "edit" && kind !== "write" && kind !== "delete") continue;
    const rawPath = t.activity.path || t.activity.target;
    if (!rawPath) continue;
    const key = pathKey(rawPath, isWindows);
    const fallbackCounts = countDiff(t.activity.diff);
    const added = t.activity.added ?? fallbackCounts.added;
    const removed = t.activity.removed ?? fallbackCounts.removed;
    const preview = activityFile(t.activity, cwd, isWindows);

    const existing = byKey.get(key);
    if (!existing) {
      const entry: TurnFileChange = {
        key,
        path: rawPath,
        name: t.activity.target || rawPath.split(/[\\/]/).pop() || rawPath,
        dir: t.activity.dir,
        kind,
        added,
        removed,
        diff: t.activity.diff ? [...t.activity.diff] : null,
        edits: 1,
        preview,
      };
      byKey.set(key, entry);
      order.push(key);
    } else {
      existing.edits += 1;
      existing.added += added;
      existing.removed += removed;
      if (kind === "delete") existing.kind = "delete";
      if (!existing.preview && preview) existing.preview = preview;
      if (t.activity.diff && t.activity.diff.length > 0) {
        if (existing.diff && existing.diff.length > 0) {
          existing.diff = [...existing.diff, { op: "~", text: "" }, ...t.activity.diff];
        } else {
          existing.diff = [...t.activity.diff];
        }
      }
    }
  }

  if (order.length === 0) return null;
  const files = order.map((k) => byKey.get(k)!);
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const f of files) {
    totalAdded += f.added;
    totalRemoved += f.removed;
  }
  return { files, totalAdded, totalRemoved };
}

function isAbsLikePath(p: string): boolean {
  const s = stripVerbatim(p);
  return s.startsWith("/") || s.startsWith("~") || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith("\\\\");
}

/** 计算「本轮改动」跳右侧改动面板用的仓库相对路径（正斜杠）；文件不在 cwd 内返回 null。 */
export function turnFileDiffPath(
  file: Pick<TurnFileChange, "path" | "preview">,
  cwd: string | null,
  isWindows = false,
): string | null {
  if (!cwd) return null;
  const candidate = file.preview?.path ?? file.path;
  if (!candidate) return null;
  if (pathWithin(candidate, cwd, isWindows)) {
    const rel = relativeUnder(candidate, cwd, isWindows);
    return rel && rel !== stripVerbatim(candidate) ? rel : null;
  }
  if (!isAbsLikePath(candidate)) {
    const rel = normSep(candidate).replace(/^\.\//, "");
    if (!rel || rel.split("/").includes("..")) return null;
    return rel;
  }
  return null;
}
