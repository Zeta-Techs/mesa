/**
 * 无流程科研文献/笔记列表：展示名、编号、状态与过滤纯逻辑。
 */

import {
  normalizeTitle,
  noteLinkForPaper,
  paperIsIncluded,
  writtenNotes,
  type PaperNoteLink,
} from "./lit-watch.ts";

const DISPLAY_EXT = /\.(pdf|md|markdown|mdx|qmd|ris|bib|txt|csv|tsv|docx|xlsx)$/i;

/** 行上隐去类型后缀（左侧类型图标已按图形 + 识别色区分 PDF / 笔记），完整文件名留给 title */
export function displayFileTitle(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  const stripped = base.replace(DISPLAY_EXT, "");
  return stripped.trim() ? stripped : base;
}

export type LitReadState = "read" | "queued" | "accumulated" | "unread";

/** 双台账口径：已有笔记 > 已在精读清单（流程正典 included.md）> 已积累（积累清单 reading-list.md）> 未读 */
export function litReadState(
  hasNote: boolean,
  accumulated: boolean,
  included: boolean,
): LitReadState {
  if (hasNote) return "read";
  if (included) return "queued";
  if (accumulated) return "accumulated";
  return "unread";
}

/** 行上的状态字（未读不写）：文件页 PDF 行与资源列表同一套词 */
export const LIT_STATE_LABELS: Record<Exclude<LitReadState, "unread">, string> = {
  read: "已读",
  queued: "已在清单",
  accumulated: "已积累",
};

/** 一篇 PDF 的阅读状态：笔记配对、精读清单、积累清单三份事实合起来（非 PDF 恒为未读） */
export function pdfLitState(
  path: string,
  facts: {
    notes: readonly PaperNoteLink[];
    included: readonly { title: string }[];
    readingList: readonly { title: string }[];
  },
): LitReadState {
  if (!/\.pdf$/i.test(path)) return "unread";
  return litReadState(
    !!noteLinkForPaper(path, writtenNotes(facts.notes)),
    paperIsAccumulated(path, facts.readingList),
    paperIsIncluded(path, facts.included),
  );
}

export const LIT_STATUS_FILTERS: {
  id: "all" | LitReadState;
  label: string;
}[] = [
  { id: "all", label: "全部" },
  { id: "read", label: "已读" },
  { id: "queued", label: "已在清单" },
  { id: "accumulated", label: "已积累" },
  { id: "unread", label: "未读" },
];

/** 双台账文件行的白话显示名：积累账与流程正典一眼可分，其余走文件名 */
export function ledgerFileDisplayName(path: string): string | null {
  const norm = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm === "papers/reading-list.md") return "积累清单（我的精读候选）";
  if (norm === "papers/included.md") return "精读清单（流程）";
  return null;
}

/** 文献 PDF 是否已进积累清单（papers/reading-list.md）：文件名 stem 与条目标题规范化互相包含，
 *  与精读清单（lit-watch 的 paperIsIncluded）同一匹配口径 */
export function paperIsAccumulated(
  pdfPath: string,
  entries: readonly { title: string }[],
): boolean {
  const name = pdfPath.replace(/\\/g, "/").split("/").pop() ?? pdfPath;
  const stem = name.replace(/\.[^.]*$/, "");
  const n = normalizeTitle(stem);
  if (!n) return false;
  return entries.some((e) => {
    const t = normalizeTitle(e.title);
    if (!t) return false;
    if (n === t) return true;
    if (!(n.includes(t) || t.includes(n))) return false;
    const shorter = n.length < t.length ? n : t;
    return shorter.length >= 12;
  });
}

export function litRowMatches(
  title: string,
  path: string,
  state: LitReadState,
  query: string,
  filter: "all" | LitReadState,
): boolean {
  if (filter !== "all" && state !== filter) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const n = title.toLowerCase();
  const p = path.replace(/\\/g, "/").toLowerCase();
  return n.includes(q) || p.includes(q);
}

/** 未搜索时文献/笔记/数据先露这么多，底部「显示全部」 */
export const LIST_PREVIEW_CAP = 10;

/** 预览条按钮文案：展开后改「收起」，单位默认「篇」（文献/笔记），会话/雷达用「条」 */
export function listPreviewToggleLabel(
  revealed: boolean,
  hidden: number,
  unit = "篇",
): string {
  return revealed ? "收起" : `显示全部（还有 ${hidden} ${unit}）`;
}
