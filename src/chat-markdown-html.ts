import { Marked } from "marked";
import { isProseCodeSpan, isTightCodeSpan } from "./chat-reply";
import { sanitizeDocumentHtml } from "./document-html";
import { chatMathExtensions } from "./md-math";
import { rewriteMdImageHtml } from "./reader";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 聊天正文专用 Marked 实例（ChatMarkdown 与流式预览 StreamingMarkdown 共用）：
 * 原始 HTML 一律转义防追踪像素/外泄、开启 GFM 与单换行 breaks、反引号中文短语不当代码排、支持行内/块级公式。
 */
export const chatMarked = new Marked({ gfm: true, breaks: true, async: false });
chatMarked.use({
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    codespan({ text }) {
      if (isProseCodeSpan(text)) return `<span class="md-code-prose">${escapeHtml(text)}</span>`;
      // 短的标识符（`chat-quota`、`main`、`5h`）整体换行：浏览器会在连字符后断开，底块被拆成两截
      if (isTightCodeSpan(text)) return `<code class="md-code-nowrap">${escapeHtml(text)}</code>`;
      return false;
    },
  },
  extensions: chatMathExtensions,
});

/**
 * 已编译聊天 Markdown HTML 的有界 LRU 缓存（2026-12-11）：
 * 长对话开启虚拟窗口后，上下滑动会卸载并重挂历史消息；缓存命中直接跳过同步 marked + DOMPurify，
 * 同时流式冻结块落盘切到正式 ChatMarkdown 时也能直接复用同一份安全 HTML。
 */
const HTML_CACHE_MAX_ENTRIES = 500;
const HTML_CACHE_MAX_CHARS = 4 * 1024 * 1024;
const htmlCache = new Map<string, string>();
let htmlCacheChars = 0;

/** 聊天正文 Markdown → 安全 HTML（原始 HTML 转义 + http(s) 图占位防外泄，带 LRU 缓存） */
export function renderChatMarkdownHtml(md: string): string {
  const hit = htmlCache.get(md);
  if (hit !== undefined) {
    htmlCache.delete(md);
    htmlCache.set(md, hit);
    return hit;
  }
  const html = sanitizeDocumentHtml(rewriteMdImageHtml(chatMarked.parse(md) as string));
  const cost = md.length + html.length;
  if (cost <= HTML_CACHE_MAX_CHARS / 2) {
    htmlCache.set(md, html);
    htmlCacheChars += cost;
    while (
      htmlCache.size > 1 &&
      (htmlCache.size > HTML_CACHE_MAX_ENTRIES || htmlCacheChars > HTML_CACHE_MAX_CHARS)
    ) {
      const oldest = htmlCache.entries().next().value as [string, string] | undefined;
      if (!oldest) break;
      htmlCache.delete(oldest[0]);
      htmlCacheChars -= oldest[0].length + oldest[1].length;
    }
  }
  return html;
}
