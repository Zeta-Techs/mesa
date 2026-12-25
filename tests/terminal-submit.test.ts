import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_LINE, noteTerminalInput, type TypedLine } from "../src/terminal-submit.ts";

const ENTER = "\x1b[13u";

/** 逐次写进终端，返回每次回车算不算发出一句话 */
function run(keys: Array<string | { menu: string }>): boolean[] {
  let line: TypedLine = EMPTY_LINE;
  const out: boolean[] = [];
  for (const k of keys) {
    const data = typeof k === "string" ? k : k.menu;
    const r = noteTerminalInput(line, data, { enter: ENTER, menuOpen: typeof k !== "string" });
    line = r.line;
    if (!data.startsWith("\x1b[200~") && (data.includes("\r") || data.includes(ENTER))) out.push(r.submitted);
    else assert.equal(r.submitted, false);
  }
  return out;
}

test("打字、中文输入、粘贴、翻历史之后按回车都算发出一句话", () => {
  assert.deepEqual(run(["改", "一下", "\r"]), [true]);
  assert.deepEqual(run(["h", "i", ENTER]), [true]);
  assert.deepEqual(run(["\x1b[200~第一行\n第二行\r\x1b[201~", "\r"]), [true]);
  assert.deepEqual(run(["\x1b[A", "\r"]), [true]);
  assert.deepEqual(run(["\x12", "ab", "\r"]), [true]);
});

test("空回车、斜杠与 ! 命令、选菜单、清掉的一行都不算", () => {
  assert.deepEqual(run(["\r"]), [false]);
  assert.deepEqual(run(["/", "m", "odel", "\r"]), [false]);
  assert.deepEqual(run(["!ls", "\r"]), [false]);
  assert.deepEqual(run([{ menu: "\x1b[B" }, { menu: "\r" }]), [false]);
  assert.deepEqual(run(["写了一半", "\x03", "\r"]), [false]);
  assert.deepEqual(run(["\x1b[I", "\x1b[O", "\r"]), [false], "终端得焦、失焦的上报不是打字");
});

test("换行不是发出；@ 选中文件后再按一次回车才真正发出，两次都留", () => {
  assert.deepEqual(run(["第一行", "\x1b\r", "第二行", "\r"]), [false, true]);
  assert.deepEqual(run(["第一行", "\n", "第二行", "\r"]), [true]);
  assert.deepEqual(run(["看 @no", "\r", "\r", "\r"]), [true, true, false]);
});

test("发出之后重新记：上一句的字不带到下一次回车", () => {
  assert.deepEqual(run(["你好", "\r", "\r"]), [true, false]);
  assert.deepEqual(run(["/clear", "\r", "继续", "\r"]), [false, true]);
});
