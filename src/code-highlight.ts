import type { LanguageFn } from "highlight.js";
import { isMermaidLanguage, languageFromCodeClass } from "./md-code-chrome.ts";

/**
 * 代码块语法高亮（聊天回复与笔记阅读共用，2026-10-21）。highlight.js 核心 + 科研常用的十几种语言，
 * 页面里真有写明语言的代码块才动态 import（不进主包）。只认围栏写明的语言、不猜：没写或不认识的原样不动。
 * hljs 自己转义正文，输出只有带 class 的 span；颜色在 App.css（.hljs-*，取主题强调色）。
 */

type Loader = () => Promise<{ default: LanguageFn }>;

const LANGUAGES: Record<string, Loader> = {
  python: () => import("highlight.js/lib/languages/python"),
  r: () => import("highlight.js/lib/languages/r"),
  julia: () => import("highlight.js/lib/languages/julia"),
  matlab: () => import("highlight.js/lib/languages/matlab"),
  latex: () => import("highlight.js/lib/languages/latex"),
  bash: () => import("highlight.js/lib/languages/bash"),
  shell: () => import("highlight.js/lib/languages/shell"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  json: () => import("highlight.js/lib/languages/json"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  ini: () => import("highlight.js/lib/languages/ini"),
  xml: () => import("highlight.js/lib/languages/xml"),
  css: () => import("highlight.js/lib/languages/css"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  sql: () => import("highlight.js/lib/languages/sql"),
  rust: () => import("highlight.js/lib/languages/rust"),
  go: () => import("highlight.js/lib/languages/go"),
  java: () => import("highlight.js/lib/languages/java"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  diff: () => import("highlight.js/lib/languages/diff"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
};

const ALIASES: Record<string, string> = {
  py: "python",
  python3: "python",
  jl: "julia",
  m: "matlab",
  tex: "latex",
  sh: "bash",
  zsh: "bash",
  console: "shell",
  ps1: "powershell",
  pwsh: "powershell",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  jsonc: "json",
  yml: "yaml",
  toml: "ini",
  html: "xml",
  svg: "xml",
  md: "markdown",
  rs: "rust",
  golang: "go",
  h: "c",
  "c++": "cpp",
  cc: "cpp",
  hpp: "cpp",
  patch: "diff",
  docker: "dockerfile",
  make: "makefile",
};

/** 围栏语言名 → 这里认的语言；不认识返回 null（原样显示，不猜） */
export function highlightLanguage(lang: string): string | null {
  const l = lang.trim().toLowerCase();
  if (!l) return null;
  const name = ALIASES[l] ?? l;
  return name in LANGUAGES ? name : null;
}

/** 超过这么长的代码块不高亮（逐字着色的 span 太多，滚动发沉） */
const MAX_CHARS = 60_000;

type HljsCore = typeof import("highlight.js").default;
let corePromise: Promise<HljsCore> | null = null;
let cachedCore: HljsCore | null = null;
const registered = new Map<string, Promise<void>>();
const loadedLanguages = new Set<string>();

async function ensureLanguage(name: string): Promise<HljsCore> {
  if (cachedCore && loadedLanguages.has(name)) return cachedCore;
  corePromise ??= import("highlight.js/lib/core").then((m) => {
    cachedCore = m.default as HljsCore;
    return cachedCore;
  });
  const hljs = await corePromise;
  let ready = registered.get(name);
  if (!ready) {
    ready = LANGUAGES[name]().then((m) => {
      hljs.registerLanguage(name, m.default);
      loadedLanguages.add(name);
    });
    registered.set(name, ready);
  }
  await ready;
  return hljs;
}

function applyHighlight(hljs: HljsCore, el: HTMLElement, name: string, text: string): void {
  const caret = el.querySelector<HTMLElement>(":scope > .ccode-live-caret");
  el.innerHTML = hljs.highlight(text, { language: name, ignoreIllegals: true }).value;
  if (caret) el.appendChild(caret);
  el.dataset.hl = "1";
}

/**
 * 给 host 里写明语言的 `pre > code` 上色（已上过的跳过）。
 * 语言已加载过时在当前微任务前同步上色（供流式 ActiveMdBlock 在 useLayoutEffect 绘制前直接完成，零闪烁）；
 * 首次加载某语言时异步加载，正文在 await 前快照，回来时节点已被换掉或内容变了就放弃，并保留末尾行内光标。
 */
export async function highlightCodeBlocks(host: HTMLElement): Promise<void> {
  const jobs = Array.from(host.querySelectorAll<HTMLElement>("pre > code"))
    .filter((el) => !el.dataset.hl)
    .map((el) => {
      const lang = languageFromCodeClass(el.className);
      const name = isMermaidLanguage(lang) ? null : highlightLanguage(lang);
      return { el, name, text: el.textContent ?? "" };
    })
    .filter((job): job is { el: HTMLElement; name: string; text: string } =>
      Boolean(job.name) && job.text.length <= MAX_CHARS,
    );
  const asyncJobs: Array<{ el: HTMLElement; name: string; text: string }> = [];
  for (const job of jobs) {
    if (cachedCore && loadedLanguages.has(job.name)) {
      try {
        applyHighlight(cachedCore, job.el, job.name, job.text);
      } catch {
        job.el.dataset.hl = "failed";
      }
    } else {
      job.el.dataset.hl = "pending";
      asyncJobs.push(job);
    }
  }
  for (const { el, name, text } of asyncJobs) {
    try {
      const hljs = await ensureLanguage(name);
      if (!el.isConnected || el.textContent !== text) continue;
      applyHighlight(hljs, el, name, text);
    } catch {
      el.dataset.hl = "failed";
    }
  }
}

/** 按文件路径扩展名或特殊文件名推断高亮语言（不认识返回 null） */
export function highlightLanguageForPath(path: string | undefined): string | null {
  if (!path) return null;
  const base = (path.split(/[\\/]/).pop() ?? path).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1);
  if (ext === "scss" || ext === "less") return "css";
  if (ext === "cjs" || ext === "mts" || ext === "cts") {
    return ext === "cjs" ? "javascript" : "typescript";
  }
  if (ext === "qmd" || ext === "mdx") return "markdown";
  if (ext === "jsonl" || ext === "ndjson") return "json";
  return highlightLanguage(ext);
}

/** 同步尝试高亮多行 diff 正文（仅当该语言已加载过时命中，保证零闪烁）；总字符超限跳过 */
export function highlightDiffLinesSync(path: string | undefined, texts: readonly string[]): string[] | null {
  const name = highlightLanguageForPath(path);
  if (!name || !cachedCore || !loadedLanguages.has(name)) return null;
  let total = 0;
  for (const t of texts) {
    total += t.length;
    if (total > MAX_CHARS) return null;
  }
  try {
    return texts.map((t) =>
      t ? cachedCore!.highlight(t, { language: name, ignoreIllegals: true }).value : "",
    );
  } catch {
    return null;
  }
}

/** 异步按需加载语言并高亮多行 diff 正文（复用 highlight.js 核心与语言缓存） */
export async function highlightDiffLines(
  path: string | undefined,
  texts: readonly string[],
): Promise<string[] | null> {
  const name = highlightLanguageForPath(path);
  if (!name) return null;
  let total = 0;
  for (const t of texts) {
    total += t.length;
    if (total > MAX_CHARS) return null;
  }
  try {
    const hljs = await ensureLanguage(name);
    return texts.map((t) =>
      t ? hljs.highlight(t, { language: name, ignoreIllegals: true }).value : "",
    );
  } catch {
    return null;
  }
}

/**
 * 在 hljs 输出的安全 HTML 中把纯文本偏移 [start, end) 包裹进 className 高亮 span，
 * 不破坏任何已有的 `<span class="hljs-*">` 嵌套标签，让语法高亮与行内增删高亮共存。
 */
export function wrapHtmlRange(html: string, start: number, end: number, className: string): string {
  if (start >= end || !html) return html;
  const openTag = `<span class="${className}">`;
  const closeTag = "</span>";
  let out = "";
  let pos = 0;
  let i = 0;
  while (i < html.length) {
    if (html[i] === "<") {
      const gt = html.indexOf(">", i);
      if (gt < 0) {
        out += html.slice(i);
        break;
      }
      out += html.slice(i, gt + 1);
      i = gt + 1;
      continue;
    }
    let chunk = "";
    let inRange = false;
    while (i < html.length && html[i] !== "<") {
      let token: string;
      if (html[i] === "&") {
        const semi = html.indexOf(";", i);
        if (semi > i && semi - i <= 10) {
          token = html.slice(i, semi + 1);
          i = semi + 1;
        } else {
          token = html[i]!;
          i += 1;
        }
      } else {
        token = html[i]!;
        i += 1;
      }
      const want = pos >= start && pos < end;
      if (want !== inRange) {
        chunk += want ? openTag : closeTag;
        inRange = want;
      }
      chunk += token;
      pos += 1;
    }
    if (inRange) chunk += closeTag;
    out += chunk;
  }
  return out;
}
