import assert from "node:assert/strict";
import test from "node:test";

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
});
const KEY = "ccode.composerPet.desk";
store.set(KEY, JSON.stringify({ prop: "keyboard", equipped: "keyboard", offsetX: -120 }));
const { getPetDesk, normalizePetDesk, subscribePetDesk, updatePetDesk } = await import("../src/composer-pet-desk.ts");

test("宠物摆放：重启后照存盘摆好，改动写回并通知其他输入框", () => {
  assert.deepEqual(getPetDesk(), { prop: "keyboard", equipped: "keyboard", offsetX: -120 });

  let calls = 0;
  const off = subscribePetDesk(() => (calls += 1));
  updatePetDesk({ equipped: null });
  assert.equal(calls, 1);
  assert.deepEqual(getPetDesk(), { prop: "keyboard", equipped: null, offsetX: -120 }, "只改给出的那一项");
  assert.deepEqual(JSON.parse(store.get(KEY)!), getPetDesk());
  assert.equal(getPetDesk(), getPetDesk(), "没改动时返回同一份快照");

  off();
  updatePetDesk({ prop: null, offsetX: 0 });
  assert.equal(calls, 1, "退订后不再通知");
  assert.deepEqual(getPetDesk(), { prop: null, equipped: null, offsetX: 0 });
});

test("宠物摆放：认不出的存盘内容回默认，不把宠物摆到框外", () => {
  const empty = { prop: null, equipped: null, offsetX: 0 };
  for (const raw of [null, undefined, "x", 3, [], { prop: "sofa", equipped: "coffee", offsetX: "9" }, { offsetX: 40 }, { offsetX: Number.NaN }]) {
    assert.deepEqual(normalizePetDesk(raw), empty);
  }
  assert.deepEqual(normalizePetDesk({ prop: "star", equipped: "lamp", offsetX: -12.6 }), { prop: "star", equipped: "lamp", offsetX: -13 });
});
