/**
 * 输入框右上沿边栖息宠物的纯交互状态与物理约束（配 tests/composer-pet.test.ts）。
 * 灵感借鉴光学桌面伴侣：阻尼回弹点戳、连点 3 次专注光环彩蛋、沿输入框顶边拖拽散步、
 * 45 秒闲置自动打盹（打字或轻点即醒）、按昼夜时段切换桌角微道具（咖啡 / 绿植 / 台灯 / 星月 / 小键盘），
 * 以及把摆件拖到宠物身上触发专属互动（键盘跟敲、咖啡提神、绿植开花、台灯伴读、星月哄睡）。
 */
import type { BuddyPose, BuddyStyle } from "./buddy-sprite";

export type ComposerPetStyle = "cat" | "bot";
export type HabitatProp = "coffee" | "sprout" | "lamp" | "star" | "keyboard";
export type EquippedProp = "keyboard" | "lamp";

export const HABITAT_PROP_ORDER: readonly HabitatProp[] = ["coffee", "sprout", "lamp", "star", "keyboard"];

/** 常规时段（06:00–22:59）长时间无工作后自动蜷起打盹（10 分钟） */
const PET_IDLE_SLEEP_MS = 10 * 60_000;
/** 深夜时段（23:00–05:59）闲置后自动蜷起打盹（2 分钟） */
const PET_LATE_NIGHT_SLEEP_MS = 2 * 60_000;
/** 触发专注光环彩蛋的连点次数与时间窗 */
export const PET_POKE_COMBO_TARGET = 3;
export const PET_POKE_COMBO_WINDOW_MS = 1_800;
export const PET_SUPER_FOCUS_MS = 10_000;
/** 区分单击、双击换装与急速三连击的松手到下次按下间隔（毫秒） */
export const PET_TAP_BURST_MS = 240;
/** 单次按住超过此时长视为长按而非连续点按（毫秒） */
export const PET_TAP_MAX_HOLD_MS = 400;
/** 区分单击点戳/切摆件与拖拽的最小位移（px） */
export const PET_DRAG_THRESHOLD_PX = 5;
/** 拖回右角距离在 16px 内时松手自动磁吸归位 */
export const PET_HOME_SNAP_PX = 16;
/** 拖拽摆件投放给宠物时的吸附判定边界：左侧与上下宽松，右侧留止于桌角摆件之前免误触 */
export const PET_DROP_MARGIN_LEFT_PX = 14;
export const PET_DROP_MARGIN_RIGHT_PX = 4;
export const PET_DROP_MARGIN_Y_PX = 16;
/** 装备小键盘后，用户最后一次敲字起保持跟敲姿态的时长（毫秒），超时后爪子歇在键盘上 */
export const PET_KEY_TAP_HOLD_MS = 520;
/** AI 干活时匀速轻敲键盘的节拍（毫秒） */
export const PET_AI_TAP_INTERVAL_MS = 220;
/** 喝完手冲咖啡后的提神时长（毫秒） */
export const PET_COFFEE_BOOST_MS = 15_000;
/** 给小绿植浇水拍叶后的开花时长（毫秒） */
export const PET_SPROUT_BLOOM_MS = 20_000;
/** 递送即时摆件（咖啡 / 绿植 / 星月）后在宠物身旁展示动效的时长（毫秒） */
export const PET_PROP_REACTION_MS = 1_800;
/** 发送瞬间向上探头「瞄一眼」的时长（毫秒） */
export const PET_PEEK_MS = 680;
/** AI 刚完成一轮回答时的轻蹦与像素对勾展示时长（毫秒） */
export const PET_DONE_REACTION_MS = 1_350;
/** 运行报错 / 限流 / 发送失败时的飞机耳 / 感叹号情绪时长（毫秒） */
export const PET_OOPS_REACTION_MS = 2_200;
/** 空闲偶发原地伸懒腰 / 微动的时长（毫秒） */
export const PET_STRETCH_MS = 1_150;
/** 空闲偶发沿框顶溜达单程与停步观望时长（毫秒） */
export const PET_STROLL_LEG_MS = 1_200;
export const PET_STROLL_PAUSE_MS = 900;
/** 高速连敲键盘蹦出像素火星的展示时长（毫秒） */
export const PET_KEY_SPARK_MS = 420;
/** 把宠物拖走后点击桌角摆件，它跑回来互动的速度与时长上下限 */
export const PET_FETCH_SPEED_PX_PER_S = 420;
export const PET_FETCH_MIN_MS = 260;
export const PET_FETCH_MAX_MS = 900;

const PET_AUTONOMOUS_MIN_MS = 120_000;
const PET_AUTONOMOUS_MAX_MS = 180_000;
const PET_FAST_TYPE_GAP_MS = 190;
const PET_FAST_TYPE_STREAK = 6;

/** 输入框栖息宠物在「像素黑猫」与「像素小桌机」两套间切换；Monolith 沿用黑猫作为输入框伴侣 */
export function composerPetStyleFor(style?: BuddyStyle | string | null): ComposerPetStyle {
  return style === "bot" ? "bot" : "cat";
}

export function toggleComposerPetStyle(style: ComposerPetStyle): ComposerPetStyle {
  return style === "bot" ? "cat" : "bot";
}

export function composerPetLabel(style: ComposerPetStyle): string {
  return style === "bot" ? "像素小桌机" : "像素黑猫";
}

/** 按本地小时选一枚极简像素桌角伴生道具（日间咖啡/绿植，夜间暖灯/星月） */
export function petHabitatProp(hour: number): HabitatProp {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (h >= 6 && h < 11) return "coffee";
  if (h >= 11 && h < 18) return "sprout";
  if (h >= 18 && h < 23) return "lamp";
  return "star";
}

/** 深夜陪读自动摆件：23:00–05:59 活跃写稿或跑任务且未手动选摆件时，自动由冷星月切换为暖色小台灯 */
export function resolveAutoHabitatProp(
  hour: number,
  activeWork: boolean,
): { prop: HabitatProp; lateNightLamp: boolean } {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (activeWork && (h >= 23 || h < 6)) {
    return { prop: "lamp", lateNightLamp: true };
  }
  return { prop: petHabitatProp(h), lateNightLamp: false };
}

/** 空闲自动打盹时长：白天/傍晚需 10 分钟长时间未工作才睡，深夜（23:00–05:59）空闲 2 分钟即先小憩 */
export function resolvePetIdleSleepMs(hour: number): number {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  return h >= 23 || h < 6 ? PET_LATE_NIGHT_SLEEP_MS : PET_IDLE_SLEEP_MS;
}

/** 点击桌角小摆件按顺序切换下一件 */
export function nextHabitatProp(current: HabitatProp): HabitatProp {
  const idx = HABITAT_PROP_ORDER.indexOf(current);
  return HABITAT_PROP_ORDER[(idx + 1) % HABITAT_PROP_ORDER.length];
}

export function habitatPropLabel(prop: HabitatProp): string {
  switch (prop) {
    case "coffee":
      return "手冲咖啡";
    case "sprout":
      return "小绿植";
    case "lamp":
      return "暖色台灯";
    case "star":
      return "星月夜灯";
    case "keyboard":
      return "机械小键盘";
  }
}

export interface RectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** 判断拖拽中的摆件落点是否进入宠物吸附区（右侧严控在宠物与桌角摆件缝隙内，避免原地微抖误投放） */
export function isPointNearPet(x: number, y: number, rect: RectBox): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return (
    x >= rect.left - PET_DROP_MARGIN_LEFT_PX &&
    x <= rect.right + PET_DROP_MARGIN_RIGHT_PX &&
    y >= rect.top - PET_DROP_MARGIN_Y_PX &&
    y <= rect.bottom + PET_DROP_MARGIN_Y_PX
  );
}

export interface PropDropOutcome {
  /** 常驻装备到宠物身上（键盘 / 台灯），否则为即时互动 */
  equip: EquippedProp | null;
  /** 触发哪种专属动效 */
  effect: HabitatProp;
  /** 是否立即哄睡 */
  forceSleep: boolean;
  /** 是否唤醒打盹中的宠物 */
  wakeUp: boolean;
}

/** 把摆件拖到宠物身上后的互动结算 */
export function resolvePropDrop(prop: HabitatProp): PropDropOutcome {
  switch (prop) {
    case "keyboard":
      return {
        equip: "keyboard",
        effect: "keyboard",
        forceSleep: false,
        wakeUp: true,
      };
    case "coffee":
      return {
        equip: null,
        effect: "coffee",
        forceSleep: false,
        wakeUp: true,
      };
    case "sprout":
      return {
        equip: null,
        effect: "sprout",
        forceSleep: false,
        wakeUp: true,
      };
    case "lamp":
      return {
        equip: "lamp",
        effect: "lamp",
        forceSleep: false,
        wakeUp: true,
      };
    case "star":
      return {
        equip: null,
        effect: "star",
        forceSleep: true,
        wakeUp: false,
      };
  }
}

export interface PokeTracker {
  combo: number;
  lastPokeAt: number;
  superFocusUntil: number;
}

export const INITIAL_POKE_TRACKER: PokeTracker = {
  combo: 0,
  lastPokeAt: 0,
  superFocusUntil: 0,
};

/** 记一次点戳：1.8 秒内连点 3 次解锁 10 秒星光专注光环 */
export function nextPokeState(
  prev: PokeTracker,
  now: number,
): { tracker: PokeTracker; triggeredSuperFocus: boolean } {
  const inWindow = prev.lastPokeAt > 0 && now - prev.lastPokeAt <= PET_POKE_COMBO_WINDOW_MS;
  const combo = inWindow ? prev.combo + 1 : 1;
  if (combo >= PET_POKE_COMBO_TARGET) {
    return {
      tracker: {
        combo: 0,
        lastPokeAt: now,
        superFocusUntil: now + PET_SUPER_FOCUS_MS,
      },
      triggeredSuperFocus: true,
    };
  }
  return {
    tracker: {
      combo,
      lastPokeAt: now,
      superFocusUntil: prev.superFocusUntil,
    },
    triggeredSuperFocus: false,
  };
}

/** 清除待积累的点戳连击计数（双击换装或拖拽后调用，避免紧接着点击或再次双击误触三连击发光） */
export function resetPokeCombo(prev: PokeTracker): PokeTracker {
  if (prev.combo === 0 && prev.lastPokeAt === 0) return prev;
  return {
    combo: 0,
    lastPokeAt: 0,
    superFocusUntil: prev.superFocusUntil,
  };
}

export interface TapBurstState {
  count: number;
  lastTapAt: number;
}

export const INITIAL_TAP_BURST: TapBurstState = {
  count: 0,
  lastTapAt: 0,
};

export type TapBurstAction = "pending-single" | "pending-double" | "triple";

/** 推进一次非拖拽点击：1 击暂挂单击、2 击暂挂双击换装、3 击直接解锁极光共振且不换装 */
export function advanceTapBurst(
  prev: TapBurstState,
  now: number,
  downAt: number = now,
): { burst: TapBurstState; action: TapBurstAction } {
  const holdMs = now - downAt;
  const gapMs = downAt - prev.lastTapAt;
  const inBurst =
    prev.count > 0 &&
    prev.lastTapAt > 0 &&
    holdMs >= 0 &&
    holdMs <= PET_TAP_MAX_HOLD_MS &&
    gapMs >= 0 &&
    gapMs <= PET_TAP_BURST_MS;
  const count = inBurst ? prev.count + 1 : 1;
  if (count >= PET_POKE_COMBO_TARGET) {
    return {
      burst: INITIAL_TAP_BURST,
      action: "triple",
    };
  }
  return {
    burst: { count, lastTapAt: now },
    action: count === 2 ? "pending-double" : "pending-single",
  };
}

export type DoubleClickResolution = "already-pending" | "promote-double" | "switch-now";

/**
 * 原生 dblclick 抵达时的仲裁：
 * - already-pending：刚结束的第 2 次 pointerup 已进入待定双击，继续等待极短窗口排除第 3 击；
 * - promote-double：系统双击间隔略慢于 PET_TAP_BURST_MS，第 2 击刚进入待定单击，升级为待定双击；
 * - switch-now：无对应 pointerup 的合成 dblclick，直接换装并清空连击计数。
 */
export function resolveNativeDoubleClick(
  prev: TapBurstState,
  now: number,
): { burst: TapBurstState; resolution: DoubleClickResolution } {
  const fresh = prev.count > 0 && prev.lastTapAt > 0 && now - prev.lastTapAt <= PET_TAP_BURST_MS;
  if (fresh && prev.count >= 2) {
    return { burst: prev, resolution: "already-pending" };
  }
  if (fresh && prev.count === 1) {
    return {
      burst: { count: 2, lastTapAt: now },
      resolution: "promote-double",
    };
  }
  return {
    burst: INITIAL_TAP_BURST,
    resolution: "switch-now",
  };
}

/** 拖拽水平偏移钳位：0 = 右上默认停靠位，负值表示向左沿输入框顶边散步 */
export function clampPetOffsetX(rawX: number, maxLeftShiftPx: number): number {
  const cap = Math.max(0, Math.round(maxLeftShiftPx));
  if (!Number.isFinite(rawX)) return 0;
  const v = Math.max(-cap, Math.min(0, Math.round(rawX)));
  return v === 0 ? 0 : v;
}

/** 松手时若已拖回右角磁吸区内，自动归零停靠并露出桌角摆件 */
export function snapPetOffsetX(offsetX: number): number {
  if (!Number.isFinite(offsetX) || Math.abs(offsetX) <= PET_HOME_SNAP_PX) return 0;
  return offsetX;
}

/** 宠物是否已被拖离右角桌角摆件（点击摆件时应招它跑回来互动而非原地切换） */
export function shouldPetFetchProp(offsetX: number): boolean {
  return Number.isFinite(offsetX) && offsetX < -PET_HOME_SNAP_PX;
}

/** 根据离桌角摆件的水平距离计算奔跑时长（毫秒），兼顾短距轻快与长距不拖沓 */
export function computePropRunDurationMs(offsetX: number): number {
  if (!Number.isFinite(offsetX)) return PET_FETCH_MIN_MS;
  const dist = Math.abs(offsetX);
  const raw = Math.round((dist / PET_FETCH_SPEED_PX_PER_S) * 1000);
  return Math.max(PET_FETCH_MIN_MS, Math.min(PET_FETCH_MAX_MS, raw));
}

export type PetOutcomeKind = "done" | "oops" | "peek";

/** 从聊天通道/启动失败/限流/连接异常拼出稳定的宠物报错标识（无异常时返回 null） */
export function composerPetFailedKey(input: {
  turn?: { status?: string | null; seq?: number | null; error?: string | null } | null;
  launchFailure?: { code: number; lines: readonly string[] } | null;
  running?: boolean;
  quotaLimitHint?: { currentName: string; altProfileId: string } | null;
  connIssue?: { sig: string } | null;
}): string | null {
  if (input.turn?.status === "failed") {
    return `turn-failed:${input.turn.seq ?? 0}:${input.turn.error ?? ""}`;
  }
  if (input.launchFailure && !input.running) {
    return `launch:${input.launchFailure.code}:${input.launchFailure.lines[0] ?? ""}`;
  }
  if (input.quotaLimitHint) {
    return `quota:${input.quotaLimitHint.currentName}:${input.quotaLimitHint.altProfileId}`;
  }
  if (input.connIssue) {
    return `conn:${input.connIssue.sig}`;
  }
  return null;
}

/** 运行态由运行转为结束时的结果情绪判定：报错优先出 oops，等审批进 wait，正常收尾出 done */
export function resolveRunEndOutcome(
  wasRunning: boolean,
  nowRunning: boolean,
  failed: boolean,
  awaiting: boolean,
): "done" | "oops" | null {
  if (!wasRunning || nowRunning) return null;
  if (failed) return "oops";
  if (awaiting) return null;
  return "done";
}

export type AutonomousAction = { kind: "stretch" } | { kind: "stroll"; shiftPx: number };

/** 极低频自主小动作的等待间隔：2–3 分钟之间随机 */
export function nextAutonomousDelayMs(rand: number): number {
  const r = Number.isFinite(rand) ? Math.max(0, Math.min(1, rand)) : 0.5;
  return PET_AUTONOMOUS_MIN_MS + Math.round(r * (PET_AUTONOMOUS_MAX_MS - PET_AUTONOMOUS_MIN_MS));
}

/** 在「原地伸懒腰」与「沿框顶短距离溜达再回原位」之间挑一个极克制的小动作 */
export function pickAutonomousAction(
  rand: number,
  opts: { canStroll: boolean; maxShift: number },
): AutonomousAction {
  const r = Number.isFinite(rand) ? Math.max(0, Math.min(1, rand)) : 0.5;
  const maxShift = Math.max(0, Math.round(opts.maxShift));
  if (!opts.canStroll || maxShift < 64 || r < 0.6) {
    return { kind: "stretch" };
  }
  const t = (r - 0.6) / 0.4;
  const shiftPx = Math.min(maxShift, 28 + Math.round(t * 28));
  return { kind: "stroll", shiftPx };
}

export interface KeyBurstTracker {
  streak: number;
  lastKeyAt: number;
}

export const INITIAL_KEY_BURST: KeyBurstTracker = {
  streak: 0,
  lastKeyAt: 0,
};

/** 装备小键盘时的高速连敲检测：间隔 ≤190ms 连敲满 6 下后，每 3 下偶发蹦出一粒极细像素火星 */
export function nextKeyBurstState(
  prev: KeyBurstTracker,
  now: number,
): { tracker: KeyBurstTracker; emitSpark: boolean } {
  const fast = prev.lastKeyAt > 0 && now >= prev.lastKeyAt && now - prev.lastKeyAt <= PET_FAST_TYPE_GAP_MS;
  const streak = fast ? prev.streak + 1 : 1;
  const emitSpark = streak >= PET_FAST_TYPE_STREAK && (streak - PET_FAST_TYPE_STREAK) % 3 === 0;
  return {
    tracker: { streak, lastKeyAt: now },
    emitSpark,
  };
}

export interface ComposerPetPoseInput {
  draggingDir: "left" | "right" | null;
  /** 被点击的桌角摆件召回，正在向右跑过来完成互动 */
  fetchingProp?: boolean;
  /** 玩家正拖着摆件悬停在宠物附近，准备递给它 */
  propHovering?: boolean;
  pokeActive: boolean;
  /** 任务结果 / 发送瞬间的短情绪反馈 */
  outcomeKind?: PetOutcomeKind | null;
  waking: boolean;
  awaiting: boolean;
  running: boolean;
  typing: boolean;
  /** 已装备小键盘且正在跟敲（用户刚敲过字或 AI 干活中） */
  keyboardTapping?: boolean;
  /** 已装备小键盘（有草稿但暂时没敲字时，爪子歇在键盘上保持安静） */
  hasKeyboard?: boolean;
  /** 空闲偶发自主溜达方向 */
  autoWalkDir?: "left" | "right" | null;
  /** 空闲偶发原地伸懒腰 / 微动 */
  stretching?: boolean;
  idleSleeping: boolean;
}

/** 统一优先级仲裁宠物当前姿势 */
export function resolveComposerPetPose(input: ComposerPetPoseInput): BuddyPose {
  if (input.draggingDir === "left") return "walkLeft";
  if (input.draggingDir === "right") return "walkRight";
  if (input.fetchingProp) return "walkRight";
  if (input.propHovering) return "wave";
  if (input.pokeActive) return "happy";
  if (input.outcomeKind === "oops") return "oops";
  if (input.outcomeKind === "peek") return "wave";
  if (input.waking) return "wave";
  if (input.awaiting) return "wait";
  if (input.keyboardTapping) return "typing";
  if (input.outcomeKind === "done") return "happy";
  if (input.running || input.typing) return input.hasKeyboard ? "idle" : "think";
  if (input.autoWalkDir === "left") return "walkLeft";
  if (input.autoWalkDir === "right") return "walkRight";
  if (input.stretching) return "wave";
  if (input.idleSleeping) return "sleep";
  return "idle";
}

/** 根据敲击节拍计算当前拍下的是左键区还是右键区（与 CAT_FRAMES/BOT_FRAMES.typing 帧序一致：偶帧右拍、奇帧左拍） */
export function keyboardTapSide(frame: number): "left" | "right" {
  return Math.abs(Math.trunc(frame)) % 2 === 0 ? "right" : "left";
}
