import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_KEY_BURST,
  INITIAL_POKE_TRACKER,
  INITIAL_TAP_BURST,
  PET_DROP_MARGIN_LEFT_PX,
  PET_DROP_MARGIN_RIGHT_PX,
  PET_HOME_SNAP_PX,
  PET_POKE_COMBO_WINDOW_MS,
  PET_SUPER_FOCUS_MS,
  PET_TAP_BURST_MS,
  PET_TAP_MAX_HOLD_MS,
  advanceTapBurst,
  clampPetOffsetX,
  composerPetFailedKey,
  composerPetLabel,
  composerPetStyleFor,
  computePropRunDurationMs,
  habitatPropLabel,
  isPointNearPet,
  keyboardTapSide,
  nextAutonomousDelayMs,
  nextHabitatProp,
  nextKeyBurstState,
  nextPokeState,
  petHabitatProp,
  pickAutonomousAction,
  resetPokeCombo,
  resolveAutoHabitatProp,
  resolveComposerPetPose,
  resolveNativeDoubleClick,
  resolvePetIdleSleepMs,
  resolvePropDrop,
  resolveRunEndOutcome,
  shouldPetFetchProp,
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

  // 双击换装或拖拽后清零连击计数，但保留已激活的光环截止时间
  const reset = resetPokeCombo({ combo: 2, lastPokeAt: 10_600, superFocusUntil: 21_100 });
  assert.deepEqual(reset, { combo: 0, lastPokeAt: 0, superFocusUntil: 21_100 });
  assert.equal(resetPokeCombo(reset), reset);
});

test("点击连击状态机清晰拆分单击、双击换装与急速三连击，并兼容慢速系统双击", () => {
  // 1. 急速三连击（每次按下在松手后 PET_TAP_BURST_MS 内，含正常按住时长）
  const t1 = advanceTapBurst(INITIAL_TAP_BURST, 10_060, 10_000);
  assert.equal(t1.action, "pending-single");
  assert.deepEqual(t1.burst, { count: 1, lastTapAt: 10_060 });

  const t2 = advanceTapBurst(t1.burst, 10_240, 10_180);
  assert.equal(t2.action, "pending-double");
  assert.deepEqual(t2.burst, { count: 2, lastTapAt: 10_240 });

  // 原生 dblclick 紧随第 2 次松手抵达时不再抢跑换装，交由待定双击继续短等第 3 击
  const dblDuringFast = resolveNativeDoubleClick(t2.burst, 10_240);
  assert.equal(dblDuringFast.resolution, "already-pending");

  const t3 = advanceTapBurst(t2.burst, 10_420, 10_360);
  assert.equal(t3.action, "triple");
  assert.deepEqual(t3.burst, INITIAL_TAP_BURST);

  // 2. 超过窗口或单次长按不续接上一组连击
  const afterGap = advanceTapBurst(t1.burst, 10_060 + PET_TAP_BURST_MS + 80, 10_060 + PET_TAP_BURST_MS + 10);
  assert.equal(afterGap.action, "pending-single");
  const longHold = advanceTapBurst(t2.burst, 10_300 + PET_TAP_MAX_HOLD_MS + 20, 10_300);
  assert.equal(longHold.action, "pending-single");

  // 3. 系统双击间隔慢于 PET_TAP_BURST_MS 时，第 2 击先进入 pending-single，由原生 dblclick 升级为 pending-double
  const slowTap2 = advanceTapBurst(INITIAL_TAP_BURST, 20_340, 20_300);
  assert.equal(slowTap2.action, "pending-single");
  const promoted = resolveNativeDoubleClick(slowTap2.burst, 20_340);
  assert.equal(promoted.resolution, "promote-double");
  assert.deepEqual(promoted.burst, { count: 2, lastTapAt: 20_340 });

  // 4. 无 pointerup 对应的合成 dblclick 直接换装
  const synthetic = resolveNativeDoubleClick(INITIAL_TAP_BURST, 30_000);
  assert.equal(synthetic.resolution, "switch-now");
  assert.deepEqual(synthetic.burst, INITIAL_TAP_BURST);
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

test("点击桌角摆件按五件顺序轮换且右角磁吸归零", () => {
  assert.equal(nextHabitatProp("coffee"), "sprout");
  assert.equal(nextHabitatProp("sprout"), "lamp");
  assert.equal(nextHabitatProp("lamp"), "star");
  assert.equal(nextHabitatProp("star"), "keyboard");
  assert.equal(nextHabitatProp("keyboard"), "coffee");
  assert.equal(habitatPropLabel("coffee"), "手冲咖啡");
  assert.equal(habitatPropLabel("keyboard"), "机械小键盘");
  assert.equal(snapPetOffsetX(-PET_HOME_SNAP_PX), 0);
  assert.equal(snapPetOffsetX(-PET_HOME_SNAP_PX - 1), -PET_HOME_SNAP_PX - 1);
});

test("拖拽摆件投放区判定：左侧宽松吸附，右侧卡在桌角摆件之前防误触", () => {
  const rect = { left: 100, right: 136, top: 200, bottom: 228 };
  assert.equal(isPointNearPet(118, 214, rect), true);
  assert.equal(isPointNearPet(100 - PET_DROP_MARGIN_LEFT_PX, 214, rect), true);
  assert.equal(isPointNearPet(136 + PET_DROP_MARGIN_RIGHT_PX, 214, rect), true);
  // 右侧紧挨的桌角摆件（+6px 起）不应误判为已拖到宠物身上
  assert.equal(isPointNearPet(136 + PET_DROP_MARGIN_RIGHT_PX + 2, 214, rect), false);
  assert.equal(isPointNearPet(Number.NaN, 214, rect), false);
});

test("五件摆件拖给宠物触发各自专属结算与小键盘跟敲姿态优先级", () => {
  const kbd = resolvePropDrop("keyboard");
  assert.equal(kbd.equip, "keyboard");
  assert.equal(kbd.effect, "keyboard");
  assert.equal(kbd.wakeUp, true);

  const coffee = resolvePropDrop("coffee");
  assert.equal(coffee.equip, null);
  assert.equal(coffee.effect, "coffee");
  assert.equal(coffee.wakeUp, true);

  const sprout = resolvePropDrop("sprout");
  assert.equal(sprout.equip, null);
  assert.equal(sprout.effect, "sprout");
  assert.equal(sprout.wakeUp, true);

  const lamp = resolvePropDrop("lamp");
  assert.equal(lamp.equip, "lamp");
  assert.equal(lamp.effect, "lamp");
  assert.equal(lamp.wakeUp, true);

  const star = resolvePropDrop("star");
  assert.equal(star.equip, null);
  assert.equal(star.forceSleep, true);
  assert.equal(star.wakeUp, false);

  const base = {
    draggingDir: null as "left" | "right" | null,
    propHovering: false,
    pokeActive: false,
    waking: false,
    awaiting: false,
    running: false,
    typing: false,
    keyboardTapping: false,
    hasKeyboard: false,
    idleSleeping: false,
  };
  assert.equal(resolveComposerPetPose({ ...base, propHovering: true, pokeActive: true }), "wave");
  assert.equal(resolveComposerPetPose({ ...base, hasKeyboard: true, keyboardTapping: true }), "typing");
  // 装备小键盘后输入框留有草稿但暂未按键时，爪子乖乖歇着不切 think
  assert.equal(resolveComposerPetPose({ ...base, hasKeyboard: true, typing: true, keyboardTapping: false }), "idle");
  assert.equal(resolveComposerPetPose({ ...base, hasKeyboard: true, keyboardTapping: true, awaiting: true }), "wait");
  assert.equal(keyboardTapSide(0), "right");
  assert.equal(keyboardTapSide(1), "left");
  assert.equal(keyboardTapSide(2), "right");
});

test("任务结束情绪判定、极低频自主小动作、高速连敲火星与深夜暖灯陪读", () => {
  // 1. 运行结束情绪：正常收尾 done、报错优先 oops、等待审批不播 done
  assert.equal(resolveRunEndOutcome(true, false, false, false), "done");
  assert.equal(resolveRunEndOutcome(true, false, true, false), "oops");
  assert.equal(resolveRunEndOutcome(true, false, false, true), null);
  assert.equal(resolveRunEndOutcome(false, false, false, false), null);
  assert.equal(resolveRunEndOutcome(true, true, false, false), null);
  assert.equal(composerPetFailedKey({}), null);
  assert.equal(composerPetFailedKey({ turn: { status: "failed", seq: 3, error: "429" } }), "turn-failed:3:429");
  assert.equal(composerPetFailedKey({ launchFailure: { code: 1, lines: ["boom"] }, running: false }), "launch:1:boom");
  assert.equal(composerPetFailedKey({ launchFailure: { code: 1, lines: ["boom"] }, running: true }), null);
  assert.equal(composerPetFailedKey({ quotaLimitHint: { currentName: "A", altProfileId: "p2" } }), "quota:A:p2");
  assert.equal(composerPetFailedKey({ connIssue: { sig: "net:502" } }), "conn:net:502");

  // 姿势优先级：报错/探头压过运行与等待，自主动作让位于任何真实活动且高于打盹
  const base = {
    draggingDir: null as "left" | "right" | null,
    pokeActive: false,
    waking: false,
    awaiting: false,
    running: false,
    typing: false,
    idleSleeping: false,
  };
  assert.equal(resolveComposerPetPose({ ...base, running: true, outcomeKind: "peek" }), "wave");
  assert.equal(resolveComposerPetPose({ ...base, awaiting: true, outcomeKind: "oops" }), "oops");
  assert.equal(resolveComposerPetPose({ ...base, outcomeKind: "done" }), "happy");
  assert.equal(
    resolveComposerPetPose({ ...base, hasKeyboard: true, keyboardTapping: true, outcomeKind: "done" }),
    "typing",
  );
  assert.equal(resolveComposerPetPose({ ...base, idleSleeping: true, autoWalkDir: "left" }), "walkLeft");
  assert.equal(resolveComposerPetPose({ ...base, idleSleeping: true, autoWalkDir: "right" }), "walkRight");
  assert.equal(resolveComposerPetPose({ ...base, idleSleeping: true, stretching: true }), "wave");
  assert.equal(resolveComposerPetPose({ ...base, typing: true, autoWalkDir: "left" }), "think");

  // 3. 极低频自主小动作：等待间隔锁定在 2–3 分钟，空间不足或装备常驻摆件时只原地伸懒腰
  assert.equal(nextAutonomousDelayMs(0), 120_000);
  assert.equal(nextAutonomousDelayMs(1), 180_000);
  assert.equal(nextAutonomousDelayMs(-2), 120_000);
  assert.equal(nextAutonomousDelayMs(Number.NaN), 150_000);

  assert.deepEqual(pickAutonomousAction(0.95, { canStroll: false, maxShift: 200 }), { kind: "stretch" });
  assert.deepEqual(pickAutonomousAction(0.95, { canStroll: true, maxShift: 40 }), { kind: "stretch" });
  assert.deepEqual(pickAutonomousAction(0.3, { canStroll: true, maxShift: 200 }), { kind: "stretch" });
  const stroll = pickAutonomousAction(0.8, { canStroll: true, maxShift: 200 });
  assert.equal(stroll.kind, "stroll");
  assert.ok(stroll.kind === "stroll" && stroll.shiftPx >= 28 && stroll.shiftPx <= 56);

  // 4a. 高速连敲火星：间隔 <= 190ms 连敲满 6 下首现，随后每 3 下再闪一次，停顿重置
  let kb = INITIAL_KEY_BURST;
  const sparks: boolean[] = [];
  for (let i = 0; i < 10; i++) {
    const res = nextKeyBurstState(kb, 1_000 + i * 100);
    kb = res.tracker;
    sparks.push(res.emitSpark);
  }
  assert.deepEqual(sparks, [false, false, false, false, false, true, false, false, true, false]);
  const afterPause = nextKeyBurstState(kb, 1_000 + 9 * 100 + 400);
  assert.equal(afterPause.tracker.streak, 1);
  assert.equal(afterPause.emitSpark, false);

  // 4b. 深夜自动暖灯：23:00–05:59 活跃工作切暖灯，安静闲置保星月，常规时段按昼夜摆件不变
  assert.deepEqual(resolveAutoHabitatProp(2, false), { prop: "star", lateNightLamp: false });
  assert.deepEqual(resolveAutoHabitatProp(2, true), { prop: "lamp", lateNightLamp: true });
  assert.deepEqual(resolveAutoHabitatProp(23, true), { prop: "lamp", lateNightLamp: true });
  assert.deepEqual(resolveAutoHabitatProp(14, true), { prop: "sprout", lateNightLamp: false });

  // 4c. 睡眠阈值：常规时段 10 分钟长时间未工作才睡，深夜 23:00–05:59 空闲 2 分钟即小憩
  assert.equal(resolvePetIdleSleepMs(14), 600_000);
  assert.equal(resolvePetIdleSleepMs(22), 600_000);
  assert.equal(resolvePetIdleSleepMs(23), 120_000);
  assert.equal(resolvePetIdleSleepMs(2), 120_000);
  assert.equal(resolvePetIdleSleepMs(5), 120_000);
  assert.equal(resolvePetIdleSleepMs(6), 600_000);
});

test("宠物被拖走后点桌角摆件：判定离角、按距离计算奔跑时长、奔跑姿势优先", () => {
  assert.equal(shouldPetFetchProp(0), false);
  assert.equal(shouldPetFetchProp(-PET_HOME_SNAP_PX), false);
  assert.equal(shouldPetFetchProp(-PET_HOME_SNAP_PX - 1), true);
  assert.equal(shouldPetFetchProp(Number.NaN), false);

  assert.equal(computePropRunDurationMs(-20), 260);
  assert.equal(computePropRunDurationMs(-210), 500);
  assert.equal(computePropRunDurationMs(-800), 900);
  assert.equal(computePropRunDurationMs(Number.NaN), 260);

  const base = {
    draggingDir: null as "left" | "right" | null,
    pokeActive: false,
    waking: false,
    awaiting: false,
    running: false,
    typing: false,
    idleSleeping: true,
  };
  assert.equal(resolveComposerPetPose({ ...base, fetchingProp: true, pokeActive: true }), "walkRight");
  assert.equal(resolveComposerPetPose({ ...base, fetchingProp: true, draggingDir: "left" }), "walkLeft");
});
