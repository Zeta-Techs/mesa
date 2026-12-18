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

/** 无打字且无互动多久后自动蜷起打盹（毫秒） */
export const PET_IDLE_SLEEP_MS = 45_000;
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

export function habitatPropLine(prop: HabitatProp): string {
  switch (prop) {
    case "coffee":
      return "换了杯热咖啡，拖给我喝一口提提神";
    case "sprout":
      return "摆出桌角小绿植，拖给我浇浇水看看";
    case "lamp":
      return "暖色小台灯亮好啦，拖给我开启伴读模式";
    case "star":
      return "星月夜灯已就位，拖给我可以哄我小憩";
    case "keyboard":
      return "摆出机械小键盘，拖给我就能陪你敲字";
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
  /** 宠物气泡里的俏皮回应 */
  line: string;
}

/** 把摆件拖到宠物身上后的互动结算（黑猫与小桌机各有一套贴合气质的台词） */
export function resolvePropDrop(prop: HabitatProp, style: ComposerPetStyle): PropDropOutcome {
  switch (prop) {
    case "keyboard":
      return {
        equip: "keyboard",
        effect: "keyboard",
        forceSleep: false,
        wakeUp: true,
        line:
          style === "bot"
            ? "机械键盘已接入！你打字或 AI 干活时我都会跟敲"
            : "小键盘就位！你敲字时我左右爪替你一起拍键",
      };
    case "coffee":
      return {
        equip: null,
        effect: "coffee",
        forceSleep: false,
        wakeUp: true,
        line:
          style === "bot"
            ? "热咖啡注入完毕，提神状态已开启"
            : "吨吨喝完热咖啡，黑猫瞬间精神拉满！",
      };
    case "sprout":
      return {
        equip: null,
        effect: "sprout",
        forceSleep: false,
        wakeUp: true,
        line:
          style === "bot"
            ? "浇水完成，检测到桌角绿植开出一朵小花"
            : "轻拍了两下叶子，小绿植居然开出小花了！",
      };
    case "lamp":
      return {
        equip: "lamp",
        effect: "lamp",
        forceSleep: false,
        wakeUp: true,
        line:
          style === "bot"
            ? "暖灯伴读已点亮，陪你专注不犯困"
            : "暖色台灯摆好啦，今晚不打盹陪你写完",
      };
    case "star":
      return {
        equip: null,
        effect: "star",
        forceSleep: true,
        wakeUp: false,
        line:
          style === "bot"
            ? "收到星月夜灯，切到安静小憩模式…"
            : "星月哄睡生效，先蜷成一团眯一小会儿…",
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

export interface ComposerPetPoseInput {
  draggingDir: "left" | "right" | null;
  /** 玩家正拖着摆件悬停在宠物附近，准备递给它 */
  propHovering?: boolean;
  pokeActive: boolean;
  waking: boolean;
  awaiting: boolean;
  running: boolean;
  typing: boolean;
  /** 已装备小键盘且正在跟敲（用户刚敲过字或 AI 干活中） */
  keyboardTapping?: boolean;
  /** 已装备小键盘（有草稿但暂时没敲字时，爪子歇在键盘上保持安静） */
  hasKeyboard?: boolean;
  idleSleeping: boolean;
}

/** 统一优先级仲裁宠物当前姿势 */
export function resolveComposerPetPose(input: ComposerPetPoseInput): BuddyPose {
  if (input.draggingDir === "left") return "walkLeft";
  if (input.draggingDir === "right") return "walkRight";
  if (input.propHovering) return "wave";
  if (input.pokeActive) return "happy";
  if (input.waking) return "wave";
  if (input.awaiting) return "wait";
  if (input.keyboardTapping) return "typing";
  if (input.running || input.typing) return input.hasKeyboard ? "idle" : "think";
  if (input.idleSleeping) return "sleep";
  return "idle";
}

/** 根据敲击节拍计算当前拍下的是左键区还是右键区（与 CAT_FRAMES/BOT_FRAMES.typing 帧序一致：偶帧右拍、奇帧左拍） */
export function keyboardTapSide(frame: number): "left" | "right" {
  return Math.abs(Math.trunc(frame)) % 2 === 0 ? "right" : "left";
}

/** 点戳气泡文案：短小俏皮、贴合科研工作台气息 */
export function composerPetLine(
  index: number,
  opts: {
    style: ComposerPetStyle;
    superFocus: boolean;
    effortHigh: boolean;
    idleWoke?: boolean;
  },
): string {
  if (opts.superFocus) {
    return opts.style === "bot"
      ? "专注光环已拉满，小桌机全速推演中"
      : "专注光环开启，黑猫陪你一口气写完";
  }
  if (opts.idleWoke) {
    return "嗯，醒了！刚打了个小盹，随时开工";
  }
  const pool = [
    opts.effortHigh ? "已切到高思考档位，复杂问题交给我" : opts.style === "bot" ? "蓝晶就绪，按住可以拖我沿框散步" : "喵～按住我可以沿着输入框散步",
    "点桌角摆件能换花样，拖给我还能互动哦",
    "把小键盘拖给我，你打字时我陪你一起敲",
    "连点三下解锁极光共振，双击我随时换装",
  ];
  return pool[((index % pool.length) + pool.length) % pool.length];
}
