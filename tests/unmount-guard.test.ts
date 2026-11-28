import { test } from "node:test";
import assert from "node:assert/strict";
import { deferUnlessRemounted } from "../src/unmount-guard.ts";

function manual() {
  const queue: Array<() => void> = [];
  return { schedule: (fn: () => void) => queue.push(fn), flush: () => queue.splice(0).forEach((fn) => fn()) };
}

test("真卸载：下一拍仍未挂上就收尾", () => {
  const mounted = { current: false };
  const q = manual();
  let released = 0;
  deferUnlessRemounted(mounted, () => released++, q.schedule);
  assert.equal(released, 0, "当拍不收，等下一拍");
  q.flush();
  assert.equal(released, 1);
});

test("热更新 / StrictMode：拆了同一帧又挂上，不收尾（不杀进程）", () => {
  const mounted = { current: false };
  const q = manual();
  let released = 0;
  deferUnlessRemounted(mounted, () => released++, q.schedule);
  mounted.current = true; // effect 重跑的 setup
  q.flush();
  assert.equal(released, 0);
});

test("默认用 setTimeout 排到下一拍", async () => {
  const mounted = { current: false };
  let released = false;
  deferUnlessRemounted(mounted, () => {
    released = true;
  });
  assert.equal(released, false);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(released, true);
});
