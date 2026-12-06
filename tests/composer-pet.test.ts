import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_POKE_TRACKER,
  PET_HOME_SNAP_PX,
  PET_POKE_COMBO_WINDOW_MS,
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
} from "../src/composer-pet.ts";

test("输入框宠物在像素黑猫与像素小桌机之间切换，Monolith 回落到黑猫", () => {
  assert.equal(composerPetStyleFor(undefined), "cat");
  assert.equal(composerPetStyleFor("monolith"), "cat");
  assert.equal(composerPetStyleFor("bot"), "bot");
  assert.equal(toggleComposerPetStyle("cat"), "bot");
  assert.equal(toggleComposerPetStyle("bot"), "cat");
  assert.equal(composerPetLabel("cat"), "像素黑猫");
  assert.equal(composerPetLabel("bot"), "像素小桌机");
});

test("昼夜桌角伴生微道具按时段切换且处理越界小时", () => {
  assert.equal(petHabitatProp(8), "coffee");
  assert.equal(petHabitatProp(14), "sprout");
  assert.equal(petHabitatProp(20), "lamp");
  assert.equal(petHabitatProp(2), "star");
  assert.equal(petHabitatProp(23), "star");
  assert.equal(petHabitatProp(-1), "star");
});

test("1.8 秒内连点 3 下解锁 10 秒星光专注光环，超时重新计数", () => {
  const s1 = nextPokeState(INITIAL_POKE_TRACKER, 10_000);
  assert.equal(s1.triggeredSuperFocus, false);
  assert.equal(s1.tracker.combo, 1);

  const s2 = nextPokeState(s1.tracker, 10_600);
  assert.equal(s2.triggeredSuperFocus, false);
  assert.equal(s2.tracker.combo, 2);

  const s3 = nextPokeState(s2.tracker, 11_100);
  assert.equal(s3.triggeredSuperFocus, true);
  assert.equal(s3.tracker.combo, 0);
  assert.equal(s3.tracker.superFocusUntil, 11_100 + PET_SUPER_FOCUS_MS);

  // 超出连点窗口重新从 1 开始计数
  const late = nextPokeState(s1.tracker, 10_000 + PET_POKE_COMBO_WINDOW_MS + 100);
  assert.equal(late.triggeredSuperFocus, false);
  assert.equal(late.tracker.combo, 1);
});

test("拖拽沿输入框顶边散步时偏移量严控在 [-max, 0]", () => {
  assert.equal(clampPetOffsetX(40, 300), 0);
  assert.equal(clampPetOffsetX(-120, 300), -120);
  assert.equal(clampPetOffsetX(-500, 300), -300);
  assert.equal(clampPetOffsetX(Number.NaN, 300), 0);
  assert.equal(clampPetOffsetX(-20, -10), 0);
});

test("宠物姿势优先级：拖拽走路 > 点戳开心 > 睡醒招手 > 等你拍板 > 打字/运行思考 > 闲置打盹 > 待机", () => {
  const base = {
    draggingDir: null as "left" | "right" | null,
    pokeActive: false,
    waking: false,
    awaiting: false,
    running: false,
    typing: false,
    idleSleeping: false,
  };
  assert.equal(resolveComposerPetPose(base), "idle");
  assert.equal(resolveComposerPetPose({ ...base, idleSleeping: true }), "sleep");
  assert.equal(resolveComposerPetPose({ ...base, idleSleeping: true, typing: true }), "think");
  assert.equal(resolveComposerPetPose({ ...base, typing: true, awaiting: true }), "wait");
  assert.equal(resolveComposerPetPose({ ...base, awaiting: true, waking: true }), "wave");
  assert.equal(resolveComposerPetPose({ ...base, waking: true, pokeActive: true }), "happy");
  assert.equal(resolveComposerPetPose({ ...base, pokeActive: true, draggingDir: "left" }), "walkLeft");
  assert.equal(resolveComposerPetPose({ ...base, draggingDir: "right" }), "walkRight");
});

test("气泡文案区分专注光环彩蛋、睡醒与常规轮播", () => {
  assert.match(composerPetLine(0, { style: "cat", superFocus: true, effortHigh: false }), /专注光环.*黑猫/);
  assert.match(composerPetLine(0, { style: "bot", superFocus: true, effortHigh: false }), /专注光环.*小桌机/);
  assert.match(composerPetLine(0, { style: "cat", superFocus: false, effortHigh: false, idleWoke: true }), /醒了/);
  assert.match(composerPetLine(0, { style: "cat", superFocus: false, effortHigh: true }), /高思考档位/);
});

test("点击桌角摆件按顺序轮换且右角磁吸归零", () => {
  assert.equal(nextHabitatProp("coffee"), "sprout");
  assert.equal(nextHabitatProp("sprout"), "lamp");
  assert.equal(nextHabitatProp("lamp"), "star");
  assert.equal(nextHabitatProp("star"), "coffee");
  assert.equal(habitatPropLabel("coffee"), "手冲咖啡");
  assert.match(habitatPropLine("lamp"), /台灯/);
  assert.equal(snapPetOffsetX(-PET_HOME_SNAP_PX), 0);
  assert.equal(snapPetOffsetX(-PET_HOME_SNAP_PX - 1), -PET_HOME_SNAP_PX - 1);
});
