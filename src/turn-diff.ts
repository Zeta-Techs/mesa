/**
 * 每轮改动摘要卡（Turn Diff Card，Topic 4 / P1-B）纯逻辑：
 * 从已完成助手回合的 ProcessItem 列表中聚合本轮编辑 / 新建 / 删除的文件、
 * 合并同一文件的多处改动、统计 + / − 行数并生成供右侧预览/改动面板跳转的元数据。
 */
import type { ProcessItem, ProcessTool } from "./conversation-tools.ts";
import { normSep, pathKey, pathWithin, relativeUnder, stripVerbatim } from "./path-utils.ts";
import { activityFile, type DiffLine } from "./tool-activity.ts";
import type { GitFileDto } from "./types.ts";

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

export interface TurnDiffDetailEntry {
  text: string;
  binary: boolean;
  truncated: boolean;
}

export interface TurnDiffViewData {
  files: GitFileDto[];
  diffs: Record<string, TurnDiffDetailEntry>;
  /** 本轮内虽无行级工具记录，但当前工作区仍有实时 Git 改动的路径（改动面板可实时拉真实 diff） */
  livePaths: Set<string>;
  /** 实际拥有行级工具差异（非空占位）的路径 */
  hasRecordedDiff: Set<string>;
  totalAdd: number;
  totalDel: number;
}

/** 把本轮单文件的 DiffLine[] 转成 GitPanel DiffBody 可直接渲染的统一 diff 文本（带语义左条、行内高亮与批注） */
export function formatTurnFileDiffText(file: Pick<TurnFileChange, "diff" | "preview" | "edits">): string {
  if (!file.diff || file.diff.length === 0) {
    return "本轮仅记录了文件写入或修改，未附带行级差异内容。";
  }
  const hasRealLine = Boolean(file.preview?.line && file.preview.line > 0);
  const startLine = hasRealLine ? file.preview!.line! : 1;
  const note = hasRealLine
    ? file.edits > 1
      ? `本轮记录差异（共编辑 ${file.edits} 次）`
      : "本轮记录差异"
    : file.edits > 1
      ? `本轮修改片段（共编辑 ${file.edits} 次）`
      : "本轮修改片段";
  const lines: string[] = [`@@ -${startLine},1 +${startLine},1 @@ ${note}`];
  for (const l of file.diff) {
    if (l.op === "+") lines.push(`+${l.text}`);
    else if (l.op === "-") lines.push(`-${l.text}`);
    else if (l.op === "~") lines.push("…");
    else lines.push(` ${l.text}`);
  }
  return lines.join("\n");
}

/** 将聊天流「本轮改动」摘要转为右侧改动面板可直接渲染的只读视图（若文件仍在工作区，自动借用实时行数与真实 Git 差异） */
export function buildTurnDiffView(
  summary: TurnDiffSummary,
  cwd: string | null,
  isWindows = false,
  liveFiles: readonly GitFileDto[] = [],
): TurnDiffViewData {
  const same = (a: string, b: string) => pathKey(a, isWindows) === pathKey(b, isWindows);
  const files: GitFileDto[] = [];
  const diffs: Record<string, TurnDiffDetailEntry> = {};
  const livePaths = new Set<string>();
  const hasRecordedDiff = new Set<string>();
  const seen = new Set<string>();
  let totalAdd = 0;
  let totalDel = 0;
  for (const f of summary.files) {
    const rel =
      turnFileDiffPath(f, cwd, isWindows) ??
      normSep(f.dir ? `${f.dir}${f.name}` : f.name).replace(/^\.\//, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const live = liveFiles.find((lf) => same(lf.path, rel));
    const recorded = Boolean(f.diff && f.diff.length > 0);
    if (recorded) hasRecordedDiff.add(rel);
    if (live) livePaths.add(rel);
    const additions =
      f.added > 0 || f.removed > 0 ? f.added : (live?.additions ?? (f.added > 0 ? f.added : null));
    const deletions =
      f.added > 0 || f.removed > 0 ? f.removed : (live?.deletions ?? (f.removed > 0 ? f.removed : null));
    totalAdd += additions ?? 0;
    totalDel += deletions ?? 0;
    files.push({
      path: rel,
      status: live?.status ?? (f.kind === "write" ? "A" : f.kind === "delete" ? "D" : "M"),
      additions,
      deletions,
    });
    diffs[rel] = {
      text: formatTurnFileDiffText(f),
      binary: false,
      truncated: false,
    };
  }
  return { files, diffs, livePaths, hasRecordedDiff, totalAdd, totalDel };
}

/** 根据当前工作树未提交文件与请求路径，决定跳 live Git 还是切到「本轮改动」快照视图 */
export function resolveTurnDiffFocus(
  summary: TurnDiffSummary,
  cwd: string | null,
  liveFiles: readonly GitFileDto[],
  reqPath: string | null,
  isWindows = false,
):
  | { mode: "working"; files: GitFileDto[]; focusPath: string }
  | { mode: "turn"; view: TurnDiffViewData; openPaths: string[]; focusPath: string | null } {
  const same = (a: string, b: string) => pathKey(a, isWindows) === pathKey(b, isWindows);
  const view = buildTurnDiffView(summary, cwd, isWindows, liveFiles);
  if (reqPath) {
    const live = liveFiles.find((f) => same(f.path, reqPath));
    if (live) return { mode: "working", files: [live], focusPath: live.path };
    const snap = view.files.find((f) => same(f.path, reqPath)) ?? view.files[0] ?? null;
    return { mode: "turn", view, openPaths: snap ? [snap.path] : [], focusPath: snap?.path ?? null };
  }
  const matched = view.files
    .map((tf) => liveFiles.find((f) => same(f.path, tf.path)))
    .filter((f): f is GitFileDto => Boolean(f));
  if (view.files.length > 0 && matched.length === view.files.length) {
    return { mode: "working", files: matched, focusPath: matched[0]!.path };
  }
  // 只自动展开真正有差异内容（记录差异或实时工作区差异）的文件，绝不把空占位铺满一屏
  const meaningful = view.files.filter(
    (f) => view.hasRecordedDiff.has(f.path) || view.livePaths.has(f.path),
  );
  const focus = meaningful[0] ?? view.files[0] ?? null;
  return {
    mode: "turn",
    view,
    openPaths: (meaningful.length > 0 ? meaningful : focus ? [focus] : []).map((f) => f.path),
    focusPath: focus?.path ?? null,
  };
}

/** 构造 GitPanel diffCache 初始映射，点「审阅 / 对比」瞬间零闪烁呈现本轮差异 */
export function buildTurnDiffCache(
  view: TurnDiffViewData,
  paths: readonly string[],
): Record<
  string,
  {
    detail: TurnDiffDetailEntry | null;
    hunks: null;
    hunksStaged: false;
    loading: false;
    error: null;
    sig: string;
  }
> {
  const out: Record<
    string,
    {
      detail: TurnDiffDetailEntry | null;
      hunks: null;
      hunksStaged: false;
      loading: false;
      error: null;
      sig: string;
    }
  > = {};
  for (const p of paths) {
    const f = view.files.find((x) => x.path === p);
    const sig = f ? `${f.status}|${f.additions ?? ""}|${f.deletions ?? ""}` : "";
    out[p] = { detail: view.diffs[p] ?? null, hunks: null, hunksStaged: false, loading: false, error: null, sig };
  }
  return out;
}
