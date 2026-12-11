import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PenLine, SquareDashedMousePointer, WandSparkles } from "lucide-react";
import { pdfWheelShouldZoom, pdfWheelZoomFactor } from "../reader";
import { imageStageActions, type ImageStageMode } from "../chat-image";
import PreviewErrorState from "./PreviewErrorState";
import { useFileVersion } from "../file-watch";
import type { ReviewAnnotate } from "../draft-review";
import ImageMarkDialog from "./ImageMarkDialog";
import ImageRegionOverlay from "./ImageRegionOverlay";
import { formatBytes, imageFitScale } from "../image-view";
import {
  cachedImageAlpha,
  cachedImageBytes,
  cachedImageDims,
  cachedImageUrl,
  loadImageUrl,
  revalidateImageUrl,
} from "../image-cache";

function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

const MIN_SCALE = 0.05;
/** 缩放浮条底部预留呼吸空间（浮条平时半透贴底，不再把整张图强行压小） */
const ZOOM_BAR_ROOM = 16;
const CHECKER = {
  backgroundImage: "repeating-conic-gradient(var(--color-inset) 0% 25%, transparent 0% 50%)",
  backgroundSize: "16px 16px",
};
const MAX_SCALE = 8;
const clampScale = (v: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, v));

/**
 * 图片只读预览：png/jpg/gif/webp/svg 经 read_image_bytes（与 md 内嵌图同一通道）。
 * 2026-10-26 重做缩放：原先 transform: scale 放在居中的滚动框里，放大后左边和上边那部分滚不过去；
 * 现在按倍率改真实宽高（布局尺寸跟着变，滚动范围完整），默认「适应窗口」，可切 100%，
 * ⌘/Ctrl+滚轮或触控板捏合以指针处为锚缩放，放大后按住拖动平移，双击在适应 / 100% 间切换。
 * 2026-11-24 用户看过看图灯箱后拍板改版：缩放收成底部居中的小浮条；棋盘格只垫在有透明像素的图本身下面
 * （原先铺满整个看图区，照片四周一圈格子像编辑器画布）；灯箱（variant="lightbox"）不画顶上那条，尺寸大小交给弹窗标题。
 */
function ImagePreview({
  path,
  cwdHint,
  onAnnotate,
  onEditInChat,
  chatAnnotationScope = null,
  hideName = false,
  hideToolbar = false,
  variant = "pane",
  onMeta,
}: {
  path: string;
  cwdHint: string | null;
  /** 审阅：在图上框出问题位置并加一条意见（带红框的图随意见交出去） */
  onAnnotate?: ReviewAnnotate;
  /** 对话页右栏预览：把当前图送进左侧聊天标注台（annotate = 画笔/裁剪标注台；edit = 出图改图 / 改示意图） */
  onEditInChat?: (mode?: ImageStageMode) => void;
  /** 对话页右栏聊天模式下的待发批注池作用域（tabId）：开启图上原位直接拖框批注，不盖住中间聊天记录 */
  chatAnnotationScope?: string | null;
  /** 外层弹窗标题已显示文件名时隐藏工具条里的重复文件名 */
  hideName?: boolean;
  /** 外层宿主已提供统一文件动作条（如运行页右栏 RightPaneFileBar）时隐藏自带顶条，尺寸信息收入底部浮条 */
  hideToolbar?: boolean;
  /** lightbox：看大图灯箱，不画顶上那条、不铺底色（尺寸大小经 onMeta 交给弹窗标题）；pane：文件预览 */
  variant?: "pane" | "lightbox";
  /** 「1672 × 941 · 2.5 MB」：读出宽高后回报，灯箱写进标题 */
  onMeta?: (meta: string | null) => void;
}) {
  const [annotating, setAnnotating] = useState(false);
  const [annotateMsg, setAnnotateMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!annotateMsg) return;
    const t = window.setTimeout(() => setAnnotateMsg(null), 3000);
    return () => window.clearTimeout(t);
  }, [annotateMsg]);
  // 读图走聊天同一份缓存（image-cache，二进制通道 + 预解码）：聊天里看过的图首帧就有，宽高也已知，
  // 不再另走 base64 通道重读一遍、先闪「正在加载图片…」（2026-11-24 用户：点开图闪一下再呈现）
  const [url, setUrl] = useState<string | null>(() => cachedImageUrl(path) ?? null);
  const [bytes, setBytes] = useState(() => cachedImageBytes(path) ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  /** "fit" = 跟着框大小走；数字 = 固定倍率 */
  const [zoom, setZoom] = useState<"fit" | number>("fit");
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(() => cachedImageDims(path) ?? null);
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const scrollRef = useRef<HTMLDivElement>(null);
  /** 缩放锚点：缩放前指针下的图片坐标（图片像素）与指针在框内的位置，布局后据此回正滚动 */
  const anchorRef = useRef<{ ix: number; iy: number; px: number; py: number } | null>(null);
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const inlineAnnotating = Boolean(chatAnnotationScope && variant === "pane" && !onAnnotate);
  useEffect(() => {
    if (!inlineAnnotating) {
      setSpaceHeld(false);
      return;
    }
    const onDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "TEXTAREA" || tag === "INPUT" || (e.target as HTMLElement | null)?.isContentEditable) return;
      setSpaceHeld(true);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [inlineAnnotating]);
  // 磁盘上换了一版（重新出图）：换图，缩放与滚动不动
  const fileVersion = useFileVersion(path);

  const shownPathRef = useRef(path);
  useEffect(() => {
    if (shownPathRef.current === path) return;
    shownPathRef.current = path;
    setAnnotating(false);
    setAnnotateMsg(null);
    setUrl(cachedImageUrl(path) ?? null);
    setNatural(cachedImageDims(path) ?? null);
    setBytes(cachedImageBytes(path) ?? 0);
    setZoom("fit");
  }, [path, cwdHint]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void (async () => {
      try {
        // 缓存里有就核一次磁盘戳（重新出图后换新图），没有就读进缓存
        const fresh = cachedImageUrl(path) ? await revalidateImageUrl(path, cwdHint) : null;
        const next = fresh ?? cachedImageUrl(path) ?? (await loadImageUrl(path, cwdHint));
        if (cancelled) return;
        setUrl(next);
        const d = cachedImageDims(path);
        if (d) setNatural(d);
        setBytes(cachedImageBytes(path) ?? 0);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, cwdHint, retry, fileVersion]);

  // 框的大小（适应窗口要用；分栏拖动、开窗口都会变）。在上屏前量（layout effect）：
  // 量之前框是 0，适应倍率会按 100% 算，图先按原尺寸画一帧再缩
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [url]);

  // 底部留出适度呼吸空间，默认让图片尽量铺满可用宽度（灯箱模式留 24px 边距）
  const fit = natural
    ? imageFitScale(natural, { w: box.w, h: box.h - (variant === "lightbox" ? 44 : ZOOM_BAR_ROOM) }, variant === "lightbox" ? 24 : 16)
    : 1;
  const scale = zoom === "fit" ? fit : zoom;

  // 缩放后按锚点回正：让缩放前指针下的那一点仍在指针下
  useLayoutEffect(() => {
    const a = anchorRef.current;
    const el = scrollRef.current;
    const img = el?.querySelector("img");
    if (!a || !el || !img) return;
    anchorRef.current = null;
    const ir = img.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    el.scrollLeft += ir.left - er.left + a.ix * scale - a.px;
    el.scrollTop += ir.top - er.top + a.iy * scale - a.py;
  }, [scale]);

  function zoomTo(next: number, pointer?: { x: number; y: number }) {
    const el = scrollRef.current;
    const img = el?.querySelector("img");
    if (el && img) {
      const er = el.getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      const px = pointer ? pointer.x - er.left : el.clientWidth / 2;
      const py = pointer ? pointer.y - er.top : el.clientHeight / 2;
      anchorRef.current = {
        ix: (px + er.left - ir.left) / scale,
        iy: (py + er.top - ir.top) / scale,
        px,
        py,
      };
    }
    setZoom(clampScale(next));
  }

  const overflowing =
    natural !== null &&
    (natural.w * scale > box.w + 1 || natural.h * scale > box.h - ZOOM_BAR_ROOM + 1);
  const lightbox = variant === "lightbox";
  const meta = natural ? `${natural.w} × ${natural.h}${bytes ? ` · ${formatBytes(bytes)}` : ""}` : null;
  const onMetaRef = useRef(onMeta);
  onMetaRef.current = onMeta;
  useEffect(() => {
    onMetaRef.current?.(meta);
  }, [meta]);
  // 有透明像素才垫棋盘格（预解码时数过；没数出来的按格式猜：jpg 没有透明，其余垫上）
  const alpha = cachedImageAlpha(path);
  const checker = alpha ?? !/\.jpe?g$/i.test(path);

  const zoomBtn = "rounded-full px-2 py-0.5 hover:bg-hover hover:text-l1";
  const showBuiltInToolbar = !lightbox && !hideToolbar;
  return (
    <div className={`flex min-h-0 flex-1 flex-col ${lightbox ? "" : "bg-canvas"}`}>
      {showBuiltInToolbar && (
        <div className="@container/img-bar flex shrink-0 items-center gap-2 border-b border-hairline bg-strip px-3 py-1.5 text-xs">
          {!hideName && (
            <span className="min-w-0 truncate text-l3" title={path}>
              {basename(path)}
            </span>
          )}
          {meta && (
            <span
              className="hidden shrink-0 tabular-nums text-l4 @[300px]/img-bar:inline"
              title={hideName ? path : undefined}
            >
              {meta}
            </span>
          )}
          {url && (onAnnotate || onEditInChat) && (
            <span className="ml-auto flex shrink-0 items-center gap-1">
              {onAnnotate && (
                <button
                  type="button"
                  className="rounded-sm border border-cta-bd bg-cta px-1.5 text-cta-text hover:brightness-110"
                  onClick={() => {
                    setAnnotating(true);
                    setAnnotateMsg(null);
                  }}
                  title="在图上拖出红框指出问题（如拼图错误），写一句意见"
                >
                  框选加意见
                </button>
              )}
              {onEditInChat && !onAnnotate && (
                <>
                  {imageStageActions(path).map((action) => {
                    const label = inlineAnnotating && action.mode === "annotate" ? "画笔 / 裁剪" : action.label;
                    const title =
                      inlineAnnotating && action.mode === "annotate"
                        ? "打开完整标注台（画笔、箭头、打码、裁剪）；普通框选可直接在下方图片上拖动"
                        : action.title;
                    return (
                      <button
                        key={action.mode}
                        type="button"
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-field bg-canvas px-1.5 py-0.5 text-l1 transition-colors hover:bg-hover"
                        onClick={() => onEditInChat(action.mode)}
                        title={title}
                        aria-label={label}
                      >
                        {action.mode === "annotate" ? (
                          inlineAnnotating ? (
                            <PenLine size={11} strokeWidth={1.8} aria-hidden="true" />
                          ) : (
                            <SquareDashedMousePointer size={11} strokeWidth={1.8} aria-hidden="true" />
                          )
                        ) : action.label === "出图改图" ? (
                          <WandSparkles size={11} strokeWidth={1.8} aria-hidden="true" />
                        ) : (
                          <PenLine size={11} strokeWidth={1.8} aria-hidden="true" />
                        )}
                        <span className="hidden @[260px]/img-bar:inline">{label}</span>
                      </button>
                    );
                  })}
                </>
              )}
            </span>
          )}
        </div>
      )}
      {annotateMsg && <p className="shrink-0 bg-strip px-3 py-1 text-micro text-l3">{annotateMsg}</p>}
      {annotating && onAnnotate && url && (
        <ImageMarkDialog
          url={url}
          name={basename(path)}
          fileName={basename(path)}
          onAnnotate={(text, fileName, note, markPath) => {
            const err = onAnnotate(text, fileName, note, markPath);
            setAnnotateMsg(err ?? "已加进上面的意见");
            return err;
          }}
          onClose={() => setAnnotating(false)}
        />
      )}
      {error ? (
        <PreviewErrorState error={error} kind="图片" path={path} onRetry={() => {
          setRetry((v) => v + 1);
        }} />
      ) : url === null ? (
        <div className="p-3">
          <p className="text-sm text-l4">正在加载图片…</p>
        </div>
      ) : (
        <div className="@container/img-stage group/img relative flex min-h-0 flex-1 flex-col">
          {inlineAnnotating && !annotateMsg && !dragging && (
            <div className="pointer-events-none absolute inset-x-0 top-2.5 z-10 flex justify-center opacity-0 transition-opacity duration-150 group-hover/img:opacity-100">
              <span className="ccode-float-surface rounded-full border border-field px-2.5 py-0.5 text-micro text-l3">
                拖动框选区域添加批注{overflowing ? " · 按住空格拖动可平移画面" : ""}
              </span>
            </div>
          )}
          <div
            ref={scrollRef}
            className={`min-h-0 flex-1 overflow-auto ${
              overflowing && (!inlineAnnotating || spaceHeld)
                ? dragging
                  ? "cursor-grabbing"
                  : "cursor-grab"
                : ""
            }`}
            onWheel={(e) => {
              if (!pdfWheelShouldZoom(e)) return;
              const factor = pdfWheelZoomFactor(e.deltaY, e.deltaMode);
              if (!factor) return;
              e.preventDefault();
              zoomTo(scale * factor, { x: e.clientX, y: e.clientY });
            }}
            onPointerDown={(e) => {
              const el = scrollRef.current;
              const canPan =
                overflowing &&
                (e.button === 1 || (e.button === 0 && (!inlineAnnotating || spaceHeld)));
              // 点在滚动条上（target 是滚动框自己）交给原生拖滚动条
              if (!canPan || !el || e.target === el) return;
              e.preventDefault();
              dragRef.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
              el.setPointerCapture(e.pointerId);
              setDragging(true);
            }}
            onPointerMove={(e) => {
              const d = dragRef.current;
              const el = scrollRef.current;
              if (!d || !el) return;
              el.scrollLeft = d.left - (e.clientX - d.x);
              el.scrollTop = d.top - (e.clientY - d.y);
            }}
            onPointerUp={() => {
              dragRef.current = null;
              setDragging(false);
            }}
            onPointerCancel={() => {
              dragRef.current = null;
              setDragging(false);
            }}
          >
            {/* 面板模式贴近上方水平居中展开，避免窄高预览栏里图片浮在正中留大片上下空带；灯箱模式居中展示 */}
            <div
              className={`flex min-h-full min-w-full w-max ${
                lightbox ? "p-3 pb-14" : "items-start justify-center p-3 pb-12"
              }`}
            >
              {(!natural || box.w > 0) &&
                (inlineAnnotating && natural ? (
                  <div
                    className={`relative shrink-0 ${lightbox ? "m-auto" : "mx-auto"}`}
                    style={{ width: natural.w * scale, height: natural.h * scale }}
                  >
                    <img
                      src={url}
                      alt={basename(path)}
                      draggable={false}
                      onLoad={(e) => {
                        const img = e.currentTarget;
                        setNatural({ w: img.naturalWidth || 300, h: img.naturalHeight || 150 });
                      }}
                      className={`block h-full w-full max-w-none select-none ${
                        lightbox ? "" : "rounded-lg ring-1 ring-hairline/50"
                      }`}
                      style={checker ? CHECKER : undefined}
                    />
                    <ImageRegionOverlay
                      filePath={path}
                      fileName={basename(path)}
                      natural={natural}
                      scope={chatAnnotationScope!}
                      disabled={spaceHeld}
                      onHint={(msg) => setAnnotateMsg(msg)}
                    />
                  </div>
                ) : (
                  <img
                    src={url}
                    alt={basename(path)}
                    draggable={false}
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      // 没写宽高的 svg 自然尺寸可能是 0：按浏览器默认 300×150 兜底
                      setNatural({ w: img.naturalWidth || 300, h: img.naturalHeight || 150 });
                    }}
                    onDoubleClick={(e) =>
                      zoom === "fit" ? zoomTo(1, { x: e.clientX, y: e.clientY }) : setZoom("fit")
                    }
                    className={`block max-w-none select-none ${
                      lightbox ? "m-auto" : "mx-auto rounded-lg ring-1 ring-hairline/50"
                    }`}
                    style={{
                      ...(natural
                        ? { width: natural.w * scale, height: natural.h * scale }
                        : { maxWidth: "100%", maxHeight: "100%" }),
                      ...(checker ? CHECKER : {}),
                    }}
                  />
                ))}
            </div>
          </div>
          {natural && (
            // 缩放与尺寸：底部居中轻柔浮条，平时淡化不抢图、悬停显清
            <div className="pointer-events-none absolute inset-x-0 bottom-2.5 flex justify-center">
              <div className="ccode-float-surface pointer-events-auto flex items-center gap-0.5 rounded-full border border-field px-1.5 py-0.5 text-xs text-l3 opacity-65 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 group-hover/img:opacity-95">
                {hideToolbar && meta && (
                  <>
                    <span className="hidden shrink-0 px-1.5 text-micro tabular-nums text-l4 @[340px]/img-stage:inline">
                      {meta}
                    </span>
                    <span
                      className="mx-0.5 hidden h-3.5 w-px bg-hairline @[340px]/img-stage:inline-block"
                      aria-hidden="true"
                    />
                  </>
                )}
                <button
                  type="button"
                  className={`${zoomBtn} ${zoom === "fit" ? "text-l1" : ""}`}
                  onClick={() => setZoom("fit")}
                  title="整张图放进框里"
                >
                  适应
                </button>
                <button
                  type="button"
                  className={`${zoomBtn} ${zoom === 1 ? "text-l1" : ""}`}
                  onClick={() => zoomTo(1)}
                  title="原始大小（一个图片像素对一个屏幕点）"
                >
                  100%
                </button>
                <span className="mx-0.5 h-3.5 w-px bg-hairline" aria-hidden="true" />
                <button type="button" className={zoomBtn} onClick={() => zoomTo(scale / 1.25)} title="缩小" aria-label="缩小">
                  −
                </button>
                <span className="w-10 text-center font-mono tabular-nums">{Math.round(scale * 100)}%</span>
                <button type="button" className={zoomBtn} onClick={() => zoomTo(scale * 1.25)} title="放大" aria-label="放大">
                  +
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const MemoImagePreview = memo(ImagePreview);
export default MemoImagePreview;
