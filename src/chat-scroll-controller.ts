import { useCallback, useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { wasPrepended } from "./auto-load-older.ts";

/**
 * 聊天滚动区的唯一协调者（2026-12-11 统一滚动管家，tests/chat-scroll-controller.test.ts）：
 *
 * 把「用户滚动意图」与「滚动位置」彻底拆开，消除原 5 套滚动监听打架：
 * - 只要用户发出向上意图（滚轮向上、触控板上滑、PageUp/Home/↑、向上拖滚动条），当场进入 browse 态，
 *   不再受离底阈值吸附，AI 60fps 吐字期间轻轻一划即可顺滑脱底；
 * - 只有用户主动滚回底部（离底 ≤ NEAR_BOTTOM_PX 且非刚发出向上意图）、点击「回到最新」或发送新消息时，
 *   才回到 follow 态；
 * - 任何预约的 rAF 贴底在执行前都再次核对 mode === "follow"，绝不把已经上滑的用户强拉回底；
 * - 「回到最新 / 底部渐隐 / 有新消息」通过细粒度订阅通知浮层子组件，滚动过程中不触发 ChatSurface 整页重画。
 */

export type ChatScrollMode = "follow" | "browse";

/** 会话消息数组变动的明确语义，由数据层（TerminalView）直接标注，避免界面靠猜是否前插 */
export type ConvChangeKind = "init" | "prepend" | "append" | "replace";

/** 滚回底部重新进入跟随态的距离阈值（px） */
export const NEAR_BOTTOM_PX = 24;
/** 发出向上意图后多久内不自动重锁 follow（避免轻微回弹或低速起手被瞬间吸回底部） */
export const UPWARD_INTENT_HOLD_MS = 320;
/** 程序贴底后多久内，在无任何用户输入时允许补贴（应对 WKWebView 偶发把刚写的 scrollTop 退回） */
export const STICK_GRACE_MS = 1500;
/** 宽限期内最多补贴几次，防与浏览器拉锯 */
export const MAX_RESTICK = 6;
/** 离底不到 2px 视为停在最底（底部渐隐保持矮档） */
export const AT_END_PX = 2;
/** 离底超过三分之一屏（下限 160px）才浮出「回到最新」按钮 */
export const FAR_FROM_BOTTOM_MIN_PX = 160;

export interface ScrollBoxMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ChatScrollState {
  mode: ChatScrollMode;
  lastScrollTop: number;
  lastProgrammaticBottomAt: number;
  lastUserUpwardIntentAt: number;
  lastUserInputAt: number;
  restickCount: number;
}

export interface ChatScrollChromeSnapshot {
  awayFromBottom: boolean;
  atEnd: boolean;
  hasNew: boolean;
}

export function createScrollState(initialMode: ChatScrollMode = "follow"): ChatScrollState {
  return {
    mode: initialMode,
    lastScrollTop: 0,
    lastProgrammaticBottomAt: Number.NEGATIVE_INFINITY,
    lastUserUpwardIntentAt: Number.NEGATIVE_INFINITY,
    lastUserInputAt: Number.NEGATIVE_INFINITY,
    restickCount: 0,
  };
}

export function distanceToBottom(m: ScrollBoxMetrics): number {
  return Math.max(0, m.scrollHeight - m.scrollTop - m.clientHeight);
}

export function isNearBottom(m: ScrollBoxMetrics, threshold = NEAR_BOTTOM_PX): boolean {
  return distanceToBottom(m) <= threshold;
}

export function isAtEnd(m: ScrollBoxMetrics): boolean {
  return distanceToBottom(m) < AT_END_PX;
}

export function isFarFromBottom(m: ScrollBoxMetrics): boolean {
  return distanceToBottom(m) > Math.max(FAR_FROM_BOTTOM_MIN_PX, m.clientHeight / 3);
}

/** 用户发出明确的向上滚动意图：当场进入 browse 态，零阻力脱离底部跟随 */
export function applyUserUpwardIntent(state: ChatScrollState, now: number): ChatScrollState {
  return {
    ...state,
    mode: "browse",
    lastUserUpwardIntentAt: now,
    lastUserInputAt: now,
    restickCount: 0,
  };
}

/** 用户发出普通交互（向下滚轮、点击非控件区等）：记录用户输入时刻，但不主动改 mode */
export function applyUserInput(state: ChatScrollState, now: number): ChatScrollState {
  return {
    ...state,
    lastUserInputAt: now,
  };
}

/** 程序主动贴底（点「回到最新」、发送消息、新对话首屏、弹出确认卡） */
export function markProgrammaticBottom(
  state: ChatScrollState,
  now: number,
  nextScrollTop?: number,
): ChatScrollState {
  const resetCount = now - state.lastProgrammaticBottomAt > STICK_GRACE_MS;
  return {
    ...state,
    mode: "follow",
    lastScrollTop: nextScrollTop ?? state.lastScrollTop,
    lastProgrammaticBottomAt: now,
    restickCount: resetCount ? 0 : state.restickCount,
  };
}

/** 强制切入浏览态（例如搜索定位、左缘目录跳转、引用跳转） */
export function enterBrowseMode(state: ChatScrollState): ChatScrollState {
  return {
    ...state,
    mode: "browse",
    restickCount: 0,
  };
}

export interface ScrollReconcileResult {
  state: ChatScrollState;
  action: "none" | "restick";
  clearHasNew: boolean;
}

/**
 * 滚动事件到来时计算下一状态（纯函数）：
 * - follow 态下，若用户从未动手且在宽限期内被 WKWebView 拉回上方，触发有限次 restick；
 * - follow 态下，只要 scrollTop 没往上走（上方内容长高 / 虚拟窗口撑高），保持 follow；
 * - follow 态下，若 scrollTop 确实往上走了且不再贴底，切为 browse；
 * - browse 态下，只有滚到底部附近且距离上次向上意图超过 UPWARD_INTENT_HOLD_MS，才重新回到 follow。
 */
export function reconcileScroll(
  state: ChatScrollState,
  metrics: ScrollBoxMetrics,
  now: number,
): ScrollReconcileResult {
  const atBottom = isNearBottom(metrics);
  const movedUp = metrics.scrollTop < state.lastScrollTop - 1;
  const recentUpwardIntent = now - state.lastUserUpwardIntentAt < UPWARD_INTENT_HOLD_MS;

  if (state.mode === "follow") {
    const pulledBackByBrowser =
      !atBottom &&
      now - state.lastProgrammaticBottomAt < STICK_GRACE_MS &&
      state.lastUserInputAt < state.lastProgrammaticBottomAt &&
      state.lastUserUpwardIntentAt < state.lastProgrammaticBottomAt;

    if (pulledBackByBrowser && state.restickCount < MAX_RESTICK) {
      return {
        state: {
          ...state,
          lastScrollTop: metrics.scrollTop,
          restickCount: state.restickCount + 1,
        },
        action: "restick",
        clearHasNew: false,
      };
    }

    if (movedUp && !atBottom) {
      return {
        state: {
          ...state,
          mode: "browse",
          lastScrollTop: metrics.scrollTop,
          restickCount: 0,
        },
        action: "none",
        clearHasNew: false,
      };
    }

    // 上方内容长高（接上更早记录、虚拟窗口换段）导致离底变远但 scrollTop 未往上走：照旧保持 follow
    return {
      state: {
        ...state,
        lastScrollTop: metrics.scrollTop,
      },
      action: "none",
      clearHasNew: atBottom,
    };
  }

  // browse 态：只有用户向下滚回底部（非刚发出向上意图、且本次没有继续往上走）才恢复 follow
  if (atBottom && !recentUpwardIntent && !movedUp) {
    return {
      state: {
        ...state,
        mode: "follow",
        lastScrollTop: metrics.scrollTop,
        restickCount: 0,
      },
      action: "none",
      clearHasNew: true,
    };
  }

  return {
    state: {
      ...state,
      lastScrollTop: metrics.scrollTop,
    },
    action: "none",
    clearHasNew: false,
  };
}

/**
 * 识别消息列表变化的语义：
 * - 数据层显式给了 kind（TerminalView）直接采用；
 * - 独立挂载 / 测试 / 量测页未传时，自动靠首尾消息键识别（不再依赖 loadingOlderRef，
 *   后台自动补齐更早记录也能准确认成 prepend，永不误报「有新消息」）。
 */
export function classifyConvTransition(input: {
  explicitKind?: ConvChangeKind | null;
  prevFirstKey: string | null;
  prevLastKey: string | null;
  nextKeys: readonly string[];
}): ConvChangeKind {
  if (input.explicitKind) return input.explicitKind;
  if (input.nextKeys.length === 0) return "replace";
  if (input.prevFirstKey === null) return "init";
  const nextFirst = input.nextKeys[0];
  const nextLast = input.nextKeys[input.nextKeys.length - 1];
  if (nextFirst !== input.prevFirstKey && wasPrepended(input.prevFirstKey, input.nextKeys)) {
    return "prepend";
  }
  if (nextLast !== input.prevLastKey) {
    return "append";
  }
  return "replace";
}

export interface ConvScrollDecision {
  nextMode: ChatScrollMode;
  scrollBottom: boolean;
  markHasNew: boolean;
  clearHasNew: boolean;
}

/** 按当前滚动模式与消息列表变动语义，决定是否贴底或亮起「有新消息」 */
export function decideScrollOnConvChange(
  mode: ChatScrollMode,
  kind: ConvChangeKind,
): ConvScrollDecision {
  if (kind === "init") {
    return { nextMode: "follow", scrollBottom: true, markHasNew: false, clearHasNew: true };
  }
  if (kind === "prepend") {
    return { nextMode: mode, scrollBottom: mode === "follow", markHasNew: false, clearHasNew: false };
  }
  if (kind === "append") {
    return {
      nextMode: mode,
      scrollBottom: mode === "follow",
      markHasNew: mode === "browse",
      clearHasNew: false,
    };
  }
  return { nextMode: mode, scrollBottom: mode === "follow", markHasNew: false, clearHasNew: false };
}

/** 键盘按键是否代表向上浏览聊天区 */
export function isUpwardScrollKey(key: string): boolean {
  return key === "ArrowUp" || key === "PageUp" || key === "Home";
}

/** 聊天滚动管家实例（在组件生命周期内引用稳定，不触发父组件重画） */
export interface ChatScrollController {
  /** 当前是否处于贴底跟随态（给 useReadingAnchor / useVirtualWindow / ChatLiveTail 读取） */
  isFollowing: () => boolean;
  /** 兼容需要只读 ref 的旧调用方（例如 useChatOutlineSync） */
  followRef: { readonly current: boolean };
  /** 主动滚到底并进入 follow 态（点击回到最新、发消息、首屏载入） */
  scrollToBottom: (opts?: { force?: boolean; scheduleFollowUp?: boolean }) => void;
  /** 仅在当前已经是 follow 态时贴底（流式吐字 / 确认卡 / 高度长高时使用，绝不抢回 browse 态用户） */
  followIfSticking: (opts?: { scheduleFollowUp?: boolean }) => void;
  /** 主动切入 browse 态（搜索、大纲跳转、引用定位、手动上翻加载） */
  enterBrowse: () => void;
  /** 响应消息列表变动 */
  handleConvChange: (kind: ConvChangeKind) => void;
  /** 人刚点开了某块内容导致高度变化，按现离底距离校准是否继续跟随 */
  syncModeFromPosition: () => void;
  /** 从隐藏切回或重挂恢复阅读位置后，同步最新 scrollTop 与浮层快照（不篡改当前 mode） */
  syncAfterRestore: () => void;
  /** 标记滚动区当前处于隐藏/待恢复期，屏蔽 WebKit display:none 归零触发的假 scroll */
  setHidden: (hidden: boolean) => void;
  /** 绑定在滚动容器上的事件处理器 */
  onWheel: (deltaY: number) => void;
  onTouchStart: (clientY: number) => void;
  onTouchMove: (clientY: number) => void;
  onKeyDown: (key: string) => void;
  onPointerDown: (target: EventTarget | null) => void;
  onScroll: () => void;
  /** 浮层子组件（回到最新按钮 / 底部渐隐）订阅轻量 UI 快照，滚动时不牵连 ChatSurface 重画 */
  subscribeChrome: (listener: () => void) => () => void;
  getChromeSnapshot: () => ChatScrollChromeSnapshot;
  /** 给大纲或外部注册的滚动通知回调（无 React state 负担） */
  setOnUserInterruptJump: (fn: (() => void) | null) => void;
  setOnScrollFrame: (fn: (() => void) | null) => void;
}

function readMetrics(el: HTMLElement): ScrollBoxMetrics {
  return {
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  };
}

export function useChatScrollController(
  scrollRef: RefObject<HTMLDivElement | null>,
  opts: { isMac?: boolean; initialMode?: ChatScrollMode } = {},
): ChatScrollController {
  const isMacRef = useRef(Boolean(opts.isMac));
  isMacRef.current = Boolean(opts.isMac);

  const stateRef = useRef<ChatScrollState>(createScrollState(opts.initialMode ?? "follow"));
  const hiddenRef = useRef(false);
  const chromeRef = useRef<ChatScrollChromeSnapshot>({
    awayFromBottom: false,
    atEnd: (opts.initialMode ?? "follow") === "follow",
    hasNew: false,
  });
  const listenersRef = useRef(new Set<() => void>());
  const fadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const followUpRafRef = useRef(0);
  const restickRafRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);
  const onUserInterruptJumpRef = useRef<(() => void) | null>(null);
  const onScrollFrameRef = useRef<(() => void) | null>(null);

  const emitChrome = useCallback((patch: Partial<ChatScrollChromeSnapshot>) => {
    const cur = chromeRef.current;
    const next: ChatScrollChromeSnapshot = {
      awayFromBottom: patch.awayFromBottom ?? cur.awayFromBottom,
      atEnd: patch.atEnd ?? cur.atEnd,
      hasNew: patch.hasNew ?? cur.hasNew,
    };
    if (
      next.awayFromBottom === cur.awayFromBottom &&
      next.atEnd === cur.atEnd &&
      next.hasNew === cur.hasNew
    ) {
      return;
    }
    chromeRef.current = next;
    for (const fn of listenersRef.current) fn();
  }, []);

  const writeBottomNow = useCallback((el: HTMLElement, now: number) => {
    el.scrollTop = el.scrollHeight;
    stateRef.current = markProgrammaticBottom(stateRef.current, now, el.scrollTop);
  }, []);

  const scheduleFollowUpBottom = useCallback(() => {
    if (followUpRafRef.current) cancelAnimationFrame(followUpRafRef.current);
    followUpRafRef.current = requestAnimationFrame(() => {
      followUpRafRef.current = 0;
      const el = scrollRef.current;
      // 关键守卫：如果用户在这一帧内已经往上划，绝不再抢回底部
      if (!el || el.clientHeight === 0 || stateRef.current.mode !== "follow") return;
      writeBottomNow(el, performance.now());
      emitChrome({ awayFromBottom: false, atEnd: true, hasNew: false });
    });
  }, [emitChrome, scrollRef, writeBottomNow]);

  const scrollToBottom = useCallback(
    (scrollOpts?: { force?: boolean; scheduleFollowUp?: boolean }) => {
      const el = scrollRef.current;
      if (!el) return;
      if (!scrollOpts?.force && stateRef.current.mode !== "follow") return;
      const now = performance.now();
      writeBottomNow(el, now);
      emitChrome({ awayFromBottom: false, atEnd: true, hasNew: false });
      if (scrollOpts?.scheduleFollowUp) scheduleFollowUpBottom();
    },
    [emitChrome, scheduleFollowUpBottom, scrollRef, writeBottomNow],
  );

  const followIfSticking = useCallback(
    (followOpts?: { scheduleFollowUp?: boolean }) => {
      if (stateRef.current.mode !== "follow") return;
      const el = scrollRef.current;
      if (!el || el.clientHeight === 0) return;
      el.scrollTop = el.scrollHeight;
      stateRef.current = {
        ...stateRef.current,
        lastScrollTop: el.scrollTop,
      };
      emitChrome({ awayFromBottom: false, atEnd: true, hasNew: false });
      if (followOpts?.scheduleFollowUp) scheduleFollowUpBottom();
    },
    [emitChrome, scheduleFollowUpBottom, scrollRef],
  );

  const enterBrowse = useCallback(() => {
    if (followUpRafRef.current) {
      cancelAnimationFrame(followUpRafRef.current);
      followUpRafRef.current = 0;
    }
    stateRef.current = enterBrowseMode(stateRef.current);
  }, []);

  const handleConvChange = useCallback(
    (kind: ConvChangeKind) => {
      const dec = decideScrollOnConvChange(stateRef.current.mode, kind);
      stateRef.current = { ...stateRef.current, mode: dec.nextMode };
      if (dec.clearHasNew) emitChrome({ hasNew: false });
      if (dec.markHasNew) emitChrome({ hasNew: true });
      if (dec.scrollBottom) {
        const el = scrollRef.current;
        if (el && el.clientHeight > 0) {
          writeBottomNow(el, performance.now());
          emitChrome({ awayFromBottom: false, atEnd: true, hasNew: false });
        }
        scheduleFollowUpBottom();
      }
    },
    [emitChrome, scheduleFollowUpBottom, scrollRef, writeBottomNow],
  );

  const syncModeFromPosition = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientHeight === 0) return;
    const m = readMetrics(el);
    const near = isNearBottom(m);
    stateRef.current = {
      ...stateRef.current,
      mode: near ? "follow" : "browse",
      lastScrollTop: m.scrollTop,
    };
    emitChrome({
      awayFromBottom: isFarFromBottom(m),
      atEnd: isAtEnd(m),
      ...(near ? { hasNew: false } : {}),
    });
  }, [emitChrome, scrollRef]);

  const syncAfterRestore = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientHeight === 0) return;
    const m = readMetrics(el);
    stateRef.current = {
      ...stateRef.current,
      lastScrollTop: m.scrollTop,
    };
    emitChrome({
      awayFromBottom: isFarFromBottom(m),
      atEnd: isAtEnd(m),
      ...(isNearBottom(m) ? { hasNew: false } : {}),
    });
    onScrollFrameRef.current?.();
  }, [emitChrome, scrollRef]);

  const setHidden = useCallback((hidden: boolean) => {
    hiddenRef.current = hidden;
    if (hidden && followUpRafRef.current) {
      cancelAnimationFrame(followUpRafRef.current);
      followUpRafRef.current = 0;
    }
  }, []);

  const onWheel = useCallback((deltaY: number) => {
    const now = performance.now();
    onUserInterruptJumpRef.current?.();
    if (deltaY < 0) {
      if (followUpRafRef.current) {
        cancelAnimationFrame(followUpRafRef.current);
        followUpRafRef.current = 0;
      }
      stateRef.current = applyUserUpwardIntent(stateRef.current, now);
    } else {
      stateRef.current = applyUserInput(stateRef.current, now);
    }
  }, []);

  const onTouchStart = useCallback((clientY: number) => {
    touchStartYRef.current = clientY;
    onUserInterruptJumpRef.current?.();
    stateRef.current = applyUserInput(stateRef.current, performance.now());
  }, []);

  const onTouchMove = useCallback((clientY: number) => {
    const prev = touchStartYRef.current;
    touchStartYRef.current = clientY;
    // 手指向下拖 = 内容向上翻看更早的消息
    if (prev !== null && clientY - prev > 2) {
      if (followUpRafRef.current) {
        cancelAnimationFrame(followUpRafRef.current);
        followUpRafRef.current = 0;
      }
      stateRef.current = applyUserUpwardIntent(stateRef.current, performance.now());
    }
  }, []);

  const onKeyDown = useCallback((key: string) => {
    const now = performance.now();
    onUserInterruptJumpRef.current?.();
    if (isUpwardScrollKey(key)) {
      if (followUpRafRef.current) {
        cancelAnimationFrame(followUpRafRef.current);
        followUpRafRef.current = 0;
      }
      stateRef.current = applyUserUpwardIntent(stateRef.current, now);
    } else {
      stateRef.current = applyUserInput(stateRef.current, now);
    }
  }, []);

  const onPointerDown = useCallback((target: EventTarget | null) => {
    const el = target as HTMLElement | null;
    if (el?.closest?.("[data-scroll-control]")) return;
    onUserInterruptJumpRef.current?.();
    stateRef.current = applyUserInput(stateRef.current, performance.now());
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientHeight === 0 || hiddenRef.current) return;
    // Mac 原生细滚动条自带淡出，无需在每次 scroll 上改 DOM 属性触发样式复查；非 Mac / 自绘条才按需打标
    if (!isMacRef.current) {
      if (!el.dataset.scrolling) el.dataset.scrolling = "1";
      if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
      fadeTimerRef.current = setTimeout(() => {
        delete el.dataset.scrolling;
      }, 900);
    }
    const metrics = readMetrics(el);
    const res = reconcileScroll(stateRef.current, metrics, performance.now());
    stateRef.current = res.state;
    if (res.action === "restick") {
      if (!restickRafRef.current) {
        restickRafRef.current = requestAnimationFrame(() => {
          restickRafRef.current = 0;
          const cur = scrollRef.current;
          if (cur && cur.clientHeight > 0 && stateRef.current.mode === "follow") {
            cur.scrollTop = cur.scrollHeight;
            stateRef.current = { ...stateRef.current, lastScrollTop: cur.scrollTop };
          }
        });
      }
    }
    emitChrome({
      awayFromBottom: isFarFromBottom(metrics),
      atEnd: isAtEnd(metrics),
      ...(res.clearHasNew ? { hasNew: false } : {}),
    });
    onScrollFrameRef.current?.();
  }, [emitChrome, scrollRef]);

  const subscribeChrome = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getChromeSnapshot = useCallback(() => chromeRef.current, []);

  useEffect(
    () => () => {
      if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
      if (followUpRafRef.current) cancelAnimationFrame(followUpRafRef.current);
      if (restickRafRef.current) cancelAnimationFrame(restickRafRef.current);
    },
    [],
  );

  const followRef = useRef<{ readonly current: boolean }>({
    get current() {
      return stateRef.current.mode === "follow";
    },
  }).current;

  const controllerRef = useRef<ChatScrollController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = {
      isFollowing: () => stateRef.current.mode === "follow",
      followRef,
      scrollToBottom,
      followIfSticking,
      enterBrowse,
      handleConvChange,
      syncModeFromPosition,
      syncAfterRestore,
      setHidden,
      onWheel,
      onTouchStart,
      onTouchMove,
      onKeyDown,
      onPointerDown,
      onScroll,
      subscribeChrome,
      getChromeSnapshot,
      setOnUserInterruptJump: (fn) => {
        onUserInterruptJumpRef.current = fn;
      },
      setOnScrollFrame: (fn) => {
        onScrollFrameRef.current = fn;
      },
    };
  }
  return controllerRef.current;
}

/** 仅由浮层小组件调用：滚动区状态变化时只重画该小组件，不牵连 ChatSurface */
export function useChatScrollChrome(controller: ChatScrollController): ChatScrollChromeSnapshot {
  return useSyncExternalStore(
    controller.subscribeChrome,
    controller.getChromeSnapshot,
    controller.getChromeSnapshot,
  );
}
