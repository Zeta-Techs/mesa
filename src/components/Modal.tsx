import { useEffect, useId, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { X } from "lucide-react";
import { useExitRender } from "../exit-animation";

type ModalSize = "sm" | "md" | "lg" | "xl" | "full";

/** 正开着的对话框 / 抽屉，后开的在后：叠着开时（人工请求弹窗上再开研讨）只有最上面那个接 Esc / Tab */
const openStack: symbol[] = [];

const sizes: Record<ModalSize, string> = {
  sm: "max-w-sm",
  md: "max-w-lg",
  lg: "max-w-2xl",
  xl: "max-w-4xl",
  full: "max-w-[92vw]",
};

/** 全站对话框壳：统一 Esc、遮罩、滚动边界、移动端宽度和可访问名称。 */
export function Modal({
  open,
  title,
  headerActions,
  children,
  onClose,
  size = "md",
  footer,
  description,
  dismissOnBackdrop = true,
  panelClassName = "",
  contentClassName = "",
  overflow = "auto",
  layer = "base",
  bare = false,
  initialFocusRef,
}: {
  open: boolean;
  title: ReactNode;
  /** 标题栏右侧紧邻关闭按钮的轻量操作（如看图灯箱的「标注 / 改图」「在右栏打开」） */
  headerActions?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  size?: ModalSize;
  footer?: ReactNode;
  description?: ReactNode;
  dismissOnBackdrop?: boolean;
  panelClassName?: string;
  contentClassName?: string;
  /** hidden：预览类弹层自带滚动，外层再滚会撑破高度并在 WKWebView 里瓦片黑屏 */
  overflow?: "auto" | "hidden";
  /** 层级：base＝z-40（普通页面上）；overlay＝z-60（压过评审覆盖层这类 z-50 全屏层）。
   *  全局确认框是 z-70，始终在最上，不经这里。 */
  layer?: "base" | "overlay";
  /** 裸壳模式：保留遮罩、焦点陷阱、openStack 与 Esc 叠层关闭，不套默认内边距与单栏页头（供设置大窗这类左右分栏浮层自排） */
  bare?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  // 退场延续：open→false 后保持挂载 150ms 播退场（焦点/滚动锁仍由下方 effect 即刻恢复）
  const { render, exiting } = useExitRender(open);

  // 调用方常以内联函数传入 onClose。不要让它导致焦点陷阱 effect
  // 每次渲染重跑，否则 busy/error 状态更新时焦点会被恢复到背景元素。
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const me = Symbol("modal");
    openStack.push(me);
    const onKeyDown = (event: KeyboardEvent) => {
      if (openStack[openStack.length - 1] !== me) return;
      if (event.key === "Escape") {
        // 输入法组词期间（含 WebView keyCode=229）按 Esc 仅取消候选词，绝不关闭整座弹窗（R29）
        if (event.isComposing || event.keyCode === 229) return;
        // 内部控件（如搜索框清词、行内编辑取消）已接管本次 Esc 时，不再关闭整座弹窗
        if (event.defaultPrevented) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;
      const focusable = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    const focusFrame = requestAnimationFrame(() => {
      if (initialFocusRef?.current) {
        initialFocusRef.current.focus();
        return;
      }
      // 弹窗内子元素已由 autoFocus 拿到焦点（如危险确认窗的取消按钮、输入框）时保留，不抢回右上角关闭钮
      const active = document.activeElement as HTMLElement | null;
      if (active && panelRef.current?.contains(active) && active !== panelRef.current) return;
      const first = panelRef.current?.querySelector<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      );
      (first ?? panelRef.current)?.focus();
    });
    return () => {
      openStack.splice(openStack.indexOf(me) >>> 0, 1);
      cancelAnimationFrame(focusFrame);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previous?.focus();
    };
  }, [open, initialFocusRef]);

  if (!render) return null;
  return (
    <div
      className={`ccode-modal-backdrop fixed inset-0 ${layer === "overlay" ? "z-60" : "z-40"} flex items-center justify-center overflow-hidden overscroll-none bg-black/40 p-3 sm:p-4 ccode-fade${exiting ? " ccode-exiting" : ""}`}
      onMouseDown={(event) => {
        if (dismissOnBackdrop && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={bare && typeof title === "string" ? title : undefined}
        aria-labelledby={bare ? undefined : titleId}
        aria-describedby={!bare && description ? descriptionId : undefined}
        tabIndex={-1}
        className={
          bare
            ? `ccode-modal-panel ccode-float-surface flex flex-col overflow-hidden overscroll-none${exiting ? " ccode-exiting" : ""} ${panelClassName}`
            : `ccode-modal-panel ccode-float-surface flex max-h-[calc(100vh-24px)] w-full ${sizes[size]} flex-col rounded-lg border border-field p-5 sm:p-6 ${
                overflow === "hidden" ? "overflow-hidden overscroll-none" : "overflow-y-auto"
              }${exiting ? " ccode-exiting" : ""} ${panelClassName}`
        }
        onMouseDown={(event) => event.stopPropagation()}
      >
        {bare ? (
          children
        ) : (
          <>
            <div className="flex items-start justify-between gap-3">
              <h2 id={titleId} className="min-w-0 truncate text-base font-semibold tracking-[-0.01em] text-l1">{title}</h2>
              <div className="flex shrink-0 items-center gap-1.5">
                {headerActions}
                <CloseButton onClose={onClose} />
              </div>
            </div>
            {description && (
              <p id={descriptionId} className="mt-1 text-xs leading-5 text-l3">
                {description}
              </p>
            )}
            {/* 不撑满（非 flex-1）的内容区禁收缩：面板 flex-col 到 max-h 时 min-h-0 会让内容区被压扁、
                自身又不滚动，内容溢出压到页脚按钮上；撑满的调用方自带滚动容器，照旧可收缩 */}
            <div
              className={`mt-4 min-h-0 ${/\bflex-1\b/.test(contentClassName) ? "" : "shrink-0"} ${contentClassName}`}
            >
              {children}
            </div>
            {/* 页脚：按钮右对齐、主按钮放最右（调用方按「次 → 主」顺序传）；不画分隔线，靠留白分区 */}
            {footer && <div className="mt-5 flex shrink-0 flex-wrap items-center justify-end gap-2">{footer}</div>}
          </>
        )}
      </div>
    </div>
  );
}

export function Sheet({
  open,
  title,
  children,
  onClose,
  side = "right",
}: {
  open: boolean;
  title: ReactNode;
  children: ReactNode;
  onClose: () => void;
  side?: "left" | "right";
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const { render, exiting } = useExitRender(open);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const me = Symbol("modal");
    openStack.push(me);
    const onKeyDown = (event: KeyboardEvent) => {
      if (openStack[openStack.length - 1] !== me) return;
      if (event.key === "Escape") {
        // 输入法组词期间（含 WebView keyCode=229）按 Esc 仅取消候选词，绝不关闭整座弹窗（R29）
        if (event.isComposing || event.keyCode === 229) return;
        // 内部控件（如搜索框清词、行内编辑取消）已接管本次 Esc 时，不再关闭整座弹窗
        if (event.defaultPrevented) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;
      const focusable = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    const frame = requestAnimationFrame(() => {
      const first = panelRef.current?.querySelector<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      );
      (first ?? panelRef.current)?.focus();
    });
    return () => {
      openStack.splice(openStack.indexOf(me) >>> 0, 1);
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previous?.focus();
    };
  }, [open]);

  if (!render) return null;
  return (
    <div
      className={`fixed inset-0 z-40 flex bg-black/40 ccode-fade${exiting ? " ccode-exiting" : ""}`}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`ccode-float-surface ccode-sheet-${side} flex h-full w-[min(30rem,calc(100vw-24px))] flex-col overflow-y-auto border-field p-4 sm:p-5 ${side === "right" ? "ml-auto border-l" : "mr-auto border-r"}${exiting ? " ccode-exiting" : ""}`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 id={titleId} className="min-w-0 text-base font-semibold text-l1">{title}</h2>
          <CloseButton onClose={onClose} />
        </div>
        {children}
      </div>
    </div>
  );
}

/** 弹窗/抽屉右上角关闭钮：Lucide X（原为文字「×」，字形随字体粗细飘，和全站线框图标不一套） */
function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label="关闭"
      title="关闭（Esc）"
      className="-mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
      onClick={onClose}
    >
      <X size={15} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}
