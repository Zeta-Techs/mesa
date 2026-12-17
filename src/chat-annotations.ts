//! 聊天待发批注池纯逻辑与按对话隔离的轻量状态库（tests/chat-annotations.test.ts）。
//! 统一承接右侧文档（Markdown / 代码 / 纯文本 / PDF）划选批注与后续图片原位框选批注：
//! - 每条批注记下文件来源、行号/页码、摘录原文、用户意见（及图片区域坐标与烘焙图路径）；
//! - 汇总显示在聊天输入框上方的「N 条批注」折叠条，随消息结构化一次发给 AI；
//! - 同步为 Markdown 阅读态提供持久高亮来源，删除或发出后立即消掉高亮。

import { create } from "zustand";
import { samePath } from "./path-utils.ts";
import type { Mark } from "./image-markup.ts";

export interface ChatImageRegion {
  /** 框在原图中的像素坐标 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 原图像素宽高 */
  width: number;
  height: number;
}

export interface ChatAnnotation {
  id: string;
  kind: "text" | "image";
  /** 文件展示名（如 `user-guide.md`、`ChatComposer.tsx`、`paper.pdf`） */
  fileName: string;
  /** 文件绝对路径（便于点「定位」跳回原文件） */
  filePath?: string;
  /** 代码 / 文本起止行号（1-based，可选） */
  line?: number;
  endLine?: number;
  /** PDF 页码（1-based，可选） */
  page?: number;
  /** 被批注的原文摘录（或图片区域简述） */
  excerpt: string;
  /** 用户写下的修改或提问意见 */
  comment: string;
  /** 图片原位框选区域（供第 3 步图片原位批注接入） */
  region?: ChatImageRegion;
  /** 图片批注烘焙图路径 */
  markedPath?: string;
  createdAt: number;
}

export const EMPTY_ANNOTATIONS: readonly ChatAnnotation[] = [];

const MAX_EXCERPT_DEFAULT = 1200;

let seq = 1;
function nextAnnotationId(): string {
  seq += 1;
  return `ann-${Date.now().toString(36)}-${seq.toString(36)}`;
}

/** 构造一条文字类待发批注（Markdown / 代码 / 纯文本 / PDF 共用） */
export function makeTextAnnotation(opts: {
  excerpt: string;
  comment: string;
  fileName: string;
  filePath?: string;
  line?: number;
  endLine?: number;
  page?: number;
  maxExcerpt?: number;
}): ChatAnnotation {
  const raw = opts.excerpt.trim();
  const limit = opts.maxExcerpt ?? MAX_EXCERPT_DEFAULT;
  const excerpt = raw.length > limit ? `${raw.slice(0, limit)}…` : raw;
  return {
    id: nextAnnotationId(),
    kind: "text",
    fileName: opts.fileName,
    ...(opts.filePath ? { filePath: opts.filePath } : {}),
    ...(typeof opts.line === "number" && opts.line > 0 ? { line: opts.line } : {}),
    ...(typeof opts.endLine === "number" && opts.endLine > 0 ? { endLine: opts.endLine } : {}),
    ...(typeof opts.page === "number" && opts.page > 0 ? { page: opts.page } : {}),
    excerpt,
    comment: opts.comment.trim(),
    createdAt: Date.now(),
  };
}

/** 把原图像素框写成易懂的百分比位置描述（如「横向 18%–45%、纵向 32%–68%」） */
export function describeImageRegion(region: ChatImageRegion): string {
  if (region.width <= 0 || region.height <= 0) return "";
  const pct = (v: number, total: number) => Math.round((Math.min(total, Math.max(0, v)) / total) * 100);
  return `横向 ${pct(region.x, region.width)}%–${pct(region.x + region.w, region.width)}%、纵向 ${pct(region.y, region.height)}%–${pct(region.y + region.h, region.height)}%`;
}

/** 构造一条图片原位区域批注（右侧图片预览直接拖框生成） */
export function makeImageAnnotation(opts: {
  region: ChatImageRegion;
  comment: string;
  fileName: string;
  filePath: string;
}): ChatAnnotation {
  return {
    id: nextAnnotationId(),
    kind: "image",
    fileName: opts.fileName,
    filePath: opts.filePath,
    excerpt: describeImageRegion(opts.region),
    comment: opts.comment.trim(),
    region: opts.region,
    createdAt: Date.now(),
  };
}

/** 批注条与发给 AI 的来源位置标签（如 `user-guide.md`、`ChatComposer.tsx:120-135`、`paper.pdf · 第 3 页`） */
export function annotationLocationLabel(ann: Pick<ChatAnnotation, "fileName" | "line" | "endLine" | "page">): string {
  if (ann.page && ann.page > 0) return `${ann.fileName} · 第 ${ann.page} 页`;
  if (ann.line && ann.line > 0) {
    return ann.endLine && ann.endLine > ann.line
      ? `${ann.fileName}:${ann.line}-${ann.endLine}`
      : `${ann.fileName}:${ann.line}`;
  }
  return ann.fileName;
}

/** 折叠态单行摘要：文件位置 + 简短意见预览 */
export function annotationSummaryText(ann: ChatAnnotation): string {
  const loc = annotationLocationLabel(ann);
  const body = (ann.comment || ann.excerpt).replace(/\s+/g, " ").trim();
  if (!body) return loc;
  const short = body.length > 36 ? `${body.slice(0, 36)}…` : body;
  return `${loc} · “${short}”`;
}

/** 挑出属于当前文件的文字批注，用于在 Markdown 阅读态保持柔和蓝底高亮 */
export function textAnnotationsForFile(
  annotations: readonly ChatAnnotation[],
  filePath: string | null | undefined,
  fileName: string,
  isWindows = false,
): ChatAnnotation[] {
  return annotations.filter((ann) => {
    if (ann.kind !== "text" || !ann.excerpt) return false;
    if (ann.filePath && filePath) return samePath(ann.filePath, filePath, isWindows);
    return ann.fileName === fileName;
  });
}

/** 挑出属于当前图片文件的原位批注（附带 1-based 全局序号，图上编号与发给 AI 的序号严格一一对应） */
export function imageAnnotationsForFile(
  annotations: readonly ChatAnnotation[],
  filePath: string | null | undefined,
  fileName: string,
  isWindows = false,
): Array<{ annotation: ChatAnnotation; number: number }> {
  const out: Array<{ annotation: ChatAnnotation; number: number }> = [];
  annotations.forEach((ann, idx) => {
    if (ann.kind !== "image" || !ann.region) return;
    const hit = ann.filePath && filePath ? samePath(ann.filePath, filePath, isWindows) : ann.fileName === fileName;
    if (hit) out.push({ annotation: ann, number: idx + 1 });
  });
  return out;
}

/** 将待发批注与用户补充正文拼成发给 AI 的清晰指令 */
export function formatAnnotationsPayload(annotations: readonly ChatAnnotation[], draft: string): string {
  const trimmedDraft = draft.trim();
  if (annotations.length === 0) return trimmedDraft;
  const blocks = annotations.map((ann, idx) => {
    const loc = annotationLocationLabel(ann);
    if (ann.kind === "image") {
      const pos = ann.region ? describeImageRegion(ann.region) : ann.excerpt;
      const lines = [pos ? `${idx + 1}. 《${loc}》（图片框 ${idx + 1}：${pos}）` : `${idx + 1}. 《${loc}》`];
      if (ann.comment.trim()) lines.push(`   批注：${ann.comment.trim()}`);
      return lines.join("\n");
    }
    const lines = [`${idx + 1}. 《${loc}》`];
    if (ann.excerpt) {
      for (const line of ann.excerpt.split("\n")) lines.push(`   > ${line}`);
    }
    if (ann.comment.trim()) {
      lines.push(`   批注：${ann.comment.trim()}`);
    }
    return lines.join("\n");
  });
  const header = `请按以下 ${annotations.length} 条批注处理：`;
  const body = `${header}\n\n${blocks.join("\n\n")}`;
  return trimmedDraft ? `${body}\n\n${trimmedDraft}` : body;
}

/** 按图片路径分组汇总待烘焙的区域框（图上编号与 formatAnnotationsPayload 的全局 1-based 序号一一对应） */
export function groupImageAnnotationBoxes(
  annotations: readonly ChatAnnotation[],
  isWindows = false,
): Array<{ filePath: string; width: number; height: number; marks: Mark[] }> {
  const groups: Array<{ filePath: string; width: number; height: number; marks: Mark[] }> = [];
  annotations.forEach((ann, idx) => {
    if (ann.kind !== "image" || !ann.region || !ann.filePath) return;
    let group = groups.find((g) => samePath(g.filePath, ann.filePath!, isWindows));
    if (!group) {
      group = { filePath: ann.filePath, width: ann.region.width, height: ann.region.height, marks: [] };
      groups.push(group);
    }
    group.marks.push({
      kind: "box",
      n: idx + 1,
      x: ann.region.x,
      y: ann.region.y,
      w: ann.region.w,
      h: ann.region.h,
    });
  });
  return groups;
}

/** 提取图片类批注携带的烘焙图路径（去重保序），发消息时一并附上 */
export function annotationImagePaths(annotations: readonly ChatAnnotation[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const ann of annotations) {
    if (!ann.markedPath || seen.has(ann.markedPath)) continue;
    seen.add(ann.markedPath);
    out.push(ann.markedPath);
  }
  return out;
}

/** 从 localStorage 读取草稿时做容错清洗，丢掉损坏项 */
export function sanitizeStoredAnnotations(raw: unknown): ChatAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatAnnotation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<ChatAnnotation>;
    if (typeof obj.id !== "string" || !obj.id) continue;
    if (obj.kind !== "text" && obj.kind !== "image") continue;
    if (typeof obj.fileName !== "string" || !obj.fileName) continue;
    const excerpt = typeof obj.excerpt === "string" ? obj.excerpt : "";
    const comment = typeof obj.comment === "string" ? obj.comment : "";
    if (!excerpt && !comment) continue;
    out.push({
      id: obj.id,
      kind: obj.kind,
      fileName: obj.fileName,
      ...(typeof obj.filePath === "string" && obj.filePath ? { filePath: obj.filePath } : {}),
      ...(typeof obj.line === "number" && obj.line > 0 ? { line: obj.line } : {}),
      ...(typeof obj.endLine === "number" && obj.endLine > 0 ? { endLine: obj.endLine } : {}),
      ...(typeof obj.page === "number" && obj.page > 0 ? { page: obj.page } : {}),
      excerpt,
      comment,
      ...(obj.region && typeof obj.region === "object" ? { region: obj.region } : {}),
      ...(typeof obj.markedPath === "string" && obj.markedPath ? { markedPath: obj.markedPath } : {}),
      createdAt: typeof obj.createdAt === "number" ? obj.createdAt : 0,
    });
  }
  return out;
}

interface ChatAnnotationsState {
  byScope: Record<string, ChatAnnotation[]>;
  add: (scope: string, item: ChatAnnotation) => number;
  updateComment: (scope: string, id: string, comment: string) => void;
  updateRegion: (scope: string, id: string, region: ChatImageRegion) => void;
  remove: (scope: string, id: string) => void;
  clear: (scope: string) => void;
  restore: (scope: string, items: readonly ChatAnnotation[]) => void;
  hydrate: (scope: string, items: readonly ChatAnnotation[]) => void;
  replace: (scope: string, items: readonly ChatAnnotation[]) => void;
}

export const useChatAnnotationsStore = create<ChatAnnotationsState>((set, get) => ({
  byScope: {},
  add: (scope, item) => {
    const prev = get().byScope[scope] ?? [];
    const next = [...prev, item];
    set((s) => ({ byScope: { ...s.byScope, [scope]: next } }));
    return next.length;
  },
  updateComment: (scope, id, comment) => {
    const prev = get().byScope[scope];
    if (!prev || prev.length === 0) return;
    const trimmed = comment.trim();
    set((s) => ({
      byScope: {
        ...s.byScope,
        [scope]: prev.map((it) => (it.id === id ? { ...it, comment: trimmed } : it)),
      },
    }));
  },
  updateRegion: (scope, id, region) => {
    const prev = get().byScope[scope];
    if (!prev || prev.length === 0) return;
    const excerpt = describeImageRegion(region);
    set((s) => ({
      byScope: {
        ...s.byScope,
        [scope]: prev.map((it) => (it.id === id ? { ...it, region, excerpt } : it)),
      },
    }));
  },
  remove: (scope, id) => {
    const prev = get().byScope[scope];
    if (!prev || prev.length === 0) return;
    const next = prev.filter((it) => it.id !== id);
    set((s) => {
      if (next.length === 0) {
        const rest = { ...s.byScope };
        delete rest[scope];
        return { byScope: rest };
      }
      return { byScope: { ...s.byScope, [scope]: next } };
    });
  },
  clear: (scope) => {
    if (!(scope in get().byScope)) return;
    set((s) => {
      const rest = { ...s.byScope };
      delete rest[scope];
      return { byScope: rest };
    });
  },
  restore: (scope, items) => {
    if (items.length === 0) return;
    const prev = get().byScope[scope] ?? [];
    const seen = new Set(prev.map((it) => it.id));
    const merged = [...items.filter((it) => !seen.has(it.id)), ...prev];
    set((s) => ({ byScope: { ...s.byScope, [scope]: merged } }));
  },
  hydrate: (scope, items) => {
    if (items.length === 0) return;
    const cur = get().byScope[scope];
    if (cur && cur.length > 0) return;
    set((s) => ({ byScope: { ...s.byScope, [scope]: [...items] } }));
  },
  replace: (scope, items) => {
    set((s) => {
      if (items.length === 0) {
        if (!(scope in s.byScope)) return s;
        const rest = { ...s.byScope };
        delete rest[scope];
        return { byScope: rest };
      }
      return { byScope: { ...s.byScope, [scope]: [...items] } };
    });
  },
}));
