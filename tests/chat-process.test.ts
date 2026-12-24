import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CHAT_PROCESS_LEVELS,
  CHAT_PROCESS_LABEL,
  EMPTY_OPEN_STATE,
  chatProcessMenuItems,
  hidesLiveSteps,
  isOpen,
  normalizeChatProcess,
  processOpenByDefault,
  setOpen,
} from "../src/chat-process.ts";

test("过程显示档位与 settings.rs 白名单一致，认不出按常规", () => {
  const rust = readFileSync(new URL("../src-tauri/src/settings.rs", import.meta.url), "utf8");
  const table = /const KNOWN_CHAT_PROCESS[^=]*=\s*\[([^\]]*)\]/.exec(rust)?.[1] ?? "";
  assert.deepEqual([...table.matchAll(/"([^"]+)"/g)].map((m) => m[1]), [...CHAT_PROCESS_LEVELS]);
  assert.equal(normalizeChatProcess(undefined), "normal");
  assert.equal(normalizeChatProcess("verbose"), "normal");
  assert.deepEqual(CHAT_PROCESS_LEVELS.map((l) => CHAT_PROCESS_LABEL[l]), ["简洁", "常规", "显示思考", "详尽"]);
});

test("四档各开到哪：简洁与常规做完都收起、只有简洁连进行中也不列，显示思考只开到思考，详尽连工具细节一起开", () => {
  const row = (level: (typeof CHAT_PROCESS_LEVELS)[number]) =>
    (["turn", "thinking", "detail"] as const).map((w) => processOpenByDefault(level, w));
  assert.deepEqual(row("brief"), [false, false, false]);
  assert.deepEqual(row("normal"), [false, false, false]);
  assert.deepEqual(CHAT_PROCESS_LEVELS.filter(hidesLiveSteps), ["brief"]);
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

test("聊天 ⋯ 里的换档组：四档都在、勾着当前这档，点哪档交出哪档", () => {
  const picked: string[] = [];
  const rows = chatProcessMenuItems("thinking", (l) => picked.push(l)).filter((it) => it.label);
  assert.deepEqual(rows.map((it) => [it.label, it.checked]), [["简洁", false], ["常规", false], ["显示思考", true], ["详尽", false]]);
  rows[0].onSelect!();
  assert.deepEqual(picked, ["brief"]);
});
