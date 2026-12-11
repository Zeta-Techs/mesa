import { mentionedAudioFiles, mentionedImageFiles, mentionedVideoFiles, splitReplySections, type ReplySection } from "../chat-reply";
import { sanitizeDocumentHtml } from "../document-html";
import { createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { ChevronRight, Film, ImageOff, PenLine, SquareDashedMousePointer, Volume2, WandSparkles } from "lucide-react";
import { useAppStore } from "../store";
import { classifyMdHref, fileUrlToPath, mdHrefLine, resolveMdPath } from "../reader";
import { imageStageActions, type ImageStageMode } from "../chat-image";
import { chatMarked, renderChatMarkdownHtml } from "../chat-markdown-html";
import { cachedImageDims, cachedImageUrl, loadImageUrl, revalidateImageUrl } from "../image-cache";
import { hydrateMdImages } from "../md-image-hydrate";
import { decorateMdCodeBlocks, decorateMdTables, handleMdCodeCopyClick } from "../md-code-chrome";
import { renderMathInto } from "../md-math";
import { highlightCodeBlocks } from "../code-highlight";
import { citeTipFor, decorateCitations, linkFileRefs, linkStepStart } from "../chat-inline-refs";
import { HoverTip } from "./HoverTip";
import { Collapse } from "./PageFrame";
import ChatImageViewer from "./ChatImageViewer";
import { FileTypeGlyph } from "./FileTypeMark";
import { docThumb, docThumbKind, docTypeLabel } from "../doc-thumb";
import { formatBytes } from "../image-view";
import { useFileVersion } from "../file-watch";
import { pathKey, previewRoot } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import { splitMesaCardBlocks, type MesaCardSpec } from "../chat-cards";
import { splitVisualBlocks, type VisualBlockSpec } from "../visual-reply";
import { hasMermaidFence } from "../mermaid-blocks";
import MesaChatCard from "./ChatCards";
import ChatVisualCard from "./ChatVisualCard";

const MermaidDiagrams = lazy(() => import("./MermaidDiagrams"));

/**
 * 聊天层里图片进标注台的回调（ChatSurface 提供，把图放进输入框并展开看图标注台）。
 * 2026-11-22 用户拍板：点对话里的图默认进真看图灯箱（ChatImageViewer，可缩放平移、不污染输入框），
 * 只有点灯箱顶栏或图片悬停条上的「标出来问 AI / 出图改图 / 改示意图」才触发本回调进入标注台。
 */
export const ChatImageEditContext = createContext<((absPath: string, mode?: ImageStageMode) => void) | null>(null);
/** 这个对话里出图工具出过的图 → 用的哪个模型（键 = pathKey，chat-image-gen.ts captionsByPath）：图下面写一行模型名 */
export const ChatImageCaptionContext = createContext<ReadonlyMap<string, string> | null>(null);
/** 商量任务书的对话里点「开始」= 去那一步开工确认（ChatSurface 只在商量对话里提供，见 discuss-step-start.ts） */
export const ChatStepStartContext = createContext<(() => void) | null>(null);

/**
 * 聊天消息 Markdown 渲染（AI 回复正文；用户气泡保持纯文本）。
 * 与 FilePreviewEditor 的 MarkdownView 的关键差异：会话内容可能含联网抓取的文本，
 * 按不可信处理——用独立 Marked 实例（不碰 md-math 注册的全局实例），原始 HTML 一律转义
 * （raw <img> 会成为追踪像素/外泄通道）；聊天场景单换行很常见，开 breaks。
 * 图片与链接口径同 MarkdownView（批次 B2）：http(s) 图片不加载只显示文本，
 * 本地图片经 read_image_bytes 白名单换 data URL（rewrite 先换成 data-md-src 占位 span）；
 * 外链走系统浏览器，本地路径跳终端页预览。
 * 2026-10-21 排版一轮：公式（$ $$ 与模型常用的 \( \) / \[ \]，KaTeX 按需加载）、代码高亮、表格横滚壳与数字列、
 * 文献引用键胶囊、正文里提到的项目文件就地可点（取代回复末尾那排文件胶囊）；长回复分节的小标题照 Markdown 级别排。
 */
/**
 * HTML 上屏后的就地加工（按 html 跑一次；StrictMode 双跑各函数自己幂等）：表格壳、代码高亮、公式、
 * 引用胶囊、文件链接。图片与代码头栏在每次 layout 都扫（见 MarkdownBody）
 */
function useChatDecorations(ref: RefObject<HTMLElement | null>, html: string, cwd?: string | null, stepStart = false) {
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    if (stepStart) linkStepStart(host);
    decorateMdTables(host);
    void highlightCodeBlocks(host);
    void renderMathInto(host);
    void decorateCitations(host, cwd ?? null).then(() => (cwd ? linkFileRefs(host, cwd) : undefined));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, cwd, stepStart]);
}

export default function ChatMarkdown({
  text,
  cwd,
  suppressMentionedMedia = false,
}: {
  text: string;
  /** 会话工作目录：相对图片/链接的解析基准 + read_image_bytes 的 cwdHint */
  cwd?: string | null;
  /** 侧边提问等窄栏场景：不把正文中顺口提到的本机图片/音视频路径自动展开成大图卡片（显式 Markdown 图片照常） */
  suppressMentionedMedia?: boolean;
}) {
  const sections = useMemo(() => splitReplySections(text), [text]);
  const audios = useMemo(() => (suppressMentionedMedia ? [] : mentionedAudioFiles(text)), [text, suppressMentionedMedia]);
  const videos = useMemo(() => (suppressMentionedMedia ? [] : mentionedVideoFiles(text)), [text, suppressMentionedMedia]);
  // 内嵌的图与正文里提到的路径按会话目录解析后再比：一边写相对路径、一边写绝对路径也认得出是同一张
  const images = useMemo(
    () =>
      suppressMentionedMedia
        ? []
        : mentionedImageFiles(text, (p) => (p.startsWith("~") || !cwd ? p.replace(/\\/g, "/") : resolveMdPath(`${cwd}/_`, p))),
    [text, cwd, suppressMentionedMedia],
  );
  // 默认全部展开、点小节标题收起：原先只开第一节，长回答大半被藏在一串标题后面，
  // 读起来像内容丢了（2026-10-17 用户截图）
  const [closedSections, setClosedSections] = useState<Set<number>>(() => new Set());
  if (sections && sections.length > 1) {
    return (
      <div className="md-body md-chat">
        {sections.map((section, index) => {
          // 第一个小标题之前的引子没有标题（chat-reply 记作「正文」）：照常排版，不配折叠钮
          if (section.title === "正文") {
            return <MarkdownBody key={`lead-${index}`} text={section.body} cwd={cwd} />;
          }
          const open = !closedSections.has(index);
          return (
            <div key={`${section.title}-${index}`}>
              <SectionHeading
                section={section}
                open={open}
                cwd={cwd}
                onToggle={() =>
                  setClosedSections((prev) => {
                    const next = new Set(prev);
                    if (next.has(index)) next.delete(index);
                    else next.add(index);
                    return next;
                  })
                }
              />
              {section.body && (
                <Collapse open={open}>
                  <MarkdownBody text={section.body} cwd={cwd} />
                </Collapse>
              )}
            </div>
          );
        })}
        <MentionedImages paths={images} cwd={cwd} />
        <MentionedVideos paths={videos} cwd={cwd} />
        <MentionedAudios paths={audios} cwd={cwd} />
      </div>
    );
  }
  return (
    <div>
      <MarkdownBody text={text} cwd={cwd} />
      <MentionedImages paths={images} cwd={cwd} />
      <MentionedVideos paths={videos} cwd={cwd} />
      <MentionedAudios paths={audios} cwd={cwd} />
    </div>
  );
}

/**
 * 长回复分节的小标题：照 Markdown 的级别排（与不分节的回复里同一个 ## 长得一样，原先做成按钮后被全站
 * button { font: inherit } 吞成正文字号、常规字重），标题里的加粗 / 代码 / 公式照常解析。
 * 折叠箭头挂在标题左侧留白里，悬停 / 聚焦 / 已收起时才出现；点标题文字也能收起
 */
function SectionHeading({
  section,
  open,
  cwd,
  onToggle,
}: {
  section: ReplySection;
  open: boolean;
  cwd?: string | null;
  onToggle: () => void;
}) {
  const html = useMemo(
    () => sanitizeDocumentHtml(chatMarked.parseInline(section.title) as string),
    [section.title],
  );
  const titleRef = useRef<HTMLSpanElement>(null);
  const inner = useMemo(() => ({ __html: html }), [html]);
  useChatDecorations(titleRef, html, cwd);
  const Tag = (["h1", "h2", "h3", "h4"] as const)[Math.min(Math.max(section.level, 1), 4) - 1];
  return (
    <Tag
      className="md-fold-head"
      data-closed={open ? undefined : ""}
      onClick={(e) => {
        // 标题里的链接照常跳转，不当成收起
        if ((e.target as HTMLElement).closest("a")) return;
        onToggle();
      }}
    >
      <button
        type="button"
        className="md-fold-toggle"
        aria-expanded={open}
        aria-label={open ? "收起这一节" : "展开这一节"}
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
      >
        <ChevronRight
          size={12}
          strokeWidth={2}
          aria-hidden="true"
          style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 120ms" }}
        />
      </button>
      <span ref={titleRef} dangerouslySetInnerHTML={inner} />
    </Tag>
  );
}

/**
 * 用户消息里的围栏代码块：与 AI 回复里的代码块同一套（头栏、复制、高亮）。围栏用比正文里最长的反引号串
 * 多一个的长度，正文里有 ``` 也不会提前收口
 */
export function ChatCodeBlock({ lang, text, cwd }: { lang: string; text: string; cwd?: string | null }) {
  const md = useMemo(() => {
    const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}${lang.trim()}\n${text.replace(/\n+$/, "")}\n${fence}`;
  }, [lang, text]);
  return <MarkdownBody text={md} cwd={cwd} />;
}

/** 回复里提到的本机图片：正文下方一排图片卡（同一张图写成相对 / 绝对两种只出一张；读不到的不出卡） */
function MentionedImages({ paths, cwd }: { paths: string[]; cwd?: string | null }) {
  const unique = useMemo(() => {
    const seen = new Set<string>();
    return paths.filter((path) => {
      const abs = path.startsWith("~") || !cwd ? path : resolveMdPath(`${cwd}/_`, path);
      if (seen.has(abs)) return false;
      seen.add(abs);
      return true;
    });
  }, [paths, cwd]);
  if (unique.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {unique.slice(0, 6).map((path) => (
        <ChatImageCard key={path} path={path} cwd={cwd} quiet />
      ))}
    </div>
  );
}

function MentionedAudios({ paths, cwd }: { paths: string[]; cwd?: string | null }) {
  if (paths.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      {paths.slice(0, 6).map((path) => (
        <ChatAudioCard key={path} path={path} cwd={cwd} />
      ))}
    </div>
  );
}

/**
 * 音频播放条：经 read_audio_bytes 白名单读出字节，拼成 Blob 交给网页自带播放器（可暂停、拖进度、重播）。
 * 文件不在可读范围、已删除、这台电脑的网页内核放不了这种格式（如 Windows 上压缩过的 aifc；
 * 未压缩的 aiff 后端已转成 wav），都如实写出来
 */
export function ChatAudioCard({ path, cwd }: { path: string; cwd?: string | null }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // ~/ 与绝对路径原样交后端（expand_tilde）；相对路径以会话目录为基准
  const abs = path.startsWith("~") || !cwd ? path : resolveMdPath(`${cwd}/_`, path);
  const name = abs.split(/[\\/]/).pop() ?? abs;

  useEffect(() => {
    let stale = false;
    let url: string | null = null;
    setSrc(null);
    setError(null);
    invoke<{ mime: string; data: string }>("read_audio_bytes", { path: abs, cwdHint: cwd ?? null })
      .then((dto) => {
        if (stale) return;
        const bytes = Uint8Array.from(atob(dto.data), (c) => c.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: dto.mime }));
        setSrc(url);
      })
      .catch((e) => {
        if (!stale) setError(String(e));
      });
    return () => {
      stale = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [abs, cwd]);

  return (
    <div
      className="flex max-w-md flex-col gap-1 rounded-md border border-hairline bg-inset px-2.5 py-2"
      title={abs}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-micro text-l3">
        <Volume2 size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{name}</span>
      </span>
      {error ? (
        <span className="text-micro text-l4">
          {/只支持|不是有效|超过/.test(error) ? error : "读不到这个文件（不在可读取范围或已删除）"}
        </span>
      ) : src ? (
        <audio
          controls
          preload="metadata"
          src={src}
          className="h-8 w-full"
          onError={() => setError("这台电脑的网页内核放不了这种格式，请用别的播放器打开")}
        />
      ) : (
        <span className="text-micro text-l4">音频加载中…</span>
      )}
    </div>
  );
}

function MentionedVideos({ paths, cwd }: { paths: string[]; cwd?: string | null }) {
  if (paths.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-2">
      {paths.slice(0, 4).map((path) => (
        <ChatVideoCard key={path} path={path} cwd={cwd} />
      ))}
    </div>
  );
}

/**
 * 视频播放卡（2026-10-30 用户对照 Claude 客户端）：同右栏 MediaPreview，经 grant_media_url 过读取白名单、只放行这一个文件，
 * asset 协议流式播放（几百 MB 也不整份读进内存）。读不到（白名单外 / 已删 / 只是提到个文件名）不出卡；
 * 同名文件重新生成后播放器重新取；网页内核放不了的编码（mkv、avi）提示用系统应用打开
 */
export function ChatVideoCard({ path, cwd }: { path: string; cwd?: string | null }) {
  const abs = path.startsWith("~") || !cwd ? path : resolveMdPath(`${cwd}/_`, path);
  const name = abs.split(/[\\/]/).pop() ?? abs;
  const [granted, setGranted] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [playErr, setPlayErr] = useState(false);
  const [size, setSize] = useState<string | null>(null);
  const version = useFileVersion(granted);

  useEffect(() => {
    let stale = false;
    setGranted(null);
    setFailed(false);
    setSize(null);
    invoke<string>("grant_media_url", { path: abs, cwdHint: cwd ?? null })
      .then((target) => {
        if (!stale) setGranted(target);
      })
      .catch(() => {
        if (!stale) setFailed(true);
      });
    invoke<{ size: number }>("file_stamp", { path: abs, cwdHint: cwd ?? null })
      .then((s) => {
        if (!stale) setSize(formatBytes(s.size));
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [abs, cwd]);

  useEffect(() => setPlayErr(false), [granted, version]);

  if (failed || !granted) return null;
  // #t=0.1：让播放器先画出第一帧当封面，不是一块黑
  const src = `${convertFileSrc(granted)}?v=${version}#t=0.1`;
  return (
    <div className="flex w-full max-w-2xl flex-col gap-1" title={abs}>
      <video
        key={src}
        src={src}
        controls
        preload="metadata"
        onError={() => setPlayErr(true)}
        className="aspect-video w-full rounded-md border border-hairline bg-black object-contain"
      />
      <span className="flex min-w-0 items-center gap-1.5 text-micro text-l4">
        <Film size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{name}</span>
        {size && <span className="shrink-0 tabular-nums">{size}</span>}
        {playErr && <span className="shrink-0 text-warn-text">这种编码在 Mesa 里放不了</span>}
        <button
          type="button"
          onClick={() => void openPath(granted).catch(() => {})}
          className="ml-auto shrink-0 rounded-sm px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
        >
          用系统应用打开
        </button>
      </span>
    </div>
  );
}

function MarkdownBody({
  text,
  cwd,
}: {
  text: string;
  cwd?: string | null;
}) {
  const segments = useMemo(() => {
    const base = splitMesaCardBlocks(text);
    const out: Array<
      | { kind: "markdown"; text: string }
      | { kind: "card"; spec: MesaCardSpec }
      | { kind: "visual"; spec: VisualBlockSpec }
    > = [];
    for (const seg of base) {
      if (seg.kind === "card") {
        out.push({ kind: "card", spec: seg.spec });
      } else {
        for (const sub of splitVisualBlocks(seg.text)) {
          if (sub.kind === "visual") out.push({ kind: "visual", spec: sub.spec });
          else out.push({ kind: "markdown", text: sub.text });
        }
      }
    }
    return out;
  }, [text]);
  if (segments.length === 1 && segments[0].kind === "markdown") {
    return <MarkdownFragment text={segments[0].text} cwd={cwd} />;
  }
  return (
    <div className="space-y-1.5">
      {segments.map((seg, idx) =>
        seg.kind === "card" ? (
          <MesaChatCard key={`card-${idx}-${seg.spec.type}`} spec={seg.spec} cwd={cwd} />
        ) : seg.kind === "visual" ? (
          <ChatVisualCard key={`visual-${idx}-${seg.spec.kind}`} spec={seg.spec} />
        ) : (
          <MarkdownFragment key={`md-${idx}`} text={seg.text} cwd={cwd} />
        ),
      )}
    </div>
  );
}

function MarkdownFragment({
  text,
  cwd,
}: {
  text: string;
  cwd?: string | null;
}) {
  const html = useMemo(() => renderChatMarkdownHtml(text), [text]);
  const hasMermaid = useMemo(() => hasMermaidFence(text), [text]);
  const bodyRef = useRef<HTMLDivElement>(null);
  // React 19 按对象引用比 dangerouslySetInnerHTML：每次重画都给新对象，就每次重设 innerHTML，表格壳、高亮、公式、
  // 文件链接全被冲掉再重做一遍，高度跟着变（2026-10-26 实测：切到一段对话后整屏段落被重写两次，上面的字跟着挪）
  const inner = useMemo(() => ({ __html: html }), [html]);
  const setPreviewReq = useAppStore((s) => s.setPreviewReq);
  const editImage = useContext(ChatImageEditContext);
  const stepStart = useContext(ChatStepStartContext);
  // resolveMdPath 按「文件所在目录」解析相对路径：传 cwd 下的伪文件名，目录即 cwd
  const baseFile = cwd ? `${cwd}/_` : null;

  // 每次 layout 都扫剩余占位（理由见 FilePreviewEditor MarkdownView）。
  useLayoutEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    hydrateMdImages(host, {
      fromFile: baseFile,
      cwdHint: cwd,
      allowHttps: false,
    });
    // 代码块头栏（语言名 + 复制），与笔记预览同一套（2026-10-19 用户：聊天里的代码块没有复制按钮）
    decorateMdCodeBlocks(host);
  });
  useChatDecorations(bodyRef, html, cwd, Boolean(stepStart));

  // 引用胶囊的悬停卡片（应用内浮层，不用 WKWebView 的原生 title）
  const [citeTip, setCiteTip] = useState<{ x: number; y: number; text: string; warn: string | null } | null>(null);
  const [viewingImg, setViewingImg] = useState<string | null>(null);
  useEffect(() => {
    if (!citeTip) return;
    const hide = () => setCiteTip(null);
    window.addEventListener("scroll", hide, true);
    return () => window.removeEventListener("scroll", hide, true);
  }, [citeTip]);
  function onBodyOver(e: React.MouseEvent<HTMLDivElement>) {
    const chip = (e.target as HTMLElement).closest(".md-cite-item");
    const tip = chip ? citeTipFor(chip) : null;
    if (!chip || !tip) {
      if (citeTip) setCiteTip(null);
      return;
    }
    const r = chip.getBoundingClientRect();
    setCiteTip({
      x: Math.min(Math.max(r.left + r.width / 2, 150), window.innerWidth - 150),
      y: r.top - 8,
      ...tip,
    });
  }

  /** 链接：锚点默认；外链系统浏览器；本地路径跳终端页预览。图片点击 = 预览放大；
   *  正文里提到的项目文件（md-file-link，后端核实过）= 预览这个文件 */
  function onBodyClick(e: React.MouseEvent<HTMLDivElement>) {
    if (handleMdCodeCopyClick(e.target)) return;
    const target = e.target as HTMLElement;
    // 点一下公式 = 整条选中（拖选 KaTeX 排版很难框准），浮出的小条里就有「复制 LaTeX」（ChatSelectionBar）
    const math = target.closest(".md-math");
    const selection = window.getSelection();
    if (math?.querySelector(".katex") && selection?.isCollapsed) {
      const range = document.createRange();
      range.selectNode(math);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    if (stepStart && target.closest(".md-step-start")) {
      stepStart();
      return;
    }
    const fileLink = target.closest<HTMLElement>(".md-file-link");
    if (fileLink?.dataset.fileAbs && cwd) {
      const abs = fileLink.dataset.fileAbs;
      const rawLine = fileLink.dataset.fileLine ? Number(fileLink.dataset.fileLine) : null;
      const line = rawLine != null && Number.isFinite(rawLine) && rawLine >= 1 ? rawLine : null;
      setPreviewReq({ path: abs, name: abs.split(/[\\/]/).pop() ?? abs, root: previewRoot(abs, cwd, IS_WINDOWS), line });
      return;
    }
    const img = target.closest("img");
    if (img?.dataset.ccodePath) {
      setViewingImg(img.dataset.ccodePath);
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
      const abs = fromFileUrl;
      const fallbackRoot = abs.replace(/[\\/][^\\/]+$/, "") || abs;
      setPreviewReq({
        path: abs,
        name: abs.split(/[\\/]/).pop() ?? abs,
        root: cwd ? previewRoot(abs, cwd, IS_WINDOWS) : fallbackRoot,
        line,
      });
      return;
    }
    const kind = classifyMdHref(href);
    if (kind === "anchor") return;
    e.preventDefault();
    if (kind === "external" || kind === "other") {
      void openUrl(href).catch(() => {});
      return;
    }
    if (!baseFile || !cwd) return;
    const abs = resolveMdPath(baseFile, href);
    setPreviewReq({
      path: abs,
      name: abs.split(/[\\/]/).pop() ?? abs,
      root: previewRoot(abs, cwd, IS_WINDOWS),
      line,
    });
  }

  return (
    <>
      <div
        ref={bodyRef}
        onClick={onBodyClick}
        onMouseOver={onBodyOver}
        onMouseLeave={() => setCiteTip(null)}
        className="md-body md-chat"
        dangerouslySetInnerHTML={inner}
      />
      {hasMermaid && (
        <Suspense fallback={null}>
          <MermaidDiagrams hostRef={bodyRef} html={html} />
        </Suspense>
      )}
      <HoverTip tip={citeTip} text={citeTip?.text ?? ""} warn={citeTip?.warn} up />
      {viewingImg && (
        <ChatImageViewer
          path={viewingImg}
          cwdHint={cwd ?? null}
          onClose={() => setViewingImg(null)}
          onEdit={editImage ? (mode) => editImage(viewingImg, mode) : undefined}
          onOpenSidebar={
            cwd
              ? () =>
                  setPreviewReq({
                    path: viewingImg,
                    name: viewingImg.split(/[\\/]/).pop() ?? viewingImg,
                    root: previewRoot(viewingImg, cwd, IS_WINDOWS),
                  })
              : undefined
          }
        />
      )}
    </>
  );
}

/** 消息级图片卡：整行图片路径经 read_image_bytes 白名单读图（image-cache 缓存成 blob URL）内嵌，点击放大到预览页签；
 *  不可读（白名单外/文件已删）回落为路径文本卡（quiet：回复里顺口提到的路径，读不到就不出卡）。
 *  相对路径以 cwd 为基准解析，~/ 原样交后端展开 */
export function ChatImageCard({
  path,
  cwd,
  quiet = false,
}: {
  path: string;
  cwd?: string | null;
  quiet?: boolean;
}) {
  const setPreviewReq = useAppStore((s) => s.setPreviewReq);
  const editImage = useContext(ChatImageEditContext);
  const captions = useContext(ChatImageCaptionContext);
  const abs = path.startsWith("~") || !cwd ? path : resolveMdPath(`${cwd}/_`, path);
  const name = abs.split(/[\\/]/).pop() ?? abs;
  const madeBy = captions?.get(pathKey(abs, IS_WINDOWS)) ?? null;
  // 读过的图首帧就画（image-cache），切回会话不再先出「图片加载中」
  const [src, setSrc] = useState<string | null>(() => cachedImageUrl(abs) ?? null);
  // 读不出的原因：超大、格式不对照实说，其余（白名单外 / 已删）说「不在可读取范围」
  const [failed, setFailed] = useState<string | null>(null);
  const [viewing, setViewing] = useState(false);

  useEffect(() => {
    let stale = false;
    setFailed(null);
    const hit = cachedImageUrl(abs);
    if (hit) {
      setSrc(hit);
      // 磁盘上换了一版（同名重新出图）就换成新图
      void revalidateImageUrl(abs, cwd).then((fresh) => {
        if (fresh && !stale) setSrc(fresh);
      });
      return () => {
        stale = true;
      };
    }
    setSrc(null);
    loadImageUrl(abs, cwd)
      .then((url) => {
        if (!stale) setSrc(url);
      })
      .catch((reason) => {
        if (!stale) setFailed(String(reason));
      });
    return () => {
      stale = true;
    };
  }, [abs, cwd]);

  if (failed !== null && quiet) return null;
  if (failed !== null)
    return (
      <div
        className="my-1 flex items-start gap-1.5 break-all rounded-md border border-hairline bg-inset px-2.5 py-1.5 font-mono text-xs text-l3"
        title={abs}
      >
        <span className="ccode-icon-line">
          <ImageOff size={13} strokeWidth={1.8} aria-hidden="true" className="text-l4" />
        </span>
        <span>
          {name}（{/只支持|不是有效|超过/.test(failed) ? failed : "不在可读取范围或文件已删除"}）
        </span>
      </div>
    );
  if (!src) return quiet ? null : <div className="md-img-pending my-1">图片加载中…</div>;
  // 2026-11-22 用户拍板：点击对话里的图一律先开真看图灯箱（可 5%–800% 缩放拖拽，不塞进输入框）；
  // 悬停右上角与灯箱顶栏提供显式「标出来问 AI / 出图改图」（示意图为「改示意图」）一键切入标注台。
  const stageActions = imageStageActions(abs);
  const dims = cachedImageDims(abs);
  // 缓存中已有预解码宽高：按 max-h-64 (256px) 换算首帧尺寸属性，虚拟窗口滚回来时零高度跳变
  const imgAttrs = dims && dims.w > 0 && dims.h > 0
    ? {
        width: dims.h > 256 ? Math.max(1, Math.round((dims.w * 256) / dims.h)) : dims.w,
        height: Math.min(256, dims.h),
      }
    : undefined;
  return (
    <>
      <div className="group relative my-1 inline-block max-w-full align-top">
        <button
          type="button"
          className="block cursor-zoom-in border-0 bg-transparent p-0"
          title={`${name}（点击放大查看）`}
          onClick={() => setViewing(true)}
        >
          <img
            src={src}
            alt={name}
            width={imgAttrs?.width}
            height={imgAttrs?.height}
            decoding="async"
            className="max-h-64 max-w-full rounded-md border border-hairline object-contain"
          />
        </button>
        {madeBy && (
          <div className="mt-0.5 truncate font-mono text-micro text-l4" title={`出图工具记下的：这张图由 ${madeBy} 出`}>
            {madeBy}
          </div>
        )}
        {editImage && (
          <div className="absolute right-1.5 top-1.5 flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
            {stageActions.map((action) => (
              <button
                key={action.mode}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  editImage(abs, action.mode);
                }}
                title={action.title}
                className="ccode-float-surface flex h-6 items-center gap-1 rounded-full border border-field px-2 text-micro font-medium text-l1 hover:bg-hover focus-visible:outline-2 focus-visible:outline-cta"
              >
                {action.mode === "annotate" ? (
                  <SquareDashedMousePointer size={11} strokeWidth={1.8} aria-hidden="true" />
                ) : action.label === "出图改图" ? (
                  <WandSparkles size={11} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <PenLine size={11} strokeWidth={1.8} aria-hidden="true" />
                )}
                {action.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {viewing && (
        <ChatImageViewer
          path={abs}
          cwdHint={cwd ?? null}
          onClose={() => setViewing(false)}
          onEdit={editImage ? (mode) => editImage(abs, mode) : undefined}
          onOpenSidebar={
            cwd
              ? () => setPreviewReq({ path: abs, name, root: previewRoot(abs, cwd, IS_WINDOWS) })
              : undefined
          }
        />
      )}
    </>
  );
}

/** 读过的文档首页预览（键 = 绝对路径）：切回会话不再重画 pdf.js；读不出的记 null，不反复试 */
const docThumbCache = new Map<string, string | null>();

/**
 * 用户消息里的文档附件卡（2026-10-27 用户：PDF 发出去就成了一行路径，要像 ChatGPT 那样一张卡）：
 * 左边首页预览（PDF / Word / 表格，同输入框附件卡 doc-thumb.ts），读不出的画类型图标；右边文件名 + 类型。
 * 点开：有工作目录走右栏文件预览（PDF 自动展开右栏），没有（只读回放）交系统默认应用打开
 */
export function ChatFileCard({ path, cwd }: { path: string; cwd?: string | null }) {
  const setPreviewReq = useAppStore((s) => s.setPreviewReq);
  const abs = path.startsWith("~") || !cwd ? path : resolveMdPath(`${cwd}/_`, path);
  const name = abs.split(/[\\/]/).pop() ?? abs;
  const [thumb, setThumb] = useState<string | null>(() => docThumbCache.get(abs) ?? null);
  useEffect(() => {
    if (docThumbCache.has(abs) || !docThumbKind(abs)) return;
    let stale = false;
    void docThumb(abs, cwd ?? null)
      .catch(() => null)
      .then((url) => {
        docThumbCache.set(abs, url);
        if (!stale) setThumb(url);
      });
    return () => {
      stale = true;
    };
  }, [abs, cwd]);
  return (
    <button
      type="button"
      title={`${abs}（点开查看）`}
      onClick={() => {
        if (cwd) setPreviewReq({ path: abs, name, root: previewRoot(abs, cwd, IS_WINDOWS) });
        else void openPath(abs).catch(() => {});
      }}
      className="my-1 flex h-14 w-64 max-w-full items-center gap-2.5 overflow-hidden rounded-lg border border-hairline bg-canvas pr-3 text-left transition-colors hover:border-field"
    >
      {thumb ? (
        <img src={thumb} alt="" className="h-full w-10 shrink-0 border-r border-hairline bg-white object-cover object-top" />
      ) : (
        <span aria-hidden="true" className="flex h-full w-10 shrink-0 items-center justify-center border-r border-hairline">
          <FileTypeGlyph path={abs} size={16} />
        </span>
      )}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-xs text-l1">{name}</span>
        <span className="text-micro text-l4">{docTypeLabel(abs)}</span>
      </span>
    </button>
  );
}
