import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import {
  AURA_BLEED_X,
  AURA_HEADROOM,
  DEFAULT_DARK_CAUTION,
  DEFAULT_DARK_ERR,
  DEFAULT_DARK_INK,
  DEFAULT_DARK_MIST,
  DEFAULT_LIGHT_CAUTION,
  DEFAULT_LIGHT_ERR,
  DEFAULT_LIGHT_INK,
  DEFAULT_LIGHT_MIST,
  FULL_ACCESS_SURGE_MS,
  computeAuraMetrics,
  createInitialSnow,
  deriveSnowFrostPalette,
  parseCssColor,
  renderFrostCorners,
  renderSnowfallFrame,
  spawnFullAccessSnowGust,
  stepSnowfall,
  type AuraCanvasMetrics,
  type AuraThemeColors,
  type SnowFlake,
} from "../composer-aura";
import { useAppStore } from "../store";
import { toast } from "../toast";

/** 从根元素 CSS 令牌读取当前主题（14 套预设 + 自定义配色）的深浅与基色 */
function readAuraThemeColors(): AuraThemeColors {
  if (typeof document === "undefined") {
    return {
      isLight: false,
      ink: DEFAULT_DARK_INK,
      mist: DEFAULT_DARK_MIST,
      caution: DEFAULT_DARK_CAUTION,
      err: DEFAULT_DARK_ERR,
    };
  }
  const root = document.documentElement;
  const themeId = root.dataset.theme ?? "";
  const isLight = themeId.endsWith("-light");
  const styles = typeof getComputedStyle === "function" ? getComputedStyle(root) : null;
  const getVar = (name: string) => styles?.getPropertyValue(name).trim() ?? "";

  const ink = parseCssColor(
    getVar("--color-l1"),
    isLight ? DEFAULT_LIGHT_INK : DEFAULT_DARK_INK,
  );
  const mist = parseCssColor(
    getVar("--color-l3"),
    isLight ? DEFAULT_LIGHT_MIST : DEFAULT_DARK_MIST,
  );
  const caution = parseCssColor(
    getVar("--color-warn-text"),
    isLight ? DEFAULT_LIGHT_CAUTION : DEFAULT_DARK_CAUTION,
  );
  const err = parseCssColor(
    getVar("--color-err-text"),
    isLight ? DEFAULT_LIGHT_ERR : DEFAULT_DARK_ERR,
  );
  return { isLight, ink, mist, caution, err };
}

/** 快捷关闭输入框特效（持久化至设置，并提供一键撤销提示） */
export function disableComposerEffectWithToast(): void {
  void useAppStore
    .getState()
    .updateSettings({ composerEffect: false })
    .catch(() => {});
  toast("已关闭输入框特效，可在「设置 → 外观」重新开启", "info", {
    key: "composer-effect-toggle",
    actions: [
      {
        label: "撤销",
        onClick: () => {
          void useAppStore
            .getState()
            .updateSettings({ composerEffect: true })
            .catch(() => {});
        },
      },
    ],
  });
}

/**
 * 输入框内侧边角的真分形冰霜枝晶与微霜粒（pointer-events: none、位于 DOM 首项自然贴在正文下方）：
 * - 由递归 60° 冰晶算法绘制到高分屏 Canvas，仅在尺寸、主题或完全访问提醒变化时重绘，平时 0% CPU；
 * - 右上角与右缘为主视觉、左下角轻呼应，正中打字区完全素净。
 */
export function ComposerCornerFiligree({ flash = false }: { flash?: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    const paint = () => {
      const w = wrap.offsetWidth;
      const h = wrap.offsetHeight;
      if (w < 48 || h < 24) return;
      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = canvas.getContext("2d");
      } catch {
        ctx = null;
      }
      if (!ctx) return;
      const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
      const tw = Math.round(w * dpr);
      const th = Math.round(h * dpr);
      if (canvas.width !== tw || canvas.height !== th) {
        canvas.width = tw;
        canvas.height = th;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const theme = readAuraThemeColors();
      const palette = deriveSnowFrostPalette(theme, flash ? 260 : null);
      renderFrostCorners(ctx, w, h, palette, 1);
    };

    paint();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(paint) : null;
    ro?.observe(wrap);
    const mo =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(paint)
        : null;
    mo?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style"],
    });
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [flash]);

  return (
    <div
      ref={wrapRef}
      aria-hidden="true"
      data-aura-corners="1"
      data-tone-flash={flash || undefined}
      className="ccode-aura-corners pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      <canvas
        ref={canvasRef}
        className="pointer-events-none absolute inset-0 h-full w-full"
      />
    </div>
  );
}

/**
 * Mesa 输入框特效宿主容器——「景深细雪 + 真分形冰霜」（包裹「排队列表/引用区 + 输入框本体」）：
 * - 零厚重顶波，输入框保持利落的圆角与 1px 冰晶微光边；
 * - 近清远柔的斜向微雪飘过整个待发队列与上方空气，在输入区上缘柔和淡出；
 * - 鼠标移到特效上沿浮出简约关闭钮，一键关闭并同步到设置；
 * - 切到「完全访问」时同步泛起 2.4 秒警示微霞雪风与 1.5px 中心扩散光弧；
 * - 隐藏标签 / 后台窗口 / 系统减弱动态效果自动停帧省电。
 */
export default function ComposerAura({
  enabled,
  tone = null,
  toneFlash = false,
  hasQueue = false,
  onDisable,
  above,
  children,
}: {
  enabled: boolean;
  tone?: "full" | "discuss" | null;
  toneFlash?: boolean;
  hasQueue?: boolean;
  onDisable?: () => void;
  above?: ReactNode;
  children: ReactNode;
}) {
  const aboveRef = useRef<HTMLDivElement>(null);
  const boxWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [metrics, setMetrics] = useState<AuraCanvasMetrics>(() => computeAuraMetrics(0, 0, 48));
  const [hoverAura, setHoverAura] = useState(false);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const metricsRef = useRef(metrics);
  metricsRef.current = metrics;
  const themeRef = useRef<AuraThemeColors>(readAuraThemeColors());
  const flakesRef = useRef<SnowFlake[]>([]);
  const surgeStartRef = useRef<number | null>(null);
  const prevFlashRef = useRef(false);
  const toneRef = useRef(tone);
  toneRef.current = tone;
  const timeSecRef = useRef(0);

  const isFullFlash = tone === "full" && toneFlash;

  // 触发完全访问涌动（只认 false -> true 的上升沿）
  useEffect(() => {
    const active = tone === "full" && toneFlash;
    if (active && !prevFlashRef.current) {
      surgeStartRef.current = performance.now();
      if (enabled && metricsRef.current.boxWidth > 0) {
        flakesRef.current.push(...spawnFullAccessSnowGust());
      }
    } else if (!active) {
      surgeStartRef.current = null;
    }
    prevFlashRef.current = active;
  }, [tone, toneFlash, enabled]);

  // 监听输入框尺寸与上方待发队列高度，动态包住整个队列并精准控制淡出基线
  useEffect(() => {
    if (!enabled) return;
    const measure = () => {
      const boxEl = boxWrapRef.current;
      const boxW = boxEl?.offsetWidth ?? 0;
      const boxH = boxEl?.offsetHeight ?? 48;
      const aboveH = boxEl ? boxEl.offsetTop : (aboveRef.current?.offsetHeight ?? 0);
      setMetrics((prev) => {
        if (
          prev.boxWidth === Math.round(boxW) &&
          prev.aboveHeight === Math.round(aboveH) &&
          prev.boxHeight === Math.max(36, Math.round(boxH))
        ) {
          return prev;
        }
        return computeAuraMetrics(boxW, aboveH, boxH);
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    if (boxWrapRef.current) ro.observe(boxWrapRef.current);
    if (aboveRef.current) ro.observe(aboveRef.current);
    return () => ro.disconnect();
  }, [enabled, hasQueue, above]);

  // 主题或自定义配色切换时即时重读令牌色，零轮询
  useEffect(() => {
    if (!enabled) return;
    themeRef.current = readAuraThemeColors();
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const mo = new MutationObserver(() => {
      themeRef.current = readAuraThemeColors();
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style"],
    });
    return () => mo.disconnect();
  }, [enabled]);

  useEffect(
    () => () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    },
    [],
  );

  // Canvas 景深飘雪主循环（不可见标签、后台窗口、减弱动态效果自动静默省电）
  useEffect(() => {
    if (!enabled) {
      flakesRef.current = [];
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas || metrics.boxWidth < 32) return;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const targetW = Math.round(metrics.canvasWidth * dpr);
    const targetH = Math.round(metrics.canvasHeight * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (flakesRef.current.length === 0) {
      flakesRef.current = createInitialSnow(metrics);
    }

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (reducedMotion) {
      const elapsed =
        surgeStartRef.current !== null ? performance.now() - surgeStartRef.current : null;
      const palette = deriveSnowFrostPalette(themeRef.current, elapsed);
      const calm = toneRef.current === "discuss" ? 0.72 : 1;
      renderSnowfallFrame(ctx, metricsRef.current, flakesRef.current, palette, 1.2, calm);
      return;
    }

    let rafId = 0;
    let lastTs = performance.now();
    let paused = typeof document !== "undefined" && document.visibilityState === "hidden";

    const tick = (now: number) => {
      rafId = 0;
      if (paused) return;
      const dt = Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;
      timeSecRef.current += dt;

      const m = metricsRef.current;
      let elapsed: number | null = null;
      if (surgeStartRef.current !== null) {
        elapsed = now - surgeStartRef.current;
        if (elapsed >= FULL_ACCESS_SURGE_MS) {
          surgeStartRef.current = null;
          elapsed = null;
        }
      }
      const calm = toneRef.current === "discuss" ? 0.72 : 1;
      const palette = deriveSnowFrostPalette(themeRef.current, elapsed);
      stepSnowfall(flakesRef.current, m, dt, timeSecRef.current, calm);
      renderSnowfallFrame(ctx!, m, flakesRef.current, palette, timeSecRef.current, calm);
      rafId = requestAnimationFrame(tick);
    };

    const onVisChange = () => {
      paused = document.visibilityState === "hidden";
      if (paused) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!rafId) {
        lastTs = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    };

    if (!paused) {
      rafId = requestAnimationFrame(tick);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisChange);
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisChange);
      }
    };
  }, [enabled, metrics.canvasWidth, metrics.canvasHeight, metrics.boxWidth]);

  // 减弱动态效果模式下，状态（完全访问/只讨论）变更时补刷一帧静态雪景
  useEffect(() => {
    if (!enabled || metrics.boxWidth < 32) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reducedMotion) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const elapsed = isFullFlash ? 260 : null;
    const palette = deriveSnowFrostPalette(themeRef.current, elapsed);
    const calm = tone === "discuss" ? 0.72 : 1;
    renderSnowfallFrame(ctx, metricsRef.current, flakesRef.current, palette, 1.2, calm);
  }, [enabled, isFullFlash, tone, metrics.boxWidth]);

  function enterAura() {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setHoverAura(true);
  }

  function leaveAura() {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null;
      setHoverAura(false);
    }, 150);
  }

  return (
    <div
      data-composer-aura-dock="1"
      data-aura={enabled ? "on" : "off"}
      data-has-queue={hasQueue || undefined}
      data-tone={tone ?? undefined}
      data-tone-flash={isFullFlash || undefined}
      className="ccode-composer-dock relative"
    >
      {/* 停靠在输入框上方的排队列表 / 引用区：flow-root 收住外边距，保持 z-auto 让细雪从前方飘过且不困住内部弹层 */}
      <div ref={aboveRef} className="ccode-aura-above relative flow-root">
        {above}
      </div>

      {/* 输入框本体包装：保持 z-auto，斜杠面板 (z-40) 与 + 菜单 (z-50) 始终压过飘雪层 */}
      <div ref={boxWrapRef} className="relative">
        {children}
      </div>

      {/* 景深细雪画布层（覆盖待发队列与上方空气，pointer-events: none 不挡点击） */}
      {enabled && (
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          data-composer-aura-canvas="1"
          className="ccode-aura-canvas pointer-events-none absolute z-20"
          style={{
            top: -AURA_HEADROOM,
            left: -AURA_BLEED_X,
            width: metrics.canvasWidth || "100%",
            height: metrics.canvasHeight || AURA_HEADROOM,
          }}
        />
      )}

      {/* 鼠标放在特效上沿时浮出简约关闭钮（放在 children 后不打扰正文 Tab 顺序） */}
      {enabled && onDisable && (
        <>
          <div
            data-aura-hover-strip="1"
            onMouseEnter={enterAura}
            onMouseLeave={leaveAura}
            className="absolute inset-x-3 z-30 h-[18px]"
            style={{ top: -14 }}
          >
            <button
              type="button"
              data-aura-close="1"
              onClick={() => {
                setHoverAura(false);
                onDisable();
              }}
              onFocus={enterAura}
              onBlur={leaveAura}
              aria-label="关闭输入框特效"
              title="关闭输入框特效（可在「设置 → 外观」重新开启）"
              className={`ccode-aura-close absolute right-0 top-[-2px] inline-flex size-5 cursor-pointer items-center justify-center rounded-full transition-all duration-150 ${
                hoverAura
                  ? "pointer-events-auto scale-100 opacity-100"
                  : "pointer-events-none scale-95 opacity-0 focus-visible:pointer-events-auto focus-visible:scale-100 focus-visible:opacity-100"
              }`}
            >
              <X size={11} strokeWidth={2.1} aria-hidden="true" />
            </button>
          </div>
          {/* 有排队列表时，输入框与排队列表之间的接缝也响应悬停 */}
          {hasQueue && metrics.aboveHeight > 0 && (
            <div
              aria-hidden="true"
              onMouseEnter={enterAura}
              onMouseLeave={leaveAura}
              className="absolute inset-x-3 z-30 h-[10px]"
              style={{ top: Math.max(0, metrics.aboveHeight - 9) }}
            />
          )}
        </>
      )}
    </div>
  );
}
