import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  composerEnterAction,
  immediateKeyLabel,
  normalizeSendKey,
  SEND_KEYS,
  sendKeyHint,
  withSendKey,
} from "../src/send-key.ts";

const press = (mods: string, key = "Enter") => ({
  key,
  shiftKey: mods.includes("S"),
  ctrlKey: mods.includes("C"),
  metaKey: mods.includes("M"),
});

test("Enter 发送：Shift+Enter 换行；生成中 ⌘/Ctrl+Enter 立即发送，空闲时等同发送", () => {
  assert.equal(composerEnterAction(press(""), "enter", false), "send");
  assert.equal(composerEnterAction(press(""), "enter", true), "send");
  assert.equal(composerEnterAction(press("S"), "enter", false), null);
  assert.equal(composerEnterAction(press("C"), "enter", true), "immediate");
  assert.equal(composerEnterAction(press("M"), "enter", true), "immediate");
  assert.equal(composerEnterAction(press("C"), "enter", false), "send");
  assert.equal(composerEnterAction(press("CS"), "enter", true), null);
});

test("⌘/Ctrl+Enter 发送：单按 Enter 只换行；立即发送多按一个 Shift", () => {
  assert.equal(composerEnterAction(press(""), "mod-enter", false), null);
  assert.equal(composerEnterAction(press("S"), "mod-enter", true), null);
  assert.equal(composerEnterAction(press("C"), "mod-enter", true), "send", "生成中也只是排队，不会误停当前这轮");
  assert.equal(composerEnterAction(press("M"), "mod-enter", false), "send");
  assert.equal(composerEnterAction(press("CS"), "mod-enter", true), "immediate");
  assert.equal(composerEnterAction(press("CS"), "mod-enter", false), "send");
});

test("不是回车的键一律不管", () => {
  for (const k of SEND_KEYS) assert.equal(composerEnterAction(press("C", "a"), k, true), null);
});

test("提示文字跟着设置走", () => {
  assert.equal(sendKeyHint("enter", "Ctrl+"), "Enter 发送 · Shift+Enter 换行");
  assert.equal(sendKeyHint("mod-enter", "Ctrl+"), "Ctrl+Enter 发送 · Enter 换行");
  assert.equal(sendKeyHint("mod-enter", "⌘"), "⌘Enter 发送 · Enter 换行");
  assert.equal(immediateKeyLabel("mod-enter", "Ctrl+"), "Ctrl+Shift+Enter");
  assert.equal(immediateKeyLabel("mod-enter", "⌘"), "⌘⇧Enter");
  assert.equal(withSendKey("排队（Enter 也是）", "mod-enter", "Ctrl+"), "排队（Ctrl+Enter 也是）");
  assert.equal(withSendKey("排队（Enter 也是）", "enter"), "排队（Enter 也是）");
});

test("档位与后端白名单同表，认不出的按 Enter 发送", () => {
  const rs = readFileSync(new URL("../src-tauri/src/settings.rs", import.meta.url), "utf8");
  const m = rs.match(/KNOWN_SEND_KEYS: \[&str; \d+\] = \[([^\]]+)\]/);
  assert.ok(m, "后端白名单不见了");
  assert.deepEqual([...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]), [...SEND_KEYS]);
  assert.equal(normalizeSendKey("tab"), "enter");
  assert.equal(normalizeSendKey(undefined), "enter");
});
