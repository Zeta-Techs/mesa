import { memo, useCallback, useLayoutEffect, useMemo, useRef, type MouseEvent, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { decorateCitations, linkFileRefs } from "../chat-inline-refs";
import { highlightCodeBlocks } from "../code-highlight";
import { IS_WINDOWS } from "../hotkeys";
import {
  completeStreamingMarkdown,
  splitPendingDisplayMath,
  splitStreamingMarkdownBlocks,
  streamingMarkdownBlockKeys,
} from "../live-markdown";
import { sliceStyledLines, type LiveStyledLine, type LiveStyledSpan } from "../live-reply";
import { decorateMdCodeBlocks, decorateMdTables, handleMdCodeCopyClick } from "../md-code-chrome";
import { hydrateMdImages } from "../md-image-hydrate";
import { preloadKatex, renderMathInto } from "../md-math";
import { previewRoot } from "../path-utils";
import { classifyMdHref, fileUrlToPath, mdHrefLine, resolveMdPath } from "../reader";
import { renderChatMarkdownHtml } from "../chat-markdown-html";
import { MesaCaret } from "./MesaMark";

export type LivePreviewOpenFile = (file: { path: string; root: string; line: number | null }) => void;

/**
 * 流式 Markdown 预览内的点击拦截（与 ChatMarkdown 同口径）：
 * - 代码复制按钮、点击公式整条选中、项目文件链接、本地图预览；
 * - 任何 `<a>` 外链 / 本地路径均 `preventDefault`，外链交系统浏览器 `openUrl`，绝不让 Tauri 主窗口原地跳走。
 */
function handleStreamingPreviewClick(
  e: MouseEvent<HTMLDivElement>,
  cwd?: string | null,
  onOpenFile?: LivePreviewOpenFile,
): void {
  if (handleMdCodeCopyClick(e.target)) return;
  const target = e.target as HTMLElement;
  const math = target.closest(".md-math");
  const selection = window.getSelection();
  if (math?.querySelector(".katex") && selection?.isCollapsed) {
    const range = document.createRange();
    range.selectNode(math);
    selection.removeAllRanges();
    selection.addRange(range);
    return;
  }
  const fileLink = target.closest<HTMLElement>(".md-file-link");
  if (fileLink?.dataset.fileAbs && cwd && onOpenFile) {
    const abs = fileLink.dataset.fileAbs;
    const rawLine = fileLink.dataset.fileLine ? Number(fileLink.dataset.fileLine) : null;
    const line = rawLine != null && Number.isFinite(rawLine) && rawLine >= 1 ? rawLine : null;
    onOpenFile({ path: abs, root: previewRoot(abs, cwd, IS_WINDOWS), line });
    return;
  }
  const img = target.closest("img");
  if (img?.dataset.ccodePath && cwd && onOpenFile) {
    const abs = img.dataset.ccodePath;
    onOpenFile({ path: abs, root: previewRoot(abs, cwd, IS_WINDOWS), line: null });
    return;
  }
  const a = target.closest("a");
  if (!a) return;
  const href = a.getAttribute("href") ?? "";
  if (!href) return;
  const line = mdHrefLine(href);
  const fromFileUrl = fileUrlToPath(href);
  if (fromFileUrl) {
    e.preventDefault();
    if (onOpenFile) {
      const fallbackRoot = fromFileUrl.replace(/[\\/][^\\/]+$/, "") || fromFileUrl;
      onOpenFile({
        path: fromFileUrl,
        root: cwd ? previewRoot(fromFileUrl, cwd, IS_WINDOWS) : fallbackRoot,
        line,
      });
    }
    return;
  }
  const kind = classifyMdHref(href);
  if (kind === "anchor") return;
  e.preventDefault();
  if (kind === "external" || kind === "other") {
    void openUrl(href).catch(() => {});
    return;
  }
  if (!cwd || !onOpenFile) return;
  const abs = resolveMdPath(`${cwd}/_`, href);
  onOpenFile({ path: abs, root: previewRoot(abs, cwd, IS_WINDOWS), line });
}

/** 找到表格里当前正在写的单元格（优先 tbody 末行最后一个非空 td；无数据行时取 thead 末个非空 th） */
function lastTableCaretCell(table: HTMLElement): HTMLElement | null {
  const pickFromRow = (row: Element | null): HTMLElement | null => {
    if (!row) return null;
    const cells = Array.from(row.children).filter(
      (c): c is HTMLElement => c.tagName === "TD" || c.tagName === "TH",
    );
    for (let i = cells.length - 1; i >= 0; i--) {
      if ((cells[i].textContent ?? "").trim().length > 0) return cells[i];
    }
    return cells[0] ?? null;
  };
  const bodyRows = table.querySelectorAll("tbody > tr");
  if (bodyRows.length > 0) {
    const cell = pickFromRow(bodyRows[bodyRows.length - 1]);
    if (cell) return cell;
  }
  const headRows = table.querySelectorAll("thead > tr");
  if (headRows.length > 0) {
    return pickFromRow(headRows[headRows.length - 1]);
  }
  return null;
}

/**
 * 找到渲染后 HTML 里最后一个适合挂行内光标的叶子块节点（如 p / li / h1-h6 / code / td / blockquote），
 * 跳过代码块头栏（.md-code-head）、公式容器（.md-math）与空元素（br / hr / img / svg / button）；
 * 遇到表格时精确落到最后一个非空单元格，避免插进空 tbody 或跳到最右空列。
 */
function lastCaretHost(root: HTMLElement): HTMLElement {
  let cur: HTMLElement = root;
  const SKIP_TAGS = new Set(["BR", "HR", "IMG", "SVG", "BUTTON", "INPUT", "THEAD"]);
  const WALK_TAGS = new Set([
    "DIV",
    "UL",
    "OL",
    "LI",
    "BLOCKQUOTE",
    "TABLE",
    "TBODY",
    "TR",
    "PRE",
    "P",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "TD",
    "TH",
    "CODE",
  ]);
  for (let depth = 0; depth < 12; depth++) {
    if (cur.tagName === "TABLE") {
      return lastTableCaretCell(cur) ?? root;
    }
    let picked: HTMLElement | null = null;
    for (let i = cur.children.length - 1; i >= 0; i--) {
      const child = cur.children[i] as HTMLElement;
      if (
        child.classList.contains("md-code-head") ||
        child.classList.contains("md-code-bar") ||
        child.classList.contains("ccode-live-caret") ||
        child.classList.contains("md-math")
      ) {
        continue;
      }
      if (SKIP_TAGS.has(child.tagName)) continue;
      if (WALK_TAGS.has(child.tagName)) {
        picked = child;
        break;
      }
    }
    if (!picked) break;
    cur = picked;
  }
  if (cur.tagName === "TABLE" || cur.tagName === "TBODY" || cur.tagName === "TR") {
    return root;
  }
  return cur;
}

const FrozenMdBlock = memo(function FrozenMdBlock({
  block,
  cwd,
  onOpenFile,
}: {
  block: string;
  cwd?: string | null;
  onOpenFile?: LivePreviewOpenFile;
}) {
  const html = useMemo(() => renderChatMarkdownHtml(block), [block]);
  const inner = useMemo(() => ({ __html: html }), [html]);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    hydrateMdImages(host, {
      fromFile: cwd ? `${cwd}/_` : null,
      cwdHint: cwd ?? null,
      allowHttps: false,
    });
    decorateMdCodeBlocks(host);
    decorateMdTables(host);
    void highlightCodeBlocks(host);
    void renderMathInto(host);
    void decorateCitations(host, cwd ?? null).then(() => (cwd ? linkFileRefs(host, cwd) : undefined));
  }, [html, cwd]);

  return (
    <div
      ref={ref}
      className="ccode-live-md-block"
      onClick={(e) => handleStreamingPreviewClick(e, cwd, onOpenFile)}
      dangerouslySetInnerHTML={inner}
    />
  );
});

function ActiveMdBlock({
  block,
  showCaret,
  light,
  cwd,
  onOpenFile,
}: {
  block: string;
  showCaret: boolean;
  light: boolean;
  cwd?: string | null;
  onOpenFile?: LivePreviewOpenFile;
}) {
  const pendingMath = useMemo(() => splitPendingDisplayMath(block), [block]);
  const completed = useMemo(
    () => (pendingMath ? pendingMath.before : completeStreamingMarkdown(block)),
    [block, pendingMath],
  );
  const html = useMemo(() => (completed ? renderChatMarkdownHtml(completed) : ""), [completed]);
  const inner = useMemo(() => ({ __html: html }), [html]);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    host.querySelectorAll(".ccode-live-caret").forEach((el) => el.remove());
    if (html) {
      decorateMdCodeBlocks(host);
      // 流式活跃表格暂不动态切换数字列右对齐，避免整列左右跳动；块冻结后（FrozenMdBlock）再补齐对齐
      decorateMdTables(host, { skipNumericAlign: true });
      void highlightCodeBlocks(host);
      void renderMathInto(host);
    }
    if (showCaret && html && !pendingMath) {
      const target = lastCaretHost(host);
      const caret = document.createElement("span");
      caret.setAttribute("aria-hidden", "true");
      caret.className = "ccode-caret-blink ccode-live-caret";
      if (light) caret.dataset.light = "";
      target.appendChild(caret);
    }
  }, [html, showCaret, light, pendingMath]);

  if (!html && !pendingMath) {
    return showCaret ? (
      <div className="ccode-live-md-block">
        <MesaCaret light={light} />
      </div>
    ) : null;
  }

  return (
    <>
      {html && (
        <div
          ref={ref}
          className="ccode-live-md-block"
          onClick={(e) => handleStreamingPreviewClick(e, cwd, onOpenFile)}
          dangerouslySetInnerHTML={inner}
        />
      )}
      {pendingMath && (
        <div className="md-math md-math-display md-math-streaming">
          {pendingMath.tex ? (
            <span>
              {pendingMath.tex}
              {showCaret && <MesaCaret light={light} />}
            </span>
          ) : (
            showCaret && <MesaCaret light={light} />
          )}
        </div>
      )}
    </>
  );
}

/**
 * 原生 / 结构化通道（Codex / Qwen / OpenCode / ACP / Claude 原生）流式 Markdown 实时渲染：
 * - 已写完的顶层块按内容稳定键由 FrozenMdBlock memo 冻结，补齐本地图水合、代码高亮、表格、公式、引用与文件链接；
 * - 末尾一块经 completeStreamingMarkdown / splitPendingDisplayMath 稳态渲染并同步复用已加载语言的高亮与预热后的 KaTeX，
 *   并在最后一个行内文本块末尾挂上 MesaCaret。
 */
export function StreamingMarkdown({
  text,
  showCaret,
  light,
  cwd,
  onOpenFile,
}: {
  text: string;
  showCaret: boolean;
  light: boolean;
  cwd?: string | null;
  onOpenFile?: LivePreviewOpenFile;
}) {
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const stableOpenFile = useCallback<LivePreviewOpenFile>((file) => {
    onOpenFileRef.current?.(file);
  }, []);
  // 文本一出现公式定界符立即预加载 KaTeX，公式闭合当帧即可同步渲染、不先闪原始 $...$
  if (text.includes("$") || text.includes("\\(") || text.includes("\\[")) {
    preloadKatex();
  }
  const blocks = useMemo(() => splitStreamingMarkdownBlocks(text), [text]);
  const completed = useMemo(() => blocks.slice(0, -1), [blocks]);
  const completedKeys = useMemo(() => streamingMarkdownBlockKeys(completed), [completed]);
  if (blocks.length === 0) {
    return showCaret ? (
      <div className="md-body md-chat ccode-live-md mb-2">
        <MesaCaret light={light} />
      </div>
    ) : null;
  }
  const tail = blocks[blocks.length - 1];
  return (
    <div className="md-body md-chat ccode-live-md mb-2">
      {completed.map((b, i) => (
        <FrozenMdBlock key={completedKeys[i]} block={b} cwd={cwd} onOpenFile={stableOpenFile} />
      ))}
      <ActiveMdBlock block={tail} showCaret={showCaret} light={light} cwd={cwd} onOpenFile={stableOpenFile} />
    </div>
  );
}

function renderSpan(span: LiveStyledSpan, key: number): ReactNode {
  let node: ReactNode = span.text;
  if (span.code) {
    node = <code>{node}</code>;
  }
  if (span.strike) {
    node = <del>{node}</del>;
  }
  if (span.italic) {
    node = <em>{node}</em>;
  }
  if (span.bold) {
    node = <strong>{node}</strong>;
  }
  const cls: string[] = [];
  if (span.underline) cls.push("ccode-live-underline");
  if (span.dim) cls.push("text-l3");
  if (span.accent) cls.push("ccode-live-accent");
  if (cls.length > 0) {
    return (
      <span key={key} className={cls.join(" ")}>
        {node}
      </span>
    );
  }
  return <span key={key}>{node}</span>;
}

type ScreenBlock =
  | { kind: "table"; lines: LiveStyledLine[] }
  | { kind: "code"; lines: LiveStyledLine[] }
  | { kind: "heading"; line: LiveStyledLine }
  | { kind: "line"; line: LiveStyledLine }
  | { kind: "gap" };

function groupScreenBlocks(lines: readonly LiveStyledLine[]): ScreenBlock[] {
  const blocks: ScreenBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.table) {
      const group: LiveStyledLine[] = [];
      while (i < lines.length && lines[i].table) {
        group.push(lines[i]);
        i++;
      }
      blocks.push({ kind: "table", lines: group });
      continue;
    }
    if (line.codeBlock) {
      const group: LiveStyledLine[] = [];
      while (i < lines.length && lines[i].codeBlock) {
        group.push(lines[i]);
        i++;
      }
      blocks.push({ kind: "code", lines: group });
      continue;
    }
    if (!line.text.trim()) {
      blocks.push({ kind: "gap" });
      i++;
      continue;
    }
    if (line.heading) {
      blocks.push({ kind: "heading", line });
      i++;
      continue;
    }
    blocks.push({ kind: "line", line });
    i++;
  }
  return blocks;
}

/**
 * 读屏来源（Claude Code / Kimi / Gemini / Grok / Antigravity CLI）的富文本流式预览：
 * 从 xterm 单元格还原粗体、斜体、删除线、下划线、标题、行内代码、代码块与等宽对齐的终端框线表格，
 * 复用 .md-chat 字体色阶，落盘切换成 ChatMarkdown 时不再从灰纯文本骤跳。
 */
export function LiveScreenPreview({
  styledLines,
  text,
  maxChars,
  showCaret,
  light,
}: {
  styledLines: readonly LiveStyledLine[] | null;
  text: string;
  maxChars: number;
  showCaret: boolean;
  light: boolean;
}) {
  const visible = useMemo(
    () => (styledLines && styledLines.length > 0 ? sliceStyledLines(styledLines, maxChars) : null),
    [styledLines, maxChars],
  );

  if (!visible || visible.length === 0) {
    return (
      <div className="ccode-chat-body mb-2 whitespace-pre-wrap break-words text-[var(--color-chat-text)]">
        {text}
        {showCaret && <MesaCaret light={light} />}
      </div>
    );
  }

  const blocks = groupScreenBlocks(visible);
  // 最后一个非空块的位置，用来把 MesaCaret 紧跟在最后一个字后面
  let lastContentIdx = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].kind !== "gap") {
      lastContentIdx = i;
      break;
    }
  }

  return (
    <div className="md-body md-chat ccode-chat-body ccode-live-screen mb-2">
      {blocks.map((b, bi) => {
        const isLast = bi === lastContentIdx;
        if (b.kind === "gap") {
          return <div key={bi} className="ccode-live-gap" aria-hidden="true" />;
        }
        if (b.kind === "table") {
          return (
            <pre key={bi} className="ccode-live-table">
              {b.lines.map((line, li) => (
                <span key={li} className="block">
                  {line.spans.map((sp, si) => renderSpan(sp, si))}
                  {isLast && li === b.lines.length - 1 && showCaret && <MesaCaret light={light} />}
                </span>
              ))}
            </pre>
          );
        }
        if (b.kind === "code") {
          return (
            <pre key={bi} className="ccode-live-codeblock">
              <code>
                {b.lines.map((line, li) => (
                  <span key={li} className="block">
                    {line.spans.map((sp, si) => renderSpan(sp, si))}
                    {isLast && li === b.lines.length - 1 && showCaret && <MesaCaret light={light} />}
                  </span>
                ))}
              </code>
            </pre>
          );
        }
        if (b.kind === "heading") {
          return (
            <div key={bi} className="ccode-live-heading">
              {b.line.spans.map((sp, si) => renderSpan(sp, si))}
              {isLast && showCaret && <MesaCaret light={light} />}
            </div>
          );
        }
        return (
          <div key={bi} className="ccode-live-line whitespace-pre-wrap break-words">
            {b.line.spans.map((sp, si) => renderSpan(sp, si))}
            {isLast && showCaret && <MesaCaret light={light} />}
          </div>
        );
      })}
      {lastContentIdx < 0 && showCaret && <MesaCaret light={light} />}
    </div>
  );
}
