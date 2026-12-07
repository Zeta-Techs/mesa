import { wrapHtmlDocument } from "./html-preview.ts";

export interface VisualBlockSpec {
  kind: "html" | "svg";
  lang: string;
  title?: string;
  source: string;
  /** true = 默认展开交互预览（mesa-visual / html:preview / svg）；false = 默认展示源码并给出「交互预览」切换 */
  autoPreview: boolean;
}

export type VisualMarkdownSegment =
  | { kind: "markdown"; text: string }
  | { kind: "visual"; spec: VisualBlockSpec; raw: string };

const MAX_VISUAL_SOURCE_LEN = 512_000;

function extractHtmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>([\s\S]{1,100}?)<\/title>/i.exec(html);
  const t = m?.[1]?.replace(/\s+/g, " ").trim();
  return t || undefined;
}

function extractSvgTitle(svg: string): string | undefined {
  const m = /<title[^>]*>([\s\S]{1,100}?)<\/title>/i.exec(svg);
  const t = m?.[1]?.replace(/\s+/g, " ").trim();
  return t || undefined;
}

/** 判断普通 ```html 代码块是否属于完整的自包含可视化/交互页面（区别于两三行的标签片段） */
export function isPreviewableHtmlDocument(source: string): boolean {
  const trimmed = source.trim();
  if (trimmed.length < 60 || trimmed.length > MAX_VISUAL_SOURCE_LEN) return false;
  if (/^<!doctype\s+html/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) {
    return true;
  }
  // 片段形式但明确包含样式/脚本/画布/矢量/表格中的至少两类，说明是有意生成的交互/展示卡
  let signals = 0;
  if (/<style[\s>]/i.test(trimmed)) signals++;
  if (/<script[\s>]/i.test(trimmed)) signals++;
  if (/<canvas[\s>]/i.test(trimmed)) signals++;
  if (/<svg[\s>]/i.test(trimmed)) signals++;
  if (/<table[\s>]/i.test(trimmed)) signals++;
  return signals >= 2;
}

export function isStandaloneSvg(source: string): boolean {
  const trimmed = source.trim();
  if (trimmed.length < 30 || trimmed.length > MAX_VISUAL_SOURCE_LEN) return false;
  return /^(?:<\?xml[\s\S]*?\?>\s*)?<svg\b[\s\S]*<\/svg>\s*$/i.test(trimmed);
}

/** 解析围栏信息行与正文，识别可内嵌预览的交互 HTML / SVG 块 */
export function parseVisualFence(infoRaw: string, body: string): VisualBlockSpec | null {
  const info = infoRaw.trim();
  if (!info || body.trim().length === 0 || body.length > MAX_VISUAL_SOURCE_LEN) return null;
  const [rawLang, ...rest] = info.split(/\s+/);
  const lang = rawLang.toLowerCase();
  const explicitTitle = rest.join(" ").trim().slice(0, 100) || undefined;

  if (lang === "mesa-visual" || lang === "visual-html" || lang === "html:preview" || lang === "mesa-html") {
    const isSvg = isStandaloneSvg(body);
    return {
      kind: isSvg ? "svg" : "html",
      lang,
      title: explicitTitle ?? (isSvg ? extractSvgTitle(body) : extractHtmlTitle(body)),
      source: body,
      autoPreview: true,
    };
  }
  if (lang === "svg:preview" || lang === "mesa-svg" || lang === "svg") {
    if (!isStandaloneSvg(body)) return null;
    return {
      kind: "svg",
      lang,
      title: explicitTitle ?? extractSvgTitle(body),
      source: body,
      autoPreview: true,
    };
  }
  if (lang === "html" || lang === "htm") {
    if (!isPreviewableHtmlDocument(body)) return null;
    return {
      kind: "html",
      lang,
      title: explicitTitle ?? extractHtmlTitle(body),
      source: body,
      autoPreview: false,
    };
  }
  return null;
}

const FAST_VISUAL_FENCE_RE =
  /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*(?:mesa-visual|visual-html|html:preview|mesa-html|svg:preview|mesa-svg|svg|html|htm)(?:\s|$)/i;

/** 把普通 Markdown 按可预览的 HTML / SVG 围栏切分，遵循 CommonMark 嵌套围栏规则 */
export function splitVisualBlocks(text: string): VisualMarkdownSegment[] {
  if (!FAST_VISUAL_FENCE_RE.test(text)) return [{ kind: "markdown", text }];

  const lines = text.split("\n");
  const segments: VisualMarkdownSegment[] = [];
  let mdBuf: string[] = [];

  const flushMd = () => {
    if (mdBuf.length === 0) return;
    const chunk = mdBuf.join("\n");
    mdBuf = [];
    if (chunk.length > 0) segments.push({ kind: "markdown", text: chunk });
  };

  let inOtherFence: { char: string; len: number } | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (inOtherFence) {
      mdBuf.push(line);
      const closeRe = new RegExp(`^[ \\t]{0,3}${inOtherFence.char}{${inOtherFence.len},}[ \\t]*$`);
      if (closeRe.test(line)) inOtherFence = null;
      i++;
      continue;
    }

    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)$/.exec(line);
    if (!openMatch) {
      mdBuf.push(line);
      i++;
      continue;
    }

    const fenceStr = openMatch[1];
    const fenceChar = fenceStr[0];
    const fenceLen = fenceStr.length;
    const info = openMatch[2].trim();
    const firstWord = info.split(/\s+/)[0]?.toLowerCase() ?? "";
    const candidate =
      firstWord === "mesa-visual" ||
      firstWord === "visual-html" ||
      firstWord === "html:preview" ||
      firstWord === "mesa-html" ||
      firstWord === "svg:preview" ||
      firstWord === "mesa-svg" ||
      firstWord === "svg" ||
      firstWord === "html" ||
      firstWord === "htm";

    if (!candidate) {
      mdBuf.push(line);
      inOtherFence = { char: fenceChar, len: fenceLen };
      i++;
      continue;
    }

    const bodyLines: string[] = [];
    const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      if (closeRe.test(lines[j])) {
        closed = true;
        break;
      }
      bodyLines.push(lines[j]);
      j++;
    }

    if (!closed) {
      mdBuf.push(...lines.slice(i));
      break;
    }

    const rawFence = lines.slice(i, j + 1).join("\n");
    const spec = parseVisualFence(info, bodyLines.join("\n"));
    if (spec) {
      flushMd();
      segments.push({ kind: "visual", spec, raw: rawFence });
    } else {
      mdBuf.push(rawFence);
    }
    i = j + 1;
  }

  flushMd();
  return segments.length > 0 ? segments : [{ kind: "markdown", text }];
}

export interface VisualThemeVars {
  dark: boolean;
  bg: string;
  surface: string;
  text: string;
  muted: string;
  border: string;
  accent: string;
}

/** 拼装注入主题变量与安全高度回传脚本的沙箱文档（交由后端 mesa-html:// 协议以不透明源隔离渲染） */
export function buildVisualSandboxDocument(
  spec: VisualBlockSpec,
  bridgeId: string,
  theme: VisualThemeVars,
): string {
  const safeId = JSON.stringify(bridgeId);
  const baseStyle = `<style data-mesa-visual-theme>:root{color-scheme:${theme.dark ? "dark" : "light"};--mesa-bg:${theme.bg};--mesa-surface:${theme.surface};--mesa-text:${theme.text};--mesa-muted:${theme.muted};--mesa-border:${theme.border};--mesa-accent:${theme.accent};}html,body{margin:0;padding:0;box-sizing:border-box;background:transparent;color:var(--mesa-text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}body{padding:12px;}${spec.kind === "svg" ? "body{display:flex;align-items:center;justify-content:center;}svg{max-width:100%;height:auto;display:block;}" : ""}</style>`;
  const resizeScript = `<script data-mesa-visual-resize>(function(){var id=${safeId};var last=0;function send(){try{var b=document.body;var d=document.documentElement;var h=Math.max(b?b.scrollHeight:0,d?d.scrollHeight:0);if(h&&Math.abs(h-last)>2){last=h;window.parent.postMessage({type:"mesa-visual-height",id:id,height:h},"*");}}catch(e){}}window.addEventListener("load",send);if(typeof ResizeObserver!=="undefined"){new ResizeObserver(send).observe(document.documentElement);}setTimeout(send,60);setTimeout(send,300);})();</script>`;
  const doc = wrapHtmlDocument(spec.source);
  if (/<head[\s>]/i.test(doc)) {
    const withStyle = doc.replace(/<head([^>]*)>/i, `<head$1>${baseStyle}`);
    if (/<\/body>/i.test(withStyle)) {
      return withStyle.replace(/<\/body>/i, `${resizeScript}</body>`);
    }
    return `${withStyle}${resizeScript}`;
  }
  return `${baseStyle}${doc}${resizeScript}`;
}

/** 把对比表单元格解析为可用于数值排序的数字（支持百分号、货币符号、千分位、± 误差项） */
export function parseCompareSortNumber(cell: string): number | null {
  const cleaned = cell.trim().replace(/,/g, "");
  if (!cleaned) return null;
  const m = /^[¥$€£~≈<>≤≥]?\s*([+-]?\d+(?:\.\d+)?)(?:\s*(?:±|%|ms|s|min|h|kb|mb|gb|x|倍|分|元|美元))?/i.exec(cleaned);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function sortAndFilterCompareRows<T extends { cells: string[] }>(
  rows: readonly T[],
  query: string,
  sortCol: number | null,
  sortDir: "asc" | "desc",
): T[] {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? rows.filter((r) => r.cells.some((c) => c.toLowerCase().includes(q)))
    : [...rows];
  if (sortCol === null) return filtered;
  const dir = sortDir === "asc" ? 1 : -1;
  return filtered.sort((a, b) => {
    const ca = a.cells[sortCol] ?? "";
    const cb = b.cells[sortCol] ?? "";
    const na = parseCompareSortNumber(ca);
    const nb = parseCompareSortNumber(cb);
    if (na !== null && nb !== null) {
      return (na - nb) * dir;
    }
    return ca.localeCompare(cb, "zh-CN", { numeric: true }) * dir;
  });
}

export function compareToMarkdownTable(
  columns: readonly string[],
  rows: readonly { cells: readonly string[] }[],
): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const header = `| ${columns.map(esc).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${r.cells.map(esc).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

export function chartToCsv(
  labels: readonly string[],
  series: readonly { name: string; values: readonly number[] }[],
): string {
  const cell = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["标签", ...series.map((s) => s.name)].map(cell).join(",");
  const rows = labels.map((lbl, i) => [lbl, ...series.map((s) => s.values[i] ?? "")].map(cell).join(","));
  return [header, ...rows].join("\n");
}
