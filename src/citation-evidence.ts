/**
 * 稿件引用 → 原文摘录 / PDF 页 → 回到稿件原处（纯逻辑，tests/citation-evidence.test.ts）。
 * 登记的摘录在 `manuscript/evidence.json`，由后端 cite_evidence 按「同一份稿件、同一行、这一行现在还引用着它」
 * 判断是不是这一处的；这里只负责算出点的是第几行，以及把对不上的情况说清楚。
 */
import { createContext } from "react";
import { findCitations } from "./chat-cite.ts";

export interface CiteQuote {
  quote: string;
  page: number | null;
  file: string;
  line: number | null;
  here: boolean;
  stale: boolean;
  pdfPath: string | null;
}

export interface CiteEvidence {
  recorded: boolean;
  quotes: CiteQuote[];
  more: number;
  pdfPath: string | null;
  pdfChanged: boolean;
  notePath: string | null;
  root: string;
}

/** 从稿件跳去 PDF 的一次请求；from 用来原样回来 */
export interface EvidenceJump {
  pdfPath: string;
  root: string;
  page: number | null;
  quote: string | null;
  from: { path: string; root: string; line: number | null };
}

/** 能在同一处打开 PDF 并返回的宿主（运行页右栏）提供；没有时依据卡改用独立窗口打开 */
export const EvidenceJumpContext = createContext<((jump: EvidenceJump) => void) | null>(null);

/**
 * 点的是源文件第几行：在 [start, end) 这一块里找这个键的第 nth 处（0 起）。
 * 页面上的处数和源文对不上时（如代码里也写了同样的键）不猜，除非这一块里只有一行引用它。
 */
export function citationLineAt(
  source: string,
  key: string,
  block: { start: number; end: number | null },
  nth: number,
  shownCount: number,
): number | null {
  const lines = source.split(/\r\n?|\n/);
  const hits: number[] = [];
  const last = Math.min(block.end === null ? lines.length : block.end - 1, lines.length);
  for (let n = block.start; n <= last; n += 1) {
    for (const cite of findCitations(lines[n - 1] ?? "")) {
      for (const item of cite.items) if (item.key === key) hits.push(n);
    }
  }
  if (hits.length === shownCount) return hits[nth] ?? null;
  return new Set(hits).size === 1 ? hits[0]! : null;
}

/** 依据卡顶上那一句：有几条、对不对得上。没有记录就写没有记录 */
export function evidenceHeadline(ev: CiteEvidence, line: number | null): string {
  const here = ev.quotes.filter((q) => q.here).length;
  if (here === 1) return "这一处登记的原文摘录";
  if (here > 1) return `这一行登记了 ${here} 条摘录，请对照着选`;
  if (!ev.recorded) return "没有原文摘录记录";
  if (ev.quotes.length === 0) return "这篇文献没有登记原文摘录";
  return line === null
    ? "认不出点的是哪一行，下面是这篇文献登记过的摘录"
    : "这一处没有登记摘录，下面是这篇文献在别处登记的";
}

/** 一条摘录旁边的说明：登记在哪、还对不对得上 */
export function quoteWhere(q: CiteQuote): string {
  if (q.here) return "";
  const at = q.line === null ? q.file || "没有写登记位置" : `${q.file} 第 ${q.line} 行`;
  return q.stale ? `登记在 ${at}，那里现在已经没有这处引用` : `登记在 ${at}`;
}
