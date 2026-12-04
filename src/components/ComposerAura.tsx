import { useEffect, useId, useRef, useState } from "react";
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
  createInitialParticles,
  deriveMesaAuraPalette,
  parseCssColor,
  renderMesaAuraFrame,
  spawnFullAccessBurst,
  stepParticles,
  type AuraCanvasMetrics,
  type AuraParticle,
  type AuraThemeColors,
} from "../composer-aura";
import { useAppStore } from "../store";
import { toast } from "../toast";

/** 从根元素 CSS 令牌读取当前主题（14 套预设 + 自定义配色）的深浅与中性雾光基色 */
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

/** 右上角与左下角散落的极细星尘微点（高分屏矢量清晰、零模糊滤镜开销） */
const RIGHT_STARDUST: ReadonlyArray<readonly [number, number, number, number]> = [
  [248, 9, 0.95, 0.78], [238, 15, 0.72, 0.65], [251, 22, 0.85, 0.7], [229, 11, 0.65, 0.56],
  [244, 30, 0.78, 0.6], [222, 20, 0.8, 0.52], [213, 12, 0.6, 0.45], [252, 40, 0.7, 0.56],
  [235, 39, 0.85, 0.48], [218, 34, 0.6, 0.38], [247, 52, 0.78, 0.5], [204, 19, 0.62, 0.36],
  [230, 51, 0.65, 0.38], [251, 66, 0.8, 0.46], [239, 64, 0.65, 0.38], [192, 15, 0.55, 0.26],
  [224, 70, 0.68, 0.32], [247, 79, 0.75, 0.4], [235, 84, 0.62, 0.34], [252, 92, 0.7, 0.36],
  [210, 58, 0.55, 0.24], [184, 27, 0.55, 0.2], [242, 99, 0.65, 0.3], [220, 92, 0.55, 0.22],
];

const LEFT_STARDUST: ReadonlyArray<readonly [number, number, number, number]> = [
  [10, 80, 0.85, 0.64], [19, 73, 0.68, 0.52], [9, 65, 0.72, 0.54], [28, 82, 0.72, 0.45],
  [15, 56, 0.6, 0.4], [36, 75, 0.62, 0.36], [24, 64, 0.55, 0.32], [46, 83, 0.58, 0.28],
  [13, 46, 0.55, 0.26], [34, 62, 0.52, 0.22],
];

/**
 * 输入框内侧边角的极轻玻璃折射雾纹与细碎星尘（pointer-events: none、置于 DOM 首项自然位于正文下方）：
 * - 右上角与右缘为主视觉（轻纱雾弧 + 几道极细玻璃折光线 + 微星点），正中打字区完全素净；
 * - 左下角轻描淡写对角呼应；
 * - 全程走当前主题的中性银白/雾灰 CSS 变量，切「完全访问」时同步短暂染上一缕克制的警示微霞。
 */
export function ComposerCornerFiligree({ flash = false }: { flash?: boolean }) {
  const uid = useId().replace(/:/g, "");
  const rightMaskId = `mesa-mist-r-${uid}`;
  const leftMaskId = `mesa-mist-l-${uid}`;

  return (
    <div
      aria-hidden="true"
      data-aura-corners="1"
      data-tone-flash={flash || undefined}
      className="ccode-aura-corners pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      {/* 右上与右缘：轻纱雾弧 + 玻璃微折光 + 星尘 */}
      <svg
        viewBox="0 0 260 110"
        preserveAspectRatio="xMaxYMid slice"
        className="ccode-aura-filigree-right absolute inset-y-0 right-0 h-full w-[min(62%,16rem)]"
      >
        <defs>
          <linearGradient id={rightMaskId} x1="0%" y1="55%" x2="100%" y2="15%">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0" />
            <stop offset="45%" stopColor="currentColor" stopOpacity="0.24" />
            <stop offset="80%" stopColor="currentColor" stopOpacity="0.72" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="1" />
          </linearGradient>
        </defs>
        <g fill="none" stroke={`url(#${rightMaskId})`} strokeLinecap="round">
          {/* 轻雾流动弧线（柔缓舒展，不密不乱） */}
          <path d="M260 20 C240 22 222 14 210 0" strokeWidth="0.7" opacity="0.52" />
          <path d="M260 39 C232 39 210 25 192 0" strokeWidth="0.65" opacity="0.42" />
          <path d="M260 60 C224 58 199 40 174 0" strokeWidth="0.55" opacity="0.3" />
          <path d="M260 84 C216 80 189 58 154 0" strokeWidth="0.5" opacity="0.2" />
          {/* 极轻的玻璃斜向折光丝线 */}
          <path d="M260 8 L194 34" strokeWidth="0.5" opacity="0.3" />
          <path d="M254 0 L212 52" strokeWidth="0.45" opacity="0.26" />
          <path d="M260 24 L214 78" strokeWidth="0.45" opacity="0.22" />
          <path d="M260 48 L228 102" strokeWidth="0.45" opacity="0.18" />
        </g>
        <g fill="currentColor">
          {RIGHT_STARDUST.map(([cx, cy, r, op], idx) => (
            <circle key={idx} cx={cx} cy={cy} r={r} opacity={op * 0.56} />
          ))}
        </g>
      </svg>

      {/* 左下角：轻量雾弧与微星呼应 */}
      <svg
        viewBox="0 0 150 90"
        preserveAspectRatio="xMinYMax slice"
        className="ccode-aura-filigree-left absolute inset-y-0 left-0 h-full w-[min(36%,9rem)]"
      >
        <defs>
          <linearGradient id={leftMaskId} x1="0%" y1="90%" x2="100%" y2="30%">
            <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
            <stop offset="52%" stopColor="currentColor" stopOpacity="0.38" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g fill="none" stroke={`url(#${leftMaskId})`} strokeLinecap="round">
          <path d="M0 68 C17 68 29 77 36 90" strokeWidth="0.65" opacity="0.44" />
          <path d="M0 52 C24 55 41 68 54 90" strokeWidth="0.55" opacity="0.3" />
          <path d="M0 36 C30 42 52 60 72 90" strokeWidth="0.5" opacity="0.18" />
          <path d="M0 84 L46 62" strokeWidth="0.45" opacity="0.22" />
        </g>
        <g fill="currentColor">
          {LEFT_STARDUST.map(([cx, cy, r, op], idx) => (
            <circle key={idx} cx={cx} cy={cy} r={r} opacity={op * 0.48} />
          ))}
        </g>
      </svg>
    </div>
  );
}

/**
 * Mesa 输入框极简轻雾星尘宿主容器（包裹「排队列表/引用区 + 输入框本体」）：
 * - 上沿双层山岚轻雾紧贴输入框圆角上缘，细碎微星飘过整个待发队列与上方空气；
 * - 鼠标移到特效边缘时浮出简约关闭钮，一键关闭并同步到设置；
 * - 切到「完全访问」时同步荡起 2.4 秒的克制警示光浪；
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

  const [metrics, setMetrics] = useState<AuraCanvasMetrics>(() => computeAuraMetrics(0, 0));
  const [hoverAura, setHoverAura] = useState(false);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const metricsRef = useRef(metrics);
  metricsRef.current = metrics;
  const themeRef = useRef<AuraThemeColors>(readAuraThemeColors());
  const particlesRef = useRef<AuraParticle[]>([]);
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
        particlesRef.current.push(...spawnFullAccessBurst(metricsRef.current));
      }
    } else if (!active) {
      surgeStartRef.current = null;
    }
    prevFlashRef.current = active;
  }, [tone, toneFlash, enabled]);

  // 监听输入框宽与输入框相对 dock 顶部的真实距离（含待发队列与 mb-2 间隙，避免 margin 折叠偏差）
  useEffect(() => {
    if (!enabled) return;
    const measure = () => {
      const boxEl = boxWrapRef.current;
      const boxW = boxEl?.offsetWidth ?? 0;
      const aboveH = boxEl ? boxEl.offsetTop : (aboveRef.current?.offsetHeight ?? 0);
      setMetrics((prev) => {
        if (prev.boxWidth === Math.round(boxW) && prev.aboveHeight === Math.round(aboveH)) {
          return prev;
        }
        return computeAuraMetrics(boxW, aboveH);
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

  // Canvas 动画主循环（不可见标签、后台窗口、减弱动态效果自动静默省电）
  useEffect(() => {
    if (!enabled) {
      particlesRef.current = [];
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

    if (particlesRef.current.length === 0) {
      particlesRef.current = createInitialParticles(metrics);
    }

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (reducedMotion) {
      const elapsed =
        surgeStartRef.current !== null ? performance.now() - surgeStartRef.current : null;
      const palette = deriveMesaAuraPalette(themeRef.current, elapsed);
      const calm = toneRef.current === "discuss" ? 0.74 : 1;
      renderMesaAuraFrame(ctx, metricsRef.current, particlesRef.current, palette, 1.2, calm);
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
      const calm = toneRef.current === "discuss" ? 0.76 : 1;
      const palette = deriveMesaAuraPalette(themeRef.current, elapsed);
      stepParticles(particlesRef.current, m, dt, calm);
      renderMesaAuraFrame(ctx!, m, particlesRef.current, palette, timeSecRef.current, calm);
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

  // 减弱动态效果模式下，状态（完全访问/只讨论）变更时补刷一帧静态轻雾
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
    const palette = deriveMesaAuraPalette(themeRef.current, elapsed);
    const calm = tone === "discuss" ? 0.74 : 1;
    renderMesaAuraFrame(ctx, metricsRef.current, particlesRef.current, palette, 1.2, calm);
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
      {/* 停靠在输入框上方的排队列表 / 引用区：flow-root 收住外边距，不设 z-index 让微星从前方飘过且不困住内部弹层 */}
      <div ref={aboveRef} className="ccode-aura-above relative flow-root">
        {above}
      </div>

      {/* 输入框本体包装：保持 z-auto，斜杠面板 (z-40) 与 + 菜单 (z-50) 始终压过特效层 */}
      <div ref={boxWrapRef} className="relative">
        {children}
      </div>

      {/* 山岚轻雾与微星尘画布层（横跨排队列表与输入框顶边，pointer-events: none 不挡点击） */}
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
            className="absolute inset-x-3 z-30 h-[20px]"
            style={{ top: -16 }}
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
          {/* 有排队列表时，输入框与排队列表之间的发光雾缝也响应悬停 */}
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
