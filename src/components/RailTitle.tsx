import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../motion-pref";

type MarqueePhase = "idle" | "moving" | "end" | "returning";

interface MarqueeState {
  phase: MarqueePhase;
  shift: number;
  durationMs: number;
}

const IDLE_STATE: MarqueeState = { phase: "idle", shift: 0, durationMs: 0 };
/** 悬停防抖延迟：快速扫过列表不触发滚动，停留 260ms 后自然起步 */
const HOVER_DELAY_MS = 260;
/** 匀速扫读速度（px/s）与起止时长钳位 */
const SCROLL_PX_PER_SEC = 38;
const MIN_OUT_MS = 850;
const MAX_OUT_MS = 5500;
/** 滚到末尾后短暂停留方便读完最后几个字 */
const END_HOLD_MS = 1300;
const LEAVE_RETURN_MS = 260;

/**
 * 侧栏对话标题（无省略号 + 悬停自然滚动）：
 * - 短标题不加任何遮罩，全文锐利显示；
 * - 溢出长标题常态在右缘轻柔淡出；
 * - 鼠标停留在所在行时自然向左匀速滚动一次，滚到末尾解除右缘淡出并短暂驻留，随后柔和滑回起点；
 * - 移开鼠标随时从当前位置丝滑回位；尊重 prefers-reduced-motion。
 */
export default function RailTitle({
  text,
  className = "",
}: {
  text: string;
  className?: string;
}) {
  const outerRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [track, setTrack] = useState<MarqueeState>(IDLE_STATE);
  const phaseRef = useRef<MarqueePhase>("idle");
  phaseRef.current = track.phase;

  const measureOverflow = () => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return 0;
    const ov = Math.ceil(inner.scrollWidth - outer.clientWidth);
    const next = ov > 1;
    setOverflowing((cur) => (cur === next ? cur : next));
    return ov;
  };

  useLayoutEffect(() => {
    measureOverflow();
    setTrack(IDLE_STATE);
    const outer = outerRef.current;
    if (!outer || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (phaseRef.current === "idle") measureOverflow();
    });
    ro.observe(outer);
    return () => ro.disconnect();
  }, [text]);

  useEffect(() => {
    const outer = outerRef.current;
    if (!outer) return;
    const host = outer.closest<HTMLElement>("[data-rail-marquee-row]") ?? outer;

    let rafId = 0;
    const timers: number[] = [];
    const clearPending = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      while (timers.length > 0) {
        const id = timers.pop();
        if (id !== undefined) window.clearTimeout(id);
      }
    };

    const onEnter = () => {
      clearPending();
      // 等一帧让行尾「相对时间 → ⋯」切完再量精确可用宽度
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const ov = measureOverflow();
        if (ov <= 1) return;
        if (prefersReducedMotion()) return;

        timers.push(
          window.setTimeout(() => {
            const freshOv = measureOverflow();
            if (freshOv <= 1) return;
            const shift = freshOv + 8;
            const outMs = Math.min(
              MAX_OUT_MS,
              Math.max(MIN_OUT_MS, Math.round((shift / SCROLL_PX_PER_SEC) * 1000)),
            );
            const backMs = Math.min(680, Math.max(320, Math.round(outMs * 0.35)));

            setTrack({ phase: "moving", shift, durationMs: outMs });

            timers.push(
              window.setTimeout(() => {
                setTrack((cur) => (cur.phase === "moving" ? { ...cur, phase: "end" } : cur));
              }, outMs),
            );

            timers.push(
              window.setTimeout(() => {
                setTrack({ phase: "returning", shift: 0, durationMs: backMs });
              }, outMs + END_HOLD_MS),
            );

            timers.push(
              window.setTimeout(() => {
                setTrack(IDLE_STATE);
              }, outMs + END_HOLD_MS + backMs),
            );
          }, HOVER_DELAY_MS),
        );
      });
    };

    const onLeave = () => {
      clearPending();
      if (phaseRef.current !== "idle") {
        setTrack({ phase: "returning", shift: 0, durationMs: LEAVE_RETURN_MS });
        timers.push(
          window.setTimeout(() => {
            setTrack(IDLE_STATE);
            measureOverflow();
          }, LEAVE_RETURN_MS),
        );
      } else {
        setTrack(IDLE_STATE);
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          measureOverflow();
        });
      }
    };

    host.addEventListener("mouseenter", onEnter);
    host.addEventListener("mouseleave", onLeave);
    return () => {
      clearPending();
      host.removeEventListener("mouseenter", onEnter);
      host.removeEventListener("mouseleave", onLeave);
    };
  }, [text]);

  const innerStyle: React.CSSProperties = {
    transform: track.shift > 0 ? `translateX(-${track.shift}px)` : "translateX(0)",
    transition:
      track.phase === "moving"
        ? `transform ${track.durationMs}ms cubic-bezier(0.25, 0.1, 0.25, 1)`
        : track.phase === "returning"
          ? `transform ${track.durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`
          : "none",
  };

  return (
    <span
      ref={outerRef}
      data-rail-marquee={track.phase}
      data-rail-overflow={overflowing ? "1" : undefined}
      className={`ccode-rail-text ccode-rail-marquee min-w-0 flex-1 text-left ${className}`}
    >
      <span ref={innerRef} className="ccode-rail-marquee-inner" style={innerStyle}>
        {text}
      </span>
    </span>
  );
}
