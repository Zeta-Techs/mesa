import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ASIDE_NATIVE_AGENTS } from "../src/chat-aside.ts";
import { INSPECT_AGENTS as CONSULT_INSPECT } from "../src/consult.ts";
import { WALLET_HOSTS } from "../src/gateway-balance.ts";
import { INSPECT_AGENTS as ASSISTANT_INSPECT } from "../src/project-assistant.ts";

// 前后端各写一份的小名单：直接读 Rust 源码逐字比对，改一边忘了另一边这里会红
function rustList(file: string, name: string): string[] {
  const src = readFileSync(`src-tauri/src/${file}`, "utf8");
  const m = new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`).exec(src);
  assert.ok(m, `${file} 里找不到 ${name}`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

test("能只读看项目的四家：研讨、项目助手、侧边提问与后端两处一致", () => {
  const rustConsult = rustList("consult.rs", "INSPECT_AGENTS");
  assert.deepEqual(rustList("ask_aside.rs", "NATIVE_INSPECT_AGENTS"), rustConsult);
  assert.deepEqual([...CONSULT_INSPECT], rustConsult);
  assert.deepEqual([...ASSISTANT_INSPECT], rustConsult);
  assert.deepEqual([...ASIDE_NATIVE_AGENTS], rustConsult);
});

test("网关余额出卡的站点名单与后端 gateway_balance.rs 一致", () => {
  assert.deepEqual([...WALLET_HOSTS], rustList("gateway_balance.rs", "WALLET_HOSTS"));
});
