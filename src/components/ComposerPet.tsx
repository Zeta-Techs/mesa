import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import MesaBuddy from "./MesaBuddy";
import ComposerPetMenu from "./ComposerPetMenu";
import {
  EquippedKeyboardSvg,
  HabitatPropSvg,
  PetOutcomeBadge,
  PropReactionOverlay,
} from "./ComposerPetArt";
import type { EffortTone } from "../effort-depth";
import {
  INITIAL_KEY_BURST, INITIAL_POKE_TRACKER,
  PET_AI_TAP_INTERVAL_MS, PET_COFFEE_BOOST_MS, PET_DONE_REACTION_MS,
  PET_DRAG_THRESHOLD_PX, PET_KEY_SPARK_MS, PET_KEY_TAP_HOLD_MS,
  PET_OOPS_REACTION_MS, PET_PEEK_MS, PET_PROP_REACTION_MS,
  PET_SPROUT_BLOOM_MS, PET_STRETCH_MS, PET_STROLL_LEG_MS,
  PET_STROLL_PAUSE_MS, PET_SUPER_FOCUS_MS,
  clampPetOffsetX, composerPetLabel, composerPetStyleFor,
  computePropRunDurationMs, habitatPropAction, habitatPropLabel, isPointNearPet,
  keyboardTapSide, nextAutonomousDelayMs, nextKeyBurstState, nextPokeState,
  pickAutonomousAction, resetPokeCombo, resolveAutoHabitatProp,
  resolveComposerPetPose, resolvePetIdleSleepMs, resolvePropDrop,
  resolveRunEndOutcome, shouldPetFetchProp, snapPetOffsetX,
  toggleComposerPetStyle,
  type ComposerPetStyle, type HabitatProp,
  type KeyBurstTracker, type PetOutcomeKind, type PokeTracker,
} from "../composer-pet";
import { getPetDesk, subscribePetDesk, updatePetDesk } from "../composer-pet-desk";
import { useAppStore } from "../store";

/** 小桌机头顶晶体随思考档位同步变色，和滑块与棱镜边保持同一套光学语义 */
const BOT_CRYSTAL_BY_TONE: Record<EffortTone, string> = {
  default: "#8dbdff",
  low: "#2dd4bf",
  medium: "#60a5fa",
  high: "#a78bfa",
  extra: "#e879f9",
};

/** 宠物与桌角摆件加右边距占掉的宽度：沿框最多能走到「框宽减去它」 */
const PET_RESERVED_WIDTH_PX = 110;
/** 离左端不足这么远时，右键菜单改为左对齐 */
const PET_MENU_ALIGN_LEFT_PX = 140;

/**
 * 输入框右上沿边栖息互动宠物（纯像素动作 + 右键精简菜单）：
 * - 复刻像素黑猫与像素小桌机，坐落在输入框顶边右侧；
 * - 操作只有三种：点宠物逗它（连点 3 下极光共振、按住沿框散步），点摆件递给它（也可拖过去），右键换东西；均不弹对话气泡窗；
 * - 任务结果纯像素情绪：发送瞬间抬头探望、AI 刚答完轻蹦闪像素 ✓、报错/限流飞机耳闪琥珀 !；
 * - 空闲 2–3 分钟偶发一次克制的原地伸懒腰或沿框顶短距离溜达再归位（任何输入/运行/退让立刻让位）；
 * - 装备小键盘高速连敲偶发蹦出像素火星；深夜 23:00–05:59 活跃写稿/跑任务且未手动挑摆件时自动切暖色台灯陪读；
 * - 右键宠物或摆件呼出精简菜单（ComposerPetMenu）；选的摆件、装备和位置记在 composer-pet-desk.ts，几个输入框共用；
 * - 常规时段 10 分钟长时间无工作才打盹、深夜 23:00–05:59 闲置 2 分钟小憩，用户回到窗口/切回聊天/换会话即刻醒来；展开菜单或有弹条时自动淡退让位，看用量时只有被拖离右角（会挡住刻度尺）才淡退。
 */
export default function ComposerPet({
  typing = false,
  keyBeat = 0,
  sendBeat = 0,
  running = false,
  awaiting = false,
  failedKey = null,
  effortTone = null,
  yielding: yieldingRequested = false,
  meterActive = false,
  onDisable,
}: {
  typing?: boolean;
  /** 输入框每次敲字递增，驱动装备小键盘时的跟手交替拍键、连敲火星与睡醒唤醒 */
  keyBeat?: number;
  /** 用户发出消息时递增，触发宠物短暂抬头探望 */
  sendBeat?: number;
  running?: boolean;
  awaiting?: boolean;
  /** 当前运行失败 / 限流 / 发送出错的稳定标识（变化时触发 2.2s oops 情绪反馈） */
  failedKey?: string | null;
  effortTone?: EffortTone | null;
  yielding?: boolean;
  /** 输入框上方正亮着用量刻度尺：右角已给宠物留了位，只有被拖走的宠物才需要让 */
  meterActive?: boolean;
  onDisable?: () => void;
}) {
  const storeBuddyStyle = useAppStore((s) => s.settings?.buddyStyle);
  const appPage = useAppStore((s) => s.page);
  const activeTabId = useAppStore((s) => s.terminalActiveTabId);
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

  const perchRef = useRef<HTMLDivElement>(null);
  const actorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const desk = useSyncExternalStore(subscribePetDesk, getPetDesk, getPetDesk);
  const equippedProp = desk.equipped;
  const [maxShift, setMaxShift] = useState(Number.POSITIVE_INFINITY);
  const [dragOffsetX, setDragOffsetX] = useState<number | null>(null);
  const offsetX = dragOffsetX ?? clampPetOffsetX(desk.offsetX, maxShift);
  const awayFromProp = shouldPetFetchProp(offsetX);
  const yielding = yieldingRequested || (meterActive && awayFromProp);
  const [roamOffsetX, setRoamOffsetX] = useState(0);
  const [autoWalkDir, setAutoWalkDir] = useState<"left" | "right" | null>(null);
  const [stretching, setStretching] = useState(false);
  const [draggingDir, setDraggingDir] = useState<"left" | "right" | null>(null);
  const [pokeSeq, setPokeSeq] = useState(0);
  const [pokeActive, setPokeActive] = useState(false);
  const [outcome, setOutcome] = useState<{ kind: PetOutcomeKind; seq: number } | null>(null);
  const [waking, setWaking] = useState(false);
  const [idleSleeping, setIdleSleeping] = useState(false);
  const [lullaby, setLullaby] = useState(false);
  const [wakeNonce, setWakeNonce] = useState(0);
  const [superFocus, setSuperFocus] = useState(false);
  const [auroraPhase, setAuroraPhase] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [userKeyActive, setUserKeyActive] = useState(false);
  const [tapStep, setTapStep] = useState(0);
  const [keySpark, setKeySpark] = useState<{ seq: number; side: "left" | "right" } | null>(null);
  const [aiTapPhase, setAiTapPhase] = useState(0);
  const [coffeeBoost, setCoffeeBoost] = useState(false);
  const [sproutBloomed, setSproutBloomed] = useState(false);
  const [propReaction, setPropReaction] = useState<{ prop: HabitatProp; seq: number } | null>(null);
  const [fetchingProp, setFetchingProp] = useState<{ prop: HabitatProp; durationMs: number } | null>(null);
  const [propDrag, setPropDrag] = useState<{
    prop: HabitatProp;
    clientX: number;
    clientY: number;
    overPet: boolean;
  } | null>(null);

  const trackerRef = useRef<PokeTracker>(INITIAL_POKE_TRACKER);
  const keyBurstRef = useRef<KeyBurstTracker>(INITIAL_KEY_BURST);
  const tapStepRef = useRef(0);
  const styleReqRef = useRef(0);
  const prevKeyBeatRef = useRef(keyBeat);
  const prevSendBeatRef = useRef(sendBeat);
  const prevRunningRef = useRef(running);
  const prevFailedKeyRef = useRef<string | null>(failedKey ?? null);
  const prevTypingRef = useRef(typing);
  const prevPageRef = useRef(appPage);
  const prevTabIdRef = useRef(activeTabId);
  const sleepingRef = useRef(false);
  const reactionSeqRef = useRef(0);
  const outcomeSeqRef = useRef(0);
  const sparkSeqRef = useRef(0);
  const suppressPropClickRef = useRef(false);
  const pokeTimerRef = useRef<number | null>(null);
  const outcomeTimerRef = useRef<number | null>(null);
  const sparkTimerRef = useRef<number | null>(null);
  const wakeTimerRef = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const autonomousTimerRef = useRef<number | null>(null);
  const strollTimersRef = useRef<number[]>([]);
  const keyTapTimerRef = useRef<number | null>(null);
  const coffeeTimerRef = useRef<number | null>(null);
  const bloomTimerRef = useRef<number | null>(null);
  const reactionTimerRef = useRef<number | null>(null);
  const fetchTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startOffset: number;
    offset: number;
    lastClientX: number;
    moved: boolean;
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
  sleepingRef.current = sleeping;

  // 输入框宽度变了就重算能走多远：记住的位置在窄窗口里自动收拢，变宽后回到原处
  useLayoutEffect(() => {
    const parent = perchRef.current?.parentElement;
    if (!parent) return;
    const measure = () => setMaxShift(Math.max(0, (parent.clientWidth || 520) - PET_RESERVED_WIDTH_PX));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    return () => ro.disconnect();
  }, []);

  // 键盘收走（可能是在另一个输入框里收的）：停掉跟敲与火星
  useEffect(() => {
    if (hasKeyboard) return;
    setUserKeyActive(false);
    setKeySpark(null);
    keyBurstRef.current = INITIAL_KEY_BURST;
    if (keyTapTimerRef.current) window.clearTimeout(keyTapTimerRef.current);
    if (sparkTimerRef.current) window.clearTimeout(sparkTimerRef.current);
  }, [hasKeyboard]);

  function wakeFromUserOpen() {
    if (sleepingRef.current) {
      setIdleSleeping(false);
      setLullaby(false);
      setWaking(true);
      if (wakeTimerRef.current) window.clearTimeout(wakeTimerRef.current);
      wakeTimerRef.current = window.setTimeout(() => setWaking(false), 900);
    }
    setWakeNonce((n) => n + 1);
  }

  // 用户重新打开 / 切回 Mesa 窗口时立刻从打盹醒来并重算闲置计时
  useEffect(() => {
    const onFocus = () => wakeFromUserOpen();
    const onVisibility = () => {
      if (document.visibilityState === "visible") wakeFromUserOpen();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // 从其他页面切回对话页或切换会话时立刻醒来并重算闲置计时
  useEffect(() => {
    const returnedToChat = appPage === "terminal" && prevPageRef.current !== "terminal";
    const switchedTab = activeTabId !== prevTabIdRef.current;
    prevPageRef.current = appPage;
    prevTabIdRef.current = activeTabId;
    if (returnedToChat || switchedTab) wakeFromUserOpen();
  }, [appPage, activeTabId]);

  function stopPropFetch() {
    if (fetchTimerRef.current) { window.clearTimeout(fetchTimerRef.current); fetchTimerRef.current = null; }
    setFetchingProp(null);
  }
  function stopAutonomousMotion() {
    if (autonomousTimerRef.current) { window.clearTimeout(autonomousTimerRef.current); autonomousTimerRef.current = null; }
    strollTimersRef.current.forEach((id) => window.clearTimeout(id));
    strollTimersRef.current = [];
    setStretching(false);
    setAutoWalkDir(null);
    setRoamOffsetX(0);
  }

  function triggerOutcome(kind: PetOutcomeKind) {
    stopAutonomousMotion();
    setIdleSleeping(false);
    setLullaby(false);
    outcomeSeqRef.current += 1;
    setOutcome({ kind, seq: outcomeSeqRef.current });
    const ms =
      kind === "peek"
        ? PET_PEEK_MS
        : kind === "done"
          ? PET_DONE_REACTION_MS
          : PET_OOPS_REACTION_MS;
    if (outcomeTimerRef.current) window.clearTimeout(outcomeTimerRef.current);
    outcomeTimerRef.current = window.setTimeout(() => setOutcome(null), ms);
  }

  // 退让态激活时收掉未松手的摆件拖拽影子、右键菜单与自主小动作
  useEffect(() => {
    if (!yielding) return;
    propDragRef.current = null;
    setPropDrag(null);
    setMenuOpen(false);
    stopPropFetch();
    stopAutonomousMotion();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yielding]);

  // 每次真实敲字：立刻唤醒小憩、让位自主小动作；装备小键盘时跟手交替拍键，高速连敲偶发蹦出像素火星
  useEffect(() => {
    if (keyBeat === prevKeyBeatRef.current) return;
    prevKeyBeatRef.current = keyBeat;
    stopAutonomousMotion();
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
      const nextStep = tapStepRef.current + 1;
      tapStepRef.current = nextStep;
      setTapStep(nextStep);
      setUserKeyActive(true);
      if (keyTapTimerRef.current) window.clearTimeout(keyTapTimerRef.current);
      keyTapTimerRef.current = window.setTimeout(() => setUserKeyActive(false), PET_KEY_TAP_HOLD_MS);

      const { tracker, emitSpark } = nextKeyBurstState(keyBurstRef.current, Date.now());
      keyBurstRef.current = tracker;
      if (emitSpark && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        sparkSeqRef.current += 1;
        setKeySpark({ seq: sparkSeqRef.current, side: keyboardTapSide(nextStep) });
        if (sparkTimerRef.current) window.clearTimeout(sparkTimerRef.current);
        sparkTimerRef.current = window.setTimeout(() => setKeySpark(null), PET_KEY_SPARK_MS);
      }
    }
  }, [keyBeat, hasKeyboard, idleSleeping, lullaby, pokeActive]);

  // 发送瞬间：宠物短暂向上探头「瞄一眼」刚发出的消息
  useEffect(() => {
    if (sendBeat === prevSendBeatRef.current) return;
    prevSendBeatRef.current = sendBeat;
    triggerOutcome("peek");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendBeat]);

  // 任务完成 / 运行报错或限流：纯像素轻蹦闪 ✓ 或飞机耳闪琥珀 !
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = running;
    const prevFailed = prevFailedKeyRef.current;
    const curFailed = failedKey ?? null;
    prevFailedKeyRef.current = curFailed;

    if (curFailed && curFailed !== prevFailed) {
      triggerOutcome("oops");
      return;
    }
    const endKind = resolveRunEndOutcome(wasRunning, running, Boolean(curFailed), awaiting);
    if (endKind) {
      triggerOutcome(endKind);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, awaiting, failedKey]);

  // 装备小键盘 + AI 干活中（且用户此刻没在打字）：以柔和 220ms 节拍匀速轻敲
  const aiKeyboardTapping =
    hasKeyboard && running && !userKeyActive && !sleeping && !draggingDir && !pokeActive && !awaiting;
  useEffect(() => {
    if (!aiKeyboardTapping) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const id = window.setInterval(() => setAiTapPhase((p) => (p === 0 ? 1 : 0)), PET_AI_TAP_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [aiKeyboardTapping]);

  // 常规时段 10 分钟无工作才打盹，深夜（23:00–05:59）空闲 2 分钟小憩；暖灯伴读或咖啡提神期间不犯困
  useEffect(() => {
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    const typingStarted = typing && !prevTypingRef.current;
    prevTypingRef.current = typing;
    const activeEvent =
      running || awaiting || Boolean(draggingDir) || Boolean(fetchingProp) || pokeActive || userKeyActive || typingStarted || Boolean(outcome);
    if (activeEvent) {
      if (idleSleeping || lullaby) {
        setIdleSleeping(false);
        setLullaby(false);
        if (!(hasKeyboard && userKeyActive) && !outcome) {
          setWaking(true);
          if (wakeTimerRef.current) window.clearTimeout(wakeTimerRef.current);
          wakeTimerRef.current = window.setTimeout(() => setWaking(false), 900);
        }
      }
      return;
    }
    if (typing || lullaby || hasLamp || coffeeBoost || idleSleeping || yielding) return;
    const sleepDelay = resolvePetIdleSleepMs(new Date().getHours());
    idleTimerRef.current = window.setTimeout(() => setIdleSleeping(true), sleepDelay);
    return () => {
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    };
  }, [
    typing,
    running,
    awaiting,
    draggingDir,
    fetchingProp,
    pokeActive,
    userKeyActive,
    outcome,
    idleSleeping,
    lullaby,
    hasLamp,
    coffeeBoost,
    hasKeyboard,
    yielding,
    wakeNonce,
  ]);

  // 极低频自主小动作（清醒空闲每 2–3 分钟偶发伸懒腰或沿框顶溜达几步再回右角；打盹期间安睡、任何真实交互立即让位）
  const autonomousBusy =
    running || awaiting || Boolean(draggingDir) || Boolean(fetchingProp) || pokeActive ||
    userKeyActive || yielding || meterActive || menuOpen || Boolean(propDrag) || superFocus || Boolean(outcome) || sleeping;
  useEffect(() => {
    if (autonomousBusy) {
      stopAutonomousMotion();
      return;
    }
    if (stretching || autoWalkDir || roamOffsetX !== 0) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const delay = nextAutonomousDelayMs(Math.random());
    autonomousTimerRef.current = window.setTimeout(() => {
      autonomousTimerRef.current = null;
      const action = pickAutonomousAction(Math.random(), {
        canStroll: offsetX === 0 && !hasKeyboard && !hasLamp,
        maxShift,
      });
      setIdleSleeping(false);
      if (action.kind === "stretch") {
        setStretching(true);
        const endId = window.setTimeout(() => {
          setStretching(false);
          strollTimersRef.current = [];
        }, PET_STRETCH_MS);
        strollTimersRef.current = [endId];
        return;
      }
      // 慢走出去 -> 停顿观望 -> 慢走回右角
      setAutoWalkDir("left");
      setRoamOffsetX(-action.shiftPx);
      const pauseId = window.setTimeout(() => {
        setAutoWalkDir(null);
      }, PET_STROLL_LEG_MS);
      const returnId = window.setTimeout(() => {
        setAutoWalkDir("right");
        setRoamOffsetX(0);
      }, PET_STROLL_LEG_MS + PET_STROLL_PAUSE_MS);
      const doneId = window.setTimeout(() => {
        setAutoWalkDir(null);
        strollTimersRef.current = [];
      }, PET_STROLL_LEG_MS * 2 + PET_STROLL_PAUSE_MS);
      strollTimersRef.current = [pauseId, returnId, doneId];
    }, delay);
    return () => {
      if (autonomousTimerRef.current) {
        window.clearTimeout(autonomousTimerRef.current);
        autonomousTimerRef.current = null;
      }
    };
  }, [autonomousBusy, stretching, autoWalkDir, roamOffsetX, offsetX, maxShift, hasKeyboard, hasLamp]);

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

  // 右键菜单展开时点菜单外区域或按 Esc 立即收起
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (e.button === 2 && perchRef.current?.contains(e.target as Node)) return;
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  useEffect(
    () => () => {
      [pokeTimerRef, outcomeTimerRef, sparkTimerRef, wakeTimerRef, focusTimerRef, idleTimerRef, autonomousTimerRef, keyTapTimerRef, coffeeTimerRef, bloomTimerRef, reactionTimerRef, fetchTimerRef]
        .forEach((r) => { if (r.current) window.clearTimeout(r.current); });
      strollTimersRef.current.forEach((id) => window.clearTimeout(id));
    },
    [],
  );

  function pulseHop(duration = 700) {
    setPokeSeq((n) => n + 1);
    setPokeActive(true);
    if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = window.setTimeout(() => setPokeActive(false), duration);
  }

  function switchStyle() {
    const target = toggleComposerPetStyle(styleRef.current);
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
  }

  const autoHabitat = resolveAutoHabitatProp(new Date().getHours(), typing || running || userKeyActive);
  const prop: HabitatProp = desk.prop ?? autoHabitat.prop;
  const lateNightLampActive = desk.prop === null && equippedProp === null && autoHabitat.lateNightLamp;

  function callPetToProp(target: HabitatProp) {
    stopAutonomousMotion();
    stopPropFetch();
    setMenuOpen(false);
    setIdleSleeping(false);
    setLullaby(false);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      updatePetDesk({ offsetX: 0 });
      applyPropToPet(target);
      return;
    }
    const durationMs = computePropRunDurationMs(offsetX);
    setFetchingProp({ prop: target, durationMs });
    fetchTimerRef.current = window.setTimeout(() => {
      fetchTimerRef.current = null;
      setFetchingProp(null);
      updatePetDesk({ offsetX: 0 });
      applyPropToPet(target);
    }, durationMs);
  }

  /** 菜单里挑一件放到桌角（null = 按时段自动换）；身上装着的先收回来 */
  function pickProp(next: HabitatProp | null) {
    if (idleSleeping) setIdleSleeping(false);
    if (lullaby) setLullaby(false);
    updatePetDesk({ prop: next, equipped: null });
    pulseHop();
  }

  /** 点一下桌角摆件：递给宠物；它被拖远了就先跑回来，已经睡着时再点星月是叫醒它 */
  function handPropToPet() {
    if (awayFromProp) {
      callPetToProp(prop);
      return;
    }
    if (prop === "star" && sleeping) {
      setIdleSleeping(false);
      setLullaby(false);
      pulseHop();
      return;
    }
    applyPropToPet(prop);
  }

  function triggerPropReaction(target: HabitatProp) {
    reactionSeqRef.current += 1;
    setPropReaction({ prop: target, seq: reactionSeqRef.current });
    if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
    reactionTimerRef.current = window.setTimeout(() => setPropReaction(null), PET_PROP_REACTION_MS);
  }

  function applyPropToPet(droppedProp: HabitatProp) {
    const outcome = resolvePropDrop(droppedProp);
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
      return;
    }

    if (outcome.equip) {
      updatePetDesk({ equipped: outcome.equip });
      pulseHop(620);
      return;
    }

    if (outcome.effect === "coffee") {
      setCoffeeBoost(true);
      if (coffeeTimerRef.current) window.clearTimeout(coffeeTimerRef.current);
      coffeeTimerRef.current = window.setTimeout(() => setCoffeeBoost(false), PET_COFFEE_BOOST_MS);
      triggerPropReaction("coffee");
      pulseHop(820);
      return;
    }

    if (outcome.effect === "sprout") {
      setSproutBloomed(true);
      if (bloomTimerRef.current) window.clearTimeout(bloomTimerRef.current);
      bloomTimerRef.current = window.setTimeout(() => setSproutBloomed(false), PET_SPROUT_BLOOM_MS);
      triggerPropReaction("sprout");
      pulseHop(820);
    }
  }

  function unequipProp() {
    updatePetDesk({ equipped: null });
    pulseHop(500);
  }

  /** 拖完把位置记下来（贴近右角自动归位）；没拖动过则什么都不改 */
  function finishPetDrag() {
    const d = dragRef.current;
    dragRef.current = null;
    setDraggingDir(null);
    setDragOffsetX(null);
    if (d?.moved) updatePetDesk({ offsetX: snapPetOffsetX(d.offset) });
  }

  function triggerPoke() {
    const now = Date.now();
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
  }

  const keyboardTapping = hasKeyboard && (userKeyActive || (running && !sleeping));
  const typingFrame = userKeyActive ? tapStep % 2 : aiTapPhase;
  const pose = resolveComposerPetPose({
    draggingDir,
    fetchingProp: Boolean(fetchingProp),
    propHovering: Boolean(propDrag?.overPet),
    pokeActive,
    outcomeKind: outcome?.kind ?? null,
    waking,
    awaiting,
    running,
    typing: typing && !lullaby,
    keyboardTapping,
    hasKeyboard,
    autoWalkDir,
    stretching,
    idleSleeping: sleeping,
  });

  const activeTapSide = pose === "typing" ? keyboardTapSide(typingFrame) : null;
  // 平时保持纯像素干净克制，不常驻发光星标；仅 3 连点触发彩蛋时亮起
  const showSparkle = superFocus;
  const crystalColor = effortTone ? BOT_CRYSTAL_BY_TONE[effortTone] : BOT_CRYSTAL_BY_TONE.default;
  const visualOffsetX = fetchingProp ? 0 : offsetX + roamOffsetX;
  const propAction = awayFromProp
    ? "点一下叫它跑过来"
    : prop === "star" && sleeping
      ? "点一下叫醒它"
      : habitatPropAction(prop);
  const propHint = `${lateNightLampActive ? "深夜自动亮起的" : ""}${habitatPropLabel(prop)} · ${propAction} · 右键换摆件`;

  return (
    <div
      ref={perchRef}
      data-composer-pet="1"
      data-pet-style={style}
      data-pet-pose={pose}
      data-pet-outcome-kind={outcome?.kind ?? undefined}
      data-pet-roaming={autoWalkDir || stretching ? (autoWalkDir ? "stroll" : "stretch") : undefined}
      data-effort-tone={effortTone ?? undefined}
      data-yielding={yielding ? "1" : undefined}
      data-super-focus={superFocus ? "1" : undefined}
      data-pet-keyboard={hasKeyboard ? "1" : undefined}
      data-pet-lamp={hasLamp ? "1" : undefined}
      data-pet-coffee={coffeeBoost ? "1" : undefined}
      data-pet-bloomed={sproutBloomed ? "1" : undefined}
      data-pet-tapping={activeTapSide ?? undefined}
      className="ccode-composer-pet"
      onContextMenu={(e) => {
        if (yielding) return;
        if (menuRef.current?.contains(e.target as Node)) return;
        e.preventDefault();
        e.stopPropagation();
        stopPropFetch();
        stopAutonomousMotion();
        setMenuOpen(true);
      }}
    >
      {/* 宠物本体单元（随拖拽、空闲溜达或点击摆件召回水平移动，携带右键菜单与已装备的小键盘 / 暖灯） */}
      <div
        className={`ccode-pet-unit ${fetchingProp ? "is-fetching" : autoWalkDir ? "is-roaming" : ""}`}
        style={{
          transform: `translate3d(${visualOffsetX}px, 0, 0)`,
          transitionDuration: fetchingProp ? `${fetchingProp.durationMs}ms` : undefined,
        }}
      >
        {/* 仅右键呼出的精简操作菜单，平时互动零弹窗不挡对话 */}
        {menuOpen && !yielding && (
          <ComposerPetMenu
            menuRef={menuRef}
            style={style}
            chosenProp={desk.prop}
            alignLeft={maxShift + offsetX < PET_MENU_ALIGN_LEFT_PX}
            onPickProp={(next) => {
              setMenuOpen(false);
              pickProp(next);
            }}
            onSwitchStyle={() => {
              setMenuOpen(false);
              switchStyle();
            }}
            onReturnHome={
              offsetX !== 0
                ? () => {
                    setMenuOpen(false);
                    stopPropFetch();
                    updatePetDesk({ offsetX: 0 });
                  }
                : undefined
            }
            onHide={
              onDisable &&
              (() => {
                setMenuOpen(false);
                onDisable();
              })
            }
          />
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
          aria-label={`输入框栖息宠物：${composerPetLabel(style)}，点一下逗它，连点 3 下极光共振，按住可沿框散步，右键打开菜单`}
          title={`${composerPetLabel(style)} · 点一下逗它 · 连点 3 下极光共振 · 拖动散步 · 右键换摆件和形象`}
          data-pet-style={style}
          data-has-keyboard={hasKeyboard && !draggingDir ? "1" : undefined}
          className={`ccode-pet-actor ${pokeActive ? "is-hopping" : ""} ${outcome?.kind === "done" && !pokeActive ? "is-celebrating" : ""} ${outcome?.kind === "peek" && !pokeActive ? "is-peeking" : ""} ${stretching && !pokeActive && !outcome ? "is-stretching" : ""} ${draggingDir ? "is-dragging" : ""} ${propDrag?.overPet ? "is-receiving" : ""}`}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              stopAutonomousMotion();
              triggerPoke();
            }
          }}
          onPointerDown={(e) => {
            if (e.button !== 0 || yielding) return;
            stopPropFetch();
            stopAutonomousMotion();
            dragRef.current = {
              pointerId: e.pointerId,
              startClientX: e.clientX,
              startOffset: offsetX,
              offset: offsetX,
              lastClientX: e.clientX,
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
              setMenuOpen(false);
              trackerRef.current = resetPokeCombo(trackerRef.current);
            }
            if (!d.moved) return;
            const stepDelta = e.clientX - d.lastClientX;
            if (Math.abs(stepDelta) >= 1) {
              setDraggingDir(stepDelta < 0 ? "left" : "right");
              d.lastClientX = e.clientX;
            }
            d.offset = clampPetOffsetX(d.startOffset + totalDelta, maxShift);
            setDragOffsetX(d.offset);
          }}
          onPointerUp={(e) => {
            const d = dragRef.current;
            if (!d || d.pointerId !== e.pointerId) return;
            e.currentTarget.releasePointerCapture?.(e.pointerId);
            finishPetDrag();
            if (!d.moved) triggerPoke();
          }}
          onPointerCancel={finishPetDrag}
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
          {outcome && !pokeActive && !showSparkle && <PetOutcomeBadge kind={outcome.kind} seq={outcome.seq} />}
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
              unequipProp();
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
            {keySpark && (
              <span
                key={keySpark.seq}
                aria-hidden="true"
                data-pet-key-spark="1"
                data-side={keySpark.side}
                className="ccode-pet-key-spark"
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
              unequipProp();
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

      {/* 桌角微道具：点一下或拖到宠物身上就递给它；已把键盘/台灯递给宠物时桌角留空不再另出摆件 */}
      {showDeskProp && (
        <button
          type="button"
          data-pet-prop={prop}
          data-bloomed={prop === "sprout" && sproutBloomed ? "1" : undefined}
          data-late-night-lamp={lateNightLampActive ? "1" : undefined}
          data-called={fetchingProp?.prop === prop ? "1" : undefined}
          data-dragging={propDrag ? "1" : undefined}
          aria-label={`桌角摆件：${propHint}`}
          title={fetchingProp ? `${habitatPropLabel(prop)} · 正在跑过来…` : propHint}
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
              setMenuOpen(false);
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
            if (suppressPropClickRef.current) { suppressPropClickRef.current = false; return; }
            if (!fetchingProp) handPropToPet();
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
