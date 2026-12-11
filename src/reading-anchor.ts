import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * 阅读位置自己锚住（2026-10-24 用户：「往上滑无缝展示，看这一块是否完善」；tests/reading-anchor.test.ts）。
 * 上面的内容变了——前插更早一页、图片晚到撑高、窗口变宽重排——眼睛正看着的那一行留在原处。
 *
 * 为什么不交给浏览器：WKWebView 与 WebView2 现在都自带滚动锚定，但它在滚到最顶时不管，
 * 跟原先「按 scrollHeight 差值补偿」叠在一起又会补两遍（同日两边实测：前插 20 屏高，阅读位置多跳一整页）。
 * 老一些的 macOS 上的 WebKit 有没有自带锚定也说不准。所以滚动容器一律关掉自带的（overflow-anchor:none），自己做，
 * 各平台、各系统版本一个口径。
 *
 * 选锚同浏览器的做法：从内容根往下，每层取第一个底边越过视口顶线的子元素；它整块在顶线以下就用它，
 * 跨着顶线就再往里找一层（跨线那块里面上半截变高时，锚住里面那块才跟得住）。
 */

type Box = { top: number; bottom: number; height: number };
export type AnchorEl = {
  readonly children: ArrayLike<AnchorEl>;
  getBoundingClientRect(): Box;
  dataset?: DOMStringMap;
  closest?: (selector: string) => Element | null;
};

/** 往里找最多几层 */
const MAX_DEPTH = 8;
/** 人刚在聊天区里点过 / 按过键：这时内容变高多半是人展开了什么，跟随底部的也先锚住，不贴底 */
export const USER_SHIFT_MS = 800;

/**
 * 跨会话切换 / 标签重建保留的阅读位置（2026-12-11）：
 * 即使历史对话标签因超出温热缓存上限被回收重挂，切回来仍能按逻辑消息键与相对顶距直接落回刚才在读的那一段。
 */
export interface SavedReadingPosition {
  mode: "follow" | "browse";
  logicalKey: string | null;
  logicalTop: number;
  scrollTop: number;
}

const SESSION_READING_POS_CAP = 64;
const sessionReadingPositions = new Map<string, SavedReadingPosition>();

export function readSavedReadingPosition(sessionKey: string | null | undefined): SavedReadingPosition | null {
  if (!sessionKey) return null;
  const hit = sessionReadingPositions.get(sessionKey);
  if (!hit) return null;
  // 命中挪到尾端维持 LRU
  sessionReadingPositions.delete(sessionKey);
  sessionReadingPositions.set(sessionKey, hit);
  return hit;
}

export function writeSavedReadingPosition(
  sessionKey: string | null | undefined,
  pos: SavedReadingPosition,
): void {
  if (!sessionKey) return;
  sessionReadingPositions.delete(sessionKey);
  sessionReadingPositions.set(sessionKey, pos);
  while (sessionReadingPositions.size > SESSION_READING_POS_CAP) {
    const oldest = sessionReadingPositions.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    sessionReadingPositions.delete(oldest);
  }
}

/**
 * 尝试把滚动容器落位到之前保存的阅读位置（2026-12-11）：
 * - 若有逻辑消息键且已在 DOM 中找到对应节点，按精确偏移落位并返回 true；
 * - 若逻辑消息键尚未加载进来且仍有更早消息在途中（waitForMore = true），返回 false 等前插补齐后再落位；
 * - 否则回退到像素位置 scrollTop（并封顶于最大可滚动距离）并返回 true。
 */
export function applySavedReadingPosition(
  scroller: HTMLElement,
  saved: SavedReadingPosition,
  waitForMore: boolean,
): boolean {
  const content = scroller.firstElementChild;
  if (!content || scroller.clientHeight === 0) return false;
  if (saved.logicalKey) {
    const target = findLogicalAnchor(content, saved.logicalKey);
    if (target) {
      const viewTop = scroller.getBoundingClientRect().top + scroller.clientTop;
      const r = target.getBoundingClientRect();
      const delta = r.top - viewTop - saved.logicalTop;
      if (r.height > 0 && Math.abs(delta) >= 0.5) scroller.scrollTop += delta;
      return true;
    }
    if (waitForMore) return false;
  }
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = Math.min(Math.max(0, saved.scrollTop), maxTop);
  return true;
}

/** 封装会话首挂恢复阅读位置状态，避免把记忆读写细节塞进大组件 */
export function useSessionReadingRestore(sessionKey: string | null) {
  const initialRef = useRef<SavedReadingPosition | null | undefined>(undefined);
  if (initialRef.current === undefined) {
    const hit = readSavedReadingPosition(sessionKey);
    initialRef.current = hit?.mode === "browse" ? hit : null;
  }
  const pendingRef = useRef<SavedReadingPosition | null>(initialRef.current);
  const [anchorKey, setAnchorKey] = useState<string | null>(() => initialRef.current?.logicalKey ?? null);
  const tryRestore = useCallback((scroller: HTMLElement, waitForMore: boolean): boolean => {
    const target = pendingRef.current;
    if (!target) return false;
    if (applySavedReadingPosition(scroller, target, waitForMore)) {
      pendingRef.current = null;
      setAnchorKey(null);
      return true;
    }
    return false;
  }, []);
  const clearToBottom = useCallback(() => {
    pendingRef.current = null;
    setAnchorKey(null);
    writeSavedReadingPosition(sessionKey, { mode: "follow", logicalKey: null, logicalTop: 0, scrollTop: 0 });
  }, [sessionKey]);
  return {
    initialMode: (initialRef.current ? "browse" : "follow") as "follow" | "browse",
    hasPending: () => Boolean(pendingRef.current),
    anchorKey,
    tryRestore,
    clearToBottom,
  };
}

/** 从选中的锚点元素提取稳定逻辑消息键（节点因隐藏重挂或虚拟窗口回收后仍能找回同一条消息） */
export function readLogicalAnchorKey(el: Element | null | undefined): string | null {
  if (!el || typeof el.closest !== "function") return null;
  const host = el.closest<HTMLElement>("[data-chat-key],[data-outline-msg]");
  if (!host) return null;
  if (host.dataset.chatKey) return `chat:${host.dataset.chatKey}`;
  if (host.dataset.outlineMsg) return `msg:${host.dataset.outlineMsg}`;
  return null;
}

/** 根据逻辑消息键在内容根下重新定位消息容器 */
export function findLogicalAnchor(root: Element, logicalKey: string): Element | null {
  if (logicalKey.startsWith("chat:")) {
    const val = logicalKey.slice(5);
    for (const node of root.querySelectorAll<HTMLElement>("[data-chat-key]")) {
      if (node.dataset.chatKey === val) return node;
    }
    return null;
  }
  if (logicalKey.startsWith("msg:")) {
    const val = logicalKey.slice(4);
    for (const node of root.querySelectorAll<HTMLElement>("[data-outline-msg]")) {
      if (node.dataset.outlineMsg === val) return node;
    }
  }
  return null;
}

/**
 * 第一个底边越过顶线的子元素下标（没有高度的跳过：display:none、空占位）。
 * 从 `hint`（上次选中的位置）往两边走，滚动时每次只挪几格，长对话也不用从头扫。
 */
export function firstCrossing(kids: ArrayLike<AnchorEl>, viewTop: number, hint = 0): number {
  const n = kids.length;
  if (n === 0) return -1;
  const crosses = (i: number) => {
    const r = kids[i].getBoundingClientRect();
    return r.height > 0 && r.bottom > viewTop;
  };
  let i = Math.min(n - 1, Math.max(0, hint));
  while (i > 0) {
    const r = kids[i - 1].getBoundingClientRect();
    if (r.height > 0 && r.bottom <= viewTop) break;
    i--;
  }
  while (i < n && !crosses(i)) i++;
  return i < n ? i : -1;
}

/** 眼睛正看着的那一块；`rootIndex` 是它在内容根下那一层的位置，下次当 hint */
export function pickAnchor<T extends AnchorEl>(
  root: T,
  viewTop: number,
  hint = 0,
): { el: T; rootIndex: number } | null {
  let parent: AnchorEl = root;
  let picked: T | null = null;
  let rootIndex = 0;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const kids = parent.children;
    const i = firstCrossing(kids, viewTop, depth === 0 ? hint : 0);
    if (i < 0) break;
    const el = kids[i] as T;
    picked = el;
    if (depth === 0) rootIndex = i;
    // 整块在顶线以下就锚它——除非它是这一层唯一的子元素（纯包装层，如聊天的栏宽容器）：往它里面开头插内容
    //（加载更早一页）时它自己不挪，锚它等于没锚，停在最顶上时一接上更早的就整屏换成更早的内容（2026-10-26 实测）
    if (el.getBoundingClientRect().top >= viewTop && kids.length > 1) break;
    parent = el;
  }
  return picked ? { el: picked, rootIndex } : null;
}

/**
 * 挂在滚动容器上：滚动时记下锚点，内容尺寸一变（ResizeObserver，在绘制前）就把锚点挪回原处。
 * 内容根取滚动容器的第一个子元素。滚动容器要带 `[overflow-anchor:none]`。
 * `stickToBottom`：正贴着底部跟新消息时返回 true，内容变高就贴底（人刚点过除外，见 USER_SHIFT_MS）；
 * 那种情况锚住后调 `onUserShift`，调用方据此重算「还在不在底部」。
 */
export function useReadingAnchor(
  scrollRef: RefObject<HTMLElement | null>,
  opts: {
    stickToBottom?: () => boolean;
    onUserShift?: () => void;
    /** 当前对话的持久化会话键（如 `${agentId}\n${sessionId}`），用于在标签卸载重挂后还原阅读位置 */
    sessionKey?: string | null;
    /** 是否正在等待把跨重挂保存的阅读位置首次落位：期间不让 capture 把初始 scrollTop=0 写坏记忆 */
    suspendSave?: () => boolean;
    /** 隐藏状态变化（display:none 隐藏/恢复），供滚动管家屏蔽 WebKit 归零的假 scroll 事件 */
    onHiddenChange?: (hidden: boolean) => void;
    /** 从隐藏恢复滚动位置后回调，供滚动管家同步最新 scrollTop 与浮层状态 */
    onRestoredScroll?: () => void;
  } = {},
) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const attachedRef = useRef<{
    scroller: HTMLElement;
    content: Element;
    off: () => void;
    restoreIfHidden: () => void;
    flushSave: () => void;
  } | null>(null);

  // 滚动容器 / 内容根可能随状态换（空态与有对话是两种外形）：每次渲染核对一次，换了才重挂
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = scroller?.firstElementChild ?? null;
    const cur = attachedRef.current;
    if (cur && cur.scroller === scroller && cur.content === content) return;
    cur?.flushSave();
    cur?.off();
    attachedRef.current = null;
    if (!scroller || !content) return;

    let anchor: {
      el: Element;
      top: number;
      logicalKey: string | null;
      logicalTop: number;
    } | null = null;
    // 藏起来之前最后一次看得见时的位置：切到终端层 / 别的标签时整层 display:none，WebKit 把 scrollTop 清成 0，
    // 切回来先按逻辑消息键与原锚点还原，找不着才回退像素位置（2026-12-11 升级逻辑位置锚定）
    let lastTop = 0;
    let hasCaptured = false;
    let hidden = false;
    let hint = 0;
    let lastInputAt = Number.NEGATIVE_INFINITY;
    const viewTop = () => scroller.getBoundingClientRect().top + scroller.clientTop;
    const setHidden = (next: boolean) => {
      if (hidden === next) return;
      hidden = next;
      optsRef.current.onHiddenChange?.(next);
    };
    const saveSnapshot = () => {
      if (!hasCaptured) return;
      if (optsRef.current.suspendSave?.()) return;
      const key = optsRef.current.sessionKey;
      if (!key) return;
      const mode = optsRef.current.stickToBottom?.() ? "follow" : "browse";
      writeSavedReadingPosition(key, {
        mode,
        logicalKey: anchor?.logicalKey ?? null,
        logicalTop: anchor?.logicalTop ?? 0,
        scrollTop: lastTop,
      });
    };
    const recordAnchor = (el: Element, top: number) => {
      const logicalKey = readLogicalAnchorKey(el);
      const logicalHost = logicalKey ? el.closest<HTMLElement>("[data-chat-key],[data-outline-msg]") : null;
      anchor = {
        el,
        top: el.getBoundingClientRect().top - top,
        logicalKey,
        logicalTop: logicalHost ? logicalHost.getBoundingClientRect().top - top : el.getBoundingClientRect().top - top,
      };
    };
    const capture = () => {
      // 藏起来或刚露出来尚未完成恢复时绝不采样：防止 WebKit 把 scrollTop 归零后的假 scroll 覆盖原阅读锚点
      if (hidden || scroller.clientHeight === 0) return;
      lastTop = scroller.scrollTop;
      hasCaptured = true;
      const top = viewTop();
      // 热路径 O(1)：上一次选中的锚点若仍在视口顶线处，直接更新偏移量，省去高刷滚动期间 8 层 DOM 扫描
      const curAnchor = anchor;
      if (curAnchor && curAnchor.el.isConnected && content.contains(curAnchor.el)) {
        const rect = curAnchor.el.getBoundingClientRect();
        if (rect.height > 0 && rect.top <= top + 2 && rect.bottom > top + 2) {
          const logicalHost = curAnchor.logicalKey
            ? curAnchor.el.closest<HTMLElement>("[data-chat-key],[data-outline-msg]")
            : null;
          anchor = {
            ...curAnchor,
            top: rect.top - top,
            logicalTop: logicalHost ? logicalHost.getBoundingClientRect().top - top : rect.top - top,
          };
          saveSnapshot();
          return;
        }
      }
      const picked = pickAnchor(content, top, hint);
      if (!picked) {
        anchor = null;
        saveSnapshot();
        return;
      }
      hint = picked.rootIndex;
      recordAnchor(picked.el, top);
      saveSnapshot();
    };
    const restore = () => {
      if (scroller.clientHeight === 0) {
        saveSnapshot();
        setHidden(true);
        return;
      }
      const { stickToBottom, onUserShift, onRestoredScroll } = optsRef.current;
      const wasHidden = hidden;
      if (wasHidden) {
        if (stickToBottom?.()) {
          scroller.scrollTop = scroller.scrollHeight;
          setHidden(false);
          capture();
          onRestoredScroll?.();
          return;
        }
        scroller.scrollTop = lastTop;
      }
      const userShift = performance.now() - lastInputAt < USER_SHIFT_MS;
      if (stickToBottom?.() && !userShift) {
        scroller.scrollTop = scroller.scrollHeight;
        if (wasHidden) setHidden(false);
        capture();
        if (wasHidden) onRestoredScroll?.();
        return;
      }
      const a = anchor;
      if (a && a.el.isConnected && content.contains(a.el)) {
        const r = a.el.getBoundingClientRect();
        const delta = r.top - viewTop() - a.top;
        if (r.height > 0 && Math.abs(delta) >= 0.5) scroller.scrollTop += delta;
      } else if (a?.logicalKey) {
        // 原节点因虚拟窗口回收或切回重挂脱树：按逻辑消息键重新找回，窗口变宽/后台来新消息也不偏移
        const fallback = findLogicalAnchor(content, a.logicalKey);
        if (fallback) {
          const r = fallback.getBoundingClientRect();
          const delta = r.top - viewTop() - a.logicalTop;
          if (r.height > 0 && Math.abs(delta) >= 0.5) scroller.scrollTop += delta;
        }
      }
      if (wasHidden) setHidden(false);
      capture();
      if (wasHidden) onRestoredScroll?.();
      if (userShift) onUserShift?.();
    };
    const onInput = (e: Event) => {
      // 滚动区里的「回到最新」这类控件（data-scroll-control）不算人在看内容：点它是要贴底
      if ((e.target as Element | null)?.closest?.("[data-scroll-control]")) return;
      lastInputAt = performance.now();
    };
    const ro = new ResizeObserver(restore);
    ro.observe(content);
    // 视口自己变高变矮（输入框长高、状态栏出现、窗口拉伸）内容不变，只看内容根时不会触发：跟底时也要贴回底部
    ro.observe(scroller);
    scroller.addEventListener("scroll", capture, { passive: true });
    scroller.addEventListener("pointerdown", onInput, { passive: true });
    scroller.addEventListener("keydown", onInput);
    capture();
    attachedRef.current = {
      scroller,
      content,
      restoreIfHidden: () => {
        if (hidden && scroller.clientHeight > 0) restore();
      },
      flushSave: saveSnapshot,
      off: () => {
        ro.disconnect();
        scroller.removeEventListener("scroll", capture);
        scroller.removeEventListener("pointerdown", onInput);
        scroller.removeEventListener("keydown", onInput);
      },
    };
  });
  // 从隐藏切回可见且发生渲染时，在绘制前同步恢复滚动位置，避免先闪一帧顶部再等 ResizeObserver 回调
  useLayoutEffect(() => {
    attachedRef.current?.restoreIfHidden();
  });
  useEffect(
    () => () => {
      attachedRef.current?.flushSave();
      attachedRef.current?.off();
      attachedRef.current = null;
    },
    [],
  );
}
