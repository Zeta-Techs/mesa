import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { X } from "lucide-react";
import {
  VERNIER_INDICES,
  isVernierMajorTick,
  meterToneColorVar,
  typingVernierPercent,
  vernierLitCount,
  type ComposerMeterPreview,
} from "../composer-aura";
import type { EffortTone } from "../effort-depth";
import { useAppStore } from "../store";

/** 悬停离开时的短防抖（毫秒）：鼠标在「上下文」与「用量/钱包」圆环间横移时丝滑衔接、不闪烁 */
const METER_CLEAR_DELAY_MS = 120;

/** 快捷关闭打字随行刻度特效（持久化至设置，当场生效不弹多余提示与撤销） */
export function disableComposerEffect(): void {
  void useAppStore
    .getState()
    .updateSettings({ composerEffect: false })
    .catch(() => {});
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
 * Mesa 输入框特效宿主容器——「打字随行光学刻度尺（方案 A）」+「用量悬停仪表」+「1.8s 沿框完全访问扫光」：
 * - 平时（输入框为空且未悬停圆环）：完全素净，零静态刻度点、零游标、零视觉噪音；
 * - 输入文字时：仅在当前文字长度内从左向右生长精密光学刻度，删字回缩、发出清空即隐退；
 * - 悬停底部上下文 / 订阅额度 / 钱包余额圆环：展开完整 64 格光学刻度按真实占比点亮 + 浮出一行精简读数（关闭打字特效照样可用）；
 * - 切到「完全访问」：沿输入框圆角外圈从容扫过一圈 1.8 秒警示微光即收尾。
 */
export default function ComposerAura({
  enabled,
  tone = null,
  toneFlash = false,
  hasQueue = false,
  typingText = "",
  meterPreview = null,
  effortTone = null,
  hasPet = false,
  pet,
  onDisable,
  above,
  children,
}: {
  enabled: boolean;
  tone?: "full" | "discuss" | null;
  toneFlash?: boolean;
  hasQueue?: boolean;
  /** 输入框当前文本：开着特效时，刻度随文字视觉长度动态生长，空时完全隐形 */
  typingText?: string;
  meterPreview?: ComposerMeterPreview | null;
  /** 思考档位色调：驱动方案 A 精工微光输入框右沿的克制呼应光色 */
  effortTone?: EffortTone | null;
  /** 顶边右侧是否停靠了栖息宠物（刻度尺与读数行自动在左侧收口避让） */
  hasPet?: boolean;
  /** 输入框右上沿边栖息宠物节点 */
  pet?: ReactNode;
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
  const typingLitCount = enabled ? vernierLitCount(typingVernierPercent(typingText)) : 0;
  const isTyping = !inspecting && !isFullFlash && typingLitCount > 0;
  const litCount = inspecting ? vernierLitCount(meterPreview.pct) : isTyping ? typingLitCount : 0;
  const hudPreview = meterPreview ?? lastPreview;

  // 打字刻度退回空态时重置悬停关闭钮状态，避免下次刚打第一个字时关闭钮闪出
  useEffect(() => {
    if (!isTyping) setHoverAura(false);
  }, [isTyping]);

  const meterStyle: CSSProperties | undefined = inspecting
    ? ({ "--ccode-meter-color": meterToneColorVar(meterPreview.tone) } as CSSProperties)
    : hudPreview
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
      data-typing={isTyping ? "1" : undefined}
      data-inspecting={inspecting ? "1" : undefined}
      data-meter-kind={meterPreview?.kind}
      data-has-queue={hasQueue || undefined}
      data-has-pet={hasPet ? "1" : undefined}
      data-effort-tone={effortTone ?? undefined}
      data-tone={tone ?? undefined}
      data-tone-flash={isFullFlash || undefined}
      className="ccode-composer-dock relative"
      style={meterStyle}
    >
      {/* 悬停上下文 / 订阅额度 / 钱包时，在刻度尺正上方淡出的一行极简读数（打字时不显示多余文字） */}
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

      {/* 方案 A · 64 格光学刻度尺：平时完全隐形；打字时只长出文字对应段；悬停圆环时展开全条读数 */}
      <div
        aria-hidden="true"
        data-aura-ruler="1"
        data-lit-count={litCount}
        className="ccode-vernier-rail"
      >
        {VERNIER_INDICES.map((idx) => (
          <span
            key={idx}
            data-major={isVernierMajorTick(idx) ? "1" : undefined}
            data-lit={(inspecting || isTyping) && idx < litCount ? "1" : undefined}
            data-tip={(inspecting || isTyping) && litCount > 0 && idx === litCount - 1 ? "1" : undefined}
            className="ccode-vernier-tick"
          />
        ))}
      </div>

      {/* 仅在打字刻度亮起时，鼠标停在顶边可点简约「隐藏特效 ×」胶囊一键关闭 */}
      {enabled && onDisable && isTyping && (
        <div
          data-aura-hover-strip="1"
          onMouseEnter={enterAura}
          onMouseLeave={leaveAura}
          className="ccode-aura-hide-zone"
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
            title="关闭打字刻度特效（悬停用量仍可预览，可在「设置 → 外观」重新开启）"
            className={`ccode-aura-close ${hoverAura ? "is-visible" : ""}`}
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

      {/* 输入框本体包装 + 栖息宠物 + 切到「完全访问」时的 1.8s 沿框单圈扫光（保持 z-auto，斜杠与 + 菜单稳居最上） */}
      <div className="relative">
        {pet}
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
