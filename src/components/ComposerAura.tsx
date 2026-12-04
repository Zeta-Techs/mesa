import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { X } from "lucide-react";
import {
  VERNIER_INDICES,
  isVernierMajorTick,
  meterToneColorVar,
  vernierLitCount,
  type ComposerMeterPreview,
} from "../composer-aura";
import { useAppStore } from "../store";
import { toast } from "../toast";

/** 悬停离开时的短防抖（毫秒）：鼠标在「上下文」与「用量/钱包」圆环间横移时丝滑衔接、不闪烁 */
const METER_CLEAR_DELAY_MS = 120;

/** 快捷关闭常驻输入框特效（持久化至设置，并提供一键撤销提示） */
export function disableComposerEffectWithToast(): void {
  void useAppStore
    .getState()
    .updateSettings({ composerEffect: false })
    .catch(() => {});
  toast("已关闭常驻特效（悬停用量仍可预览），可在「设置 → 外观」重新开启", "info", {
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
 * 管理聊天/启动输入台上方的实时额度预览状态：
 * - showPreview：悬停上下文 / 订阅额度 / 钱包圆环时立即展示；
 * - clearPreview(immediate)：移开时延迟 120ms 收起（滑到相邻圆环零闪烁），点击开详情卡时传 true 立即收起避免遮挡。
 */
export function useComposerMeterPreview() {
  const [preview, setPreview] = useState<ComposerMeterPreview | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showPreview = useCallback((next: ComposerMeterPreview) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setPreview(next);
  }, []);

  const clearPreview = useCallback((immediate = false) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (immediate) {
      setPreview(null);
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setPreview(null);
    }, METER_CLEAR_DELAY_MS);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return { preview, showPreview, clearPreview };
}

/**
 * Mesa 输入框特效宿主容器——「精密光学刻度尺（方案 A）」+「精简 1.8s 沿框完全访问扫光」：
 * - 包裹「停靠待发队列 / 引用区 + 输入框本体」，刻度尺贴合整组顶边，待发队列自然落在特效内且绝不与读数撞车；
 * - 常驻开着时：上沿微灰刻度 + 缓慢巡航的细光学游标；鼠标停到顶边浮出「隐藏特效 ×」胶囊一键关闭；
 * - 悬停底部上下文 / 订阅额度 / 钱包余额圆环：64 格光学刻度按真实占比点亮，并浮出一行精简读数（关掉常驻特效照样可用）；
 * - 切到「完全访问」：沿输入框圆角外圈扫过一圈 1.8 秒警示微光即淡出，干净利落。
 */
export default function ComposerAura({
  enabled,
  tone = null,
  toneFlash = false,
  hasQueue = false,
  meterPreview = null,
  onDisable,
  above,
  children,
}: {
  enabled: boolean;
  tone?: "full" | "discuss" | null;
  toneFlash?: boolean;
  hasQueue?: boolean;
  meterPreview?: ComposerMeterPreview | null;
  onDisable?: () => void;
  above?: ReactNode;
  children: ReactNode;
}) {
  const [hoverAura, setHoverAura] = useState(false);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 留住最近一次有效读数，保证鼠标移开 180ms 淡出期间文字不瞬间消失
  const [lastPreview, setLastPreview] = useState<ComposerMeterPreview | null>(meterPreview);
  useEffect(() => {
    if (meterPreview) setLastPreview(meterPreview);
  }, [meterPreview]);

  useEffect(
    () => () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    },
    [],
  );

  const inspecting = meterPreview !== null;
  const isFullFlash = tone === "full" && toneFlash;
  const hudPreview = meterPreview ?? lastPreview;
  const litCount = inspecting ? vernierLitCount(meterPreview.pct) : 0;

  const meterStyle: CSSProperties | undefined = hudPreview
    ? ({ "--ccode-meter-color": meterToneColorVar(hudPreview.tone) } as CSSProperties)
    : undefined;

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
      data-inspecting={inspecting ? "1" : undefined}
      data-meter-kind={meterPreview?.kind}
      data-has-queue={hasQueue || undefined}
      data-tone={tone ?? undefined}
      data-tone-flash={isFullFlash || undefined}
      className="ccode-composer-dock relative"
      style={meterStyle}
    >
      {/* 悬停上下文 / 订阅额度 / 钱包时，在刻度尺正上方淡出的一行极简读数（无厚底框） */}
      <div
        aria-hidden={!inspecting}
        data-aura-hud="1"
        className="ccode-vernier-hud"
      >
        <span className="ccode-vernier-hud-main">
          <span className="ccode-vernier-hud-dot" />
          <span className="truncate font-medium text-l1">{hudPreview?.title ?? ""}</span>
          {hudPreview?.detail && (
            <span className="truncate font-normal text-l3">· {hudPreview.detail}</span>
          )}
        </span>
        <span className="shrink-0 text-micro text-l4">
          {hudPreview?.hint ?? "点击查看详情"}
        </span>
      </div>

      {/* 方案 A · 64 格精密光学刻度尺：贴合整组顶部外沿，零运行时 JS 循环开销 */}
      <div
        aria-hidden="true"
        data-aura-ruler="1"
        data-lit-count={litCount}
        className="ccode-vernier-rail"
      >
        {enabled && (
          <div data-vernier-cursor="1" className="ccode-vernier-cursor" />
        )}
        {VERNIER_INDICES.map((idx) => (
          <span
            key={idx}
            data-major={isVernierMajorTick(idx) ? "1" : undefined}
            data-lit={inspecting && idx < litCount ? "1" : undefined}
            data-tip={inspecting && litCount > 0 && idx === litCount - 1 ? "1" : undefined}
            className="ccode-vernier-tick"
          />
        ))}
      </div>

      {/* 鼠标停在特效上沿时浮出简约「隐藏特效 ×」胶囊（悬停额度时不与读数撞车） */}
      {enabled && onDisable && (
        <div
          data-aura-hover-strip="1"
          onMouseEnter={enterAura}
          onMouseLeave={leaveAura}
          className={`ccode-aura-hide-zone ${inspecting ? "pointer-events-none opacity-0" : ""}`}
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
            title="关闭常驻特效（悬停用量仍可预览，可在「设置 → 外观」重新开启）"
            className={`ccode-aura-close ${hoverAura && !inspecting ? "is-visible" : ""}`}
          >
            <span>隐藏特效</span>
            <X size={11} strokeWidth={2.1} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* 停靠在输入框上方的待发队列 / 引用区：保持 z-auto 不困住内部弹层 */}
      <div className="ccode-aura-above relative flow-root">
        {above}
      </div>

      {/* 输入框本体包装 + 切到「完全访问」时的 1.8s 沿框单圈扫光（保持 z-auto，斜杠与 + 菜单稳居最上） */}
      <div className="relative">
        {children}
        {isFullFlash && (
          <div
            aria-hidden="true"
            data-aura-surge-ring="1"
            className="ccode-aura-surge-ring"
          />
        )}
      </div>
    </div>
  );
}
