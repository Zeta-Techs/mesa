import { useEffect, useRef, useState } from "react";
import { Coffee, CornerUpRight, EyeOff, LampDesk, MoonStar, Sprout } from "lucide-react";
import MesaBuddy from "./MesaBuddy";
import MesaBuddyIcon from "./MesaBuddyIcon";
import type { EffortTone } from "../effort-depth";
import {
  INITIAL_POKE_TRACKER,
  PET_DRAG_THRESHOLD_PX,
  PET_IDLE_SLEEP_MS,
  PET_SUPER_FOCUS_MS,
  clampPetOffsetX,
  composerPetLabel,
  composerPetLine,
  composerPetStyleFor,
  habitatPropLabel,
  habitatPropLine,
  nextHabitatProp,
  nextPokeState,
  petHabitatProp,
  resolveComposerPetPose,
  snapPetOffsetX,
  toggleComposerPetStyle,
  type ComposerPetStyle,
  type HabitatProp,
  type PokeTracker,
} from "../composer-pet";
import { useAppStore } from "../store";

/** 小桌机头顶晶体随思考档位同步变色，和滑块与棱镜边保持同一套光学语义 */
const BOT_CRYSTAL_BY_TONE: Record<EffortTone, string> = {
  default: "#8dbdff",
  low: "#2dd4bf",
  medium: "#60a5fa",
  high: "#a78bfa",
  extra: "#e879f9",
};

/** 桌角像素微道具（10×10，跟随当前本地时段变化：晨咖啡 / 午绿植 / 晚暖灯 / 夜星月） */
function HabitatPropSvg({ prop }: { prop: HabitatProp }) {
  if (prop === "coffee") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="14" height="16" viewBox="0 0 8 9" aria-hidden="true">
        <rect x="2" y="0" width="1" height="2" fill="var(--color-l3)" opacity="0.55" />
        <rect x="4" y="1" width="1" height="2" fill="var(--color-l3)" opacity="0.45" />
        <rect x="1" y="4" width="5" height="4" fill="#c7956d" />
        <rect x="2" y="4" width="3" height="1" fill="#6b4423" />
        <rect x="6" y="5" width="1" height="2" fill="#a67550" />
        <rect x="1" y="8" width="5" height="1" fill="#8b5e3c" />
      </svg>
    );
  }
  if (prop === "lamp") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="14" height="18" viewBox="0 0 8 10" aria-hidden="true">
        <rect x="2" y="1" width="4" height="3" fill="var(--color-mesa-amber)" />
        <rect x="3" y="2" width="2" height="2" fill="var(--ccode-buddy-amber-hi)" />
        <rect x="3" y="4" width="2" height="1" fill="var(--color-mesa-amber)" opacity="0.55" />
        <rect x="3" y="5" width="2" height="3" fill="var(--color-l4)" />
        <rect x="2" y="8" width="4" height="1" fill="var(--color-l3)" />
        <rect x="1" y="9" width="6" height="1" fill="var(--color-l4)" />
      </svg>
    );
  }
  if (prop === "star") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="14" height="16" viewBox="0 0 8 9" aria-hidden="true">
        <rect x="4" y="1" width="2" height="1" fill="var(--ccode-buddy-amber-hi)" />
        <rect x="3" y="2" width="2" height="3" fill="var(--color-mesa-amber)" />
        <rect x="4" y="5" width="2" height="1" fill="var(--ccode-buddy-amber-hi)" />
        <rect x="1" y="4" width="1" height="1" fill="#9cc4ff" opacity="0.85" />
        <rect x="6" y="3" width="1" height="1" fill="#c084fc" opacity="0.85" />
      </svg>
    );
  }
  return (
    <svg className="ccode-pixel-art block shrink-0" width="14" height="18" viewBox="0 0 8 10" aria-hidden="true">
      <rect x="3" y="1" width="1" height="2" fill="#6ee7b7" />
      <rect x="4" y="2" width="2" height="1" fill="#34d399" />
      <rect x="2" y="3" width="2" height="1" fill="#34d399" />
      <rect x="3" y="3" width="1" height="3" fill="#10b981" />
      <rect x="2" y="6" width="4" height="1" fill="#b45309" />
      <rect x="2" y="7" width="4" height="2" fill="#92400e" />
      <rect x="3" y="9" width="2" height="1" fill="#78350f" />
    </svg>
  );
}

/** 气泡「换摆件」按钮同笔触线稿图标（预告点一下会切到的下一件摆件） */
function HabitatPropLineIcon({ prop }: { prop: HabitatProp }) {
  if (prop === "coffee") return <Coffee size={11.5} strokeWidth={1.8} aria-hidden="true" />;
  if (prop === "sprout") return <Sprout size={11.5} strokeWidth={1.8} aria-hidden="true" />;
  if (prop === "lamp") return <LampDesk size={11.5} strokeWidth={1.8} aria-hidden="true" />;
  return <MoonStar size={11.5} strokeWidth={1.8} aria-hidden="true" />;
}

/**
 * 输入框右上沿边栖息互动宠物（2026-12-06）：
 * - 复刻像素黑猫与像素小桌机，坐落在输入框顶边右侧；
 * - 单击阻尼回弹 + 气泡互动；1.8s 内连点 3 下解锁 10s 星光专注光环彩蛋；
 * - 双击快速在黑猫 / 小桌机之间换装并同步设置；
 * - 按住可沿输入框顶边左右散步（自动切 walkLeft / walkRight 步态）；
 * - 45s 闲置自动蜷起打盹，打字或轻点即醒；
 * - 悬停用量圆环看刻度读数、或上方有待发队列 / 引用条时自动淡退让位，绝不遮挡正文与读数。
 */
export default function ComposerPet({
  typing = false,
  running = false,
  awaiting = false,
  effortHigh = false,
  effortTone = null,
  yielding = false,
  onDisable,
}: {
  typing?: boolean;
  running?: boolean;
  awaiting?: boolean;
  effortHigh?: boolean;
  effortTone?: EffortTone | null;
  yielding?: boolean;
  onDisable?: () => void;
}) {
  const storeBuddyStyle = useAppStore((s) => s.settings?.buddyStyle);
  const style: ComposerPetStyle = composerPetStyleFor(storeBuddyStyle);

  const perchRef = useRef<HTMLDivElement>(null);
  const [offsetX, setOffsetX] = useState(0);
  const [draggingDir, setDraggingDir] = useState<"left" | "right" | null>(null);
  const [pokeSeq, setPokeSeq] = useState(0);
  const [pokeActive, setPokeActive] = useState(false);
  const [waking, setWaking] = useState(false);
  const [idleSleeping, setIdleSleeping] = useState(false);
  const [superFocus, setSuperFocus] = useState(false);
  const [auroraPhase, setAuroraPhase] = useState<number | null>(null);
  const [bubble, setBubble] = useState<string | null>(null);
  const [manualProp, setManualProp] = useState<HabitatProp | null>(null);
  const bubbleHoverRef = useRef(false);

  const trackerRef = useRef<PokeTracker>(INITIAL_POKE_TRACKER);
  const lineIdxRef = useRef(0);
  const pokeTimerRef = useRef<number | null>(null);
  const wakeTimerRef = useRef<number | null>(null);
  const bubbleTimerRef = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startOffset: number;
    lastClientX: number;
    maxShift: number;
    moved: boolean;
  } | null>(null);

  // 45s 无打字 / 无运行 / 无互动自动蜷起打盹
  useEffect(() => {
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    if (typing || running || awaiting || draggingDir || pokeActive) {
      if (idleSleeping) {
        setIdleSleeping(false);
        setWaking(true);
        if (wakeTimerRef.current) window.clearTimeout(wakeTimerRef.current);
        wakeTimerRef.current = window.setTimeout(() => setWaking(false), 900);
      }
      return;
    }
    idleTimerRef.current = window.setTimeout(() => setIdleSleeping(true), PET_IDLE_SLEEP_MS);
    return () => {
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    };
  }, [typing, running, awaiting, draggingDir, pokeActive, idleSleeping]);

  // 连点 3 次开启 10s 极光共振时才开逐帧波纹，平时零定时器零开销
  useEffect(() => {
    if (!superFocus) {
      setAuroraPhase(null);
      return;
    }
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    setAuroraPhase(0);
    if (reduced) return;
    const id = window.setInterval(() => setAuroraPhase((p) => (p ?? 0) + 1), 120);
    return () => window.clearInterval(id);
  }, [superFocus]);

  // 气泡展开时点外部空白或按 Esc 立即收起，不干等倒计时
  useEffect(() => {
    if (!bubble) return;
    const onDown = (e: MouseEvent) => {
      if (perchRef.current && !perchRef.current.contains(e.target as Node)) {
        setBubble(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBubble(null);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [bubble]);

  useEffect(
    () => () => {
      if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
      if (wakeTimerRef.current) window.clearTimeout(wakeTimerRef.current);
      if (bubbleTimerRef.current) window.clearTimeout(bubbleTimerRef.current);
      if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    },
    [],
  );

  function scheduleBubbleClose(ms = 4200) {
    if (bubbleTimerRef.current) window.clearTimeout(bubbleTimerRef.current);
    bubbleTimerRef.current = window.setTimeout(() => {
      if (!bubbleHoverRef.current) setBubble(null);
    }, ms);
  }

  function showTip(text: string, ms = 4200) {
    setBubble(text);
    scheduleBubbleClose(ms);
  }

  function pulseHop() {
    setPokeSeq((n) => n + 1);
    setPokeActive(true);
    if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = window.setTimeout(() => setPokeActive(false), 700);
  }

  function switchStyle(next?: ComposerPetStyle) {
    const target = next ?? toggleComposerPetStyle(style);
    if (idleSleeping) setIdleSleeping(false);
    pulseHop();
    void useAppStore
      .getState()
      .updateSettings({ buddyStyle: target })
      .catch(() => {});
    showTip(`已换装为${composerPetLabel(target)}`);
  }

  function cycleProp() {
    const cur = manualProp ?? petHabitatProp(new Date().getHours());
    const next = nextHabitatProp(cur);
    if (idleSleeping) setIdleSleeping(false);
    setManualProp(next);
    pulseHop();
    showTip(habitatPropLine(next));
  }

  function triggerPoke() {
    const now = Date.now();
    const wokeFromSleep = idleSleeping;
    if (idleSleeping) setIdleSleeping(false);
    const { tracker, triggeredSuperFocus } = nextPokeState(trackerRef.current, now);
    trackerRef.current = tracker;
    setPokeSeq((n) => n + 1);
    setPokeActive(true);
    if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = window.setTimeout(() => setPokeActive(false), 950);

    if (triggeredSuperFocus) {
      setSuperFocus(true);
      if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = window.setTimeout(() => setSuperFocus(false), PET_SUPER_FOCUS_MS);
    }

    showTip(
      composerPetLine(lineIdxRef.current++, {
        style,
        superFocus: triggeredSuperFocus,
        effortHigh,
        idleWoke: wokeFromSleep,
      }),
    );
  }

  const pose = resolveComposerPetPose({
    draggingDir,
    pokeActive,
    waking,
    awaiting,
    running,
    typing,
    idleSleeping,
  });

  const prop = manualProp ?? petHabitatProp(new Date().getHours());
  const nextProp = nextHabitatProp(prop);
  const nextStyle = toggleComposerPetStyle(style);
  // 平时保持纯像素干净克制，不常驻发光星标；仅 3 连点触发彩蛋时亮起
  const showSparkle = superFocus;
  const crystalColor = effortTone ? BOT_CRYSTAL_BY_TONE[effortTone] : BOT_CRYSTAL_BY_TONE.default;

  return (
    <div
      ref={perchRef}
      data-composer-pet="1"
      data-pet-style={style}
      data-pet-pose={pose}
      data-effort-tone={effortTone ?? undefined}
      data-yielding={yielding ? "1" : undefined}
      data-super-focus={superFocus ? "1" : undefined}
      className="ccode-composer-pet"
      style={{ transform: `translate3d(${offsetX}px, 0, 0)` }}
    >
      {/* 带尖角迷你对话气泡：悬停暂停倒计时，点空白或 Esc 立刻收起 */}
      {bubble && !yielding && (
        <div
          role="status"
          data-home={offsetX === 0 ? "1" : undefined}
          className="ccode-pet-bubble"
          onMouseEnter={() => {
            bubbleHoverRef.current = true;
            if (bubbleTimerRef.current) window.clearTimeout(bubbleTimerRef.current);
          }}
          onMouseLeave={() => {
            bubbleHoverRef.current = false;
            scheduleBubbleClose(1600);
          }}
        >
          <p className="m-0 text-xs leading-[1.45] text-l1">{bubble}</p>
          <div className="mt-1.5 flex items-center gap-1 border-t border-hairline/75 pt-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                switchStyle();
              }}
              className="ccode-pet-action"
            >
              <MesaBuddyIcon buddyStyle={nextStyle} size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>换{style === "cat" ? "小桌机" : "黑猫"}</span>
            </button>
            {offsetX === 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  cycleProp();
                }}
                title={`切换到${habitatPropLabel(nextProp)}`}
                className="ccode-pet-action"
              >
                <HabitatPropLineIcon prop={nextProp} />
                <span>换摆件</span>
              </button>
            )}
            {offsetX !== 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setOffsetX(0);
                  showTip("回到右角啦", 2200);
                }}
                className="ccode-pet-action"
              >
                <CornerUpRight size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>回右角</span>
              </button>
            )}
            {onDisable && (
              <button
                type="button"
                aria-label="隐藏输入框宠物"
                onClick={(e) => {
                  e.stopPropagation();
                  setBubble(null);
                  onDisable();
                }}
                className="ccode-pet-action is-quiet ml-auto"
              >
                <EyeOff size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>隐藏</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* 可点戳 + 可沿框拖拽散步的宠物本体 */}
      <div
        role="button"
        tabIndex={yielding ? -1 : 0}
        aria-label={`输入框栖息宠物：${composerPetLabel(style)}，单击互动，双击换装，按住可沿框散步`}
        title={`${composerPetLabel(style)} · 单击互动 · 连点 3 下极光共振 · 双击换装 · 拖动散步`}
        data-pet-style={style}
        className={`ccode-pet-actor ${pokeActive ? "is-hopping" : ""} ${draggingDir ? "is-dragging" : ""}`}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            triggerPoke();
          }
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          switchStyle();
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || yielding) return;
          const parentWidth = perchRef.current?.parentElement?.clientWidth ?? 520;
          dragRef.current = {
            pointerId: e.pointerId,
            startClientX: e.clientX,
            startOffset: offsetX,
            lastClientX: e.clientX,
            maxShift: Math.max(0, parentWidth - 110),
            moved: false,
          };
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          const totalDelta = e.clientX - d.startClientX;
          if (!d.moved && Math.abs(totalDelta) >= PET_DRAG_THRESHOLD_PX) {
            d.moved = true;
            setBubble(null);
          }
          if (!d.moved) return;
          const stepDelta = e.clientX - d.lastClientX;
          if (Math.abs(stepDelta) >= 1) {
            setDraggingDir(stepDelta < 0 ? "left" : "right");
            d.lastClientX = e.clientX;
          }
          setOffsetX(clampPetOffsetX(d.startOffset + totalDelta, d.maxShift));
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          const wasDrag = d.moved;
          dragRef.current = null;
          setDraggingDir(null);
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          if (wasDrag) {
            setOffsetX((cur) => snapPetOffsetX(cur));
          } else {
            triggerPoke();
          }
        }}
        onPointerCancel={() => {
          dragRef.current = null;
          setDraggingDir(null);
        }}
      >
        {showSparkle && (
          <span aria-hidden="true" className="ccode-pet-sparkle">
            ✦
          </span>
        )}
        {pose === "sleep" && (
          <span aria-hidden="true" className="ccode-pet-zzz">
            zZ
          </span>
        )}
        {pokeSeq > 0 && pokeActive && (
          <span key={pokeSeq} aria-hidden="true" className="ccode-pet-burst">
            ✦
          </span>
        )}
        <MesaBuddy
          size={style === "cat" ? 36 : 30}
          pose={pose}
          buddyStyle={style}
          crystalColor={crystalColor}
          auroraPhase={auroraPhase}
          tight
          motion="lively"
          pokeable={false}
        />
      </div>

      {/* 时段微道具（回右角停靠时露面，点击可在咖啡 / 绿植 / 台灯 / 星月间切换） */}
      {offsetX === 0 && (
        <button
          type="button"
          data-pet-prop={prop}
          aria-label={`桌角摆件：${habitatPropLabel(prop)}，点击切换`}
          title={`${habitatPropLabel(prop)} · 点一下换摆件`}
          disabled={yielding}
          onClick={(e) => {
            e.stopPropagation();
            cycleProp();
          }}
          className="ccode-pet-prop-btn"
        >
          <HabitatPropSvg prop={prop} />
        </button>
      )}
    </div>
  );
}
