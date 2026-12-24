import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import {
  VERNIER_INDICES,
  isVernierMajorTick,
  meterToneColorVar,
  vernierLitCount,
  type ComposerMeterPreview,
} from "../composer-aura";
import type { EffortTone } from "../effort-depth";

/** 悬停离开时的短防抖（毫秒）：鼠标在「上下文」与「用量/钱包」圆环间横移时丝滑衔接、不闪烁 */
const METER_CLEAR_DELAY_MS = 120;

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
 * 悬停期间的收起兜底：圆环的 mouseleave 会丢（切走窗口、悬停时圆环重绘或消失），只靠它刻度尺会一直挂着。
 * 指针在圆环外移动或按下、窗口失焦，都按「已移开」处理。
 */
export function useMeterHoverRelease(
  active: boolean,
  ringRef: RefObject<HTMLElement | null>,
  onRelease: () => void,
) {
  const onReleaseRef = useRef(onRelease);
  onReleaseRef.current = onRelease;

  useEffect(() => {
    if (!active) return;
    const release = () => onReleaseRef.current();
    const onPointer = (e: Event) => {
      if (!ringRef.current?.contains(e.target as Node)) release();
    };
    document.addEventListener("pointermove", onPointer, true);
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("blur", release);
    return () => {
      document.removeEventListener("pointermove", onPointer, true);
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("blur", release);
    };
  }, [active, ringRef]);
}

/**
 * Mesa 输入框外壳宿主容器——「用量悬停光学刻度仪表」+「1.8s 沿框完全访问扫光」+「栖息宠物挂载」：
 * - 平时与打字时：完全素净，零静态刻度点、零打字随行刻度、零视觉噪音；
 * - 悬停底部上下文 / 订阅额度 / 钱包余额圆环：展开完整 64 格光学刻度按真实占比点亮 + 浮出一行精简读数；
 * - 切到「完全访问」：沿输入框圆角外圈从容扫过一圈 1.8 秒警示微光即收尾。
 */
export default function ComposerAura({
  tone = null,
  toneFlash = false,
  hasQueue = false,
  meterPreview = null,
  effortTone = null,
  hasPet = false,
  pet,
  above,
  children,
}: {
  tone?: "full" | "discuss" | null;
  toneFlash?: boolean;
  hasQueue?: boolean;
  meterPreview?: ComposerMeterPreview | null;
  /** 思考档位色调：驱动输入框边沿的克制呼应光色 */
  effortTone?: EffortTone | null;
  /** 顶边右侧是否停靠了栖息宠物（悬停额度刻度与读数行自动在右侧留白避让） */
  hasPet?: boolean;
  /** 输入框右上沿边栖息宠物节点 */
  pet?: ReactNode;
  above?: ReactNode;
  children: ReactNode;
}) {
  // 留住最近一次有效读数，保证鼠标移开淡出期间文字不瞬间消失
  const [lastPreview, setLastPreview] = useState<ComposerMeterPreview | null>(meterPreview);
  useEffect(() => {
    if (meterPreview) setLastPreview(meterPreview);
  }, [meterPreview]);

  const inspecting = meterPreview !== null;
  const isFullFlash = tone === "full" && toneFlash;
  const litCount = inspecting ? vernierLitCount(meterPreview.pct) : 0;
  const hudPreview = meterPreview ?? lastPreview;

  const meterStyle: CSSProperties | undefined = inspecting
    ? ({ "--ccode-meter-color": meterToneColorVar(meterPreview.tone) } as CSSProperties)
    : hudPreview
      ? ({ "--ccode-meter-color": meterToneColorVar(hudPreview.tone) } as CSSProperties)
      : undefined;

  return (
    <div
      data-composer-aura-dock="1"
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
      {/* 悬停上下文 / 订阅额度 / 钱包时，在刻度尺正上方淡出的一行极简读数 */}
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

      {/* 64 格光学刻度尺：平时与打字完全隐形；仅悬停底栏用量圆环时展开全条读数 */}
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
            data-lit={inspecting && idx < litCount ? "1" : undefined}
            data-tip={inspecting && litCount > 0 && idx === litCount - 1 ? "1" : undefined}
            className="ccode-vernier-tick"
          />
        ))}
      </div>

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
