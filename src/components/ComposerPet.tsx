import { useEffect, useRef, useState } from "react";
import { ArrowLeftRight, CornerUpRight, EyeOff, Sparkles, Undo2 } from "lucide-react";
import MesaBuddy from "./MesaBuddy";
import type { EffortTone } from "../effort-depth";
import {
  INITIAL_POKE_TRACKER,
  INITIAL_TAP_BURST,
  PET_AI_TAP_INTERVAL_MS,
  PET_COFFEE_BOOST_MS,
  PET_DRAG_THRESHOLD_PX,
  PET_IDLE_SLEEP_MS,
  PET_KEY_TAP_HOLD_MS,
  PET_PROP_REACTION_MS,
  PET_SPROUT_BLOOM_MS,
  PET_SUPER_FOCUS_MS,
  PET_TAP_BURST_MS,
  advanceTapBurst,
  clampPetOffsetX,
  composerPetLabel,
  composerPetLine,
  composerPetStyleFor,
  habitatPropLabel,
  habitatPropLine,
  isPointNearPet,
  keyboardTapSide,
  nextHabitatProp,
  nextPokeState,
  petHabitatProp,
  resetPokeCombo,
  resolveComposerPetPose,
  resolveNativeDoubleClick,
  resolvePropDrop,
  snapPetOffsetX,
  toggleComposerPetStyle,
  type ComposerPetStyle,
  type EquippedProp,
  type HabitatProp,
  type PokeTracker,
  type TapBurstState,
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

/** 桌角像素微道具（跟随本地时段或手动切换：咖啡 / 绿植 / 台灯 / 星月 / 小键盘） */
function HabitatPropSvg({ prop, bloomed = false }: { prop: HabitatProp; bloomed?: boolean }) {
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
  if (prop === "keyboard") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="20" height="14" viewBox="0 0 10 7" aria-hidden="true">
        <rect x="1" y="1" width="8" height="1" fill="#64748b" />
        <rect x="0" y="2" width="10" height="4" fill="#334155" />
        <rect x="1" y="2" width="1" height="1" fill="var(--color-mesa-amber)" />
        <rect x="3" y="2" width="1" height="1" fill="#e2e8f0" />
        <rect x="5" y="2" width="1" height="1" fill="#e2e8f0" />
        <rect x="7" y="2" width="1" height="1" fill="#e2e8f0" />
        <rect x="8" y="2" width="1" height="1" fill="#94a3b8" />
        <rect x="1" y="4" width="1" height="1" fill="#cbd5e1" />
        <rect x="3" y="4" width="4" height="1" fill="#f1f5f9" />
        <rect x="8" y="4" width="1" height="1" fill="#cbd5e1" />
        <rect x="1" y="6" width="8" height="1" fill="#1e293b" />
      </svg>
    );
  }
  return (
    <svg className="ccode-pixel-art block shrink-0" width="14" height="18" viewBox="0 0 8 10" aria-hidden="true">
      {bloomed && (
        <>
          <rect x="3" y="0" width="1" height="1" fill="#f472b6" />
          <rect x="2" y="1" width="1" height="1" fill="#f472b6" />
          <rect x="4" y="1" width="1" height="1" fill="#f472b6" />
          <rect x="3" y="1" width="1" height="1" fill="#fde047" />
        </>
      )}
      <rect x="3" y={bloomed ? 2 : 1} width="1" height={bloomed ? 1 : 2} fill="#6ee7b7" />
      <rect x="4" y="2" width="2" height="1" fill="#34d399" />
      <rect x="2" y="3" width="2" height="1" fill="#34d399" />
      <rect x="3" y="3" width="1" height="3" fill="#10b981" />
      <rect x="2" y="6" width="4" height="1" fill="#b45309" />
      <rect x="2" y="7" width="4" height="2" fill="#92400e" />
      <rect x="3" y="9" width="2" height="1" fill="#78350f" />
    </svg>
  );
}

/** 装备在宠物身前的迷你像素机械键盘（14×5 整数倍率像素，左右键区随爪子起伏同步亮起） */
function EquippedKeyboardSvg({ tapSide }: { tapSide: "left" | "right" | null }) {
  const leftHit = tapSide === "left";
  const rightHit = tapSide === "right";
  return (
    <svg className="ccode-pixel-art block shrink-0" width="28" height="10" viewBox="0 0 14 5" aria-hidden="true">
      <rect x="1" y="0" width="12" height="1" fill="#64748b" />
      <rect x="11" y="0" width="1" height="1" fill={tapSide ? "var(--color-mesa-amber)" : "#34d399"} />
      <rect x="0" y="1" width="14" height="3" fill="#334155" />
      {/* 左侧键区 */}
      <rect x="1" y={leftHit ? 2 : 1} width="1" height="1" fill="var(--color-mesa-amber)" />
      <rect x="3" y={leftHit ? 2 : 1} width="1" height="1" fill={leftHit ? "var(--ccode-buddy-amber-hi)" : "#e2e8f0"} />
      <rect x="5" y={leftHit ? 2 : 1} width="1" height="1" fill={leftHit ? "#fde68a" : "#e2e8f0"} />
      {/* 右侧键区 */}
      <rect x="7" y={rightHit ? 2 : 1} width="1" height="1" fill={rightHit ? "#fde68a" : "#e2e8f0"} />
      <rect x="9" y={rightHit ? 2 : 1} width="1" height="1" fill={rightHit ? "var(--ccode-buddy-amber-hi)" : "#e2e8f0"} />
      <rect x="11" y={rightHit ? 2 : 1} width="1" height="1" fill={rightHit ? "var(--color-mesa-amber)" : "#cbd5e1"} />
      {/* 空格键 */}
      <rect x="4" y="3" width="6" height="1" fill={tapSide ? "#f8fafc" : "#cbd5e1"} />
      <rect x="1" y="4" width="12" height="1" fill="#1e293b" />
    </svg>
  );
}

/** 递送即时摆件（咖啡 / 绿植 / 星月）时在宠物身旁演出的短像素小动画 */
function PropReactionOverlay({ prop, seq }: { prop: HabitatProp; seq: number }) {
  if (prop === "coffee") {
    return (
      <span key={seq} aria-hidden="true" data-pet-reaction="coffee" className="ccode-pet-react ccode-pet-react-coffee">
        <HabitatPropSvg prop="coffee" />
      </span>
    );
  }
  if (prop === "sprout") {
    return (
      <span key={seq} aria-hidden="true" data-pet-reaction="sprout" className="ccode-pet-react ccode-pet-react-sprout">
        <span className="ccode-pet-water-drop" />
        <HabitatPropSvg prop="sprout" bloomed />
      </span>
    );
  }
  if (prop === "star") {
    return (
      <span key={seq} aria-hidden="true" data-pet-reaction="star" className="ccode-pet-react ccode-pet-react-star">
        <HabitatPropSvg prop="star" />
      </span>
    );
  }
  return null;
}

/**
 * 输入框右上沿边栖息互动宠物（2026-12-06，2026-12-07 新增摆件拖拽递物与五件专属互动）：
 * - 复刻像素黑猫与像素小桌机，坐落在输入框顶边右侧；
 * - 单击阻尼回弹 + 气泡互动；1.8s 内连点 3 下解锁 10s 星光专注光环彩蛋；
 * - 双击快速在黑猫 / 小桌机之间换装并同步设置；
 * - 按住宠物可沿输入框顶边左右散步（自动切 walkLeft / walkRight 步态）；
 * - 桌角摆件单击切换花样，按住拖到宠物身上可触发专属互动：
 *   小键盘（常驻装备，打字跟手快敲 + AI 干活匀速轻敲）、手冲咖啡（喝一口提神 15s）、
 *   小绿植（拍叶浇水开花 20s）、暖色台灯（常驻暖光伴读不打盹）、星月夜灯（立即哄睡）；
 * - 45s 闲置自动蜷起打盹，打字或轻点即醒；悬停圆环或展开菜单时自动淡退让位。
 */
export default function ComposerPet({
  typing = false,
  keyBeat = 0,
  running = false,
  awaiting = false,
  effortHigh = false,
  effortTone = null,
  yielding = false,
  onDisable,
}: {
  typing?: boolean;
  /** 输入框每次敲字递增，驱动装备小键盘时的跟手交替拍键与睡醒唤醒 */
  keyBeat?: number;
  running?: boolean;
  awaiting?: boolean;
  effortHigh?: boolean;
  effortTone?: EffortTone | null;
  yielding?: boolean;
  onDisable?: () => void;
}) {
  const storeBuddyStyle = useAppStore((s) => s.settings?.buddyStyle);
  const [pendingStyle, setPendingStyle] = useState<{
    target: ComposerPetStyle;
    from: typeof storeBuddyStyle;
  } | null>(null);
  const style: ComposerPetStyle =
    pendingStyle && storeBuddyStyle === pendingStyle.from
      ? pendingStyle.target
      : composerPetStyleFor(storeBuddyStyle);
  const styleRef = useRef<ComposerPetStyle>(style);
  styleRef.current = style;
  const effortHighRef = useRef(effortHigh);
  effortHighRef.current = effortHigh;

  const perchRef = useRef<HTMLDivElement>(null);
  const actorRef = useRef<HTMLDivElement>(null);
  const [offsetX, setOffsetX] = useState(0);
  const [draggingDir, setDraggingDir] = useState<"left" | "right" | null>(null);
  const [pokeSeq, setPokeSeq] = useState(0);
  const [pokeActive, setPokeActive] = useState(false);
  const [waking, setWaking] = useState(false);
  const [idleSleeping, setIdleSleeping] = useState(false);
  const [lullaby, setLullaby] = useState(false);
  const [superFocus, setSuperFocus] = useState(false);
  const [auroraPhase, setAuroraPhase] = useState<number | null>(null);
  const [bubble, setBubble] = useState<string | null>(null);
  const [manualProp, setManualProp] = useState<HabitatProp | null>(null);
  const [equippedProp, setEquippedProp] = useState<EquippedProp | null>(null);
  const [userKeyActive, setUserKeyActive] = useState(false);
  const [tapStep, setTapStep] = useState(0);
  const [aiTapPhase, setAiTapPhase] = useState(0);
  const [coffeeBoost, setCoffeeBoost] = useState(false);
  const [sproutBloomed, setSproutBloomed] = useState(false);
  const [propReaction, setPropReaction] = useState<{ prop: HabitatProp; seq: number } | null>(null);
  const [propDrag, setPropDrag] = useState<{
    prop: HabitatProp;
    clientX: number;
    clientY: number;
    overPet: boolean;
  } | null>(null);
  const bubbleHoverRef = useRef(false);

  const trackerRef = useRef<PokeTracker>(INITIAL_POKE_TRACKER);
  const tapBurstRef = useRef<TapBurstState>(INITIAL_TAP_BURST);
  const tapTimerRef = useRef<number | null>(null);
  const pendingTapAtRef = useRef(0);
  const styleReqRef = useRef(0);
  const lineIdxRef = useRef(0);
  const prevKeyBeatRef = useRef(keyBeat);
  const prevTypingRef = useRef(typing);
  const reactionSeqRef = useRef(0);
  const suppressPropClickRef = useRef(false);
  const pokeTimerRef = useRef<number | null>(null);
  const wakeTimerRef = useRef<number | null>(null);
  const bubbleTimerRef = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const keyTapTimerRef = useRef<number | null>(null);
  const coffeeTimerRef = useRef<number | null>(null);
  const bloomTimerRef = useRef<number | null>(null);
  const reactionTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startOffset: number;
    lastClientX: number;
    maxShift: number;
    moved: boolean;
    downAt: number;
  } | null>(null);
  const propDragRef = useRef<{
    pointerId: number;
    prop: HabitatProp;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);

  const hasKeyboard = equippedProp === "keyboard";
  const hasLamp = equippedProp === "lamp";
  const showDeskProp = equippedProp === null;
  const sleeping = idleSleeping || lullaby;

  // 退让态（悬停圆环或上方弹条）激活时收掉未松手的摆件拖拽影子；若有待定双击则就地静默完成换装
  useEffect(() => {
    if (!yielding) return;
    propDragRef.current = null;
    setPropDrag(null);
    if (tapBurstRef.current.count >= 2) {
      settleDoubleTap({ silentBubble: true });
    } else {
      clearPendingTap();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yielding]);

  // 每次真实敲字：立刻唤醒小憩，装备小键盘时跟手交替拍键并停字 520ms 后歇手
  useEffect(() => {
    if (keyBeat === prevKeyBeatRef.current) return;
    prevKeyBeatRef.current = keyBeat;
    if (idleSleeping || lullaby) {
      setIdleSleeping(false);
      setLullaby(false);
      if (!hasKeyboard) {
        setWaking(true);
        if (wakeTimerRef.current) window.clearTimeout(wakeTimerRef.current);
        wakeTimerRef.current = window.setTimeout(() => setWaking(false), 900);
      }
    }
    if (hasKeyboard) {
      if (pokeActive) {
        if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
        setPokeActive(false);
      }
      setTapStep((s) => s + 1);
      setUserKeyActive(true);
      if (keyTapTimerRef.current) window.clearTimeout(keyTapTimerRef.current);
      keyTapTimerRef.current = window.setTimeout(() => setUserKeyActive(false), PET_KEY_TAP_HOLD_MS);
    }
  }, [keyBeat, hasKeyboard, idleSleeping, lullaby, pokeActive]);

  // 装备小键盘 + AI 干活中（且用户此刻没在打字）：以柔和 220ms 节拍匀速轻敲
  const aiKeyboardTapping =
    hasKeyboard && running && !userKeyActive && !sleeping && !draggingDir && !pokeActive && !awaiting;
  useEffect(() => {
    if (!aiKeyboardTapping) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const id = window.setInterval(() => setAiTapPhase((p) => (p === 0 ? 1 : 0)), PET_AI_TAP_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [aiKeyboardTapping]);

  // 45s 无打字 / 无运行 / 无互动自动蜷起打盹；暖灯伴读或咖啡提神期间不犯困，但星月主动哄睡照常生效
  useEffect(() => {
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    const typingStarted = typing && !prevTypingRef.current;
    prevTypingRef.current = typing;
    const activeEvent = running || awaiting || Boolean(draggingDir) || pokeActive || userKeyActive || typingStarted;
    if (activeEvent) {
      if (idleSleeping || lullaby) {
        setIdleSleeping(false);
        setLullaby(false);
        if (!(hasKeyboard && userKeyActive)) {
          setWaking(true);
          if (wakeTimerRef.current) window.clearTimeout(wakeTimerRef.current);
          wakeTimerRef.current = window.setTimeout(() => setWaking(false), 900);
        }
      }
      return;
    }
    if (typing || lullaby || hasLamp || coffeeBoost) return;
    idleTimerRef.current = window.setTimeout(() => setIdleSleeping(true), PET_IDLE_SLEEP_MS);
    return () => {
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    };
  }, [typing, running, awaiting, draggingDir, pokeActive, userKeyActive, idleSleeping, lullaby, hasLamp, coffeeBoost, hasKeyboard]);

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

  // 气泡展开时点外部空白或按 Esc 立即收起，不干等倒计时；若刚双击完正等确认则立刻静默完成换装
  useEffect(() => {
    if (!bubble) return;
    const dismiss = () => {
      if (tapBurstRef.current.count >= 2) {
        settleDoubleTap({ silentBubble: true });
      } else {
        clearPendingTap();
      }
      setBubble(null);
    };
    const onDown = (e: MouseEvent) => {
      if (perchRef.current && !perchRef.current.contains(e.target as Node)) {
        dismiss();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bubble]);

  useEffect(
    () => () => {
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
      if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
      if (wakeTimerRef.current) window.clearTimeout(wakeTimerRef.current);
      if (bubbleTimerRef.current) window.clearTimeout(bubbleTimerRef.current);
      if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
      if (keyTapTimerRef.current) window.clearTimeout(keyTapTimerRef.current);
      if (coffeeTimerRef.current) window.clearTimeout(coffeeTimerRef.current);
      if (bloomTimerRef.current) window.clearTimeout(bloomTimerRef.current);
      if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
    },
    [],
  );

  function clearPendingTap() {
    if (tapTimerRef.current) {
      window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }
    tapBurstRef.current = INITIAL_TAP_BURST;
    pendingTapAtRef.current = 0;
  }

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

  function pulseHop(duration = 700) {
    setPokeSeq((n) => n + 1);
    setPokeActive(true);
    if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = window.setTimeout(() => setPokeActive(false), duration);
  }

  function switchStyle(next?: ComposerPetStyle, opts?: { silentBubble?: boolean }) {
    clearPendingTap();
    trackerRef.current = resetPokeCombo(trackerRef.current);
    const target = next ?? toggleComposerPetStyle(styleRef.current);
    setIdleSleeping(false);
    setLullaby(false);
    pulseHop();
    const reqId = ++styleReqRef.current;
    setPendingStyle({ target, from: useAppStore.getState().settings?.buddyStyle });
    void useAppStore
      .getState()
      .updateSettings({ buddyStyle: target })
      .catch(() => {})
      .finally(() => {
        if (styleReqRef.current === reqId) setPendingStyle(null);
      });
    if (!opts?.silentBubble) {
      showTip(`已换装为${composerPetLabel(target)}`);
    }
  }

  const prop: HabitatProp = manualProp ?? petHabitatProp(new Date().getHours());
  const nextProp = nextHabitatProp(equippedProp ?? prop);

  function cycleProp() {
    const next = nextHabitatProp(equippedProp ?? prop);
    if (equippedProp === "keyboard") {
      setUserKeyActive(false);
      if (keyTapTimerRef.current) window.clearTimeout(keyTapTimerRef.current);
    }
    if (equippedProp) setEquippedProp(null);
    if (idleSleeping) setIdleSleeping(false);
    if (lullaby) setLullaby(false);
    setManualProp(next);
    pulseHop();
    showTip(habitatPropLine(next));
  }

  function triggerPropReaction(target: HabitatProp) {
    reactionSeqRef.current += 1;
    setPropReaction({ prop: target, seq: reactionSeqRef.current });
    if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
    reactionTimerRef.current = window.setTimeout(() => setPropReaction(null), PET_PROP_REACTION_MS);
  }

  function applyPropToPet(droppedProp: HabitatProp) {
    const outcome = resolvePropDrop(droppedProp, style);
    if (outcome.wakeUp) {
      if (idleSleeping) setIdleSleeping(false);
      if (lullaby) setLullaby(false);
    }
    if (outcome.forceSleep) {
      if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
      if (coffeeTimerRef.current) window.clearTimeout(coffeeTimerRef.current);
      setPokeActive(false);
      setUserKeyActive(false);
      setCoffeeBoost(false);
      setLullaby(true);
      setIdleSleeping(true);
      triggerPropReaction("star");
      showTip(outcome.line, 4400);
      return;
    }

    if (outcome.equip) {
      setEquippedProp(outcome.equip);
      pulseHop(620);
      showTip(outcome.line, 4600);
      return;
    }

    if (outcome.effect === "coffee") {
      setCoffeeBoost(true);
      if (coffeeTimerRef.current) window.clearTimeout(coffeeTimerRef.current);
      coffeeTimerRef.current = window.setTimeout(() => setCoffeeBoost(false), PET_COFFEE_BOOST_MS);
      triggerPropReaction("coffee");
      pulseHop(820);
      showTip(outcome.line, 4400);
      return;
    }

    if (outcome.effect === "sprout") {
      setSproutBloomed(true);
      if (bloomTimerRef.current) window.clearTimeout(bloomTimerRef.current);
      bloomTimerRef.current = window.setTimeout(() => setSproutBloomed(false), PET_SPROUT_BLOOM_MS);
      triggerPropReaction("sprout");
      pulseHop(820);
      showTip(outcome.line, 4400);
    }
  }

  function unequipProp(target: EquippedProp) {
    setEquippedProp((cur) => (cur === target ? null : cur));
    if (target === "keyboard") {
      setUserKeyActive(false);
      if (keyTapTimerRef.current) window.clearTimeout(keyTapTimerRef.current);
    }
    setManualProp(target);
    pulseHop(500);
    showTip(target === "keyboard" ? "把机械小键盘收回桌角啦" : "暖色台灯已放回桌角", 2600);
  }

  function activateSuperFocus(now: number) {
    setIdleSleeping(false);
    setLullaby(false);
    trackerRef.current = {
      combo: 0,
      lastPokeAt: now,
      superFocusUntil: now + PET_SUPER_FOCUS_MS,
    };
    pulseHop(950);
    setSuperFocus(true);
    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => setSuperFocus(false), PET_SUPER_FOCUS_MS);
    showTip(
      composerPetLine(lineIdxRef.current++, {
        style: styleRef.current,
        superFocus: true,
        effortHigh: effortHighRef.current,
      }),
    );
  }

  function settleSingleTap(tapAt: number) {
    tapTimerRef.current = null;
    tapBurstRef.current = INITIAL_TAP_BURST;
    pendingTapAtRef.current = 0;
    const { tracker, triggeredSuperFocus } = nextPokeState(trackerRef.current, tapAt);
    trackerRef.current = tracker;
    if (triggeredSuperFocus) {
      activateSuperFocus(tapAt);
    }
  }

  function settleDoubleTap(opts?: { silentBubble?: boolean }) {
    tapTimerRef.current = null;
    tapBurstRef.current = INITIAL_TAP_BURST;
    pendingTapAtRef.current = 0;
    switchStyle(undefined, opts);
  }

  function schedulePendingSingleTap(tapAt: number) {
    if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
    pendingTapAtRef.current = tapAt;
    tapTimerRef.current = window.setTimeout(() => settleSingleTap(tapAt), PET_TAP_BURST_MS);
  }

  function schedulePendingDoubleTap() {
    if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
    pendingTapAtRef.current = 0;
    tapTimerRef.current = window.setTimeout(() => settleDoubleTap(), PET_TAP_BURST_MS);
  }

  function handlePetTap(now: number, downAt: number) {
    const wokeFromSleep = idleSleeping || lullaby;
    if (idleSleeping) setIdleSleeping(false);
    if (lullaby) setLullaby(false);
    const { burst, action } = advanceTapBurst(tapBurstRef.current, now, downAt);
    tapBurstRef.current = burst;
    if (action === "triple") {
      if (tapTimerRef.current) {
        window.clearTimeout(tapTimerRef.current);
        tapTimerRef.current = null;
      }
      pendingTapAtRef.current = 0;
      activateSuperFocus(now);
      return;
    }
    if (action === "pending-double") {
      // 第二下先暂缓换装 240ms 以区分急速三连击，且绝不计入点戳连击，避免双击换装误触发光
      schedulePendingDoubleTap();
      return;
    }
    pulseHop(950);
    showTip(
      composerPetLine(lineIdxRef.current++, {
        style: styleRef.current,
        superFocus: false,
        effortHigh: effortHighRef.current,
        idleWoke: wokeFromSleep,
      }),
    );
    schedulePendingSingleTap(now);
  }

  function handleNativeDoubleClick() {
    const now = Date.now();
    const { burst, resolution } = resolveNativeDoubleClick(tapBurstRef.current, now);
    tapBurstRef.current = burst;
    if (resolution === "already-pending") return;
    if (resolution === "promote-double") {
      schedulePendingDoubleTap();
      return;
    }
    switchStyle();
  }

  function triggerPoke() {
    clearPendingTap();
    const now = Date.now();
    const wokeFromSleep = idleSleeping || lullaby;
    if (idleSleeping) setIdleSleeping(false);
    if (lullaby) setLullaby(false);
    const { tracker, triggeredSuperFocus } = nextPokeState(trackerRef.current, now);
    trackerRef.current = tracker;
    pulseHop(950);

    if (triggeredSuperFocus) {
      setSuperFocus(true);
      if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = window.setTimeout(() => setSuperFocus(false), PET_SUPER_FOCUS_MS);
    }

    showTip(
      composerPetLine(lineIdxRef.current++, {
        style: styleRef.current,
        superFocus: triggeredSuperFocus,
        effortHigh: effortHighRef.current,
        idleWoke: wokeFromSleep,
      }),
    );
  }

  const keyboardTapping = hasKeyboard && (userKeyActive || (running && !sleeping));
  const typingFrame = userKeyActive ? tapStep % 2 : aiTapPhase;
  const pose = resolveComposerPetPose({
    draggingDir,
    propHovering: Boolean(propDrag?.overPet),
    pokeActive,
    waking,
    awaiting,
    running,
    typing: typing && !lullaby,
    keyboardTapping,
    hasKeyboard,
    idleSleeping: sleeping,
  });

  const activeTapSide = pose === "typing" ? keyboardTapSide(typingFrame) : null;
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
      data-pet-keyboard={hasKeyboard ? "1" : undefined}
      data-pet-lamp={hasLamp ? "1" : undefined}
      data-pet-coffee={coffeeBoost ? "1" : undefined}
      data-pet-bloomed={sproutBloomed ? "1" : undefined}
      data-pet-tapping={activeTapSide ?? undefined}
      className="ccode-composer-pet"
    >
      {/* 宠物本体单元（随拖拽水平漫步，携带气泡与已装备的小键盘 / 暖灯） */}
      <div className="ccode-pet-unit" style={{ transform: `translate3d(${offsetX}px, 0, 0)` }}>
        {/* 带尖角迷你对话气泡：悬停暂停倒计时，点空白或 Esc 立刻收起 */}
        {bubble && !yielding && (
          <div
            role="status"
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
            <div className="mt-1.5 flex flex-wrap items-center gap-1 border-t border-hairline/75 pt-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  switchStyle();
                }}
                className="ccode-pet-action"
              >
                <ArrowLeftRight size={11.5} strokeWidth={1.75} aria-hidden="true" />
                <span>换{style === "cat" ? "小桌机" : "黑猫"}</span>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  cycleProp();
                }}
                title={`切换到${habitatPropLabel(nextProp)}`}
                className="ccode-pet-action"
              >
                <Sparkles size={11.5} strokeWidth={1.75} aria-hidden="true" />
                <span>换摆件</span>
              </button>
              {hasKeyboard && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    unequipProp("keyboard");
                  }}
                  className="ccode-pet-action"
                >
                  <Undo2 size={11.5} strokeWidth={1.75} aria-hidden="true" />
                  <span>收键盘</span>
                </button>
              )}
              {hasLamp && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    unequipProp("lamp");
                  }}
                  className="ccode-pet-action"
                >
                  <Undo2 size={11.5} strokeWidth={1.75} aria-hidden="true" />
                  <span>收台灯</span>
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
                  <CornerUpRight size={11.5} strokeWidth={1.75} aria-hidden="true" />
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
                  <EyeOff size={11.5} strokeWidth={1.75} aria-hidden="true" />
                  <span>隐藏</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* 拖拽摆件悬停在宠物附近时的轻盈投放提示 */}
        {propDrag?.overPet && !yielding && (
          <span aria-hidden="true" className="ccode-pet-drop-cue">
            松手递给它
          </span>
        )}

        {/* 可点戳 + 可沿框拖拽散步的宠物本体（保持为容器内第一个 role="button" 与第一枚像素 SVG） */}
        <div
          ref={actorRef}
          role="button"
          tabIndex={yielding ? -1 : 0}
          aria-label={`输入框栖息宠物：${composerPetLabel(style)}，单击互动，双击换装，按住可沿框散步`}
          title={`${composerPetLabel(style)} · 单击互动 · 连点 3 下极光共振 · 双击换装 · 拖动散步`}
          data-pet-style={style}
          data-has-keyboard={hasKeyboard && !draggingDir ? "1" : undefined}
          className={`ccode-pet-actor ${pokeActive ? "is-hopping" : ""} ${draggingDir ? "is-dragging" : ""} ${propDrag?.overPet ? "is-receiving" : ""}`}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              triggerPoke();
            }
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            handleNativeDoubleClick();
          }}
          onPointerDown={(e) => {
            if (e.button !== 0 || yielding) return;
            const now = Date.now();
            if (tapTimerRef.current !== null && tapBurstRef.current.count > 0) {
              const gap = now - tapBurstRef.current.lastTapAt;
              if (gap > PET_TAP_BURST_MS) {
                if (tapBurstRef.current.count >= 2) {
                  settleDoubleTap();
                } else {
                  settleSingleTap(pendingTapAtRef.current || tapBurstRef.current.lastTapAt);
                }
              } else {
                // 指针按下落入连击窗口时先暂挂结清计时器，避免按住鼠标期间提前触发
                window.clearTimeout(tapTimerRef.current);
                tapTimerRef.current = null;
              }
            }
            const parentWidth = perchRef.current?.parentElement?.clientWidth ?? 520;
            dragRef.current = {
              pointerId: e.pointerId,
              startClientX: e.clientX,
              startOffset: offsetX,
              lastClientX: e.clientX,
              maxShift: Math.max(0, parentWidth - 110),
              moved: false,
              downAt: now,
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
              clearPendingTap();
              trackerRef.current = resetPokeCombo(trackerRef.current);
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
            const downAt = d.downAt;
            dragRef.current = null;
            setDraggingDir(null);
            e.currentTarget.releasePointerCapture?.(e.pointerId);
            if (wasDrag) {
              clearPendingTap();
              trackerRef.current = resetPokeCombo(trackerRef.current);
              setOffsetX((cur) => snapPetOffsetX(cur));
            } else {
              handlePetTap(Date.now(), downAt);
            }
          }}
          onPointerCancel={() => {
            dragRef.current = null;
            setDraggingDir(null);
            clearPendingTap();
          }}
        >
          {showSparkle && (
            <span aria-hidden="true" className="ccode-pet-sparkle">
              ✦
            </span>
          )}
          {coffeeBoost && !sleeping && !showSparkle && (
            <span aria-hidden="true" className="ccode-pet-coffee-steam">
              <svg className="ccode-pixel-art block" width="8" height="8" viewBox="0 0 4 4">
                <rect x="1" y="0" width="1" height="2" fill="var(--color-mesa-amber)" />
                <rect x="3" y="1" width="1" height="2" fill="var(--ccode-buddy-amber-hi)" />
              </svg>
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
            frameOverride={pose === "typing" ? typingFrame : null}
            tight
            motion="lively"
            pokeable={false}
          />
        </div>

        {/* 装备在身前的迷你机械小键盘（随黑猫 / 小桌机同步起伏，点一下收回归位） */}
        {hasKeyboard && !draggingDir && (
          <button
            type="button"
            data-pet-equipped="keyboard"
            data-pet-style={style}
            data-tap-side={activeTapSide ?? undefined}
            aria-label="已装备机械小键盘，点击收回桌角"
            title="机械小键盘 · 打字或 AI 干活时跟着敲 · 点一下收回桌角"
            disabled={yielding}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              unequipProp("keyboard");
            }}
            className="ccode-pet-equipped-kbd"
          >
            {activeTapSide && (
              <span
                key={`${userKeyActive ? tapStep : aiTapPhase}-${activeTapSide}`}
                aria-hidden="true"
                data-side={activeTapSide}
                className="ccode-pet-key-glint"
              />
            )}
            <EquippedKeyboardSvg tapSide={activeTapSide} />
          </button>
        )}

        {/* 装备在身旁的暖色台灯（柔和暖光伴读，阻止自动打盹；点一下收回桌角） */}
        {hasLamp && !draggingDir && (
          <button
            type="button"
            data-pet-equipped="lamp"
            data-dim={sleeping ? "1" : undefined}
            aria-label="暖色台灯伴读中，点击收回桌角"
            title="暖色台灯伴读中（不自动打盹）· 点一下收回桌角"
            disabled={yielding}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              unequipProp("lamp");
            }}
            className="ccode-pet-equipped-lamp"
          >
            <span aria-hidden="true" className="ccode-pet-lamp-beam" />
            <HabitatPropSvg prop="lamp" />
          </button>
        )}

        {/* 即时摆件递送动效（喝咖啡 / 绿植开花 / 星月哄睡） */}
        {propReaction && !draggingDir && <PropReactionOverlay prop={propReaction.prop} seq={propReaction.seq} />}
      </div>

      {/* 桌角微道具：单击切换花样，按住拖到宠物身上触发专属互动；已把键盘/台灯递给宠物时桌角留空不再另出摆件 */}
      {showDeskProp && (
        <button
          type="button"
          data-pet-prop={prop}
          data-bloomed={prop === "sprout" && sproutBloomed ? "1" : undefined}
          data-dragging={propDrag ? "1" : undefined}
          aria-label={`桌角摆件：${habitatPropLabel(prop)}，点击切换，按住拖给宠物互动`}
          title={`${habitatPropLabel(prop)} · 点击换摆件 · 按住拖给宠物互动`}
          disabled={yielding}
          onPointerDown={(e) => {
            if (e.button !== 0 || yielding) return;
            e.stopPropagation();
            propDragRef.current = {
              pointerId: e.pointerId,
              prop,
              startX: e.clientX,
              startY: e.clientY,
              moved: false,
            };
            e.currentTarget.setPointerCapture?.(e.pointerId);
          }}
          onPointerMove={(e) => {
            const d = propDragRef.current;
            if (!d || d.pointerId !== e.pointerId) return;
            const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
            if (!d.moved && dist >= PET_DRAG_THRESHOLD_PX) {
              d.moved = true;
              setBubble(null);
            }
            if (!d.moved) return;
            const rect = actorRef.current?.getBoundingClientRect();
            const overPet = rect ? isPointNearPet(e.clientX, e.clientY, rect) : false;
            setPropDrag({
              prop: d.prop,
              clientX: e.clientX,
              clientY: e.clientY,
              overPet,
            });
          }}
          onPointerUp={(e) => {
            const d = propDragRef.current;
            if (!d || d.pointerId !== e.pointerId) return;
            const wasDrag = d.moved;
            propDragRef.current = null;
            e.currentTarget.releasePointerCapture?.(e.pointerId);
            setPropDrag(null);
            if (!wasDrag) return;
            suppressPropClickRef.current = true;
            window.setTimeout(() => {
              suppressPropClickRef.current = false;
            }, 0);
            const rect = actorRef.current?.getBoundingClientRect();
            const overPet = rect ? isPointNearPet(e.clientX, e.clientY, rect) : false;
            if (overPet) applyPropToPet(d.prop);
          }}
          onPointerCancel={() => {
            propDragRef.current = null;
            setPropDrag(null);
          }}
          onClick={(e) => {
            e.stopPropagation();
            if (suppressPropClickRef.current) {
              suppressPropClickRef.current = false;
              return;
            }
            cycleProp();
          }}
          className="ccode-pet-prop-btn"
        >
          <HabitatPropSvg prop={prop} bloomed={prop === "sprout" && sproutBloomed} />
        </button>
      )}

      {/* 拖拽摆件时随指针浮起的清晰像素影子 */}
      {propDrag && !yielding && (
        <div
          aria-hidden="true"
          data-pet-prop-ghost={propDrag.prop}
          data-over-pet={propDrag.overPet ? "1" : undefined}
          className={`ccode-pet-prop-ghost ${propDrag.overPet ? "is-over-pet" : ""}`}
          style={{ left: propDrag.clientX, top: propDrag.clientY }}
        >
          <HabitatPropSvg prop={propDrag.prop} bloomed={propDrag.prop === "sprout" && sproutBloomed} />
        </div>
      )}
    </div>
  );
}
