import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CHAT_PROCESS_LEVELS,
  EMPTY_OPEN_STATE,
  isOpen,
  normalizeChatProcess,
  processOpenByDefault,
  setOpen,
} from "../src/chat-process.ts";

test("过程显示档位与 settings.rs 白名单一致，认不出按收起", () => {
  const rust = readFileSync(new URL("../src-tauri/src/settings.rs", import.meta.url), "utf8");
  const table = /const KNOWN_CHAT_PROCESS[^=]*=\s*\[([^\]]*)\]/.exec(rust)?.[1] ?? "";
  assert.deepEqual([...table.matchAll(/"([^"]+)"/g)].map((m) => m[1]), [...CHAT_PROCESS_LEVELS]);
  assert.equal(normalizeChatProcess(undefined), "compact");
  assert.equal(normalizeChatProcess("verbose"), "compact");
});

test("三档各开到哪：收起全关，显示思考只开到思考，全部展开连工具细节一起开", () => {
  const row = (level: (typeof CHAT_PROCESS_LEVELS)[number]) =>
    (["turn", "thinking", "detail"] as const).map((w) => processOpenByDefault(level, w));
  assert.deepEqual(row("compact"), [false, false, false]);
  assert.deepEqual(row("thinking"), [true, true, false]);
  assert.deepEqual(row("full"), [true, true, true]);
});

test("人点过的以人点的为准，换默认档也不翻回去", () => {
  const closed = setOpen(EMPTY_OPEN_STATE, ["a"], false);
  assert.equal(isOpen(closed, "a", true), false);
  assert.equal(isOpen(closed, "b", true), true);
  const reopened = setOpen(closed, ["a"], true);
  assert.equal(isOpen(reopened, "a", false), true);
  assert.equal(isOpen(EMPTY_OPEN_STATE, "a"), false);
});
