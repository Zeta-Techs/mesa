import {
  useCallback,
  useMemo,
  useRef,
  type CSSProperties,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  computePaneFlexLayout,
  equalPaneWeights,
  normalizePaneWeights,
  resizeAdjacentPanes,
} from "../collab-desk-layout";

/**
 * 多栏协作桌列宽拖拽、专注放大与 Flex 布局子 Hook（自 `useCollabDesk.tsx` 拆出，严守单文件 1200 行红线）：
 * - 拖动列缝期间通过 `requestAnimationFrame` 直接改相邻两栏 DOM 宽度（零 React 重绘、零 localStorage 写入），松手一次提交；
 * - 管理 `zoomedTabId` 专注放大（其余栏折为 44px 状态竖条）与 `layoutKeyToken`。
 */
export function useCollabDeskGrid({
  deskActive,
  visiblePaneIds,
  paneWeights,
  setPaneWeights,
  zoomedTabId,
  setZoomedTabId,
  setFocusedPaneId,
  onRevealHidden,
}: {
  deskActive: boolean;
  visiblePaneIds: readonly string[];
  paneWeights: readonly number[];
  setPaneWeights: Dispatch<SetStateAction<number[]>>;
  zoomedTabId: string | null;
  setZoomedTabId: Dispatch<SetStateAction<string | null>>;
  setFocusedPaneId: (id: string) => void;
  onRevealHidden?: (tabId: string) => void;
}) {
  const gridActive = visiblePaneIds.length >= 2;

  const focusPane = useCallback(
    (tabId: string) => {
      if (!visiblePaneIds.includes(tabId) && onRevealHidden) {
        onRevealHidden(tabId);
        return;
      }
      setFocusedPaneId(tabId);
      setZoomedTabId((cur) => (cur ? tabId : cur));
    },
    [onRevealHidden, setFocusedPaneId, setZoomedTabId, visiblePaneIds],
  );

  const toggleZoomPane = useCallback(
    (tabId: string) => {
      setFocusedPaneId(tabId);
      setZoomedTabId((cur) => (cur === tabId ? null : tabId));
    },
    [setFocusedPaneId, setZoomedTabId],
  );

  const zoomedIdx = useMemo(() => {
    if (!gridActive || !zoomedTabId) return null;
    const idx = visiblePaneIds.indexOf(zoomedTabId);
    return idx >= 0 ? idx : null;
  }, [gridActive, visiblePaneIds, zoomedTabId]);

  const normWeights = useMemo(
    () => normalizePaneWeights(paneWeights, Math.max(1, visiblePaneIds.length)),
    [paneWeights, visiblePaneIds.length],
  );
  const normWeightsRef = useRef(normWeights);
  normWeightsRef.current = normWeights;

  const startPaneDividerDrag = useCallback(
    (leftIdx: number, areaRef: RefObject<HTMLDivElement | null>, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const area = areaRef.current;
      const rect = area?.getBoundingClientRect();
      if (!area || !rect || rect.width <= 0) return;
      const startX = event.clientX;
      const baseWeights = [...normWeightsRef.current];
      const leftEl = area.querySelector<HTMLElement>(`[data-desk-pane-idx="${leftIdx}"]`);
      const rightEl = area.querySelector<HTMLElement>(`[data-desk-pane-idx="${leftIdx + 1}"]`);
      let latestWeights = baseWeights;
      let rafId: number | null = null;
      const prevUserSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const applyDomWeights = (weights: readonly number[]) => {
        if (leftEl && typeof weights[leftIdx] === "number") {
          leftEl.style.flex = `${weights[leftIdx]} 1 0%`;
        }
        if (rightEl && typeof weights[leftIdx + 1] === "number") {
          rightEl.style.flex = `${weights[leftIdx + 1]} 1 0%`;
        }
      };

      const onMove = (me: PointerEvent) => {
        const deltaPct = ((me.clientX - startX) / rect.width) * 100;
        latestWeights = resizeAdjacentPanes(baseWeights, leftIdx, deltaPct);
        if (!leftEl || !rightEl) {
          setPaneWeights(latestWeights);
          return;
        }
        if (rafId === null) {
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            applyDomWeights(latestWeights);
          });
        }
      };
      const onUp = (ue: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
        const deltaPct = ((ue.clientX - startX) / rect.width) * 100;
        latestWeights = resizeAdjacentPanes(baseWeights, leftIdx, deltaPct);
        applyDomWeights(latestWeights);
        setPaneWeights(latestWeights);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [setPaneWeights],
  );

  const getPaneBox = useCallback(
    (
      paneIdx: number,
      tabVisible: boolean,
    ): { paneClass: string; paneStyle?: CSSProperties; collapsed: boolean } => {
      if (!tabVisible) return { paneClass: "hidden", collapsed: false };
      if (!gridActive || paneIdx < 0) return { paneClass: "flex h-full flex-col", collapsed: false };
      const box = computePaneFlexLayout({
        paneIdx,
        paneCount: visiblePaneIds.length,
        weights: normWeights,
        zoomedIdx,
      });
      return {
        paneClass: box.collapsed
          ? "flex h-full shrink-0 flex-col overflow-hidden"
          : "flex h-full min-w-0 flex-col",
        paneStyle: {
          order: box.order,
          ...(box.width ? { width: box.width } : {}),
          ...(box.flex ? { flex: box.flex } : {}),
        },
        collapsed: box.collapsed,
      };
    },
    [gridActive, visiblePaneIds.length, normWeights, zoomedIdx],
  );

  const renderDividers = useCallback(
    (areaRef: RefObject<HTMLDivElement | null>) => {
      if (!gridActive || zoomedIdx !== null || visiblePaneIds.length < 2) return null;
      return Array.from({ length: visiblePaneIds.length - 1 }, (_, idx) => (
        <div
          key={`desk-divider-${idx}`}
          role="separator"
          data-desk-divider={idx}
          aria-orientation="vertical"
          aria-label={`调整第 ${idx + 1} 与第 ${idx + 2} 栏宽度`}
          title="左右拖动调整相邻两栏宽度；双击恢复全部等宽"
          style={{ order: idx * 2 + 1 }}
          onPointerDown={(e) => startPaneDividerDrag(idx, areaRef, e)}
          onDoubleClick={() => setPaneWeights(equalPaneWeights(visiblePaneIds.length))}
          className="group relative w-1.5 shrink-0 cursor-col-resize bg-hairline/30"
        >
          <span className="absolute inset-y-0 left-0.5 w-0.5 bg-hairline/80 transition-colors group-hover:bg-cta/70" />
        </div>
      ));
    },
    [gridActive, zoomedIdx, visiblePaneIds.length, startPaneDividerDrag, setPaneWeights],
  );

  const layoutKeyToken = deskActive || gridActive
    ? zoomedIdx !== null
      ? `zoom${zoomedIdx}`
      : `desk${normWeights.map((w) => Math.round(w)).join("-")}`
    : "single";

  return {
    focusPane,
    toggleZoomPane,
    getPaneBox,
    renderDividers,
    layoutKeyToken,
  };
}
