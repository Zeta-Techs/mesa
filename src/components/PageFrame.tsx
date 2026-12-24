import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { Fragment, createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, CircleCheck, CircleX, Info, Search, TriangleAlert, X, createLucideIcon } from "lucide-react";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import { splitNoticeText } from "../notice-text";
import { HoverTip, useHoverTip } from "./HoverTip";
import { nextTabIndex, tabNavDelta, tabStopIndex } from "../tab-keys";
import {
  COLLAPSE_MS,
  nextCollapsePhase,
  settledCollapsePhase,
  useExitRender,
  type CollapsePhase,
} from "../exit-animation";
import { prefersReducedMotion } from "../motion-pref";

const WIDTHS = {
  narrow: "max-w-2xl",
  standard: "max-w-4xl",
  /** 可选中宽外壳（约 1080px）。当前无使用方，保留给以后要限宽的阅读页。 */
  settings: "max-w-[1080px]",
  /** 资源管理五页（连接/技能/MCP/用量/设置）与工作台居中档（2026-10-13 拍板，工作台 2026-10-27 加入）：留白以热力图
   *  16px 格顶格 + 统计栏右挂为度，页内响应布局不变，只封外壳顶。 */
  wide: "max-w-[1440px]",
  /** 连续工作区页面（项目页）：使用主区全部可用宽度，内容自身维持固定密度。工作台 2026-10-27 起改用 wide。 */
  fluid: "max-w-none",
} as const;

/** 关掉 / 停下对话统一图标：外圆描边（对齐 Lucide 1.8 线宽）+ 内层实心小方块，比空心 CircleStop 在 13–14px 更清晰，也避免与删除「×」混淆 */
export const ChatStopIcon = createLucideIcon("chat-stop", [
  ["circle", { cx: "12", cy: "12", r: "10", key: "ring" }],
  ["rect", { x: "8.5", y: "8.5", width: "7", height: "7", rx: "1", fill: "currentColor", stroke: "none", key: "core" }],
]);

/** 单层 42px 顶栏融合开关：由 App.tsx 只对当前可见且未隐藏侧栏（无灵动岛居中）的管理页开启，
 *  避免后台挂载的隐藏页抢占顶栏槽位，同时让 JSDOM 单测与隐藏侧栏态自动回落页内 PageHeader。 */
export const TitlebarPageContext = createContext(false);

/** 解析 42px 单层顶栏的标题与页级操作槽位；未启用或无壳层槽位时返回 null 自动回落页内渲染。 */
export function useTitlebarPageSlots(activeOverride?: boolean): {
  title: HTMLElement | null;
  actions: HTMLElement | null;
} {
  const ctxActive = useContext(TitlebarPageContext);
  const active = activeOverride ?? ctxActive;
  const [slots, setSlots] = useState<{
    title: HTMLElement | null;
    actions: HTMLElement | null;
  }>({ title: null, actions: null });
  useLayoutEffect(() => {
    if (!active || typeof document === "undefined") {
      setSlots((cur) => (cur.title || cur.actions ? { title: null, actions: null } : cur));
      return;
    }
    const title = document.getElementById("ccode-titlebar-chat-title");
    const actions = document.getElementById("ccode-titlebar-page-actions");
    setSlots((cur) => (cur.title === title && cur.actions === actions ? cur : { title, actions }));
  }, [active]);
  return slots;
}

export function PageFrame({
  children,
  className = "",
  width = "wide",
  surface = "canvas",
  fill = false,
  bleed = false,
}: {
  children: ReactNode;
  className?: string;
  width?: keyof typeof WIDTHS;
  /** workspace = 项目页工作面，与项目栏同底（rail2），对象统一用 ccode-well 浮起。 */
  surface?: "canvas" | "workspace";
  /** 占满父级高度。页头留在外面，滚动交给内部区域。 */
  fill?: boolean;
  /** 贴边铺满（去掉外圈左右/顶部留白，用于项目群 / 负责人私聊等满高贴边视图）。 */
  bleed?: boolean;
}) {
  const inTitlebar = useContext(TitlebarPageContext);
  return (
    <div
      data-surface={surface}
      className={`ccode-page-frame ${bleed ? "" : `px-6 ${inTitlebar ? "pt-3" : "pt-1"}`} ${
        fill ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "min-h-full pb-6"
      } ${surface === "workspace" ? "bg-rail2" : "bg-canvas"}`}
    >
      <div
        className={`ccode-page-content mx-auto w-full ${WIDTHS[width]} ${
          fill ? "flex min-h-0 flex-1 flex-col" : ""
        } ${className}`}
      >
        {children}
      </div>
    </div>
  );
}

/** 内容滚到页头下面时，页头底边出一根细线：玻璃页头只靠磨砂，滚动后卡片顶像被切掉一截（2026-10-23 审查）。
 *  往上找最近的滚动容器，滚动距离 > 0 时给页头写 data-stuck（.ccode-page-header::after 画线）。 */
function useStuckEdge(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const header = ref.current;
    // 经 defaultView 取：组件测试（JSDOM）不把 getComputedStyle 挂成全局
    const view = header?.ownerDocument.defaultView;
    if (!header || !view) return;
    let scroller: HTMLElement | null = header.parentElement;
    while (scroller) {
      const oy = view.getComputedStyle(scroller).overflowY;
      if (oy === "auto" || oy === "scroll") break;
      scroller = scroller.parentElement;
    }
    if (!scroller) return;
    const target = scroller;
    const sync = () => header.toggleAttribute("data-stuck", target.scrollTop > 0);
    sync();
    target.addEventListener("scroll", sync, { passive: true });
    return () => target.removeEventListener("scroll", sync);
  }, [ref]);
}

export function PageHeader({
  title,
  meta,
  actions,
  leading,
}: {
  title: string;
  meta?: ReactNode;
  actions?: ReactNode;
  /** 页面级标题前的轻量入口（例如工作区页收起后的项目列表恢复按钮）。 */
  leading?: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const titlebarSlots = useTitlebarPageSlots();
  const portaled = Boolean(titlebarSlots.title && (!actions || titlebarSlots.actions));
  useStuckEdge(ref);
  if (portaled && titlebarSlots.title) {
    const dragAttr = IS_MAC || IS_WINDOWS ? true : undefined;
    return (
      <>
        {createPortal(
          <div
            data-tauri-drag-region={dragAttr}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5"
          >
            {leading}
            <div
              data-tauri-drag-region={dragAttr}
              className="flex min-w-0 items-baseline gap-2.5"
            >
              <h1
                data-tauri-drag-region={dragAttr}
                className="shrink-0 text-sm font-semibold tracking-[-0.01em] text-l1"
              >
                {title}
              </h1>
              {meta && (
                <span
                  data-tauri-drag-region={dragAttr}
                  className="truncate text-micro text-l4"
                >
                  {meta}
                </span>
              )}
            </div>
          </div>,
          titlebarSlots.title,
        )}
        {actions && titlebarSlots.actions ? createPortal(actions, titlebarSlots.actions) : null}
      </>
    );
  }
  return (
    <header
      ref={ref}
      className="ccode-page-header sticky top-0 z-20 mb-4 flex h-12 shrink-0 items-center justify-between gap-4"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {leading}
        <div className="flex min-w-0 items-baseline gap-2.5">
          {/* 页名与工作台「项目」等节标题同一档（text-lg 粗体，微收字距增强轮廓感） */}
          <h1 className="shrink-0 text-lg font-semibold tracking-[-0.015em] text-l1">
            {title}
          </h1>
          {meta && <span className="truncate text-micro text-l4">{meta}</span>}
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </header>
  );
}

/** 图标 + 文字的间距统一写在下面这组按钮样式里（gap-1），调用处不要再给图标补 mr-* */
export const primaryActionClass =
  "ccode-action-primary inline-flex h-8 items-center justify-center gap-1 rounded-md border border-cta-bd bg-cta px-3 text-xs font-medium text-cta-text transition-[filter,opacity] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50";

/** 危险主按钮（删除/清除这类不可逆动作的确认钮）：实心错误色 + 画布色字，深浅主题都够对比。
 *  替代旧「bg-err + text-err-text」淡粉小块——那是状态 pill 的配方，放在按钮上读不出「这下点了收不回」。
 *  与之配对的取消钮用 secondaryActionClass，且焦点默认给取消（HIG：破坏性动作不做默认按钮）。 */
export const dangerActionClass =
  "ccode-action-danger inline-flex h-8 items-center justify-center gap-1 rounded-md bg-err-text px-3 text-xs font-medium text-canvas transition-[filter,opacity] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50";

export const secondaryActionClass =
  "ccode-action-secondary inline-flex h-8 items-center justify-center gap-1 rounded-md border border-field bg-strip px-3 text-xs text-l2 transition-colors hover:bg-inset hover:text-l1 disabled:cursor-not-allowed disabled:opacity-50";

/** 内容卡统一底色：由所在 PageFrame 画布派生，保留现有项目页公共类名 */
export const projectWellClass = "ccode-well rounded-lg p-3";

/** 行内 28px 描边次按钮：列表行/工具栏次级操作统一口径（原各页 secBtn 逐字复制的收敛点） */
export const rowActionClass =
  "inline-flex h-7 items-center justify-center gap-1 rounded-md border border-field bg-strip px-2.5 text-xs text-l2 transition-colors hover:bg-inset hover:text-l1 disabled:opacity-50";

/** 弹窗页脚里的低调动作（跳过 / 忽略 / 稍后）：无框、与主次按钮同为 32px 高——
 *  ghostActionClass 是 28px 行内尺寸，放进弹窗页脚会和旁边的主按钮高低不齐 */
export const quietActionClass =
  "ccode-action-quiet inline-flex h-8 items-center justify-center gap-1 rounded-md px-3 whitespace-nowrap text-xs text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-50";

/** 设置页按钮（2026-10-18，借鉴 Codex 设置页）：抬底胶囊，行内操作与卡头动作统一一档 */
export const settingsPillClass =
  "inline-flex h-8 items-center justify-center gap-1 rounded-md border border-hairline bg-raised px-3.5 text-xs font-medium text-l1 transition-colors hover:bg-seg-sel disabled:cursor-not-allowed disabled:opacity-50";

/** 行内 28px 无框低调按钮：辅助/低频动作 */
export const ghostActionClass =
  "inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50";

/** 流程卡片内的轻量操作：与列表行操作共用 28px 热区，但不带描边。 */
export const inlineActionClass =
  "inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50";

/** 流程卡片内的紧凑主动作：仅用于卡片内部，不与页面主 CTA 抢层级。 */
export const compactPrimaryActionClass =
  "inline-flex h-7 items-center justify-center gap-1 rounded-md border border-cta-bd bg-cta px-2 text-xs text-cta-text transition-[filter,opacity] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50";

/** 紧凑表单控件：与标准 field 同源，只收窄高度和字号。 */
export const compactFieldClass =
  "h-7 rounded-md border border-field bg-canvas px-2 text-xs text-l2 outline-none placeholder:text-l4 focus:border-l4";

/** 表单输入框：模态与内联表单统一（canvas 底 + field 边） */
export const fieldClass =
  "w-full rounded-md border border-field bg-canvas px-2 py-1.5 text-sm text-l2 outline-none placeholder:text-l4 focus:border-l4";

/** 浮层/卡片上的输入：跟表面同底，避免 canvas 在 raised 上挖出一块黑。 */
export const surfaceFieldClass =
  "w-full rounded-md border border-field bg-strip px-2 py-1.5 text-sm text-l2 outline-none placeholder:text-l4 focus:border-l4";

export function MenuSelect({
  value,
  onChange,
  options,
  placeholder,
  disabled,
  className = "",
  title,
  menuMinWidth,
  trigger,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  /** short：选中后框里显示的短名（选项文字带说明时用，免得框里一长串被截断）；group：非空时在分组切换处渲染分组小标题 */
  options: { value: string; label: string; short?: string; icon?: ReactNode; disabled?: boolean; group?: string }[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  title?: string;
  menuMinWidth?: number;
  /** 自带尺寸与样式的触发钮（Select 用）：不套外层，菜单按最长选项撑开 */
  trigger?: { className: string } & Record<string, unknown>;
  "aria-label"?: string;
}) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wrapRef: RefObject<HTMLElement | null> = trigger ? triggerRef : boxRef;
  const menuRef = useRef<HTMLUListElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; flipUp: boolean } | null>(
    null,
  );
  // 关闭后保持挂载 150ms 播退场（pos 不清空，退场期间位置不动）；
  // 选中项走 closeNow 即时消失（macOS 菜单口径），Esc/点外才有退场
  const { render, exiting, closeNow } = useExitRender(open);
  const current = options.find((item) => item.value === value);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (!rect) return;
      const estHeight = Math.min(options.length * 32 + 10, 256);
      const spaceBelow = window.innerHeight - rect.bottom - 8;
      const flipUp = spaceBelow < estHeight && rect.top > spaceBelow;
      const top = flipUp ? Math.max(8, rect.top - estHeight - 4) : rect.bottom + 4;
      const width = Math.max(rect.width, menuMinWidth ?? 140);
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
      setPos({ top, left, width, flipUp });
    };
    place();
    const onDoc = (event: globalThis.MouseEvent) => {
      const t = event.target as Node;
      if (wrapRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, options.length]);

  // 菜单按内容撑开时可能比触发钮宽：量过实际宽度再往左收，不伸出窗口右边
  useLayoutEffect(() => {
    if (!open || !trigger || !pos || !menuRef.current) return;
    const left = Math.max(8, Math.min(pos.left, window.innerWidth - menuRef.current.offsetWidth - 8));
    if (Math.abs(left - pos.left) > 1) setPos((prev) => (prev ? { ...prev, left } : prev));
  }, [open, trigger, pos]);

  useLayoutEffect(() => {
    if (!open || !pos?.flipUp || !menuRef.current || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    const actualH = menuRef.current.offsetHeight;
    const nextTop = Math.max(8, rect.top - actualH - 4);
    if (Math.abs(nextTop - pos.top) > 1) {
      setPos((prev) => (prev ? { ...prev, top: nextTop } : prev));
    }
  }, [open, pos?.flipUp, pos?.top]);

  useEffect(() => {
    if (!open) return;
    const focusFirst = () => {
      const target =
        menuRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]:not(:disabled)') ??
        menuRef.current?.querySelector<HTMLElement>('[role="option"]:not(:disabled)');
      target?.focus({ preventScroll: true });
    };
    if (typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(focusFirst);
      return () => cancelAnimationFrame(frame);
    }
    focusFirst();
  }, [open]);

  function onListKeyDown(event: ReactKeyboardEvent<HTMLUListElement>) {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)'),
    );
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    // 按首字符跳到下一个匹配项（系统下拉的习惯）
    if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLowerCase();
      const hit = [...items.slice(idx + 1), ...items.slice(0, idx + 1)].find((item) =>
        (item.textContent ?? "").trim().toLowerCase().startsWith(key),
      );
      if (hit) {
        event.preventDefault();
        hit.focus();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? items[0]
        : event.key === "End"
          ? items[items.length - 1]
          : event.key === "ArrowDown"
            ? items[(idx + 1 + items.length) % items.length]
            : items[(idx - 1 + items.length) % items.length];
    next.focus();
  }

  const content = (
    <>
      <button
        {...trigger}
        ref={triggerRef}
        type="button"
        value={trigger ? value : undefined}
        disabled={disabled}
        title={title}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className={
          trigger?.className ??
          `${surfaceFieldClass} flex h-8 items-center justify-between gap-2 py-0 text-left disabled:opacity-50 ${
            current ? "text-l1" : "text-l4"
          }`
        }
        onKeyDown={(event) => {
          if (open || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
          event.preventDefault();
          setOpen(true);
        }}
        onClick={() => setOpen((next) => !next)}
      >
        <span className="flex min-w-0 items-center gap-2 truncate">
          {current?.icon}
          <span className="truncate">
            {current?.short ?? current?.label ?? placeholder ?? "请选择"}
          </span>
        </span>
        <ChevronDown
          size={trigger ? 12 : 14}
          strokeWidth={1.8}
          className={`shrink-0 text-l4 transition-transform duration-150 ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>
      {render &&
        pos &&
        typeof document !== "undefined" &&
        document.body &&
        createPortal(
          <ul
            ref={menuRef}
            role="listbox"
            onKeyDown={onListKeyDown}
            onClick={(event) => event.stopPropagation()}
            style={
              trigger
                ? { top: pos.top, left: pos.left, minWidth: pos.width, maxWidth: "min(26rem, calc(100vw - 16px))" }
                : { top: pos.top, left: pos.left, width: pos.width }
            }
            className={`${pos.flipUp ? "ccode-anchor-bottomleft" : "ccode-anchor-topleft"} ccode-float-surface ccode-menu-surface fixed z-60 max-h-64 overflow-auto rounded-lg border border-field p-1${exiting ? " ccode-exiting" : ""}`}
          >
            {options.map((item, idx) => {
              const selected = item.value === value;
              const prevGroup = idx > 0 ? options[idx - 1]?.group : undefined;
              const showGroupHeader = Boolean(item.group && item.group !== prevGroup);
              return (
                <Fragment key={`${item.value}:${idx}`}>
                  {showGroupHeader && (
                    <li
                      role="presentation"
                      className={`select-none px-2 pb-0.5 text-micro font-medium text-l4 ${idx > 0 ? "mt-1 border-t border-hairline pt-1.5" : "pt-1"}`}
                    >
                      {item.group}
                    </li>
                  )}
                  <li>
                    <button
                      type="button"
                      role="option"
                      value={item.value}
                      aria-selected={selected}
                      disabled={item.disabled}
                      title={trigger ? item.label : undefined}
                      className={`ccode-menu-item flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-xs transition-colors disabled:opacity-40 ${
                        selected
                          ? "bg-hover font-medium text-l1"
                          : "text-l2 hover:bg-hover hover:text-l1 focus:bg-hover focus:text-l1"
                      }`}
                      onClick={() => {
                        onChange(item.value);
                        closeNow();
                        setOpen(false);
                        triggerRef.current?.focus({ preventScroll: true });
                      }}
                    >
                      {item.icon}
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {selected && (
                        <Check size={13} strokeWidth={2.2} className="shrink-0 text-l1" aria-hidden="true" />
                      )}
                    </button>
                  </li>
                </Fragment>
              );
            })}
          </ul>,
          document.body,
        )}
    </>
  );
  return trigger ? (
    content
  ) : (
    <div ref={boxRef} className={`relative ${className}`}>
      {content}
    </div>
  );
}

/** 搜索输入框：inset 底色分层（无描边，聚焦时底色加深一档），与表单输入区分开。
 *  占位字用 l3：l4 在 inset 上只有 3.16:1，低于 4.5:1（2026-10-23） */
export const searchFieldClass =
  "h-8 rounded-md bg-inset px-2.5 text-xs text-l2 outline-none transition-colors placeholder:text-l3 focus:bg-raised";

/** hover 才现的低频操作：行挂 group，按钮用此类；键盘 Tab 聚焦（focus-visible）同样显示 */
export const hoverRevealClass =
  "opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100";

/** 行内 28px 图标按钮：文件行 / 雷达条目 / 筛选工具 */
export const iconActionClass =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-50";

/** 行内悬浮操作钮（v3.93）：自带「锚点上方」应用内 tooltip——原生 title 渲染在光标下方，
 *  与胶囊动作栏视觉脱节；点击先收 tooltip 再透传事件（⋯ 要取按钮锚点定位菜单）。
 *  点击区保持 h-7 w-7（≥28px 硬约束）。 */
export function RowAction({
  icon,
  tip,
  label,
  onClick,
}: {
  /** Lucide 线框图标（14px / 1.8，与侧栏同套）；旧的 ✎ ◈ ↯ 文字符号已换掉（2026-10-23） */
  icon: ReactNode;
  tip: string;
  label: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const { tip: pos, show, hide } = useHoverTip(ref, true);
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      onMouseEnter={show}
      onMouseLeave={hide}
      onClick={(e) => {
        hide();
        onClick(e);
      }}
      className="flex h-7 w-7 items-center justify-center rounded-sm text-xs text-l3 hover:bg-hover hover:text-l1"
    >
      {icon}
      <HoverTip tip={pos} text={tip} up />
    </button>
  );
}

/** 分段切换（状态筛选/时间范围）：胶囊行或滑动托盘（boxed 含平滑滑动高亮块） */
export function SegTabs<T extends string>({
  items,
  value,
  onChange,
  className = "",
  variant = "pill",
  size = "md",
  wrap = false,
  fill = false,
}: {
  items: readonly { id: T; label: ReactNode }[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
  /** boxed = 分段控件（2026-10-29 管理页借鉴 Claude 设置页）：外框 + 选中格浮起；pill = 原胶囊行 */
  variant?: "pill" | "boxed";
  /** boxed 的紧凑档：二级栏、表头右侧这类窄处用 */
  size?: "md" | "sm";
  /** 窄卡片里选项较多时允许换行折行，避免右侧标签被卡片裁掉 */
  wrap?: boolean;
  /** boxed 铺满整行、各格等分（弹框顶上的主选择，如新建项目「请谁来做」） */
  fill?: boolean;
}) {
  const selectedIndex = items.findIndex((item) => item.id === value);
  const boxed = variant === "boxed";
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [indicator, setIndicator] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  useLayoutEffect(() => {
    if (!boxed || selectedIndex < 0) {
      setIndicator(null);
      return;
    }
    const measure = () => {
      const btn = tabRefs.current[selectedIndex];
      if (!btn || btn.offsetWidth <= 0) {
        setIndicator(null);
        return;
      }
      setIndicator({
        left: btn.offsetLeft,
        top: btn.offsetTop,
        width: btn.offsetWidth,
        height: btn.offsetHeight,
      });
    };
    measure();
    const btn = tabRefs.current[selectedIndex];
    if (!btn || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(btn);
    if (btn.parentElement) ro.observe(btn.parentElement);
    return () => ro.disconnect();
  }, [boxed, selectedIndex, value, items.length, wrap]);

  return (
    <div
      data-sliding={boxed && indicator ? "true" : undefined}
      className={`${
        boxed
          ? `ccode-seg-boxed ${fill ? "is-fill flex w-full" : "inline-flex"} items-center ${size === "sm" ? "is-sm" : ""} ${wrap ? "max-w-full flex-wrap" : ""}`
          : `flex items-center gap-1 ${wrap ? "flex-wrap" : ""}`
      } ${className}`}
      role="tablist"
      onKeyDown={(event) => {
        if (!items.length) return;
        const delta = tabNavDelta(event.key);
        if (!delta) return;
        event.preventDefault();
        const nextIdx = nextTabIndex(selectedIndex, delta, items.length);
        onChange(items[nextIdx].id);
        tabRefs.current[nextIdx]?.focus();
      }}
    >
      {boxed && indicator && (
        <span
          aria-hidden="true"
          className="ccode-seg-indicator"
          style={
            wrap
              ? {
                  top: 0,
                  bottom: "auto",
                  width: indicator.width,
                  height: indicator.height,
                  transform: `translate3d(${indicator.left}px, ${indicator.top}px, 0)`,
                }
              : {
                  width: indicator.width,
                  transform: `translateX(${indicator.left}px)`,
                }
          }
        />
      )}
      {items.map((item, index) => (
        <button
          key={item.id}
          ref={(node) => {
            tabRefs.current[index] = node;
          }}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          tabIndex={tabStopIndex(index, selectedIndex)}
          // 只认点击与方向键：原先 onFocus 也选一次，鼠标按下先聚焦、再 click，同一下选两回；
          // 选中要先确认的（开工弹层「完全访问」）就弹两次确认（2026-11-09 HER 实测）
          onClick={() => onChange(item.id)}
          className={
            boxed
              ? `ccode-seg-boxed-item flex items-center whitespace-nowrap text-xs transition-colors ${wrap ? "max-w-full" : ""} ${fill ? "min-w-0 flex-1 justify-center gap-1.5" : ""}`
              : `flex h-7 items-center rounded-full px-3 text-xs transition-colors ${
                  value === item.id ? "bg-seg-sel text-l1" : "text-l3 hover:text-l1"
                }`
          }
        >
          {wrap ? <span className="truncate">{item.label}</span> : item.label}
        </button>
      ))}
    </div>
  );
}

export function PageToolbar({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`ccode-page-toolbar mb-5 flex min-h-11 flex-wrap items-center justify-between gap-2 py-1 ${className}`}
    >
      {children}
    </div>
  );
}

export function EmptyState({
  title,
  detail,
  action,
  compact = false,
}: {
  title: string;
  detail?: ReactNode;
  action?: ReactNode;
  /** 页面内嵌卡片使用的紧凑空态，不改变管理页默认留白。 */
  compact?: boolean;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center px-6 text-center ${
        compact ? "min-h-32 py-6" : "min-h-48 py-10"
      }`}
    >
      {/* 原来这里有个空心圆图标：它不表达任何东西，纯占位。去掉后标题自然成为视觉起点 */}
      <p className="text-base font-medium text-l1">{title}</p>
      {detail && (
        <div className="mt-2 max-w-lg text-xs leading-6 text-l3">{detail}</div>
      )}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
  title,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      title={title}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      className={`ccode-toggle relative shrink-0 rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? "border-cta-bd bg-cta" : "border-field bg-switch-off"
      }`}
    >
      {/* 滑块用专用令牌 + GPU translateX 弹簧位移（App.css .ccode-toggle-knob） */}
      <span className="ccode-toggle-knob" />
    </button>
  );
}

/** 折叠指示：旋转 chevron，替代 ▸/▾ 小字。
 *  boxed = 分区/组头用的 28px 模块；列表行、树节点用默认紧凑档。 */
export function FoldMark({
  open,
  boxed = false,
}: {
  open: boolean;
  boxed?: boolean;
}) {
  const svg = (
    <svg
      aria-hidden="true"
      width={boxed ? 12 : 10}
      height={boxed ? 12 : 10}
      viewBox="0 0 12 12"
      fill="none"
      className={`shrink-0 transition-transform duration-150 ${open ? "rotate-0" : "-rotate-90"}`}
    >
      <path
        d="M2.75 4.25 L6 8 L9.25 4.25"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
  return (
    <span
      aria-hidden="true"
      className={
        boxed
          ? "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-inset text-l2"
          : "inline-flex h-5 w-5 shrink-0 items-center justify-center text-l3"
      }
    >
      {svg}
    </span>
  );
}

/**
 * 折叠区的内容：展开 / 收起走 grid 行轨 0fr ↔ 1fr 过渡，不用 JS 量高度。收起完才卸载（长对话里收着的过程不常驻 DOM），
 * 过渡中的内容 inert；reduced-motion 下直接切。className 落在内容层上，外边距在过渡里一起收
 */
export function Collapse({ open, className = "", children }: { open: boolean; className?: string; children: ReactNode }) {
  const [phase, setPhase] = useState<CollapsePhase>(open ? "open" : "closed");
  const ref = useRef<HTMLDivElement>(null);
  const next = nextCollapsePhase(phase, open, prefersReducedMotion());
  if (next !== phase) setPhase(next);
  useLayoutEffect(() => {
    if (phase !== "pre") return;
    // 先让 0fr 落定一次，过渡才有起点
    void ref.current?.offsetHeight;
    setPhase("opening");
  }, [phase]);
  useEffect(() => {
    const settled = settledCollapsePhase(phase);
    if (!settled) return;
    const t = window.setTimeout(() => setPhase(settled), COLLAPSE_MS);
    return () => window.clearTimeout(t);
  }, [phase]);
  if (phase === "closed") return null;
  return (
    <div ref={ref} className="ccode-collapse" data-phase={phase}>
      <div inert={phase !== "open"}>
        <div className={className}>{children}</div>
      </div>
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  className = "",
  align = "center",
  disabled = false,
  title,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  className?: string;
  align?: "center" | "start";
  disabled?: boolean;
  title?: string;
}) {
  return (
    // relative：sr-only 的 input 是绝对定位，必须以本 label 为定位基准。否则它落在外层
    // 定位祖先的静态位置（不随列表滚动），点勾选聚焦时浏览器会去滚 overflow:hidden 的主面板，
    // 整页被推走只剩空白（对话页批量管理实证）。
    <label
      title={title}
      className={`relative flex gap-1.5 ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"} ${align === "start" ? "items-start" : "items-center"} ${className}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="sr-only"
      />
      <span
        aria-hidden="true"
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border transition-colors ${align === "start" ? "mt-0.5" : ""} ${
          checked
            ? "border-cta-bd bg-cta text-cta-text"
            : "border-l4 bg-transparent text-transparent"
        }`}
      >
        <Check
          size={11}
          strokeWidth={2.4}
          className={`transition-transform duration-150 ${checked ? "scale-100 opacity-100" : "scale-75 opacity-0"}`}
        />
      </span>
      {label}
    </label>
  );
}

export function LoadingRows({ compact = false }: { compact?: boolean }) {
  return (
    <div
      role="status"
      aria-label="加载中"
      className={`animate-pulse space-y-3 ${compact ? "py-2" : "py-6"}`}
    >
      {["w-3/5", "w-full", "w-4/5"].map((width, index) => (
        <div key={index} className={`h-3 rounded-sm bg-inset ${width}`} />
      ))}
    </div>
  );
}

/** 一次性提示条（注册结果、模板已应用、git 引导等）：全站同一副长相。
 *  原先各页各写一份裸文字或自制 div——ProjectGroup 一个文件里就有 5 份「知道了」条，
 *  文案长了就散架（顶部 notice 是一行绿字，塞进两句话后既挤又刺眼）。
 *  版式取自工作区创建成功条：inset 卡片 + 语义色仅用在图标上，正文保持正常前景色。 */
export function NoticeBar({
  tone = "ok",
  children,
  onDismiss,
  className = "",
}: {
  /** ok = 完成；info = 中性说明；warn = 需留意；err = 失败（2026-10-17 加，替代整段红字） */
  tone?: "ok" | "info" | "warn" | "err";
  children: React.ReactNode;
  /** 给了才显示「知道了」——不给就是随时间自动消失的那种 */
  onDismiss?: () => void;
  className?: string;
}) {
  // 语义色只上图标，正文保持中性前景色（整段绿字 / 红字读着刺眼，也分不出主次）
  const Glyph =
    tone === "ok" ? CircleCheck : tone === "warn" ? TriangleAlert : tone === "err" ? CircleX : Info;
  const iconCls =
    tone === "ok"
      ? "text-ok-text"
      : tone === "warn"
        ? "text-warn-text"
        : tone === "err"
          ? "text-err-text"
          : "text-l4";
  // 纯文本自动分层：首句是结果（标题），其余按句成行（说明）
  const parts = typeof children === "string" ? splitNoticeText(children) : null;
  return (
    <div
      role={tone === "err" ? "alert" : "status"}
      className={`flex items-start gap-2 rounded-md ccode-well px-3 py-2.5 text-xs leading-5 text-l2 ${className}`}
    >
      <span className="ccode-icon-line">
        <Glyph size={14} strokeWidth={1.8} aria-hidden="true" className={iconCls} />
      </span>
      <span className="min-w-0 flex-1 break-words">
        {parts ? (
          <>
            <span className={parts.details.length ? "block font-medium text-l1" : undefined}>
              {parts.headline}
            </span>
            {parts.details.map((line, i) => (
              <span key={i} className="mt-0.5 block text-l3">
                {line}
              </span>
            ))}
          </>
        ) : (
          children
        )}
      </span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="shrink-0 rounded-sm px-1.5 py-0.5 text-l4 hover:bg-hover hover:text-l1"
        >
          知道了
        </button>
      )}
    </div>
  );
}

/** 行内结果 / 错误 / 提醒（2026-10-17）：放在列表行、卡片角落、表单底部这类挤的地方，
 *  不铺底色块（那是 NoticeBar 的事）。同一口径：语义色只上图标，正文中性色；
 *  纯文本同样按「结果 + 说明行」分层。替代原来散落各处的整段 text-err-text / text-ok-text。 */
export function InlineNotice({
  tone = "err",
  size = "xs",
  children,
  onDismiss,
  className = "",
}: {
  tone?: "ok" | "info" | "warn" | "err";
  /** xs = 表单/面板；micro = 列表行内 */
  size?: "xs" | "micro";
  children: React.ReactNode;
  /** 给了才显示右上角 × 关闭钮，让常驻行内提示能手关 */
  onDismiss?: () => void;
  className?: string;
}) {
  const Glyph =
    tone === "ok" ? CircleCheck : tone === "warn" ? TriangleAlert : tone === "err" ? CircleX : Info;
  const iconCls =
    tone === "ok"
      ? "text-ok-text"
      : tone === "warn"
        ? "text-warn-text"
        : tone === "err"
          ? "text-err-text"
          : "text-l4";
  const parts = typeof children === "string" ? splitNoticeText(children) : null;
  const micro = size === "micro";
  return (
    <div
      role={tone === "err" ? "alert" : undefined}
      className={`flex items-start gap-1.5 ${micro ? "text-micro leading-4 text-l3" : "text-xs leading-5 text-l2"} ${className}`}
    >
      <Glyph
        size={micro ? 11 : 13}
        strokeWidth={1.9}
        aria-hidden="true"
        className={`shrink-0 ${micro ? "mt-[2px]" : "mt-[3px]"} ${iconCls}`}
      />
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
        {parts ? (
          <>
            {parts.headline}
            {parts.details.map((line, i) => (
              <span key={i} className="block text-l4">
                {line}
              </span>
            ))}
          </>
        ) : (
          children
        )}
      </span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="关闭提示"
          title="关闭"
          className={`shrink-0 rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1 ${micro ? "p-0.5" : "mt-[1px] p-0.5"}`}
        >
          <X size={micro ? 11 : 12} strokeWidth={1.9} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/* ───────────── 管理页借鉴 Claude 设置页的写法（2026-10-29） ─────────────
 * 页头与宽度各页照旧（PageHeader + PageFrame wide）；只统一列表 / 节标题 / 控件写法。
 * 两栏页 =「左二级栏 + 右内容」（PaneSplit + PaneNav inline），二级栏可拖宽、宽度按页记住，窄了收到内容上方。 */

/** 对话管理列表栏头里的文字按钮（图标 + 字，中性色）：对话头右侧按钮同一档 */
export const paneHeadButtonClass =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1 aria-expanded:bg-hover aria-expanded:text-l1 disabled:cursor-not-allowed disabled:opacity-50";

/** 细边按钮（Claude 设置页按钮口径）：行内「测试」、节标题旁「添加」等 */
export const paneOutlineButtonClass =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-field px-3 text-xs text-l1 transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";

/** 搜索框：细边框 + 放大镜（Claude 设置页口径），有字时出清除钮 */
export function PaneSearch({
  value,
  onChange,
  placeholder,
  label,
  className = "",
  onKeyDown,
  inputRef,
  title,
  onBlur,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  className?: string;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  /** 需要从外面聚焦时（⌘F 之类）传 ref */
  inputRef?: RefObject<HTMLInputElement | null>;
  /** 悬停说明（如搜索语法） */
  title?: string;
  onBlur?: () => void;
}) {
  const imeLockRef = useRef(createImeLock());
  useEffect(() => () => imeLockRef.current.dispose(), []);
  return (
    <label
      className={`ccode-search-shell flex h-8 min-w-0 items-center gap-2 rounded-lg border border-field px-2.5 text-l4 transition-colors focus-within:border-l4 ${className}`}
    >
      <Search size={14} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
      <input
        ref={inputRef}
        value={value}
        title={title}
        onBlur={onBlur}
        onCompositionStart={() => imeLockRef.current.onCompositionStart()}
        onCompositionEnd={() => imeLockRef.current.onCompositionEnd()}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (
            (event.key === "Enter" ||
              event.key === "Escape" ||
              event.key === "ArrowDown" ||
              event.key === "ArrowUp") &&
            imeLockRef.current.blocksKey(event)
          ) {
            return;
          }
          onKeyDown?.(event);
          if (!event.defaultPrevented && event.key === "Escape" && value) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
        placeholder={placeholder}
        aria-label={label}
        className="min-w-0 flex-1 bg-transparent text-xs text-l1 outline-none placeholder:text-l3"
      />
      {value && (
        <button
          type="button"
          aria-label="清除搜索"
          onClick={(event) => {
            event.preventDefault();
            onChange("");
          }}
          className="flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 hover:text-l1"
        >
          <X size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
    </label>
  );
}

const clampNav = (width: number, min: number, max: number) => Math.min(max, Math.max(min, width));

/** 「左二级栏 + 右内容」的外壳：内容区宽于 48rem 左右并排；更窄时二级栏收到内容上方（PaneNav inline 的 narrow 决定怎么收） */
export function PaneSplit({ children }: { children: ReactNode }) {
  return (
    <div className="@container/pane min-w-0">
      <div className="flex min-w-0 flex-col gap-4 @min-[48rem]/pane:flex-row @min-[48rem]/pane:items-start @min-[48rem]/pane:gap-8">
        {children}
      </div>
    </div>
  );
}

/** 二级栏（连接页的 Agent、设置页的分区、对话管理的列表）：右边缘可拖宽，双击恢复默认，←/→ 键微调；宽度按 storageKey 记住 */
export function PaneNav({
  storageKey,
  label,
  defaultWidth = 232,
  minWidth = 184,
  maxWidth = 420,
  className = "",
  inline = false,
  narrow = "stack",
  children,
}: {
  storageKey: string;
  /** 拖拽把手的读屏名，如「调整连接列表宽度」 */
  label: string;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  className?: string;
  /** 页内嵌入（2026-10-29 二改）：放在 PaneSplit 里的左列，不铺底不画边、吸顶跟着页面滚；否则是贴边的整高栏 */
  inline?: boolean;
  /** inline 时内容区变窄（PaneSplit 不足 48rem）怎么收：stack = 整宽放到内容上方（里面的列表自己改成横排），
   *  hide = 藏起来（页面自己在内容上方给一个下拉） */
  narrow?: "stack" | "hide";
  children: ReactNode;
}) {
  const inTitlebar = useContext(TitlebarPageContext);
  const [width, setWidth] = useState(() => {
    const saved = Number(typeof localStorage === "undefined" ? NaN : localStorage.getItem(storageKey));
    return Number.isFinite(saved) && saved > 0 ? clampNav(saved, minWidth, maxWidth) : defaultWidth;
  });
  const drag = useRef<{ x: number; width: number } | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;
  const save = (next: number) => {
    try {
      localStorage.setItem(storageKey, String(Math.round(next)));
    } catch {
      // 存不下就只在本次生效
    }
  };
  return (
    <div
      style={{ "--pane-nav-w": `${width}px` } as CSSProperties}
      className={`relative shrink-0 flex-col ${
        inline
          ? `${narrow === "hide" ? "hidden" : "flex w-full"} @min-[48rem]/pane:sticky ${
              inTitlebar ? "@min-[48rem]/pane:top-3" : "@min-[48rem]/pane:top-16"
            } @min-[48rem]/pane:flex @min-[48rem]/pane:w-(--pane-nav-w) @min-[48rem]/pane:self-start`
          : "flex min-h-0 w-(--pane-nav-w) border-r border-hairline bg-rail2"
      } ${className}`}
    >
      {children}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuenow={Math.round(width)}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        tabIndex={0}
        title="拖动调整宽度；双击恢复默认宽度"
        onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, width: widthRef.current };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start) return;
          setWidth(clampNav(start.width + event.clientX - start.x, minWidth, maxWidth));
        }}
        onPointerUp={(event) => {
          if (!drag.current) return;
          drag.current = null;
          event.currentTarget.releasePointerCapture(event.pointerId);
          save(widthRef.current);
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onDoubleClick={() => {
          setWidth(defaultWidth);
          save(defaultWidth);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const next = clampNav(widthRef.current + (event.key === "ArrowRight" ? 16 : -16), minWidth, maxWidth);
          setWidth(next);
          save(next);
        }}
        className={`group absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize outline-none ${
          inline ? "hidden @min-[48rem]/pane:block" : ""
        }`}
      >
        {/* 平时透明，悬停 / 拖动 / 键盘聚焦才显色（同运行页右栏把手） */}
        <span className="absolute inset-y-0 left-[3px] w-0.5 bg-transparent transition-colors group-hover:bg-field group-focus-visible:bg-l3 group-active:bg-l3" />
      </div>
    </div>
  );
}

/** 二级栏分组小标题（可带数量） */
export function PaneNavGroup({ label, count }: { label: ReactNode; count?: ReactNode }) {
  return (
    <div className="flex items-center px-2.5 pb-1.5 pt-4 text-xs text-l4">
      <span className="min-w-0 truncate">{label}</span>
      {count != null && <span className="ml-auto pl-2 tabular-nums">{count}</span>}
    </div>
  );
}

/** 二级栏的一项：图标 + 名称 + 右端数量，选中整块浅底（同侧栏选中色） */
export function PaneNavItem({
  icon,
  label,
  count,
  selected,
  onClick,
  title,
  muted = false,
}: {
  icon?: ReactNode;
  label: ReactNode;
  count?: ReactNode;
  selected: boolean;
  onClick: () => void;
  title?: string;
  muted?: boolean;
}) {
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      title={title}
      onClick={onClick}
      className={`flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors ${
        selected ? "bg-rail-sel text-l1" : `${muted ? "text-l4" : "text-l2"} hover:bg-hover hover:text-l1`
      }`}
    >
      {icon && (
        <span className={`flex size-4 shrink-0 items-center justify-center ${selected ? "text-l1" : "text-l3"}`}>
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count != null && <span className="shrink-0 pl-2 text-xs tabular-nums text-l4">{count}</span>}
    </button>
  );
}
