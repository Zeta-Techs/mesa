/**
 * 输入框右上沿边栖息宠物的纯交互状态与物理约束（配 tests/composer-pet.test.ts）。
 * 灵感借鉴光学桌面伴侣：阻尼回弹点戳、连点 3 次专注光环彩蛋、沿输入框顶边拖拽散步、
 * 45 秒闲置自动打盹（打字或轻点即醒）、按昼夜时段切换桌角微道具（咖啡 / 绿植 / 台灯 / 星月）。
 */
import type { BuddyPose, BuddyStyle } from "./buddy-sprite";

export type ComposerPetStyle = "cat" | "bot";
export type HabitatProp = "coffee" | "sprout" | "lamp" | "star";

/** 无打字且无互动多久后自动蜷起打盹（毫秒） */
export const PET_IDLE_SLEEP_MS = 45_000;
/** 触发专注光环彩蛋的连点次数与时间窗 */
export const PET_POKE_COMBO_TARGET = 3;
export const PET_POKE_COMBO_WINDOW_MS = 1_800;
export const PET_SUPER_FOCUS_MS = 10_000;
/** 区分单击点戳与水平拖拽散步的最小位移（px） */
export const PET_DRAG_THRESHOLD_PX = 5;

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

/** 拖拽水平偏移钳位：0 = 右上默认停靠位，负值表示向左沿输入框顶边散步 */
export function clampPetOffsetX(rawX: number, maxLeftShiftPx: number): number {
  const cap = Math.max(0, Math.round(maxLeftShiftPx));
  if (!Number.isFinite(rawX)) return 0;
  const v = Math.max(-cap, Math.min(0, Math.round(rawX)));
  return v === 0 ? 0 : v;
}

export interface ComposerPetPoseInput {
  draggingDir: "left" | "right" | null;
  pokeActive: boolean;
  waking: boolean;
  awaiting: boolean;
  running: boolean;
  typing: boolean;
  idleSleeping: boolean;
}

/** 统一优先级仲裁宠物当前姿势 */
export function resolveComposerPetPose(input: ComposerPetPoseInput): BuddyPose {
  if (input.draggingDir === "left") return "walkLeft";
  if (input.draggingDir === "right") return "walkRight";
  if (input.pokeActive) return "happy";
  if (input.waking) return "wave";
  if (input.awaiting) return "wait";
  if (input.running || input.typing) return "think";
  if (input.idleSleeping) return "sleep";
  return "idle";
}

/** 点戳气泡文案：克制自然、可带上当前状态 */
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
      ? "连点触发专注光环 ✨ 小桌机已进入满血推演模式"
      : "连点触发专注光环 ✨ 黑猫陪你一口气写完这段";
  }
  if (opts.idleWoke) {
    return "嗯，醒了！刚打了个小盹，随时开工";
  }
  const pool = [
    opts.effortHigh ? "已切到高思考档位，复杂问题放心交给我" : "点我可以打招呼，按住还能拖着我沿框散步",
    "连续点三下试试看，有隐藏专注光环",
    "双击我可以直接在黑猫和小桌机之间换装",
    "打字时我会陪着光学刻度尺一起看进度",
  ];
  return pool[((index % pool.length) + pool.length) % pool.length];
}
