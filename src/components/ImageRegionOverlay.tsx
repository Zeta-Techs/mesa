import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { CornerDownLeft, Trash2 } from "lucide-react";
import {
  EMPTY_ANNOTATIONS,
  imageAnnotationsForFile,
  makeImageAnnotation,
  useChatAnnotationsStore,
  type ChatImageRegion,
} from "../chat-annotations";
import { IS_WINDOWS } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import { clampToImage, markLineWidth, rectFromPoints, type Rect } from "../image-markup";

const MIN_BOX_RATIO = 0.015;

/**
 * 右侧图片预览原位拖框批注层（对标 AGY 图片区域批注，汇入聊天框上方统一「N 条批注」条）：
 * - 在图片上直接按住左键拖出蓝色选区框，松手立刻在框下方弹出就地批注输入卡（不盖住中间聊天记录）；
 * - 点击已画好的任意编号框，可原地修改批注文字或单独删掉该框；
 * - 拖拽框体可微调位置、拖右下角圆点可改大小，编号与左侧待发批注条实时双向同步。
 */
export default function ImageRegionOverlay({
  filePath,
  fileName,
  natural,
  scope,
  disabled = false,
  onHint,
}: {
  filePath: string;
  fileName: string;
  natural: { w: number; h: number };
  scope: string;
  /** 按住空格抓手平移等场景暂时让出指针 */
  disabled?: boolean;
  onHint?: (msg: string) => void;
}) {
  const annotations = useChatAnnotationsStore((s) => s.byScope[scope] ?? EMPTY_ANNOTATIONS);
  const items = imageAnnotationsForFile(annotations, filePath, fileName, IS_WINDOWS);

  const hostRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const imeRef = useRef(createImeLock());

  /** 正在拖出的新框（原图像素坐标） */
  const [draggingRect, setDraggingRect] = useState<Rect | null>(null);
  /** 刚画完待写批注的新框 */
  const [draftRect, setDraftRect] = useState<Rect | null>(null);
  /** 正在查看 / 编辑的已有批注 id */
  const [activeId, setActiveId] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  /** 拖拽挪动 / 改大小时的临时区域（松手再写回 store，避免高频重渲染） */
  const [manipulating, setManipulating] = useState<{ id: string; rect: Rect } | null>(null);

  useEffect(() => {
    const ime = imeRef.current;
    return () => ime.dispose();
  }, []);

  useEffect(() => {
    setDraggingRect(null);
    setDraftRect(null);
    setActiveId(null);
    setComment("");
    setManipulating(null);
  }, [filePath]);

  useEffect(() => {
    if (activeId && !items.some((it) => it.annotation.id === activeId)) {
      setActiveId(null);
      setComment("");
    }
  }, [activeId, items]);

  const popoverOpen = Boolean(draftRect || activeId);
  useEffect(() => {
    if (popoverOpen) requestAnimationFrame(() => inputRef.current?.focus());
  }, [popoverOpen, activeId]);

  function toImagePoint(ev: { clientX: number; clientY: number }): { x: number; y: number } | null {
    const el = hostRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return clampToImage(
      {
        x: ((ev.clientX - r.left) / r.width) * natural.w,
        y: ((ev.clientY - r.top) / r.height) * natural.h,
      },
      natural.w,
      natural.h,
    );
  }

  function isRectLargeEnough(rect: Rect): boolean {
    const minPx = Math.max(markLineWidth(natural.w, natural.h) * 3, Math.min(natural.w, natural.h) * MIN_BOX_RATIO);
    return rect.w >= minPx && rect.h >= minPx;
  }

  function startCreateDrag(e: ReactPointerEvent<HTMLDivElement>) {
    if (disabled || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("[data-region-box], [data-region-popover]")) return;
    const start = toImagePoint(e);
    if (!start) return;
    e.preventDefault();
    e.stopPropagation();
    // 点在空白处开始画新框时，先收掉旧浮卡
    setActiveId(null);
    setDraftRect(null);
    setComment("");

    const onMove = (ev: PointerEvent) => {
      const p = toImagePoint(ev);
      if (p) setDraggingRect(rectFromPoints(start, p));
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const p = toImagePoint(ev);
      setDraggingRect(null);
      if (!p) return;
      const rect = rectFromPoints(start, p);
      if (!isRectLargeEnough(rect)) return;
      setDraftRect(rect);
      setComment("");
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  /** 拖拽已有框体挪位置，或拖动右下角手柄改尺寸；如果几乎没移动则视为点击打开编辑卡 */
  function startBoxPointer(
    e: ReactPointerEvent<HTMLElement>,
    id: string,
    region: ChatImageRegion,
    currentComment: string,
    mode: "move" | "resize",
  ) {
    if (disabled || e.button !== 0) return;
    const start = toImagePoint(e);
    if (!start) return;
    e.preventDefault();
    e.stopPropagation();
    setDraftRect(null);

    let moved = false;
    let latest: Rect = { x: region.x, y: region.y, w: region.w, h: region.h };
    const onMove = (ev: PointerEvent) => {
      const p = toImagePoint(ev);
      if (!p) return;
      const dx = p.x - start.x;
      const dy = p.y - start.y;
      if (!moved && Math.hypot(dx, dy) < Math.max(4, Math.min(natural.w, natural.h) * 0.005)) return;
      moved = true;
      if (mode === "move") {
        const nx = Math.min(natural.w - region.w, Math.max(0, region.x + dx));
        const ny = Math.min(natural.h - region.h, Math.max(0, region.y + dy));
        latest = { x: nx, y: ny, w: region.w, h: region.h };
      } else {
        const minSide = Math.max(12, Math.min(natural.w, natural.h) * MIN_BOX_RATIO);
        const nw = Math.min(natural.w - region.x, Math.max(minSide, region.w + dx));
        const nh = Math.min(natural.h - region.y, Math.max(minSide, region.h + dy));
        latest = { x: region.x, y: region.y, w: nw, h: nh };
      }
      setManipulating({ id, rect: latest });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setManipulating(null);
      if (moved) {
        useChatAnnotationsStore
          .getState()
          .updateRegion(scope, id, { ...latest, width: natural.w, height: natural.h });
      } else if (mode === "move") {
        setActiveId((cur) => {
          if (cur === id) return null;
          setComment(currentComment);
          return id;
        });
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function submitPopover() {
    const trimmed = comment.trim();
    if (!trimmed) {
      inputRef.current?.focus();
      return;
    }
    if (draftRect) {
      const count = useChatAnnotationsStore.getState().add(
        scope,
        makeImageAnnotation({
          region: { ...draftRect, width: natural.w, height: natural.h },
          comment: trimmed,
          fileName,
          filePath,
        }),
      );
      setDraftRect(null);
      setComment("");
      onHint?.(`已加入图片批注（共 ${count} 条），可在聊天框上方查看并统一发送`);
    } else if (activeId) {
      useChatAnnotationsStore.getState().updateComment(scope, activeId, trimmed);
      setActiveId(null);
      setComment("");
    }
  }

  function closePopover() {
    setDraftRect(null);
    setActiveId(null);
    setComment("");
  }

  function deleteActive() {
    if (!activeId) return;
    useChatAnnotationsStore.getState().remove(scope, activeId);
    setActiveId(null);
    setComment("");
  }

  const activeItem = activeId ? items.find((it) => it.annotation.id === activeId) ?? null : null;
  const anchorRect: Rect | null = draftRect ?? (activeItem?.annotation.region ?? null);
  // 浮卡默认紧贴框下沿；若框底已超过图高的 72% 则翻到框上方，尽量不溢出画面
  const anchorBottomPct = anchorRect ? ((anchorRect.y + anchorRect.h) / natural.h) * 100 : 0;
  const anchorTopPct = anchorRect ? (anchorRect.y / natural.h) * 100 : 0;
  const placeAbove = anchorBottomPct > 72 && anchorTopPct > 24;
  const anchorCenterXPct = anchorRect
    ? Math.min(82, Math.max(18, ((anchorRect.x + anchorRect.w / 2) / natural.w) * 100))
    : 50;

  return (
    <div
      ref={hostRef}
      data-image-region-overlay
      onPointerDown={startCreateDrag}
      className={`absolute inset-0 select-none ${disabled ? "pointer-events-none" : "cursor-crosshair"}`}
    >
      {items.map(({ annotation, number }) => {
        const base = annotation.region!;
        const rect = manipulating?.id === annotation.id ? manipulating.rect : base;
        const selected = activeId === annotation.id;
        return (
          <div
            key={annotation.id}
            data-region-box={annotation.id}
            onPointerDown={(e) => startBoxPointer(e, annotation.id, base, annotation.comment, "move")}
            title={annotation.comment ? `#${number} ${annotation.comment}（点击编辑或拖动微调）` : `#${number}（点击编辑）`}
            style={{
              left: `${(rect.x / natural.w) * 100}%`,
              top: `${(rect.y / natural.h) * 100}%`,
              width: `${(rect.w / natural.w) * 100}%`,
              height: `${(rect.h / natural.h) * 100}%`,
            }}
            className={`group absolute cursor-move rounded-[3px] border-2 transition-colors ${
              selected
                ? "border-cta bg-cta/20 shadow-[0_0_0_1px_rgba(255,255,255,0.85)]"
                : "border-cta/85 bg-cta/12 hover:border-cta hover:bg-cta/20"
            }`}
          >
            <span className="pointer-events-none absolute -left-2 -top-2 flex h-4 min-w-4 items-center justify-center rounded-full border border-white/90 bg-cta px-1 font-mono text-[10px] font-semibold leading-none text-cta-text shadow-sm">
              {number}
            </span>
            <span
              role="presentation"
              onPointerDown={(e) => startBoxPointer(e, annotation.id, base, annotation.comment, "resize")}
              title="拖动调整框大小"
              className="absolute -bottom-1.5 -right-1.5 size-3 cursor-nwse-resize rounded-full border border-white bg-cta opacity-0 shadow-sm transition-opacity group-hover:opacity-100"
            />
          </div>
        );
      })}

      {(draggingRect || draftRect) && (() => {
        const r = draggingRect ?? draftRect!;
        return (
          <div
            data-region-draft
            style={{
              left: `${(r.x / natural.w) * 100}%`,
              top: `${(r.y / natural.h) * 100}%`,
              width: `${(r.w / natural.w) * 100}%`,
              height: `${(r.h / natural.h) * 100}%`,
            }}
            className="pointer-events-none absolute rounded-[3px] border-2 border-cta bg-cta/18 shadow-[0_0_0_1px_rgba(255,255,255,0.8)]"
          />
        );
      })()}

      {popoverOpen && anchorRect && (
        <div
          data-region-popover
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            left: `${anchorCenterXPct}%`,
            ...(placeAbove
              ? { bottom: `${Math.max(2, 100 - anchorTopPct)}%`, marginBottom: 8 }
              : { top: `${Math.min(96, anchorBottomPct)}%`, marginTop: 8 }),
            transform: "translateX(-50%)",
          }}
          className="ccode-float-surface absolute z-20 w-72 max-w-[92%] rounded-lg border border-field p-2 text-xs shadow-lg"
        >
          <input
            ref={inputRef}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            onCompositionStart={imeRef.current.onCompositionStart}
            onCompositionEnd={imeRef.current.onCompositionEnd}
            onKeyDown={(e) => {
              if (imeRef.current.blocksKey(e)) {
                if (e.key === "Escape") e.stopPropagation();
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                submitPopover();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closePopover();
              }
            }}
            placeholder={draftRect ? "写下针对这处的批注，回车加入…" : "修改批注内容，回车保存…"}
            className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-cta-bd"
          />
          <div className="mt-1.5 flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={closePopover}
              className="rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
            >
              取消
            </button>
            <span className="flex items-center gap-1">
              {activeItem && (
                <button
                  type="button"
                  onClick={deleteActive}
                  aria-label="删除这条图片批注"
                  title="删掉这个批注框"
                  className="inline-flex h-6 items-center gap-0.5 rounded px-1.5 text-micro text-l3 hover:bg-hover hover:text-err-text"
                >
                  <Trash2 size={11} strokeWidth={1.9} aria-hidden="true" />
                  删除
                </button>
              )}
              <button
                type="button"
                onClick={submitPopover}
                disabled={!comment.trim()}
                className="inline-flex h-6 items-center gap-1 rounded-md bg-cta px-2 text-micro font-medium text-cta-text hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <CornerDownLeft size={10} strokeWidth={2} aria-hidden="true" />
                {draftRect ? "加入批注" : "保存"}
              </button>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
