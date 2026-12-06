/**
 * 输入框右上沿边栖息宠物的纯交互状态与物理约束（配 tests/composer-pet.test.ts）。
 * 灵感借鉴光学桌面伴侣：阻尼回弹点戳、连点 3 次专注光环彩蛋、沿输入框顶边拖拽散步、
 * 45 秒闲置自动打盹（打字或轻点即醒）、按昼夜时段切换桌角微道具（咖啡 / 绿植 / 台灯 / 星月）。
 */
import type { BuddyPose, BuddyStyle } from "./buddy-sprite";

export type ComposerPetStyle = "cat" | "bot";
export type HabitatProp = "coffee" | "sprout" | "lamp" | "star";

export const HABITAT_PROP_ORDER: readonly HabitatProp[] = ["coffee", "sprout", "lamp", "star"];

/** 无打字且无互动多久后自动蜷起打盹（毫秒） */
export const PET_IDLE_SLEEP_MS = 45_000;
/** 触发专注光环彩蛋的连点次数与时间窗 */
export const PET_POKE_COMBO_TARGET = 3;
export const PET_POKE_COMBO_WINDOW_MS = 1_800;
export const PET_SUPER_FOCUS_MS = 10_000;
/** 区分单击点戳与水平拖拽散步的最小位移（px） */
export const PET_DRAG_THRESHOLD_PX = 5;
/** 拖回右角距离在 16px 内时松手自动磁吸归位，重新露出桌角小摆件 */
export const PET_HOME_SNAP_PX = 16;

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
  }
}

export function habitatPropLine(prop: HabitatProp): string {
  switch (prop) {
    case "coffee":
      return "换了杯热咖啡，精神满满开工";
    case "sprout":
      return "给桌角小绿植浇了点水";
    case "lamp":
      return "暖色小台灯亮起来了";
    case "star":
      return "星月已就位，陪你写完这一段";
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
    "连点三下解锁彩虹极光，点摆件也能换花样",
    "双击我直接换装，随时切换黑猫和小桌机",
    "开始打字时，框顶光学刻度会跟着亮起",
  ];
  return pool[((index % pool.length) + pool.length) % pool.length];
}
