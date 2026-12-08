import assert from "node:assert/strict";
import test from "node:test";
import {
  idleTabTitle,
  isTerminalIdle,
  welcomeCwdShown,
  cwdChipLabel,
} from "../src/terminal-welcome.ts";

test("无 PTY 或尚未上报都算未启动", () => {
  assert.equal(isTerminalIdle(null), true);
  assert.equal(isTerminalIdle(undefined), true);
  assert.equal(isTerminalIdle({ ptyId: null }), true);
  assert.equal(isTerminalIdle({ ptyId: "" }), true);
  assert.equal(isTerminalIdle({ ptyId: "pty-1" }), false);
});

test("空态目录短名：空串和裸 ~ 都显示 ~，家目录折 ~", () => {
  assert.equal(welcomeCwdShown("", "/Users/me"), "~");
  assert.equal(welcomeCwdShown("  ", "/Users/me"), "~");
  assert.equal(welcomeCwdShown("~", "/Users/me"), "~");
  assert.equal(welcomeCwdShown("/Users/me", "/Users/me"), "~");
  assert.equal(welcomeCwdShown("/Users/me/src", "/Users/me"), "~/src");
  assert.equal(welcomeCwdShown("/opt/app", "/Users/me"), "/opt/app");
  assert.equal(welcomeCwdShown("/Users/me/src", ""), "/Users/me/src");
  assert.equal(
    welcomeCwdShown("C:\\Users\\me\\proj", "C:\\Users\\me", true),
    "~/proj",
  );
});

test("未启动且目录是 ~ 时标签写成未启动", () => {
  assert.equal(idleTabTitle("~", true), "未启动");
  assert.equal(idleTabTitle("", true), "未启动");
  assert.equal(idleTabTitle("/Users/me/src", true), null);
  assert.equal(idleTabTitle("/Users/me/ccode/scratch", true), "未启动");
  assert.equal(idleTabTitle("C:\\Users\\me\\ccode\\scratch", true), "未启动");
  assert.equal(idleTabTitle("~", false), null);
});

test("cwdChipLabel：项目名 / 随手聊 / 主目录 / 文件夹名", () => {
  const base = { home: "/Users/u", projectPaths: ["/work/a"], recentRepos: [{ path: "/work/a", name: "测试项目" }] };
  assert.equal(cwdChipLabel({ ...base, cwd: "~" }), "主目录");
  assert.equal(cwdChipLabel({ ...base, cwd: "/Users/u/" }), "主目录");
  assert.equal(cwdChipLabel({ ...base, cwd: "/Users/u/ccode/scratch" }), "随手聊");
  assert.equal(cwdChipLabel({ ...base, cwd: "/work/a" }), "测试项目");
  assert.equal(cwdChipLabel({ ...base, cwd: "/tmp/some-folder" }), "some-folder");
});
