import { encodingLabel, previewSaveCompletion, type FilePreviewSnapshot } from "../file-preview";
import { stashDraftIfArmed, takeDraft, type PreviewDraft } from "../file-draft-handoff";
import { sanitizeDocumentHtml } from "../document-html";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import {
  Bold,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Code,
  Italic,
  Link2,
  List,
  ListTodo,
  Maximize,
  MessageSquarePlus,
  Quote,
  Search,
  Strikethrough,
  X,
} from "lucide-react";
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/editor/editor.worker.js?worker";
import SelectionFloatBar, { FLOAT_BTN, FLOAT_BTN_PRIMARY } from "./SelectionFloatBar";
import ParagraphReviewEntryButton from "./ParagraphReviewEntryButton";
import {
  FloatKeycap,
  InlineCommentForm,
  MonacoSelectionCommentFloat,
  useReadOnlySelectionHotkeys,
} from "./SelectionCommentBar";
import {
  EMPTY_ANNOTATIONS,
  makeTextAnnotation,
  textAnnotationsForFile,
  useChatAnnotationsStore,
} from "../chat-annotations";
import ChatImageViewer from "./ChatImageViewer";
import type { ImageStageMode } from "../chat-image";
import { saveImgSrcToTemp } from "../clipboard-image";
import { confirmDialog } from "./ConfirmDialog";
import { CreateOrSaveAsFileModal } from "./FileMaterialModal";
import { isBusyWriterSaveError, WORKSPACE_CANDIDATE_WRITEBACK_NOTE } from "../version-scope";
import { compactPrimaryActionClass } from "./PageFrame";
import { useAppStore } from "../store";
import { useNotePaired } from "../note-pdf-pair";
import {
  bytesToBase64,
  classifyMdHref,
  fileUrlToPath,
  mdHrefLine,
  relMdLinkPath,
  resolveMdPath,
  rewriteMdImageHtml,
} from "../reader";
import { escapeShellPath, imageExtFromMime } from "../terminal-input";
import { saveClipboardImage } from "../clipboard-image";
import { comboLabel, eventMatchesCombo, IS_MAC, IS_WINDOWS, READER_MODE_HOTKEY } from "../hotkeys";
import { createImeLock, imeBlocksEnter } from "../ime-guard";
// md-math 模块作用域完成 marked 公式扩展注册（全局生效，占位=原始 $..$ 源码，未升级处观感不变）
import { renderMathInto } from "../md-math";
import { mdBlockForChild, mdBlocks, mdChildTagOf, mdLineForChild, type MdBlockInfo } from "../md-block-map";
import { renderMarkdownDocument, splitMdFrontmatter } from "../md-render";
import { citeTipFor, decorateCitations } from "../chat-inline-refs";
import { useCitationEvidence } from "./CitationEvidenceCard";
import { parentDir } from "../path-utils";
import { notifyResearchImpactChanged } from "../research-impact";
import {
  continueListItem,
  toggleInlineMark,
  toggleLinePrefix,
  wrapAsLink,
  type MdEditResult,
} from "../md-edit";
import { hydrateMdImages, revalidateMdImages } from "../md-image-hydrate";
import { clearFindMarks, markFindHits, setCurrentHit } from "../md-find";
import {
  EDITOR_FONT_DEFAULT,
  onEditorFontChange,
  onReadingFontChange,
  READ_FONT_DEFAULT,
  readEditorFont,
  readReadingFont,
  stepEditorFont,
  stepReadingFont,
  writeEditorFont,
  writeReadingFont,
} from "../editor-font";
import { useFollowCodeFont } from "../code-font";
import { focusMdText, linkifyPdfRefs, pdfRefFromTarget } from "../md-pdf-refs";
import type { PdfJumpRef } from "../reader-note";
import { isPreviewableImagePath } from "../file-icons";
import { isHtmlPath, isMarkdownPath } from "../md-path";
import { hasMermaidFence } from "../mermaid-blocks";
import { annotationDraftFromSelection, type ReviewAnnotate } from "../draft-review";
import ImageMarkDialog from "./ImageMarkDialog";
import { findQuoteRange, ReviewQuotesContext, setReviewHighlight } from "../review-marks";
import {
  decorateMdCodeBlocks,
  handleMdCodeCopyClick,
} from "../md-code-chrome";
import ImagePreview from "./ImagePreview";
import HtmlPreview from "./HtmlPreview";
import MdToc from "./MdToc";
import MdFrontmatterCard from "./MdFrontmatterCard";
import MergeConflictView from "./MergeConflictView";
import { HoverTip } from "./HoverTip";
import PreviewErrorState from "./PreviewErrorState";
import UnsupportedPreview from "./UnsupportedPreview";
import SlidesPreview from "./SlidesPreview";
import MediaPreview from "./MediaPreview";
import NotebookPreview from "./NotebookPreview";
import { projectFilePreviewKind } from "../project-files";
import { MONACO_THEME, monacoThemeData } from "../themes";
import {
  LATEX_EXTENSIONS,
  LATEX_LANGUAGE_ID,
  latexMonarch,
  matchLanguageByPath,
} from "../editor-languages";

const MermaidDiagrams = lazy(() => import("./MermaidDiagrams"));

// 只用基础 editor worker（不需要语言服务的 intellisense）
self.MonacoEnvironment = {
  getWorker: () => new editorWorker(),
};

// 语言服务（JSON / CSS / HTML / TS·JS 的折叠、符号、链接、取色、诊断……）各要自己的 worker，
// 交给上面的基础 worker 会报「Missing requestHandler or method: getFoldingRanges」一类错，
// 每开一个这类文件进一串应用日志（2026-10-29 打包版点验实证）。语言服务整个关掉，着色不受影响：
// CSS / HTML / TS 着色是主线程的 Monarch，JSON 着色走自己的 tokens 开关，要显式留着。
// 可选链：UI 组件测试里 monaco 是桩，没有这几个命名空间
monaco.json?.jsonDefaults.setModeConfiguration({ tokens: true });
for (const defaults of [
  monaco.css?.cssDefaults,
  monaco.css?.scssDefaults,
  monaco.css?.lessDefaults,
  monaco.html?.htmlDefaults,
  monaco.html?.handlebarDefaults,
  monaco.html?.razorDefaults,
  monaco.typescript?.typescriptDefaults,
  monaco.typescript?.javascriptDefaults,
]) {
  defaults?.setModeConfiguration({});
}

// Monaco 主题跟随 App.css 令牌：编辑器面色从当前主题的 --color-editor-* 读取
// （只读正在显示的主题，不切 data-theme）；底子按当前主题深浅取 vs / vs-dark，继承语法高亮。
// 主题切换由 MutationObserver 监听 data-theme 触发重新 define + setTheme（见组件内 effect）。
function syncMonacoTheme() {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  monaco.editor.defineTheme(
    MONACO_THEME,
    monacoThemeData(root.dataset.theme, (name) => cs.getPropertyValue(name)),
  );
}
syncMonacoTheme();

// LaTeX 语言注册（批次 E）：monaco 0.56 内置语言表没有 latex，注册自带 monarch 定义；
// languageFor 按已注册语言表的扩展名自动命中，无需单独映射
monaco.languages.register({
  id: LATEX_LANGUAGE_ID,
  extensions: [...LATEX_EXTENSIONS],
});
monaco.languages.setMonarchTokensProvider(LATEX_LANGUAGE_ID, latexMonarch);

/** 按文件扩展名/文件名推断 Monaco 语言（无匹配则 plaintext） */
function languageFor(path: string): string | undefined {
  return matchLanguageByPath(monaco.languages.getLanguages(), path);
}

/** 路径归属（workspaces::path_context）：防止误以为在改分支实际改了主仓库 */
interface PathContext {
  kind: "worktree" | "main" | "other";
  workspaceName: string | null;
  branch: string | null;
}

/** save_file_preview 的「磁盘已被改过」拒绝（fs_tree.rs save_file_preview_sync 同一句开头） */
function isSaveConflict(e: unknown): boolean {
  return String(e).includes("已被 Agent 或其他程序修改");
}

/** md 阅读态交给宿主的位置查询（阅读 ⇄ 编辑切换保位置） */
interface MdViewSync {
  topLine: () => number | null;
}

/** 划选记一条的三处文案：提交钮 / 输入框提示 / 记上后的回执 */
export interface AnnotateCopy {
  submit: string;
  placeholder: string;
  done: string;
}

const REVIEW_ANNOTATE_COPY: AnnotateCopy = {
  submit: "加入意见",
  placeholder: "这一处要怎么改",
  done: "已加进上面的意见",
};

/**
 * Markdown 阅读视图（RX2a）：marked 渲染本地文件内容。
 * 本地文件同样是不可信内容；转换与图片重写后统一清洗，保留 GFM 排版。
 * 代码块不做语法高亮（素色块 + 语言名/复制）；mermaid 围栏懒加载成图。
 * 样式全部走 App.css 的 .md-body 主题令牌。
 * 选中文字出现浮动按钮「◈ 讨论/改写此段」（与 PDF 问 AI 共用 SelectionFloatBar），
 * 点击把选段 + 出处交给调用方写入活跃终端输入（「↵ 直接发送」立即回车发送）；沉浸阅读覆盖层同款生效。
 * ⋯ 里另有「✦ 沉淀为技能…」（useDistillSkill）：AI 把选段提炼成技能草稿，跳技能页新建表单预填。
 * 双击段落切编辑态并定位到对应源码行（映射见 md-block-map；配对失败回落纯切换）。
 * 批次 B2 / v3.161 后处理：渲染前把 img 换成 data-md-src 占位 span（避免 WebView
 * 把相对/绝对本地 png/gif 当成网站地址拉成裂图，也避免无 src 的 img 直接画问号）；
 * 本地图经 read_image_bytes 换 data URL。本机打开的 md 允许显示 https 图；
 * 相对链接点击在阅读区笔记栏/预览页签内打开。
 */
function MarkdownView({
  text,
  large,
  serif = false,
  fontSize,
  fileName,
  filePath,
  root,
  onDiscuss,
  onParagraphReview,
  onAnnotate,
  chatAnnotationScope,
  onEditImageInChat,
  onOpenFile,
  onJumpToSource,
  compact,
  onPdfRef,
  focusText,
  annotateCopy = REVIEW_ANNOTATE_COPY,
  fsTick = 0,
  syncRef,
  initialLine,
  revealLine,
  revealNonce,
  findTick,
  hostBodyRef,
}: {
  text: string;
  /** 学术/出版物衬线阅读排版（全屏/笔记阅读一键切换） */
  serif?: boolean;
  /** 阅读基准字号（px；由工具栏 A−/A+ 控制） */
  fontSize?: number;
  /** 外部工具栏（如目录按钮）共享的正文 DOM 引用 */
  hostBodyRef?: React.MutableRefObject<HTMLDivElement | null>;
  /** 阅读 ⇄ 编辑切换保位置：宿主经它问「阅读态顶上是第几行」 */
  syncRef?: React.MutableRefObject<MdViewSync | null>;
  /** 上屏后滚到这一行所在的块（编辑 → 阅读时保持位置）；只在挂载时用一次 */
  initialLine?: number | null;
  /** 外部定位请求（如审查意见点路径:行号）：滚到对应块或表格行并闪一下；同文件连点靠 revealNonce 重触发 */
  revealLine?: number | null;
  revealNonce?: number;
  /** 值变化就打开查找条（工具条上的查找按钮） */
  findTick?: number;
  /** 文件所在文件夹每变动一次加一：已上屏的本地图核一次磁盘版本（重新出图后换新图） */
  fsTick?: number;
  large?: boolean;
  /** 划选记一条的文案（缺省 = 审阅页「加入意见」；阅读区抽查 = 「记下」） */
  annotateCopy?: AnnotateCopy;
  /** 窄栏排版（阅读区笔记栏）：标题字号收一档 */
  compact?: boolean;
  /** 正文里的页码/图表引用可点（阅读区笔记栏：点了跳 PDF） */
  onPdfRef?: (ref: PdfJumpRef) => void;
  /** 滚到含这段文字的块并闪一下（nonce 递增即执行一次） */
  focusText?: { text: string; nonce: number } | null;
  fileName: string;
  /** 当前 md 文件绝对路径：相对图片/链接的解析基准 */
  filePath: string;
  /** 预览根约束（read_image_bytes 的 cwdHint 来源之一） */
  root: string;
  /** 返回 null 表示已写入；返回字符串为要给用户看的提示（如无运行中 Agent）。send=true 直接发送 */
  onDiscuss?: (
    text: string,
    fileName: string,
    send?: boolean,
    meta?: { line?: number; endLine?: number },
  ) => string | null | Promise<string | null>;
  onParagraphReview?: (text: string, meta?: { line: number; endLine: number }) => void;
  /** 审阅划选：把选段和批注收进意见框。返回字符串为提示；返回 null 表示已追加 */
  onAnnotate?: ReviewAnnotate;
  /** 对话页右栏聊天模式下的待发批注池作用域（tabId）：开启就地「批注 (C) / 引用 (⌘L)」与正文持久高亮 */
  chatAnnotationScope?: string | null;
  /** 对话页右栏预览：点正文内嵌图片看大图灯箱后可一键送进左侧聊天标注台 */
  onEditImageInChat?: (absPath: string, leadText?: string, mode?: ImageStageMode) => void;
  /** 相对链接的打开去向（阅读区笔记栏原地打开）；缺省走 store previewReq 终端页预览 */
  onOpenFile?: (absPath: string) => void;
  /** 双击段落：切编辑态并定位到该块源码行（null=定位失败，只切模式）；只读/截断时宿主不传 */
  onJumpToSource?: (line: number | null) => void;
}) {
  // YAML 头（qmd / SKILL.md / Quarto 稿件）拆出来画成小卡，不交给 marked——原先渲染成横线 + 大号二级标题
  //（md-render.ts）；lineOffset = 拆掉的行数，双击跳源码行要加回去
  const doc = useMemo(() => splitMdFrontmatter(text), [text]);
  // 渲染/映射共用解析源（emoji 替换的原因见下方 html useMemo 注释）：
  // 双击跳源码行的映射（md-block-map）必须与渲染解析同一份字符串
  const mdSource = useMemo(
    () => doc.body.replace(/⚠️/g, "⚠︎"),
    [doc.body],
  );
  const html = useMemo(
    // ⚠️（U+26A0+U+FE0F）在 WKWebView 里渲染成黄色 Apple Color Emoji，
    // 与沉浸冷黑主题冲突（笔记里大量「⚠️ 仅摘要」提示）；换成文本呈现选择符
    // FE0E 让其按文字颜色单色渲染。只改显示、不改文件内容；
    // 实测 font-variant-emoji: text 在 WKWebView 无效，故走字符替换
    () =>
      sanitizeDocumentHtml(rewriteMdImageHtml(renderMarkdownDocument(mdSource))),
    [mdSource],
  );
  // 必须按 html + filePath + root 记住同一个对象：React 19 按对象身份比较 dangerouslySetInnerHTML，
  // 同文件同内容重渲染时不新建 {__html}（保住选区、页内查找与公式）；换文件或换根目录时新建以重置已水合的图片占位
  const bodyHtml = useMemo(() => {
    void filePath;
    void root;
    return { __html: html };
  }, [html, filePath, root]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const showMermaid = useMemo(() => hasMermaidFence(text), [text]);

  /** 每个顶层块对应的源码块信息（含 YAML 头偏移与列表子项行号）；对不上的为 null */
  function childBlocks(): (MdBlockInfo | null)[] {
    const host = bodyRef.current;
    if (!host) return [];
    const blocks = mdBlocks(mdSource);
    const tags = Array.from(host.children).map((c) =>
      mdChildTagOf(c.tagName, c.getAttribute("class") ?? ""),
    );
    return tags.map((_, i) => {
      const blk = mdBlockForChild(blocks, tags, i);
      if (!blk) return null;
      return {
        ...blk,
        line: blk.line + doc.lineOffset,
        ...(blk.itemLines ? { itemLines: blk.itemLines.map((l) => l + doc.lineOffset) } : {}),
      };
    });
  }

  /** 每个顶层块对应的源码行（含 YAML 头偏移）；对不上的为 null */
  function childLines(): (number | null)[] {
    return childBlocks().map((b) => b?.line ?? null);
  }

  /** 阅读态视口顶上那一块的源码行 */
  function topLine(): number | null {
    const host = bodyRef.current;
    const scroll = scrollRef.current;
    if (!host || !scroll) return null;
    if (scroll.scrollTop < 4) return 1;
    const top = scroll.getBoundingClientRect().top + 4;
    const lines = childLines();
    let last: number | null = null;
    const kids = Array.from(host.children);
    for (let i = 0; i < kids.length; i++) {
      if (lines[i] !== null) last = lines[i]!;
      if (kids[i]!.getBoundingClientRect().bottom > top) return last ?? 1;
    }
    return last;
  }

  /** 滚到这一行所在的块（块顶对齐视口顶） */
  function scrollToLine(line: number) {
    const host = bodyRef.current;
    const scroll = scrollRef.current;
    if (!host || !scroll) return;
    if (line <= 1) {
      scroll.scrollTop = 0;
      return;
    }
    const lines = childLines();
    let pick = -1;
    lines.forEach((l, i) => {
      if (l !== null && l <= line) pick = i;
    });
    const el = pick >= 0 ? host.children[pick] : null;
    if (!el) return;
    scroll.scrollTop += el.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8;
  }

  if (syncRef) syncRef.current = { topLine };

  // 编辑 → 阅读：挂载后滚回编辑器里看着的那一行（只做一次）
  const initialLineRef = useRef(initialLine);
  useLayoutEffect(() => {
    const line = initialLineRef.current;
    if (line && line > 1) scrollToLine(line);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 外部行号定位（右侧文件栏 / 独立文件窗口对照审查意见）：精确定位到对应段落/表格行/列表项，
  // 常驻浅底标记，并在本地图片异步解码增高期间持续稳住视口（人手动滚轮立即让位）
  const revealDoneKeyRef = useRef<string | null>(
    initialLine && initialLine > 1 && revealLine && revealLine > 0
      ? `${filePath}|${revealLine}|${revealNonce ?? 0}`
      : null,
  );
  useLayoutEffect(() => {
    const host = bodyRef.current;
    const scroll = scrollRef.current;
    if (!host || !scroll) return;
    host.querySelectorAll(".md-target").forEach((el) => el.classList.remove("md-target"));
    if (!revealLine || revealLine <= 0) {
      revealDoneKeyRef.current = null;
      return;
    }
    if (host.children.length === 0) return;
    const key = `${filePath}|${revealLine}|${revealNonce ?? 0}`;
    const shouldScroll = revealDoneKeyRef.current !== key;
    revealDoneKeyRef.current = key;

    const blocks = childBlocks();
    let pick = -1;
    blocks.forEach((b, i) => {
      if (b !== null && b.line <= revealLine) pick = i;
    });
    const blockEl = (pick >= 0 ? host.children[pick] : host.children[0]) as HTMLElement | undefined;
    if (!blockEl) return;
    const block = pick >= 0 ? blocks[pick] : null;
    const blockLine = block?.line ?? null;
    let target: HTMLElement = blockEl;
    if (blockEl.tagName === "TABLE" && blockLine !== null) {
      const rowIdx = revealLine - blockLine - 2;
      if (rowIdx >= 0) {
        const rows = blockEl.querySelectorAll<HTMLElement>("tbody tr");
        if (rows.length > 0) target = rows[Math.min(rowIdx, rows.length - 1)]!;
      } else {
        const headRow = blockEl.querySelector<HTMLElement>("thead tr");
        if (headRow) target = headRow;
      }
    } else if ((blockEl.tagName === "OL" || blockEl.tagName === "UL") && blockLine !== null) {
      let itemIdx = revealLine - blockLine;
      if (block?.itemLines?.length) {
        itemIdx = 0;
        block.itemLines.forEach((il, k) => {
          if (il <= revealLine) itemIdx = k;
        });
      }
      const items = blockEl.querySelectorAll<HTMLElement>(":scope > li");
      if (items.length > 0 && itemIdx >= 0) {
        target = items[Math.min(itemIdx, items.length - 1)]!;
      }
    }
    target.classList.add("md-target");
    if (!shouldScroll) return;

    const align = () => {
      if (!target.isConnected || !scrollRef.current) return;
      const sc = scrollRef.current;
      if (sc.clientHeight <= 0) {
        target.scrollIntoView?.({ block: "center" });
        return;
      }
      const sRect = sc.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const anchor =
        tRect.height > sc.clientHeight * 0.5
          ? 44
          : Math.max(32, Math.round((sc.clientHeight - tRect.height) * 0.34));
      sc.scrollTop = Math.max(0, sc.scrollTop + (tRect.top - sRect.top) - anchor);
    };

    align();
    let raf = requestAnimationFrame(align);
    target.classList.remove("md-flash");
    void target.offsetWidth;
    target.classList.add("md-flash");
    const flashTimer = setTimeout(() => target.classList.remove("md-flash"), 2500);

    // 稿件含多张本地图异步加载（read_image_bytes）会把正文撑高数千像素，2.5s 内跟随重算；人一动手立即停跟
    let userMoved = false;
    const stopFollow = () => {
      userMoved = true;
    };
    const scheduleAlign = () => {
      if (userMoved) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!userMoved) align();
      });
    };
    scroll.addEventListener("wheel", stopFollow, { passive: true });
    scroll.addEventListener("touchmove", stopFollow, { passive: true });
    scroll.addEventListener("pointerdown", stopFollow, { passive: true });
    host.addEventListener("load", scheduleAlign, true);
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleAlign) : null;
    ro?.observe(host);
    const settleTimer = setTimeout(() => {
      ro?.disconnect();
      host.removeEventListener("load", scheduleAlign, true);
    }, 2500);

    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(flashTimer);
      clearTimeout(settleTimer);
      ro?.disconnect();
      host.removeEventListener("load", scheduleAlign, true);
      scroll.removeEventListener("wheel", stopFollow);
      scroll.removeEventListener("touchmove", stopFollow);
      scroll.removeEventListener("pointerdown", stopFollow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealLine, revealNonce, filePath, html]);

  // ===== 页内查找（md-find.ts）=====
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [findCount, setFindCount] = useState(0);
  const findHitsRef = useRef<HTMLElement[][]>([]);
  const findInputRef = useRef<HTMLInputElement>(null);
  function openFind() {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }
  function closeFind() {
    setFindOpen(false);
    scrollRef.current?.focus({ preventScroll: true });
  }
  const findTickRef = useRef(findTick);
  useEffect(() => {
    if (findTickRef.current === findTick) return;
    findTickRef.current = findTick;
    openFind();
  }, [findTick]);
  // 命中标记：查找词、正文（html）变了都重标；关掉查找条就清掉
  useEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    clearFindMarks(host);
    findHitsRef.current = [];
    if (!findOpen || !findQuery.trim()) {
      setFindCount(0);
      return;
    }
    const hits = markFindHits(host, findQuery);
    findHitsRef.current = hits;
    setFindCount(hits.length);
    setFindIndex((i) => (hits.length ? Math.min(i, hits.length - 1) : 0));
  }, [findOpen, findQuery, html]);
  useEffect(() => {
    if (!findOpen) return;
    const el = setCurrentHit(findHitsRef.current, findIndex);
    el?.scrollIntoView({ block: "center" });
  }, [findOpen, findIndex, findCount]);
  function stepFind(delta: 1 | -1) {
    const n = findHitsRef.current.length;
    if (!n) return;
    setFindIndex((i) => (i + delta + n) % n);
  }
  const setPreviewReq = useAppStore((s) => s.setPreviewReq);
  const [hint, setHint] = useState<string | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [annotateComment, setAnnotateComment] = useState("");
  const [chatCommenting, setChatCommenting] = useState(false);
  const [imageMark, setImageMark] = useState<{ url: string; name: string } | null>(null);
  const [viewingImg, setViewingImg] = useState<string | null>(null);
  const pendingExcerptRef = useRef("");
  const pendingRangeRef = useRef<Range | null>(null);
  const annotateImeRef = useRef(createImeLock());
  const highlightOwnerRef = useRef<symbol | null>(null);
  if (!highlightOwnerRef.current) highlightOwnerRef.current = Symbol("review-preview");
  // 离开阅读态：只清本实例登记的高亮，避免关掉放大预览时顺手清掉底下评审栏的高亮
  useEffect(() => {
    const owner = highlightOwnerRef.current!;
    const ime = annotateImeRef.current;
    return () => {
      ime.dispose();
      setReviewHighlight("review-pick", owner, []);
      setReviewHighlight("review-done", owner, []);
    };
  }, []);
  useEffect(() => {
    setAnnotateComment("");
    setChatCommenting(false);
    setImageMark(null);
    // 换文件：记住的选段与高亮指着旧文正文，一并清掉
    pendingExcerptRef.current = "";
    pendingRangeRef.current = null;
    showPickedHighlight(false);
  }, [filePath]);

  const showHint = useCallback((msg: string) => {
    setHint(msg);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setHint(null), 3000);
  }, []);
  useEffect(
    () => () => {
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    },
    [],
  );

  /** 选段 → 活跃终端 Agent 输入；send=true 直接发送。成功写入后清选区，浮动条随 selectionchange 收起 */
  function discuss(send?: boolean) {
    const selected = window.getSelection()?.toString().trim() ?? "";
    if (!selected || !onDiscuss) return;
    void Promise.resolve(onDiscuss(selected, fileName, send)).then((err) => {
      showHint(
        err ??
          (send
            ? "已发送到对话"
            : "已引用到对话输入框，接着输入你的意见后发送"),
      );
      if (!err) window.getSelection()?.removeAllRanges();
    });
  }

  /** 审阅批注：按下时先记住选段。WebView 里点输入框 / 按钮会清掉选区，那时再读就是空的；
      已记住的不被后一次空读覆盖；正在写意见（pinned）时也不因临时划了别处而偷换原选段。 */
  function rememberExcerpt() {
    if (annotateComment.trim() && pendingExcerptRef.current) return;
    const sel = window.getSelection();
    const picked = annotationDraftFromSelection(sel?.toString() ?? "");
    if (!picked) return;
    pendingExcerptRef.current = picked;
    if (sel && sel.rangeCount > 0) pendingRangeRef.current = sel.getRangeAt(0).cloneRange();
  }

  /** 点进输入框后浏览器选区会被输入框抢走、划的字不再高亮：用 CSS 自定义高亮把记住的那一段继续标出来 */
  function showPickedHighlight(on: boolean) {
    const owner = highlightOwnerRef.current!;
    const range = pendingRangeRef.current;
    setReviewHighlight("review-pick", owner, on && range ? [range] : []);
  }

  /** 划选浮条里直接写意见、点「加入意见」（或回车）：选段 + 意见一次收进意见框 */
  function commitAnnotate() {
    if (!onAnnotate) return;
    const picked =
      pendingExcerptRef.current ||
      annotationDraftFromSelection(window.getSelection()?.toString() ?? "") ||
      "";
    if (!picked) {
      showHint("先划一段文字");
      return;
    }
    const err = onAnnotate(picked, fileName, annotateComment);
    showHint(err ?? annotateCopy.done);
    if (err) return;
    cancelAnnotate();
  }

  /** 写完（或 Esc 放弃）：清掉记住的选段与高亮，输入框失焦，浮条随选区消失而收起 */
  function cancelAnnotate() {
    pendingExcerptRef.current = "";
    pendingRangeRef.current = null;
    showPickedHighlight(false);
    setAnnotateComment("");
    window.getSelection()?.removeAllRanges();
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  /** 对话页右栏聊天模式：点「批注」或按 `C` 打开就地批注框，记住选段并保住蓝色高亮 */
  function openChatComment() {
    if (!chatAnnotationScope || onAnnotate) return;
    const sel = window.getSelection();
    const raw = sel?.toString().trim() ?? "";
    if (!raw) return;
    pendingExcerptRef.current = raw;
    if (sel && sel.rangeCount > 0) pendingRangeRef.current = sel.getRangeAt(0).cloneRange();
    showPickedHighlight(true);
    setChatCommenting(true);
  }

  function commitChatComment(comment: string) {
    if (!chatAnnotationScope) return;
    const excerpt = pendingExcerptRef.current || window.getSelection()?.toString().trim() || "";
    if (!excerpt) {
      cancelChatComment();
      return;
    }
    const total = useChatAnnotationsStore.getState().add(
      chatAnnotationScope,
      makeTextAnnotation({ excerpt, comment, fileName, filePath }),
    );
    showHint(`已加入批注（共 ${total} 条），可在聊天框上方查看并统一发送`);
    cancelChatComment();
  }

  function cancelChatComment() {
    setChatCommenting(false);
    pendingExcerptRef.current = "";
    pendingRangeRef.current = null;
    showPickedHighlight(false);
    window.getSelection()?.removeAllRanges();
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  useReadOnlySelectionHotkeys({
    enabled: Boolean(chatAnnotationScope && !onAnnotate && !chatCommenting),
    containerRef: scrollRef,
    withinSelector: ".md-body",
    onComment: openChatComment,
    onQuote: onDiscuss ? () => discuss(false) : undefined,
  });

  // 加过意见的段落：按审阅意见栏或聊天待发批注池反找正文，淡蓝底标出（CSS 自定义高亮，不改正文 DOM）。
  // 放在代码块包裹、页码链接化之后执行，并在引用胶囊与公式异步落位后重刷，避免节点替换使 Range 失效
  const reviewQuotes = useContext(ReviewQuotesContext);
  const chatAnnotations = useChatAnnotationsStore(
    (s) => (chatAnnotationScope ? s.byScope[chatAnnotationScope] : undefined) ?? EMPTY_ANNOTATIONS,
  );
  const applyReviewHighlights = useCallback(() => {
    const owner = highlightOwnerRef.current!;
    const host = bodyRef.current;
    if (!host || (!onAnnotate && !chatAnnotationScope)) {
      setReviewHighlight("review-done", owner, []);
      return;
    }
    const ranges: Range[] = [];
    if (onAnnotate) {
      for (const item of reviewQuotes) {
        if (item.file !== fileName) continue;
        const range = findQuoteRange(host, item.quote);
        if (range) ranges.push(range);
      }
    }
    if (chatAnnotationScope) {
      for (const item of textAnnotationsForFile(chatAnnotations, filePath, fileName, IS_WINDOWS)) {
        const range = findQuoteRange(host, item.excerpt);
        if (range) ranges.push(range);
      }
    }
    setReviewHighlight("review-done", owner, ranges);
  }, [reviewQuotes, chatAnnotations, filePath, fileName, onAnnotate, chatAnnotationScope]);

  // 每次 layout 都扫剩余 [data-md-src]：父级重绘若把 innerHTML 盖回占位，
  // deps 不变就不会进这个 effect，图会永远停在「图片加载中」。
  useLayoutEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    hydrateMdImages(host, {
      fromFile: filePath,
      cwdHint: root,
      allowHttps: true,
    });
    decorateMdCodeBlocks(host);
  });

  // 文件夹有变动：已上屏的本地图核一次磁盘版本（md 没改、只重新出了图也能换上新图）
  useEffect(() => {
    const host = bodyRef.current;
    if (host && fsTick > 0) revalidateMdImages(host, root);
  }, [fsTick, root]);

  // 文献引用 [@key] → 小胶囊（与聊天同一套 chat-inline-refs：从文件所在目录往上找 references.bib，
  // 只读）；先于页码链接化，免得「[@a, p. 3]」里的页码被拆成跳转链接、整段认不出引用。
  // 每次布局都扫（幂等，已包过的跳过）
  useLayoutEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    void decorateCitations(host, parentDir(filePath) || root).then(() => {
      applyReviewHighlights();
    });
    if (onPdfRef) linkifyPdfRefs(host);
  });

  useLayoutEffect(() => {
    applyReviewHighlights();
  }, [applyReviewHighlights, bodyHtml]);

  // 引用胶囊的悬停卡片（应用内浮层，同聊天）
  const [citeTip, setCiteTip] = useState<{ x: number; y: number; text: string; warn: string | null } | null>(null);
  useEffect(() => {
    if (!citeTip) return;
    const hide = () => setCiteTip(null);
    window.addEventListener("scroll", hide, true);
    return () => window.removeEventListener("scroll", hide, true);
  }, [citeTip]);
  const cite = useCitationEvidence(filePath, root, bodyRef);
  function onBodyOver(e: React.MouseEvent<HTMLDivElement>) {
    const chip = (e.target as HTMLElement).closest(".md-cite-item");
    const tip = chip ? citeTipFor(chip) : null;
    if (!chip || !tip) {
      if (citeTip) setCiteTip(null);
      return;
    }
    const r = chip.getBoundingClientRect();
    setCiteTip({ x: r.left + r.width / 2, y: r.top - 8, ...tip });
  }

  // 外部定位（PDF 高亮「在笔记里看」）：正文换过（html 变）后也要能落位
  const focusedNonceRef = useRef(0);
  useEffect(() => {
    const host = bodyRef.current;
    if (!host || !focusText || focusedNonceRef.current === focusText.nonce) return;
    if (focusMdText(host, focusText.text)) focusedNonceRef.current = focusText.nonce;
  }, [focusText, html]);

  // 公式升级（批次 E）：.md-math 占位换 KaTeX 排版；无公式时函数直接返回、不加载 katex
  useEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    void renderMathInto(host).then(() => {
      applyReviewHighlights();
    });
  }, [bodyHtml, applyReviewHighlights]);

  /** 链接点击（批次 B2）：锚点默认滚动；外链走系统浏览器（openUrl，webview 内跳转会破坏应用）；
      相对/绝对路径原地打开——阅读区笔记栏由 onOpenFile 接管，否则 previewReq 跳终端页预览 */
  function onBodyClick(e: React.MouseEvent<HTMLDivElement>) {
    if (handleMdCodeCopyClick(e.target)) {
      e.preventDefault();
      return;
    }
    const ref = onPdfRef ? pdfRefFromTarget(e.target) : null;
    if (ref) {
      e.preventDefault();
      onPdfRef!(ref);
      return;
    }
    if (cite.onClick(e.target, childLines, text)) return;
    // 点正文内嵌图片：审阅里走框选加意见；非审阅（对话页右栏 / 文件阅读）默认开大图灯箱，灯箱顶栏可一键进左侧聊天标注台
    const img = !(e.target as HTMLElement).closest("a")
      ? (e.target as HTMLElement).closest("img")
      : null;
    if (img) {
      if (onAnnotate) {
        e.preventDefault();
        setImageMark({
          url: img.src,
          name: img.dataset.ccodePath || img.getAttribute("alt") || "",
        });
        return;
      }
      if (img.dataset.ccodePath) {
        e.preventDefault();
        setViewingImg(img.dataset.ccodePath);
        return;
      }
      if (img.src && (img.src.startsWith("data:") || img.src.startsWith("blob:"))) {
        e.preventDefault();
        void saveImgSrcToTemp(img.src)
          .then((saved) => setViewingImg(saved))
          .catch(() => {});
        return;
      }
    }
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (!href) return;
    const line = mdHrefLine(href);
    const fromFileUrl = fileUrlToPath(href);
    if (fromFileUrl) {
      e.preventDefault();
      if (onOpenFile) onOpenFile(fromFileUrl);
      else setPreviewReq({ path: fromFileUrl, name: fromFileUrl.split(/[\\/]/).pop() ?? fromFileUrl, root, line });
      return;
    }
    const kind = classifyMdHref(href);
    if (kind === "anchor") {
      // 页内锚点（脚注 ↔ 正文、手写目录、Quarto @sec/@fig/@tbl 交叉引用）只在这份预览里找：
      // 同屏几份预览 id 会重名，交给 WebView 默认跳转会改应用地址栏的 hash、还可能跳到别的预览里
      e.preventDefault();
      const id = decodeURIComponent(href.slice(1));
      const target = id ? bodyRef.current?.querySelector(`[id="${CSS.escape(id)}"]`) : null;
      if (target) {
        target.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      return;
    }
    e.preventDefault();
    if (kind === "external" || kind === "other") {
      void openUrl(href).catch(() => showHint("无法打开外部链接"));
      return;
    }
    const abs = resolveMdPath(filePath, href);
    if (onOpenFile) onOpenFile(abs);
    else setPreviewReq({ path: abs, name: abs.split(/[\\/]/).pop() ?? abs, root, line });
  }

  /** 双击段落跳源码行（2026-10-14 拍板）：双击时惰性配对当前 DOM 顶层块 ↔ 块 token
      起始行，定位失败回落纯切编辑态。配对不常驻——decorate/mermaid/图片水合都会
      改写顶层节点形态，常驻映射会留死键（详见 md-block-map 头注释） */
  function onBodyDoubleClick(e: React.MouseEvent<HTMLDivElement>) {
    const host = bodyRef.current;
    if (!host || !onJumpToSource) return;
    const target = e.target;
    if (!(target instanceof Element) || target === host) return;
    // 链接/图片/代码条的双击保持原语义（单击已处理打开/复制），不抢成跳编辑
    if (target.closest("a, img, button, input, .md-code-bar, .md-pdf-ref")) return;
    // 浮条里写了一半的意见时双击不跳编辑——跳转会卸载阅读态、把已输入的意见静默丢掉
    if (annotateComment.trim()) return;
    // 双击默认选词会让划选浮条闪一帧——跳转前先清选区
    window.getSelection()?.removeAllRanges();
    let el: Element = target;
    while (el.parentElement && el.parentElement !== host) el = el.parentElement;
    const index = Array.prototype.indexOf.call(host.children, el);
    if (index < 0) {
      onJumpToSource(null);
      return;
    }
    const tags = Array.from(host.children).map((c) =>
      mdChildTagOf(c.tagName, c.getAttribute("class") ?? ""),
    );
    const line = mdLineForChild(mdBlocks(mdSource), tags, index);
    onJumpToSource(line === null ? null : line + doc.lineOffset);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {hint && (
        <p
          className="shrink-0 truncate bg-inset px-3 py-1 text-xs text-l2"
          title={hint}
        >
          {hint}
        </p>
      )}
      {findOpen && (
        <div className="md-find-scope flex h-8 shrink-0 items-center gap-1.5 border-b border-hairline bg-strip px-2 text-xs">
          <input
            ref={findInputRef}
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                stepFind(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFind();
              }
            }}
            placeholder="在这份文件里查找"
            aria-label="在这份文件里查找"
            className="min-w-0 flex-1 rounded-md bg-inset px-2 py-0.5 text-xs text-l2 outline-none placeholder:text-l4"
          />
          <span className="shrink-0 tabular-nums text-l4">
            {findQuery.trim() ? (findCount ? `${findIndex + 1} / ${findCount}` : "无结果") : ""}
          </span>
          <button
            type="button"
            onClick={() => stepFind(-1)}
            disabled={!findCount}
            title="上一处（Shift+Enter）"
            aria-label="上一处"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
          >
            <ChevronUp size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => stepFind(1)}
            disabled={!findCount}
            title="下一处（Enter）"
            aria-label="下一处"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
          >
            <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={closeFind}
            title="关闭查找（Esc）"
            aria-label="关闭查找"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <X size={12} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      )}
      <div
        ref={scrollRef}
        tabIndex={-1}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
            e.preventDefault();
            e.stopPropagation();
            openFind();
          } else if (e.key === "Escape" && findOpen) {
            e.stopPropagation();
            closeFind();
          }
        }}
        className="md-find-scope relative min-h-0 flex-1 overflow-y-auto outline-none"
      >
        {doc.front && (
          <MdFrontmatterCard
            fields={doc.front.fields}
            className={
              large
                ? "mx-auto w-full max-w-[960px] px-10 pt-10"
                : compact
                  ? "px-4 pt-3"
                  : "mx-auto w-full max-w-[920px] px-8 pt-6"
            }
            onDoubleClick={onJumpToSource ? () => onJumpToSource(1) : undefined}
          />
        )}
        <div
          ref={(el) => {
            bodyRef.current = el;
            if (hostBodyRef) hostBodyRef.current = el;
          }}
          onClick={onBodyClick}
          onDoubleClick={onJumpToSource ? onBodyDoubleClick : undefined}
          onMouseOver={onBodyOver}
          onMouseLeave={() => setCiteTip(null)}
          className={`md-body${onAnnotate ? " md-body-annotatable" : ""}${large ? " md-body-lg" : ""}${compact ? " md-body-compact" : ""}${serif ? " md-body-serif" : ""} ${
            large
              ? "mx-auto w-full max-w-[960px] px-10 py-10"
              : compact
                ? "px-4 py-3"
                : "mx-auto w-full max-w-[920px] px-8 py-6"
          }`}
          style={
            fontSize !== undefined
              ? {
                  fontSize: `${
                    large
                      ? fontSize + 1.5
                      : compact
                        ? Math.max(11.5, fontSize - 1.5)
                        : serif
                          ? fontSize + 0.5
                          : fontSize
                  }px`,
                  maxWidth: compact ? undefined : "62em",
                }
              : undefined
          }
          dangerouslySetInnerHTML={bodyHtml}
        />
        <HoverTip tip={citeTip} text={citeTip?.text ?? ""} warn={citeTip?.warn} up />
        {cite.card}
        {showMermaid && (
          <Suspense fallback={null}>
            <MermaidDiagrams hostRef={bodyRef} html={html} />
          </Suspense>
        )}
        {(onDiscuss || onAnnotate || chatAnnotationScope || onParagraphReview) && (
          <SelectionFloatBar
            containerRef={scrollRef}
            withinSelector=".md-body"
            reserveWidth={
              chatCommenting
                ? 340
                : onAnnotate && onDiscuss
                  ? 640
                  : onAnnotate
                    ? 340
                    : chatAnnotationScope
                      ? (onParagraphReview ? 320 : 220)
                      : 320
            }
            pinned={annotateComment.trim().length > 0 || chatCommenting}
          >
            {onAnnotate && (
              <span className="flex items-center gap-1">
                <input
                  value={annotateComment}
                  onMouseDown={rememberExcerpt}
                  onFocus={() => {
                    rememberExcerpt();
                    showPickedHighlight(true);
                  }}
                  onBlur={() => {
                    // 已经写了字：点页面别处也不放弃，写完加入或 Esc 才收
                    if (annotateComment.trim()) return;
                    showPickedHighlight(false);
                    pendingExcerptRef.current = "";
                    pendingRangeRef.current = null;
                  }}
                  onChange={(event) => setAnnotateComment(event.target.value)}
                  onCompositionStart={annotateImeRef.current.onCompositionStart}
                  onCompositionEnd={annotateImeRef.current.onCompositionEnd}
                  onKeyDown={(event) => {
                    if (annotateImeRef.current.blocksKey(event)) {
                      if (event.key === "Escape") event.stopPropagation();
                      return;
                    }
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitAnnotate();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelAnnotate();
                    }
                  }}
                  placeholder={annotateCopy.placeholder}
                  className="h-7 w-44 rounded-md border border-field bg-canvas px-2 text-xs text-l2 outline-none placeholder:text-l4 focus:border-l4"
                />
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    rememberExcerpt();
                  }}
                  onClick={commitAnnotate}
                  // 同条有「讨论/改写」时让出唯一的蓝色主钮
                  className={onDiscuss ? FLOAT_BTN : FLOAT_BTN_PRIMARY}
                >
                  {annotateCopy.submit}
                </button>
              </span>
            )}
            {!onAnnotate && chatAnnotationScope ? (
              chatCommenting ? (
                <InlineCommentForm onSubmit={commitChatComment} onCancel={cancelChatComment} />
              ) : (
                <>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={openChatComment}
                    title="在选段旁就地写批注，可攒多条一起发给 AI（快捷键 C）"
                    className={FLOAT_BTN_PRIMARY}
                  >
                    <MessageSquarePlus size={12} strokeWidth={1.9} aria-hidden="true" />
                    批注
                    <FloatKeycap>C</FloatKeycap>
                  </button>
                  {onDiscuss && (
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => discuss()}
                      title={`把选段放到聊天框上方引用条（快捷键 ${IS_MAC ? "⌘L" : "Ctrl+L"}）`}
                      className={FLOAT_BTN}
                    >
                      <Quote size={12} strokeWidth={1.9} aria-hidden="true" />
                      引用
                      <FloatKeycap>{IS_MAC ? "⌘L" : "Ctrl+L"}</FloatKeycap>
                    </button>
                  )}
                </>
              )
            ) : (
              onDiscuss && (
                <button
                  type="button"
                  // preventDefault 保住选区，click 时才读文字
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => discuss()}
                  className={FLOAT_BTN_PRIMARY}
                >
                  ◈ 讨论/改写此段
                </button>
              )
            )}
            {onParagraphReview && !chatCommenting && <ParagraphReviewEntryButton onFeedback={(picked) => {
              onParagraphReview(picked);
              window.getSelection()?.removeAllRanges();
            }} />}
          </SelectionFloatBar>
        )}
      </div>
      {imageMark && onAnnotate && (
        <ImageMarkDialog
          url={imageMark.url}
          name={imageMark.name}
          fileName={fileName}
          onAnnotate={(text, file, note, markPath) => {
            const err = onAnnotate(text, file, note, markPath);
            if (!err) showHint(annotateCopy.done);
            return err;
          }}
          onClose={() => setImageMark(null)}
        />
      )}
      {viewingImg && !onAnnotate && (
        <ChatImageViewer
          path={viewingImg}
          cwdHint={root}
          onClose={() => setViewingImg(null)}
          onEdit={onEditImageInChat ? (mode) => onEditImageInChat(viewingImg, "", mode) : undefined}
        />
      )}
    </div>
  );
}

/**
 * Markdown 阅读排版弹层（收合「衬线字体 + 阅读字号」进一枚 Aa 触发器，窄栏预览不挤行）。
 */
function ReadingTypographyPopover({
  readingSerif,
  onToggleSerif,
  readingFont,
  onChangeFont,
}: {
  readingSerif: boolean;
  onToggleSerif: () => void;
  readingFont: number;
  onChangeFont: (next: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (hostRef.current && !hostRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const modified = readingSerif || readingFont !== READ_FONT_DEFAULT;

  return (
    <div ref={hostRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="阅读排版与字号"
        title={`阅读排版（${readingSerif ? "衬线" : "无衬线"} · ${readingFont}px）`}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 font-serif text-xs transition-colors ${
          open || modified
            ? "bg-seg-sel font-medium text-l1"
            : "text-l3 hover:bg-hover hover:text-l1"
        }`}
      >
        Aa
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="阅读排版"
          className="ccode-float-surface absolute right-0 top-[calc(100%+6px)] z-40 w-48 rounded-lg border border-field bg-raised p-2 text-xs"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
            <span className="text-l3">字体风格</span>
            <span className="inline-flex rounded-md bg-inset p-0.5">
              <button
                type="button"
                aria-pressed={!readingSerif}
                onClick={() => {
                  if (readingSerif) onToggleSerif();
                }}
                className={`rounded-sm px-2 py-0.5 text-micro transition-colors ${
                  !readingSerif ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:text-l1"
                }`}
              >
                无衬线
              </button>
              <button
                type="button"
                aria-pressed={readingSerif}
                onClick={() => {
                  if (!readingSerif) onToggleSerif();
                }}
                className={`rounded-sm px-2 py-0.5 font-serif text-micro transition-colors ${
                  readingSerif ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:text-l1"
                }`}
              >
                衬线
              </button>
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-hairline px-1 pt-1.5">
            <span className="text-l3">阅读字号</span>
            <span
              className="flex h-6 shrink-0 items-center rounded-md bg-inset p-0.5"
              title={`${IS_MAC ? "⌘" : "Ctrl+"}= 放大、${IS_MAC ? "⌘" : "Ctrl+"}- 缩小、${IS_MAC ? "⌘" : "Ctrl+"}0 还原`}
            >
              <button
                type="button"
                onClick={() => onChangeFont(writeReadingFont(stepReadingFont(readingFont, -1)))}
                aria-label="缩小字号"
                className="rounded-sm px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                A−
              </button>
              <button
                type="button"
                onClick={() => onChangeFont(writeReadingFont(READ_FONT_DEFAULT))}
                title={`点一下还原默认字号（${READ_FONT_DEFAULT}px）`}
                aria-label="还原默认字号"
                className="rounded-sm px-1.5 font-mono text-micro tabular-nums text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                {readingFont}
              </button>
              <button
                type="button"
                onClick={() => onChangeFont(writeReadingFont(stepReadingFont(readingFont, 1)))}
                aria-label="放大字号"
                className="rounded-sm px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                A+
              </button>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 文件预览编辑器（P4）：Monaco 取代只读 pre。
 * 内容经 read_file_preview 加载（根目录约束、二进制/截断处理沿用后端），
 * 脏状态上报给调用方（预览页签的脏点），保存走 save_file_preview（原子写）。
 * png/jpg/gif/webp/svg 在入口处改走 ImagePreview，避免 NUL 嗅探报「二进制不支持」。
 */
function TextFilePreviewEditor({
  path,
  root,
  onDirtyChange,
  autoSave,
  revealLine,
  revealNonce,
  onDiscuss,
  onParagraphReview,
  onAnnotate,
  chatAnnotationScope,
  onEditImageInChat,
  annotateCopy,
  readOnly,
  hideReadOnlyToolbar,
  hideImmersive,
  onOpenFile,
  onOpenReader,
  modeTick,
  leading,
  trailing,
  hideFileName,
  hideBranchBadge,
  headerTall,
  folderTick,
  mainRepoIsHome,
  compact,
  onPdfRef,
  focusText,
}: {
  path: string;
  root: string;
  /** 外层文件树/文件夹变动信号（交由 md 阅读态核内嵌图版本，免去重复递归监听） */
  folderTick?: number;
  /** 窄栏排版（阅读区笔记栏）：md 阅读态标题字号收一档 */
  compact?: boolean;
  /** md 阅读态正文里的页码/图表引用可点（阅读区笔记栏：点了跳 PDF） */
  onPdfRef?: (ref: PdfJumpRef) => void;
  /** 定位到含这段文字的地方：阅读态滚到那一块并闪一下，编辑态选中并居中（nonce 递增即执行） */
  focusText?: { text: string; nonce: number } | null;
  onDirtyChange?: (dirty: boolean) => void;
  /** 停手 1.5 秒自动保存（阅读区笔记栏，2026-11-05 用户：笔记编辑要完善——关阅读区不再丢没存的字）。
   *  走同一条带版本号的保存：磁盘上已是别的版本（Agent 刚写过）照旧摆出对比合并，不覆盖 */
  autoSave?: boolean;
  /** 打开后滚到这一行。终端路径点击与右侧文件栏对照传入。 */
  revealLine?: number | null;
  revealNonce?: number;
  /** md 阅读视图 / 代码选段引用：写入对话引用条或活跃终端输入（send=true 直接发送） */
  onDiscuss?: (
    text: string,
    fileName: string,
    send?: boolean,
    meta?: { line?: number; endLine?: number },
  ) => string | null | Promise<string | null>;
  onParagraphReview?: (text: string, meta?: { line: number; endLine: number }) => void;
  /** 审阅划选「加进意见」：选段和批注追加到意见框 */
  onAnnotate?: ReviewAnnotate;
  /** 对话页右栏聊天模式下的待发批注池作用域（tabId） */
  chatAnnotationScope?: string | null;
  /** 对话页右栏预览：点正文内嵌图或图片文件后一键送进左侧聊天标注台 */
  onEditImageInChat?: (absPath: string, leadText?: string, mode?: ImageStageMode) => void;
  annotateCopy?: AnnotateCopy;
  /** 宿主要求只读（阅读区抽查：笔记还在工作区里等评审）：值是工具条上给人看的原因 */
  readOnly?: string;
  hideReadOnlyToolbar?: boolean;
  /** 宿主声明「主仓库就是这份文件的正常落点」（阅读区笔记栏：笔记本来就记在项目里，属日常积累面，
   *  不进任何工作区分支）：不挂琥珀色「主仓库（非分支）」、保存不再每次弹危险确认。 */
  mainRepoIsHome?: boolean;
  /** 嵌入阅读区笔记栏等宿主时置 true：自带的 ⺆ 全宽沉浸层是 z-30，压在阅读区 z-40 下面会失灵。
   *  例外：md 阅读态 + onOpenReader 的「进阅读区」按钮照常显示——它跳去真正的 z-40 阅读区，
   *  不经过 z-30 层（文件页 md 预览就靠这个入口，2026-09-20） */
  hideImmersive?: boolean;
  /** md 阅读视图相对链接的打开去向（阅读区笔记栏原地打开）；缺省走 previewReq 终端页预览 */
  onOpenFile?: (absPath: string) => void;
  /** md 阅读态「⛶ 沉浸阅读」改为进三栏阅读区（笔记｜PDF｜Agent，配对失败由调用方提示）；
      缺省保持自带的单栏沉浸层 */
  onOpenReader?: () => void;
  /** 外部触发「阅读/编辑」翻转的信号（阅读区 ⌘E；先例：TerminalPage readerAgentTick
      同款 tick/signal 模式）——值变化即翻转，初挂载不动作；传了它才在按钮 title 上带快捷键 */
  modeTick?: number;
  /** 审阅笔记列表收起后的展开按钮。放进标题栏，不另占一列。 */
  leading?: ReactNode;
  /** 工具条右侧附加入口（如「文件版本」或「新窗口」），与查找/保存同排，免另起一行 */
  trailing?: ReactNode;
  /** 外层宿主头已展示文件名时隐藏工具条里的重复文件名 */
  hideFileName?: boolean;
  /** 外层宿主已明确归属当前审阅分支（如 WorkspaceReviewView）时隐藏重复的「分支 xxx」徽标 */
  hideBranchBadge?: boolean;
  /** 置于运行页统一右栏时将工具条拉齐到 h-9，与最右侧文件树单行搜索栏齐平 */
  headerTall?: boolean;
}) {
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [monacoEditor, setMonacoEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [editorHint, setEditorHint] = useState<string | null>(null);
  const editorHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showEditorHint = useCallback((msg: string) => {
    setEditorHint(msg);
    if (editorHintTimerRef.current) clearTimeout(editorHintTimerRef.current);
    editorHintTimerRef.current = setTimeout(() => setEditorHint(null), 3000);
  }, []);
  useEffect(
    () => () => {
      if (editorHintTimerRef.current) clearTimeout(editorHintTimerRef.current);
    },
    [],
  );
  // 编辑器宿主节点独立于 React 渲染树：沉浸编辑切换只移动 DOM 节点，
  // Monaco 实例、undo 栈、dirty 与光标全部保留（React 重挂会丢实例）
  const hostElRef = useRef<HTMLDivElement | null>(null);
  if (!hostElRef.current) hostElRef.current = document.createElement("div");
  const normalSlotRef = useRef<HTMLDivElement>(null);
  const immersiveSlotRef = useRef<HTMLDivElement>(null);
  const mdBodyRef = useRef<HTMLDivElement | null>(null);
  const immersiveMdBodyRef = useRef<HTMLDivElement | null>(null);
  const [text, setText] = useState<string | null>(null);
  /** text 对应的文件路径：路径切换后旧内容不等新加载、立即视为无效（防残留误导） */
  const textPathRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  /** 所在文件夹的变动次数（交给 md 阅读态核内嵌图版本） */
  const [fsTick, setFsTick] = useState(0);
  /** 打开后磁盘上的文件被外部删除或移走 */
  const [diskMissing, setDiskMissing] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [fileReadOnly, setReadOnlyReason] = useState<string | null>(null);
  const readOnlyReason = readOnly ?? fileReadOnly;
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ctx, setCtx] = useState<PathContext | null>(null);
  // 粘贴图片等输入侧动作的瞬态轻反馈（3s 自动消，同终端页 inputNote 模式）
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const pasteNoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function flashPasteNote(text: string) {
    setPasteNote(text);
    if (pasteNoteTimerRef.current) clearTimeout(pasteNoteTimerRef.current);
    pasteNoteTimerRef.current = setTimeout(() => setPasteNote(null), 3000);
  }
  useEffect(
    () => () => {
      if (pasteNoteTimerRef.current) clearTimeout(pasteNoteTimerRef.current);
    },
    [],
  );
  // 阅读/编辑模式与沉浸覆盖层（md/html 有阅读态；其他文本固定编辑态）
  const isMd = isMarkdownPath(path);
  const isHtml = isHtmlPath(path);
  const hasReadMode = isMd || isHtml;
  const [mode, setMode] = useState<"read" | "edit">(hasReadMode ? "read" : "edit");
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [immersive, setImmersive] = useState(false);
  const [readingSerif, setReadingSerif] = useState(() => {
    try {
      return localStorage.getItem("ccode.mdReadingSerif") === "1";
    } catch {
      return false;
    }
  });
  const toggleReadingSerif = () => {
    setReadingSerif((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("ccode.mdReadingSerif", next ? "1" : "0");
      } catch {
        /* 隐私模式静默忽略 */
      }
      return next;
    });
  };
  // 这份 md 能不能进三栏沉浸阅读（note-pdf-pair.ts）：配得上本篇 PDF 才给「沉浸阅读」；CHANGELOG、README 这类
  // 配不上的只给「全屏阅读」（2026-10-25 用户：没有 PDF 的文件预览也挂「沉浸阅读」有歧义）
  const notePaired = useNotePaired(path, isMd && Boolean(onOpenReader));
  // 双击段落跳源码行（2026-10-14 拍板）：{line, nonce} 同 modeTick 的 tick 模式——
  // 双击同一块两次也要重新定位（revealLine prop 的同值不重触发不适用于交互重放）
  const [jumpReveal, setJumpReveal] = useState<{
    line: number;
    nonce: number;
  } | null>(null);
  const jumpNonceRef = useRef(0);
  const jumpDoneNonceRef = useRef(0);
  /** 编辑中磁盘上出现的新版本（Agent 或别的程序改了）；null = 没有 */
  const [diskChange, setDiskChange] = useState<FilePreviewSnapshot | null>(null);
  /** 对比合并界面（保存撞车或点了「对比合并」） */
  const [mergeOpen, setMergeOpen] = useState(false);
  const [saveAsCopyOpen, setSaveAsCopyOpen] = useState(false);
  /** 这份文件不是 UTF-8 时认出的编码（GBK 等），保存照它写回；saveAsUtf8 = 人点了「改用 UTF-8 保存」 */
  const [fileEncoding, setFileEncoding] = useState<string | null>(null);
  const [saveAsUtf8, setSaveAsUtf8] = useState(false);
  const [fontSize, setFontSize] = useState(readEditorFont);
  useEffect(() => onEditorFontChange(setFontSize), []);
  useFollowCodeFont(monacoEditor, () => monaco.editor.remeasureFonts());
  useEffect(() => {
    editorRef.current?.updateOptions({ fontSize });
  }, [fontSize]);
  const [readingFont, setReadingFont] = useState(readReadingFont);
  useEffect(() => onReadingFontChange(setReadingFont), []);
  const rootRef = useRef<HTMLDivElement>(null);
  /** md 阅读态的位置查询（阅读 ⇄ 编辑保位置） */
  const mdSyncRef = useRef<MdViewSync | null>(null);
  /** 编辑 → 阅读时要滚到的源码行（阅读态挂载时用一次） */
  const [readInitialLine, setReadInitialLine] = useState<number | null>(null);
  /** 阅读 → 编辑时要滚到顶上的源码行 */
  const [editScrollLine, setEditScrollLine] = useState<{ line: number; nonce: number } | null>(null);
  const [findTick, setFindTick] = useState(0);

  /** 编辑→阅读：把编辑器缓冲（含未保存改动）同步进 text 状态。
      编辑期间 text 不随键入更新、dirty 时 watcher 也停订，不同步的话
      阅读态永远停在旧盘稿（新增/删除都看不见）；反向（text → 编辑器）
      由既有的 external-reload effect 负责，模型相同会自行跳过 */
  function switchMode(m: "read" | "edit", keepPlace = true) {
    if (m === mode) return;
    if (m === "read" && editorRef.current) {
      setText(editorRef.current.getValue());
      // 切过去仍看着编辑器里这一段（只 md 有块映射；html 阅读态在沙箱里，不对位）
      setReadInitialLine(
        keepPlace && isMd ? (editorRef.current.getVisibleRanges()[0]?.startLineNumber ?? null) : null,
      );
    }
    if (m === "edit" && keepPlace && isMd) {
      const line = mdSyncRef.current?.topLine() ?? null;
      if (line && line > 1) {
        jumpNonceRef.current += 1;
        setEditScrollLine({ line, nonce: jumpNonceRef.current });
      }
    }
    setMode(m);
  }

  /** 阅读态双击段落的落点：切编辑态；拿到行号则排队定位（定位 effect 在 revealLine 邻近） */
  function jumpToSource(line: number | null) {
    switchMode("edit", false);
    if (line !== null && line > 0) {
      jumpNonceRef.current += 1;
      setJumpReveal({ line, nonce: jumpNonceRef.current });
    }
  }

  /** 把 md-edit 纯函数的结果回写编辑器：整文替换 + undo 止点 + 还原选区（offset↔position）。
      全文替换单条 edit，大文件开销可忽略；undo 一步成组 */
  function applyMdEdit(
    fn: (text: string, s: number, e: number) => MdEditResult,
  ) {
    const ed = editorRef.current;
    const model = ed?.getModel();
    const sel = ed?.getSelection();
    if (!ed || !model || !sel) return;
    const s = model.getOffsetAt(sel.getStartPosition());
    const e = model.getOffsetAt(sel.getEndPosition());
    const r = fn(model.getValue(), s, e);
    if (r.text === model.getValue() && r.selStart === s && r.selEnd === e) return;
    ed.focus();
    // 前后双止点：把格式化独立成一步 undo，不与之前的连续打字并组
    ed.pushUndoStop();
    ed.executeEdits("md-format", [
      { range: model.getFullModelRange(), text: r.text },
    ]);
    ed.pushUndoStop();
    const p1 = model.getPositionAt(r.selStart);
    const p2 = model.getPositionAt(r.selEnd);
    ed.setSelection({
      startLineNumber: p1.lineNumber,
      startColumn: p1.column,
      endLineNumber: p2.lineNumber,
      endColumn: p2.column,
    });
  }

  /** 回车续列表（md）：列表项继承前缀（任务清单重置未勾选）、空项退出；
      非列表行保持默认「换行 + 保留缩进」的等价实现。多光标只处理主光标 */
  function mdEnter() {
    const ed = editorRef.current;
    const model = ed?.getModel();
    const sel = ed?.getSelection();
    if (!ed || !model || !sel || !ed.hasTextFocus()) return;
    const line = model.getLineContent(sel.startLineNumber);
    const lead = /^[\t ]*/.exec(line)![0];
    const cont = continueListItem(line);
    ed.pushUndoStop();
    if (cont.kind === "continue") {
      ed.executeEdits("md-enter", [
        { range: sel, text: "\n" + lead + cont.prefix },
      ]);
      ed.pushUndoStop();
    } else if (cont.kind === "exit") {
      ed.executeEdits("md-enter", [
        {
          range: {
            startLineNumber: sel.startLineNumber,
            startColumn: 1,
            endLineNumber: sel.startLineNumber,
            endColumn: model.getLineMaxColumn(sel.startLineNumber),
          },
          text: cont.clean,
        },
      ]);
      ed.pushUndoStop();
      ed.setPosition({
        lineNumber: sel.startLineNumber,
        column: cont.clean.length + 1,
      });
    } else {
      // 键盘路径不再到达（监听层只在列表行接管），留作防御
      ed.executeEdits("md-enter", [{ range: sel, text: "\n" + lead }]);
      ed.pushUndoStop();
    }
  }

  // 外部快捷键翻转（阅读区 ⌘E）：tick 变化即翻转一次；初挂载跳过
  const modeTickRef = useRef(modeTick);
  useEffect(() => {
    if (modeTickRef.current === modeTick) return;
    modeTickRef.current = modeTick;
    if (hasReadMode) switchMode(mode === "read" ? "edit" : "read");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modeTick]);

  // 宿主节点挂到当前槽位（普通位置或沉浸覆盖层），移动不重建编辑器
  useEffect(() => {
    const host = hostElRef.current!;
    const slot =
      immersive && mode === "edit" ? immersiveSlotRef.current : normalSlotRef.current;
    slot?.appendChild(host);
    host.className = `min-h-0 flex-1${mode === "read" ? " hidden" : ""}`;
  }, [immersive, mode]);

  // 路径切换时按文件类型重置阅读/编辑与沉浸态
  useEffect(() => {
    setMode(isMarkdownPath(path) || isHtmlPath(path) ? "read" : "edit");
    setImmersive(false);
  }, [path]);

  // 沉浸覆盖层（阅读/编辑共用）：Esc 优先退出全屏并阻止冒泡，不连带退出外层右栏铺满
  useEffect(() => {
    if (!immersive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setImmersive(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [immersive]);

  // 路径归属查询（失败/未命中不显示徽标）
  useEffect(() => {
    let cancelled = false;
    setCtx(null);
    invoke<PathContext>("path_context", { path })
      .then((c) => {
        if (!cancelled && c.kind !== "other") setCtx(c);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [path]);

  // 磁盘上的最新内容（加载/保存时更新）：外部变化重载时用于比对，避免自己保存触发的回环
  const lastSavedRef = useRef<FilePreviewSnapshot | null>(null);
  /** 刚接过来的搬家草稿：编辑器建好后标脏、恢复光标与滚动 */
  const pendingDraftRef = useRef<PreviewDraft | null>(null);
  // executeEdits 做外部内容替换期间置位，dirty 监听跳过这次程序性改动
  const applyingExternalRef = useRef(false);

  // 加载文件内容
  useEffect(() => {
    let cancelled = false;
    setText(null);
    setError(null);
    setDiskMissing(false);
    setDirty(false);
    dirtyRef.current = false;
    savingRef.current = false;
    setSaving(false);
    lastSavedRef.current = null;
    setReadOnlyReason(null);
    onDirtyChange?.(false);
    void (async () => {
      try {
        const p = await invoke<FilePreviewSnapshot>(
          "read_file_preview",
          { path, root },
        );
        if (cancelled) return;
        textPathRef.current = path;
        setTruncated(p.truncated);
        setReadOnlyReason(p.readOnlyReason);
        setFileEncoding(p.encoding ?? null);
        setSaveAsUtf8(false);
        // 从另一个位置搬过来的没保存修改（侧栏 ⇄ 窗口预览，file-draft-handoff）：接着改，不丢
        const draft = p.revision ? takeDraft(path) : null;
        if (draft) {
          pendingDraftRef.current = draft;
          lastSavedRef.current = draft.baseline;
          setMode(draft.mode);
          setText(draft.text);
          if (p.text !== draft.baseline.text) setDiskChange(p);
          return;
        }
        lastSavedRef.current = p;
        setText(p.text);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, root, reloadKey]);

  // text 只有在属于当前 path 时才有效；切换路径的瞬间旧内容立即失效（空白等待新加载）
  const ready = text !== null && textPathRef.current === path;

  // 外部变化自动刷新（合并/agent 写盘等）：用非递归单文件监听 watch_file，只响应当前文件变动，
  // 避免打开项目根目录文件时整个子目录树的任何无关写入都触发重读。
  // 有未保存修改时不覆盖，只记下磁盘上的新版本、顶上提示一条（diskChange），由人选对比合并或用磁盘版本
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let watchId: string | null = null;
    let refreshGeneration = 0;
    void (async () => {
      try {
        watchId = await invoke<string>("watch_file", { path });
        if (cancelled) {
          invoke("unwatch_dir", { id: watchId }).catch(() => {});
          return;
        }
        const fn = await listen(`fs-changed-${watchId}`, async () => {
          if (cancelled) return;
          setFsTick((n) => n + 1);
          try {
            const generation = ++refreshGeneration;
            const p = await invoke<FilePreviewSnapshot>("read_file_preview", { path, root });
            if (cancelled || generation !== refreshGeneration || savingRef.current) return;
            setDiskMissing(false);
            if (dirtyRef.current) {
              // 磁盘内容与打开时（或上次保存时）不同才算有新版本；自己保存引起的事件对得上，不提示
              if (p.text !== lastSavedRef.current?.text) setDiskChange(p);
              return;
            }
            {
              setDiskChange(null);
              const ed = editorRef.current;
              const model = ed?.getModel();
              if (ed && model && model.getValue() !== p.text) {
                applyingExternalRef.current = true;
                try {
                  ed.executeEdits("external-reload", [{ range: model.getFullModelRange(), text: p.text }]);
                } finally {
                  applyingExternalRef.current = false;
                }
              }
              lastSavedRef.current = p;
              setTruncated(p.truncated);
              setReadOnlyReason(p.readOnlyReason);
              setText(p.text);
            }
          } catch {
            // 文件被外部删除或移走：保留当前缓冲但顶上明示，不让用户盲编到保存才报错
            if (!cancelled) setDiskMissing(true);
          }
        });
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
      } catch {
        /* 路径不可监听：退回手动重开 */
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
      if (watchId) invoke("unwatch_dir", { id: watchId }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, root, ready]);

  // 创建/销毁编辑器；只读状态单独更新，不因文件增长而重建旧内容。
  // 同路径的外部内容更新不重建编辑器，由下方同步 effect 走 executeEdits，保住滚动/光标/undo。
  useEffect(() => {
    if (!ready) return;
    syncMonacoTheme(); // 创建前对齐当前 data-theme 的编辑器面色
    const ed = monaco.editor.create(hostElRef.current!, {
      value: text!,
      language: languageFor(path),
      theme: MONACO_THEME,
      readOnly: truncated || readOnlyReason !== null,
      // md 开折行（2026-10-14 拍板）：笔记栏窄栏 + reflowBlockText 接成的中文单行长段，
      // 不折行时源码态要横向滚动盲找位置；其他语言保持默认不折行
      wordWrap: isMd ? "on" : "off",
      // md 缩进 2 空格（列表嵌套），其他语言保持 monaco 默认
      ...(isMd ? { insertSpaces: true, tabSize: 2 } : {}),
      minimap: { enabled: false },
      fontSize,
      automaticLayout: true,
      scrollBeyondLastLine: false,
      renderWhitespace: "none",
      // 关闭 unicode 高亮（VS Code 式防 Trojan Source 特性）：其 locale 精确匹配
      // zh-hans 在 WKWebView 里拿不到（_os 得 zh-Hans-CN、_vscode 得 zh-cn，均不命中），
      // 回落 _default 后全角标点（）：；， 全部被套黄色方框；即使命中，
      // 科研笔记里大量出现的 −（U+2212）×（U+00D7）也照框不误——对中文笔记纯噪音
      unicodeHighlight: {
        ambiguousCharacters: false,
        invisibleCharacters: false,
        nonBasicASCII: false,
      },
    });
    editorRef.current = ed;
    setMonacoEditor(ed);
    const sub = ed.onDidChangeModelContent(() => {
      if (applyingExternalRef.current) return;
      dirtyRef.current = true;
      setDirty(true);
      onDirtyChange?.(true);
      scheduleAutoSaveRef.current();
    });
    const draft = pendingDraftRef.current;
    if (draft) {
      pendingDraftRef.current = null;
      dirtyRef.current = true;
      setDirty(true);
      onDirtyChange?.(true);
      if (draft.viewState) ed.restoreViewState(draft.viewState as monaco.editor.ICodeEditorViewState);
    }
    const editorPath = path;
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      const baseline = lastSavedRef.current;
      if (autoSaveRef.current && dirtyRef.current && baseline?.revision && !savingRef.current) {
        // 自动保存的编辑器关掉时还有没存的：带版本号当场存（磁盘上已是别的版本就存不进，不覆盖 Agent 刚写的）
        void invoke<string>("save_file_preview", {
          path: editorPath,
          root,
          text: ed.getValue(),
          expectedRevision: baseline.revision,
          encoding: baseline.encoding ?? null,
        }).catch((e) => console.warn("关闭时自动保存笔记失败", e));
      } else if (dirtyRef.current && lastSavedRef.current) {
        // 宿主搬家（arm 过）时把没保存的修改寄存给下一个编辑器
        stashDraftIfArmed(editorPath, {
          text: ed.getValue(),
          baseline: lastSavedRef.current,
          mode: modeRef.current,
          viewState: ed.saveViewState(),
        });
      }
      sub.dispose();
      ed.dispose();
      editorRef.current = null;
      setMonacoEditor(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // 终端路径点击的滚行：响应式执行——同文件换行号、编辑器后建好都能滚到。
  // 必须依赖 ready：编辑器创建晚于本 effect 首跑（创建 effect 定义在前、
  // ready 翻 true 的同一 commit 先建编辑器再重跑这里），否则首开/切文件的行号丢失
  //（2026-10-11 复核实证）。
  useEffect(() => {
    if (!ready || !revealLine || revealLine <= 0) return;
    const ed = editorRef.current;
    if (!ed) return;
    const total = ed.getModel()?.getLineCount() ?? revealLine;
    const line = Math.max(1, Math.min(revealLine, total));
    ed.revealLineInCenter(line);
    ed.setPosition({ lineNumber: line, column: 1 });
    const deco = ed.createDecorationsCollection?.([
      {
        range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
        options: { isWholeLine: true, className: "ccode-editor-target-line" },
      },
    ]);
    const raf = requestAnimationFrame(() => {
      if (editorRef.current === ed) ed.revealLineInCenter(line);
    });
    return () => {
      cancelAnimationFrame(raf);
      deco?.clear();
    };
  }, [revealLine, revealNonce, ready]);

  // 双击段落跳源码行的定位执行：nonce 去重防阅读⇄编辑往返时旧定位重放；
  // reveal 等一帧——刚从隐藏态显示时 automaticLayout 的 ResizeObserver 下一帧才
  // 补高度，立即 reveal 会按 0 高度算成顶部对齐
  useEffect(() => {
    if (!jumpReveal || !ready || mode !== "edit") return;
    if (jumpDoneNonceRef.current === jumpReveal.nonce) return;
    jumpDoneNonceRef.current = jumpReveal.nonce;
    const ed = editorRef.current;
    if (!ed) return;
    // 截断/外部变化兜底夹取：目标行不在缓冲里时夹到最后有效行
    const total = ed.getModel()?.getLineCount() ?? jumpReveal.line;
    const line = Math.max(1, Math.min(jumpReveal.line, total));
    ed.setPosition({ lineNumber: line, column: 1 });
    const raf = requestAnimationFrame(() => {
      ed.revealLineInCenter(line);
      ed.focus();
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpReveal, ready, mode]);

  // 阅读 → 编辑保位置：把阅读态顶上那一块的源码行滚到编辑器顶上（不动光标）；等一帧同双击定位的理由
  useEffect(() => {
    if (!editScrollLine || !ready || mode !== "edit") return;
    const ed = editorRef.current;
    if (!ed) return;
    const raf = requestAnimationFrame(() => {
      const total = ed.getModel()?.getLineCount() ?? editScrollLine.line;
      ed.setScrollTop(ed.getTopForLineNumber(Math.min(editScrollLine.line, total)));
    });
    return () => cancelAnimationFrame(raf);
  }, [editScrollLine, ready, mode]);

  // ⌘S / Ctrl+S 保存；编辑器有焦点时 ⌘= / ⌘- / ⌘0 调字号（capture 抢在 Monaco 前；沉浸层也在根节点里）
  const saveRef = useRef<() => void>(() => {});
  // 自动保存：每次改动重新计时，停手 1.5 秒存一次；编辑器卸载（关阅读区 / 换文件）时还有没存的，在下面创建 effect 的清理里当场存
  const autoSaveRef = useRef(Boolean(autoSave));
  autoSaveRef.current = Boolean(autoSave);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAutoSaveRef = useRef<() => void>(() => {});
  scheduleAutoSaveRef.current = () => {
    if (!autoSaveRef.current) return;
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      saveRef.current();
    }, 1500);
  };

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || !(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "s" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        saveRef.current();
        return;
      }
      if (modeRef.current === "read") {
        if (key === "=" || key === "+") {
          e.preventDefault();
          setReadingFont((v) => writeReadingFont(stepReadingFont(v, 1)));
        } else if (key === "-") {
          e.preventDefault();
          setReadingFont((v) => writeReadingFont(stepReadingFont(v, -1)));
        } else if (key === "0") {
          e.preventDefault();
          setReadingFont(writeReadingFont(READ_FONT_DEFAULT));
        }
        return;
      }
      if (!editorRef.current?.hasTextFocus()) return;
      if (key === "=" || key === "+") {
        e.preventDefault();
        setFontSize((v) => writeEditorFont(stepEditorFont(v, 1)));
      } else if (key === "-") {
        e.preventDefault();
        setFontSize((v) => writeEditorFont(stepEditorFont(v, -1)));
      } else if (key === "0") {
        e.preventDefault();
        setFontSize(writeEditorFont(EDITOR_FONT_DEFAULT));
      }
    };
    el.addEventListener("keydown", onKey, true);
    return () => el.removeEventListener("keydown", onKey, true);
  }, []);

  // 外部定位的编辑态分支（阅读态交给 MarkdownView）：找到这段文字选中并居中
  const focusDoneRef = useRef(0);
  useEffect(() => {
    if (!focusText || mode !== "edit" || !ready) return;
    if (focusDoneRef.current === focusText.nonce) return;
    const ed = editorRef.current;
    const model = ed?.getModel();
    if (!ed || !model) return;
    focusDoneRef.current = focusText.nonce;
    const needle = focusText.text.replace(/\s+/g, " ").trim().slice(0, 40);
    const hit = needle
      ? model.findMatches(needle, false, false, false, null, false)[0]
      : undefined;
    if (!hit) return;
    ed.revealRangeInCenter(hit.range);
    ed.setSelection(hit.range);
  }, [focusText, mode, ready]);

  // md 编辑快捷键（2026-10-14 补齐；当晚全量审查改版）：行内标记 ⌘B/⌘I/⌘⇧X/⌘⇧C 与
  // 回车续列表全走编辑器 DOM 的 capture 监听（与 ⌘E 同模式）。不用 addCommand——它
  // 挂在全局单例 keybinding 服务上：无 when 子句会跨编辑器串扰（别的预览 Enter 被
  // 吞）、编辑器销毁也不清理（每切一次文件泄漏一批绑定）、还会压掉查找控件输入框
  // 里的原生 Enter。capture + 命中才 preventDefault：组词、多光标、非列表行回车
  // 一律回落 Monaco 原生行为（保留缩进/括号等），不抢不漏
  useEffect(() => {
    const ed = editorRef.current;
    const dom = ed?.getDomNode();
    if (!ed || !dom || !isMd) return;
    // IME 锁：WKWebView 确认候选的 Enter 在 compositionend 之后到达（isComposing
    // 已翻 false、keyCode 13），只看事件态拦不住——锁保持到 compositionend 后一帧
    let composingLock = false;
    let unlockRaf = 0;
    const onCompositionStart = () => {
      cancelAnimationFrame(unlockRaf);
      composingLock = true;
    };
    const onCompositionEnd = () => {
      unlockRaf = requestAnimationFrame(() => (composingLock = false));
    };
    const imeActive = (e: KeyboardEvent) =>
      imeBlocksEnter({
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        composingLock,
      });
    const onKey = (e: KeyboardEvent) => {
      // 查找控件等内嵌输入框：焦点不在正文文本层，全不拦（Enter=下一个匹配等原生行为）
      if (!ed.hasTextFocus()) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const inlineMark =
        mod &&
        !e.altKey &&
        ((e.shiftKey && (key === "x" || key === "c")) ||
          (!e.shiftKey && (key === "b" || key === "i")));
      if (inlineMark) {
        if (imeActive(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const mark = e.shiftKey
          ? key === "x"
            ? "~~"
            : "`"
          : key === "b"
            ? "**"
            : "*";
        applyMdEdit((t, s, e) => toggleInlineMark(t, s, e, mark));
        return;
      }
      if (
        e.key === "Enter" &&
        !mod &&
        !e.shiftKey &&
        !e.altKey &&
        !imeActive(e) &&
        // 只在单光标且光标行确为列表项时才接管；其余回落原生 Enter
        ed.getSelections()?.length === 1 &&
        continueListItem(
          ed.getModel()?.getLineContent(ed.getPosition()?.lineNumber ?? 1) ?? "",
        ).kind !== "none"
      ) {
        e.preventDefault();
        e.stopPropagation();
        mdEnter();
      }
    };
    dom.addEventListener("keydown", onKey, true);
    dom.addEventListener("compositionstart", onCompositionStart, true);
    dom.addEventListener("compositionend", onCompositionEnd, true);
    return () => {
      cancelAnimationFrame(unlockRaf);
      dom.removeEventListener("keydown", onKey, true);
      dom.removeEventListener("compositionstart", onCompositionStart, true);
      dom.removeEventListener("compositionend", onCompositionEnd, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, isMd, path]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: truncated || readOnlyReason !== null });
  }, [ready, truncated, readOnlyReason]);

  // 编辑态粘贴图片（批次 B2）：剪贴板含 image/* 时接管粘贴——
  // 项目内 md 落 notes/assets/ 并在光标处插 ![](相对路径)；非项目文件回落临时图路径文本（终端粘贴同口径）
  useEffect(() => {
    const ed = editorRef.current;
    const dom = ed?.getDomNode();
    if (!ed || !dom || !isMd || truncated || readOnlyReason) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const item = Array.from(items).find((it) => it.type.startsWith("image/"));
      if (!item) return; // 纯文本粘贴走 Monaco 默认
      e.preventDefault();
      e.stopPropagation();
      const file = item.getAsFile();
      if (file) void pasteImageIntoMd(ed, file);
    };
    dom.addEventListener("paste", onPaste, true);
    return () => dom.removeEventListener("paste", onPaste, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, truncated, readOnlyReason, isMd, path, root]);

  // ⌘E 翻转阅读/编辑（modeTick 接线的宿主才拦）：焦点在编辑器里时 Monaco 会把
  // mod+E 消化成「用所选内容查找」并弹查找控件（StartFindWithSelectionAction 的
  // mac 默认绑定 CtrlCmd+KeyE），窗口级监听收不到——在编辑器 DOM 上 capture 拦截
  // （与上方粘贴图片同一模式）；stopPropagation 后 ReaderOverlay 的窗口监听不会
  // 二次翻转。无 modeTick 接线的宿主不承诺快捷键，保留 Monaco 原生行为
  useEffect(() => {
    const ed = editorRef.current;
    const dom = ed?.getDomNode();
    if (!ed || !dom || modeTick === undefined || !hasReadMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (!eventMatchesCombo(e, READER_MODE_HOTKEY)) return;
      e.preventDefault();
      e.stopPropagation();
      switchMode(mode === "read" ? "edit" : "read");
    };
    dom.addEventListener("keydown", onKey, true);
    return () => dom.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, modeTick, hasReadMode, mode, path]);

  /** 粘贴图片落盘并在光标处插入（executeEdits 会触发 dirty，沿用既有保存链路） */
  async function pasteImageIntoMd(
    ed: monaco.editor.IStandaloneCodeEditor,
    file: File,
  ) {
    flashPasteNote("正在保存图片…");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let insert: string;
      try {
        const cap = await invoke<{ relPath: string; absPath: string }>(
          "save_reader_capture",
          { projectRoot: root, imageBase64: bytesToBase64(bytes) },
        );
        insert = `![](${relMdLinkPath(path, cap.absPath)})`;
      } catch (reason) {
        // 不在已注册项目内：回落 <config>/ccode/tmp 临时图 + 路径文本；其它失败如实上报
        if (!String(reason).includes("不是 Mesa 项目")) throw reason;
        const p = await saveClipboardImage(bytes, imageExtFromMime(file.type));
        insert = escapeShellPath(p, IS_WINDOWS);
      }
      const sel = ed.getSelection();
      if (!sel) return;
      ed.executeEdits("paste-image", [{ range: sel, text: insert }]);
      ed.pushUndoStop();
      ed.focus();
      flashPasteNote("已插入图片");
    } catch (e) {
      flashPasteNote(`粘贴图片失败：${String(e)}`);
    }
  }

  // 主题切换跟随：data-theme 变化时按最新 CSS 变量重定义并应用（setTheme 全局生效，
  // 同时覆盖其他已挂载的编辑器实例；设置页色卡预览的瞬时翻转也只是多余一次重定义）
  useEffect(() => {
    const obs = new MutationObserver(() => {
      syncMonacoTheme();
      monaco.editor.setTheme(MONACO_THEME);
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => obs.disconnect();
  }, []);

  // 外部变化重载（合并/agent 写盘等）：整文替换但保留视图状态与 undo 栈。
  // 仅在非 dirty 时外部内容才会进来（上方监听 effect 的订阅条件），不会覆盖用户编辑
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || text === null || dirtyRef.current || savingRef.current) return;
    const model = ed.getModel();
    if (!model || model.getValue() === text) return;
    applyingExternalRef.current = true;
    ed.executeEdits("external-reload", [{ range: model.getFullModelRange(), text }]);
    applyingExternalRef.current = false;
  }, [text]);

  async function onSave() {
    const ed = editorRef.current;
    const baseline = lastSavedRef.current;
    if (!ed || !baseline?.revision || savingRef.current) return;
    if (!dirtyRef.current || readOnlyReason) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (
        ctx?.kind === "main" &&
        !mainRepoIsHome &&
        !(await confirmDialog(
          "这是主仓库（非工作区分支）的文件，保存会直接改动主项目。确认保存？",
          { danger: true },
        ))
      ) return;
      if (editorRef.current !== ed || textPathRef.current !== path) return;
      const submitted = ed.getValue();
      setError(null);
      const encoding = saveAsUtf8 ? null : (baseline.encoding ?? null);
      const revision = await invoke<string>("save_file_preview", {
        path, root, text: submitted, expectedRevision: baseline.revision, encoding,
      });
      if (!autoSaveRef.current) notifyResearchImpactChanged(root); // 主对话的影响清单按新内容重读
      if (editorRef.current !== ed || textPathRef.current !== path) return;
      const completion = previewSaveCompletion(submitted, ed.getValue(), revision, encoding);
      setFileEncoding(encoding);
      setSaveAsUtf8(false);
      lastSavedRef.current = completion.snapshot;
      dirtyRef.current = completion.dirty;
      setDirty(completion.dirty);
      onDirtyChange?.(completion.dirty);
    } catch (e) {
      if (editorRef.current !== ed) return;
      if (isSaveConflict(e)) {
        // 磁盘上已是别的版本：不报一句红字了事，直接摆出对比合并
        try {
          const disk = await invoke<FilePreviewSnapshot>("read_file_preview", { path, root });
          setDiskChange(disk);
          setMergeOpen(true);
          return;
        } catch {
          /* 读不到磁盘版本：落到下面照常报错 */
        }
      }
      setError(String(e));
    } finally {
      if (editorRef.current === ed) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  }
  saveRef.current = () => void onSave();

  /** 把编辑器换成磁盘上的这一版并视为已保存（不进 dirty） */
  function adoptSnapshot(p: FilePreviewSnapshot) {
    const ed = editorRef.current;
    const model = ed?.getModel();
    if (ed && model && model.getValue() !== p.text) {
      applyingExternalRef.current = true;
      try {
        ed.pushUndoStop();
        ed.executeEdits("disk-version", [{ range: model.getFullModelRange(), text: p.text }]);
        ed.pushUndoStop();
      } finally {
        applyingExternalRef.current = false;
      }
    }
    lastSavedRef.current = p;
    dirtyRef.current = false;
    setDirty(false);
    onDirtyChange?.(false);
    setTruncated(p.truncated);
    setReadOnlyReason(p.readOnlyReason);
    setFileEncoding(p.encoding ?? null);
    setSaveAsUtf8(false);
    setText(p.text);
    setDiskChange(null);
    setMergeOpen(false);
    setError(null);
  }

  /** 「用磁盘上的版本」：丢掉这边没保存的修改（先确认；编辑器里 ⌘Z 还能撤回到丢掉前） */
  async function takeDiskVersion() {
    if (!diskChange) return;
    if (
      !(await confirmDialog(
        "丢掉你这边没保存的修改，换成磁盘上的版本？换完在编辑器里按 ⌘Z 还能找回。",
        { danger: true, confirmText: "用磁盘上的版本" },
      ))
    )
      return;
    adoptSnapshot(diskChange);
  }

  /** 对比合并界面里「保存右边的内容」：以磁盘上那一版为基线保存；又被改了就刷新左边、返回提示 */
  async function saveMerged(merged: string): Promise<string | null> {
    const base = diskChange;
    if (!base?.revision) {
      return base?.readOnlyReason ?? "磁盘上的版本不能在这里保存（可能太大或编码不支持），请用系统应用打开处理";
    }
    if (
      ctx?.kind === "main" &&
      !mainRepoIsHome &&
      !(await confirmDialog("这是主仓库（非工作区分支）的文件，保存会直接改动主项目。确认保存？", { danger: true }))
    )
      return null;
    savingRef.current = true;
    setSaving(true);
    try {
      const encoding = saveAsUtf8 ? null : (base.encoding ?? null);
      const revision = await invoke<string>("save_file_preview", {
        path, root, text: merged, expectedRevision: base.revision, encoding,
      });
      notifyResearchImpactChanged(root);
      adoptSnapshot({ text: merged, truncated: false, revision, readOnlyReason: null, encoding });
      return null;
    } catch (e) {
      if (isSaveConflict(e)) {
        try {
          setDiskChange(await invoke<FilePreviewSnapshot>("read_file_preview", { path, root }));
        } catch {
          /* 读不到就保持左边旧内容 */
        }
        return "磁盘上又被改了一次，左边已换成最新版本，再看一眼后保存";
      }
      return String(e);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div ref={rootRef} data-unsaved-editor={dirty ? "true" : undefined} className="flex min-h-0 flex-1 flex-col">
      {/* 工具条：默认 h-8 与阅读区三栏齐平；运行页右栏 headerTall 时对齐 h-9 统一预览条 */}
      {(!hideReadOnlyToolbar || !readOnlyReason || mode === "edit") && <div className={`flex ${headerTall ? "h-9 bg-canvas px-2.5" : "h-8 bg-strip px-3"} shrink-0 items-center gap-2 border-b border-hairline text-xs`}>
        {leading}
        {!hideFileName && <span className="truncate text-l3">{path.split(/[\\/]/).pop()}</span>}
        {!hideBranchBadge && ctx?.kind === "worktree" && (
          <span
            className="flex min-w-0 items-center gap-1 text-l3"
            title={`该文件在工作区「${ctx.workspaceName}」的工作树里，改动属于分支 ${ctx.branch}。${WORKSPACE_CANDIDATE_WRITEBACK_NOTE}`}
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok-text" />
            <span className="truncate">分支 {ctx.branch}（候选）</span>
          </span>
        )}
        {ctx?.kind === "main" && !mainRepoIsHome && (
          <span
            className="flex min-w-0 items-center gap-1 text-warn-text"
            title={`该文件在主仓库（${ctx.branch}）里，改动不属于任何工作区分支——要改分支请从工作区进入`}
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn-text" />
            <span className="truncate">主仓库（非分支）</span>
          </span>
        )}
        {readOnlyReason && (
          <span className="shrink-0 rounded-md bg-warn/25 px-1.5 py-0.5 text-micro text-warn-text" title={readOnlyReason}>
            {truncated ? "已截断（只读）" : "只读"}
          </span>
        )}
        {fileEncoding && (
          <button
            type="button"
            onClick={() => {
              if (readOnlyReason) return;
              // 换编码也是一处改动：标脏，点保存才真写
              setSaveAsUtf8((v) => !v);
              dirtyRef.current = true;
              setDirty(true);
              onDirtyChange?.(true);
            }}
            title={
              saveAsUtf8
                ? `保存时改成 UTF-8（原来是 ${encodingLabel(fileEncoding)}）。再点一下改回原编码`
                : `这份文件是 ${encodingLabel(fileEncoding)} 编码，保存时照原编码写回。点一下改用 UTF-8 保存`
            }
            className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 font-mono text-micro text-l3 transition-colors hover:text-l1"
          >
            {saveAsUtf8 ? `${encodingLabel(fileEncoding)} → UTF-8` : encodingLabel(fileEncoding)}
          </button>
        )}
        {dirty && (
          <span
            className="size-1.5 shrink-0 rounded-full bg-warn-text"
            title="有未保存的修改"
            aria-label="有未保存的修改"
          />
        )}
        {hasReadMode && (
          <div className="flex shrink-0 items-center rounded-md border border-hairline bg-inset p-0.5 text-micro">
            {(["read", "edit"] as const).map((m) => (
              <button
                key={m}
                onClick={() => switchMode(m)}
                // 快捷键只有外部接线（modeTick，阅读区 ⌘E）时才在 title 上承诺
                title={
                  modeTick !== undefined
                    ? `${m === "read" ? "阅读" : "编辑"}（${comboLabel(READER_MODE_HOTKEY)} 切换）`
                    : undefined
                }
                className={`rounded-sm px-2 py-0.5 transition-colors ${
                  mode === m ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:text-l2"
                }`}
              >
                {m === "read" ? "阅读" : "编辑"}
              </button>
            ))}
          </div>
        )}
        {ready && Boolean(revealLine && revealLine > 0) && (
          <button
            type="button"
            onClick={() => {
              if (mode === "read") {
                jumpToSource(revealLine!);
              } else {
                const ed = editorRef.current;
                if (!ed) return;
                const total = ed.getModel()?.getLineCount() ?? revealLine!;
                const line = Math.max(1, Math.min(revealLine!, total));
                ed.setPosition({ lineNumber: line, column: 1 });
                ed.revealLineInCenter(line);
                ed.focus();
              }
            }}
            title={
              mode === "read"
                ? `当前定位第 ${revealLine} 行；点一下切到源码精确查看该行`
                : `回到第 ${revealLine} 行`
            }
            className="shrink-0 rounded-md bg-cta-pill px-1.5 py-0.5 font-mono text-micro text-cta-pill-text transition-opacity hover:opacity-90"
          >
            第 {revealLine} 行
          </button>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {readOnlyReason && !isHtml && (
            <button
              onClick={() => void openPath(path).catch((e) => setError(String(e)))}
              title="这份文件在这里只能看（太大、编码不支持或在项目外），用系统里的应用打开它来改"
              className="shrink-0 rounded-md px-2 py-0.5 text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              用系统应用打开
            </button>
          )}
          {ready && isHtml && mode === "read" && (
            <button
              onClick={() => void openPath(path).catch((e) => setError(String(e)))}
              title="预览里不跑脚本，交互图表（plotly 等）只显示静态部分；在浏览器里打开看完整效果"
              className="shrink-0 rounded-md px-2 py-0.5 text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              在浏览器打开
            </button>
          )}
          {ready && isMd && mode === "read" && (
            <>
              <MdToc bodyRef={mdBodyRef} watchKey={text} />
              <ReadingTypographyPopover
                readingSerif={readingSerif}
                onToggleSerif={toggleReadingSerif}
                readingFont={readingFont}
                onChangeFont={setReadingFont}
              />
              <button
                onClick={() => setFindTick((n) => n + 1)}
                title={`在这份文件里查找（${IS_MAC ? "⌘" : "Ctrl+"}F）`}
                aria-label="查找"
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                <Search size={13} strokeWidth={1.8} />
              </button>
            </>
          )}
          {ready && mode === "edit" && (
            <span
              className="flex h-6 shrink-0 items-center rounded-md bg-inset p-0.5"
              title={`编辑器字号 ${fontSize}（编辑器里 ${IS_MAC ? "⌘" : "Ctrl+"}= 放大、${IS_MAC ? "⌘" : "Ctrl+"}- 缩小、${IS_MAC ? "⌘" : "Ctrl+"}0 还原）`}
            >
              <button
                type="button"
                onClick={() => setFontSize((v) => writeEditorFont(stepEditorFont(v, -1)))}
                aria-label="缩小字号"
                className="rounded-sm px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                A−
              </button>
              <button
                type="button"
                onClick={() => setFontSize((v) => writeEditorFont(stepEditorFont(v, 1)))}
                aria-label="放大字号"
                className="rounded-sm px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                A+
              </button>
            </span>
          )}
          {ready &&
            ((isMd && mode === "read") || mode === "edit") &&
            Boolean(
              (isMd && mode === "read" && onOpenReader && notePaired) ||
                (!hideImmersive && (mode === "edit" || hasReadMode)) ||
                (!readOnlyReason && (mode === "edit" || dirty)) ||
                trailing,
            ) && (
              <span className="mx-0.5 h-3.5 w-px shrink-0 bg-hairline" aria-hidden="true" />
            )}
          {ready && isMd && mode === "read" && onOpenReader && notePaired ? (
            <button
              type="button"
              onClick={onOpenReader}
              title="进沉浸阅读区（笔记｜PDF｜Agent 三栏，自动配对本篇 PDF）"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              <BookOpen size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>沉浸阅读</span>
            </button>
          ) : (
            ready &&
            !hideImmersive &&
            (mode === "edit" || hasReadMode) && (
              <button
                type="button"
                onClick={() => setImmersive(true)}
                // 「沉浸阅读」专指笔记｜PDF｜Agent 三栏阅读区；这里只是把这份文件铺满窗口，叫「全屏」免得混；
                // 图标用 Maximize 四角方框，与右栏铺满（Maximize2 对角箭头）区分
                title={`铺满整个窗口${mode === "read" ? "阅读" : "编辑"}这份文件（Esc 退出）`}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                <Maximize size={12} strokeWidth={1.8} aria-hidden="true" />
                <span>{mode === "read" ? "全屏阅读" : "全屏编辑"}</span>
              </button>
            )
          )}
          {!readOnlyReason && (mode === "edit" || dirty) && (
            <button
              type="button"
              onClick={onSave}
              disabled={!dirty || saving}
              title={
                ctx?.kind === "main" && !mainRepoIsHome
                  ? `直接修改主项目（不属于任何分支），保存前会再确认（${IS_MAC ? "⌘" : "Ctrl+"}S）`
                  : `保存（${IS_MAC ? "⌘" : "Ctrl+"}S）`
              }
              className={
                dirty && !(ctx?.kind === "main" && !mainRepoIsHome)
                  ? `${compactPrimaryActionClass} h-6 shrink-0 px-2`
                  : `inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs transition-colors hover:bg-hover disabled:opacity-45 ${
                      ctx?.kind === "main" && !mainRepoIsHome
                        ? "bg-warn/20 font-medium text-warn-text"
                        : "text-l2"
                    }`
              }
            >
              {saving ? "保存中…" : ctx?.kind === "main" && !mainRepoIsHome ? "保存到主仓库" : "保存"}
            </button>
          )}
          {trailing}
        </div>
      </div>}
      {diskMissing && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-warn/25 px-3 py-1.5 text-xs text-warn-text">
          <span className="min-w-0 flex-1">
            磁盘上的这份文件已被删除或移走，当前内容仅留在预览缓冲中。
          </span>
          <button
            type="button"
            onClick={() => setReloadKey((n) => n + 1)}
            className="shrink-0 rounded-md border border-current/40 px-2 py-0.5 transition-colors hover:bg-hover"
          >
            重新检查
          </button>
        </div>
      )}
      {diskChange && dirty && !mergeOpen && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-warn/25 px-3 py-1.5 text-xs text-warn-text">
          <span className="min-w-0 flex-1">磁盘上的这份文件刚被改过（Agent 或别的程序），你这边还有没保存的修改。</span>
          <button
            type="button"
            onClick={() => setMergeOpen(true)}
            className="shrink-0 rounded-md border border-current/40 px-2 py-0.5 transition-colors hover:bg-hover"
          >
            对比合并
          </button>
          <button
            type="button"
            onClick={() => setSaveAsCopyOpen(true)}
            className="shrink-0 rounded-md border border-current/40 px-2 py-0.5 transition-colors hover:bg-hover"
          >
            另存为新文件…
          </button>
          <button type="button" onClick={() => void takeDiskVersion()} className="shrink-0 rounded-md px-2 py-0.5 transition-colors hover:bg-hover">
            用磁盘上的版本
          </button>
          <button type="button" onClick={() => setDiskChange(null)} className="shrink-0 rounded-md px-2 py-0.5 transition-colors hover:bg-hover">
            先不管
          </button>
        </div>
      )}
      {mergeOpen && diskChange && (
        <MergeConflictView
          fileName={path.split(/[\\/]/).pop() ?? path}
          language={languageFor(path)}
          disk={diskChange.text}
          mine={editorRef.current?.getValue() ?? text ?? ""}
          fontSize={fontSize}
          wordWrap={isMd}
          onSave={saveMerged}
          onTakeDisk={() => void takeDiskVersion()}
          onClose={() => setMergeOpen(false)}
        />
      )}
      {/* md 编辑格式行（2026-10-14 补齐）：按钮与快捷键同一套纯逻辑（md-edit），统一 Lucide 线条图标 */}
      {isMd && mode === "edit" && ready && !truncated && !readOnlyReason && (
        <div className="flex h-7 shrink-0 items-center gap-0.5 border-b border-hairline bg-strip px-2 text-xs">
          <button
            type="button"
            aria-label="加粗"
            title="加粗（⌘B / Ctrl+B）"
            onClick={() => applyMdEdit((t, s, e) => toggleInlineMark(t, s, e, "**"))}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Bold size={13} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="斜体"
            title="斜体（⌘I / Ctrl+I）"
            onClick={() => applyMdEdit((t, s, e) => toggleInlineMark(t, s, e, "*"))}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Italic size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="删除线"
            title="删除线（⌘⇧X / Ctrl+Shift+X）"
            onClick={() => applyMdEdit((t, s, e) => toggleInlineMark(t, s, e, "~~"))}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Strikethrough size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="行内代码"
            title="行内代码（⌘⇧C / Ctrl+Shift+C）"
            onClick={() => applyMdEdit((t, s, e) => toggleInlineMark(t, s, e, "`"))}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Code size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <span className="mx-1 h-3.5 w-px shrink-0 bg-hairline" />
          <button
            type="button"
            aria-label="无序列表"
            title="无序列表（回车自动续项）"
            onClick={() => applyMdEdit((t, s, e) => toggleLinePrefix(t, s, e, "- "))}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <List size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="任务清单"
            title="任务清单（回车自动续项，新项未勾选）"
            onClick={() => applyMdEdit((t, s, e) => toggleLinePrefix(t, s, e, "- [ ] "))}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <ListTodo size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="引用"
            title="引用"
            onClick={() => applyMdEdit((t, s, e) => toggleLinePrefix(t, s, e, "> "))}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Quote size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="链接"
            title="链接（选中文字后点，可接着输入地址）"
            onClick={() => applyMdEdit(wrapAsLink)}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Link2 size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      )}
      {error && (
        error.includes("二进制") ? (
          // 二进制本来就不在这里预览：中性说明 + 系统打开，不当成读取失败（不给没用的「重试」）
          <UnsupportedPreview path={path} />
        ) : error.includes("不存在或不可读") || error.includes("读取文件失败") ? (
          <PreviewErrorState
            error={error}
            kind="文件"
            path={path}
            onRetry={() => setReloadKey((n) => n + 1)}
          />
        ) : isBusyWriterSaveError(error) ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-warn/25 px-3 py-1.5 text-xs text-warn-text">
            <span className="min-w-0 flex-1">{error}</span>
            <button
              type="button"
              onClick={() => setSaveAsCopyOpen(true)}
              className="shrink-0 rounded-md border border-current/40 px-2 py-0.5 transition-colors hover:bg-hover"
            >
              另存为新文件…
            </button>
          </div>
        ) : (
          <p className="px-3 py-1 text-xs text-err-text">{error}</p>
        )
      )}
      {saveAsCopyOpen && (
        <CreateOrSaveAsFileModal
          open
          mode="save_as"
          root={root}
          defaultDir={parentDir(path) ?? root}
          saveAsSeed={{
            srcPath: path,
            suggestedName: path.split(/[\\/]/).pop() ?? "draft-copy.md",
            defaultDir: parentDir(path) ?? root,
            textOverride: editorRef.current?.getValue() ?? text ?? "",
          }}
          onClose={() => setSaveAsCopyOpen(false)}
          onCreated={(savedPath) => {
            setSaveAsCopyOpen(false);
            setError(null);
            onOpenFile?.(savedPath);
          }}
        />
      )}
      {pasteNote && <p className="px-3 py-1 text-xs text-l3">{pasteNote}</p>}
      {editorHint && <p className="shrink-0 bg-strip px-3 py-1 text-xs text-l3">{editorHint}</p>}
      {mode === "read" && ready && (
        isHtml ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <HtmlPreview html={text!} filePath={path} root={root} truncated={truncated} />
          </div>
        ) : (
          <MarkdownView
            text={text!}
            serif={readingSerif}
            fontSize={readingFont}
            fileName={path.split(/[\\/]/).pop() ?? path}
            filePath={path}
            root={root}
            onDiscuss={onDiscuss}
            onParagraphReview={onParagraphReview}
            onAnnotate={onAnnotate}
            chatAnnotationScope={chatAnnotationScope}
            onEditImageInChat={onEditImageInChat}
            annotateCopy={annotateCopy}
            onOpenFile={onOpenFile}
            onJumpToSource={isMd && !truncated && !readOnlyReason ? jumpToSource : undefined}
            compact={compact}
            onPdfRef={isMd ? onPdfRef : undefined}
            focusText={focusText}
            fsTick={fsTick + (folderTick ?? 0)}
            syncRef={mdSyncRef}
            hostBodyRef={mdBodyRef}
            initialLine={readInitialLine}
            revealLine={revealLine}
            revealNonce={revealNonce}
            findTick={findTick}
          />
        )
      )}
      {/* Monaco 宿主槽位（display:contents 不改变布局）：编辑器 DOM 节点由 effect 挂入，
          阅读态仅隐藏、沉浸编辑时移到覆盖层槽位——未保存改动/光标/undo 全程不丢，
          外部刷新与 dirty 语义沿用现有 watcher 链路不变 */}
      <div ref={normalSlotRef} className="contents" />
      {!onAnnotate && (chatAnnotationScope || onDiscuss || onParagraphReview) && (
        <MonacoSelectionCommentFloat
          editor={monacoEditor}
          hostEl={hostElRef.current}
          visible={ready && mode === "edit"}
          fileName={path.split(/[\\/]/).pop() ?? path}
          filePath={path}
          annotationScope={chatAnnotationScope ?? null}
          onParagraphReview={onParagraphReview}
          onQuote={
            onDiscuss
              ? (selected, fName, meta) => {
                  void Promise.resolve(onDiscuss(selected, fName, false, meta)).then((err) => {
                    showEditorHint(err ?? "已引用到对话输入框，接着写你的意见后发送");
                  });
                }
              : undefined
          }
          onHint={showEditorHint}
        />
      )}
      {immersive && (
        <div className="fixed inset-0 z-30 flex min-h-0 flex-col bg-canvas">
          <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-strip px-3 py-2 text-xs">
            <span className="truncate text-sm text-l1">
              {path.split(/[\\/]/).pop()}
            </span>
            <span className="text-l4">
              全屏{mode === "read" ? "阅读" : "编辑"} · Esc 退出
            </span>
            {(mode === "edit" || dirty) && !readOnlyReason && (
              <button
                onClick={onSave}
                disabled={!dirty || saving}
                title={
                  ctx?.kind === "main" && !mainRepoIsHome
                    ? "直接修改主项目（不属于任何分支），保存前会再确认"
                    : undefined
                }
                className={`ml-auto shrink-0 rounded-sm px-2 py-1 hover:bg-hover disabled:opacity-50 ${
                  ctx?.kind === "main" && !mainRepoIsHome ? "text-warn-text" : "text-l2"
                }`}
              >
                {saving ? "保存中…" : ctx?.kind === "main" && !mainRepoIsHome ? "保存到主仓库" : "保存"}
              </button>
            )}
            {mode === "read" && isMd && (
              <div className={`${!readOnlyReason && dirty ? "" : "ml-auto "}flex shrink-0 items-center gap-1`}>
                <MdToc bodyRef={immersiveMdBodyRef} watchKey={text} />
                <button
                  type="button"
                  aria-pressed={readingSerif}
                  onClick={toggleReadingSerif}
                  title={readingSerif ? "当前为学术衬线排版，点一下切回无衬线" : "切换为学术衬线阅读排版"}
                  className={`shrink-0 rounded-sm px-2 py-1 transition-colors ${
                    readingSerif
                      ? "bg-seg-sel font-medium text-l1"
                      : "text-l3 hover:bg-hover hover:text-l1"
                  }`}
                >
                  衬线
                </button>
                <span
                  className="flex h-6 shrink-0 items-center rounded-md bg-inset p-0.5"
                  title={`阅读字号 ${readingFont}px（${IS_MAC ? "⌘" : "Ctrl+"}= 放大、${IS_MAC ? "⌘" : "Ctrl+"}- 缩小、${IS_MAC ? "⌘" : "Ctrl+"}0 还原）`}
                >
                  <button
                    type="button"
                    onClick={() => setReadingFont((v) => writeReadingFont(stepReadingFont(v, -1)))}
                    aria-label="缩小字号"
                    className="rounded-sm px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                  >
                    A−
                  </button>
                  {readingFont !== READ_FONT_DEFAULT && (
                    <button
                      type="button"
                      onClick={() => setReadingFont(writeReadingFont(READ_FONT_DEFAULT))}
                      title={`点一下还原默认字号（${READ_FONT_DEFAULT}px）`}
                      aria-label="还原默认字号"
                      className="rounded-sm px-1 font-mono text-micro tabular-nums text-l2 transition-colors hover:bg-hover hover:text-l1"
                    >
                      {readingFont}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setReadingFont((v) => writeReadingFont(stepReadingFont(v, 1)))}
                    aria-label="放大字号"
                    className="rounded-sm px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                  >
                    A+
                  </button>
                </span>
              </div>
            )}
            <button
              onClick={() => setImmersive(false)}
              title={`退出全屏${mode === "read" ? "阅读" : "编辑"}（Esc）`}
              className={`${((mode === "edit" || dirty) && !readOnlyReason) || (mode === "read" && isMd) ? "" : "ml-auto "}inline-flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-l3 hover:bg-hover hover:text-l1`}
            >
              <X size={14} strokeWidth={1.8} aria-hidden="true" />
              <span>退出</span>
            </button>
          </div>
          {mode === "read" ? (
            isHtml ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <HtmlPreview html={text ?? ""} filePath={path} root={root} truncated={truncated} />
              </div>
            ) : (
              <MarkdownView
                text={text ?? ""}
                large
                serif={readingSerif}
                fontSize={readingFont}
                hostBodyRef={immersiveMdBodyRef}
                fileName={path.split(/[\\/]/).pop() ?? path}
                filePath={path}
                root={root}
                onDiscuss={onDiscuss}
                onParagraphReview={onParagraphReview}
                onAnnotate={onAnnotate}
                chatAnnotationScope={chatAnnotationScope}
                onEditImageInChat={onEditImageInChat}
                annotateCopy={annotateCopy}
                onOpenFile={onOpenFile}
                onJumpToSource={isMd && !truncated && !readOnlyReason ? jumpToSource : undefined}
                revealLine={revealLine}
                revealNonce={revealNonce}
              />
            )
          ) : (
            <div ref={immersiveSlotRef} className="contents" />
          )}
        </div>
      )}
    </div>
  );
}

/** 笔记本：默认按单元看，「源码」切回编辑器改 JSON（编辑器工具条左侧给「按单元看」回去） */
function NotebookHost(props: ComponentProps<typeof TextFilePreviewEditor>) {
  const [raw, setRaw] = useState(false);
  useEffect(() => setRaw(false), [props.path]);
  if (!raw) return <NotebookPreview path={props.path} root={props.root} onShowSource={() => setRaw(true)} />;
  return (
    <TextFilePreviewEditor
      {...props}
      leading={
        <>
          {props.leading}
          <button
            type="button"
            onClick={() => setRaw(false)}
            className="shrink-0 rounded-sm px-1.5 py-0.5 text-l2 hover:bg-hover"
          >
            ← 按单元看
          </button>
        </>
      }
    />
  );
}

function FilePreviewEditor(
  props: ComponentProps<typeof TextFilePreviewEditor>,
) {
  if (isPreviewableImagePath(props.path)) {
    return (
      <ImagePreview
        path={props.path}
        cwdHint={props.root}
        chatAnnotationScope={props.chatAnnotationScope}
        onEditInChat={
          props.onEditImageInChat ? (mode) => props.onEditImageInChat!(props.path, "", mode) : undefined
        }
      />
    );
  }
  // 宿主没先分流的 Office 文件（运行页右栏等走到这里）：幻灯给大纲，旧版 Office 给可转 PDF 的说明
  const kind = projectFilePreviewKind(props.path);
  if (kind === "slides") return <SlidesPreview path={props.path} cwdHint={props.root} />;
  if (kind === "audio" || kind === "video") {
    return <MediaPreview path={props.path} cwdHint={props.root} kind={kind} />;
  }
  if (kind === "notebook") return <NotebookHost {...props} />;
  if (kind === "legacy-doc") {
    return <UnsupportedPreview path={props.path} cwdHint={props.root} convertible />;
  }
  return <TextFilePreviewEditor {...props} />;
}

/** memo：父级重渲染不级联到 Monaco 编辑器 */
export default memo(FilePreviewEditor);
