import assert from "node:assert/strict";
import test from "node:test";
import { forkSurface, historyGoesToTerminal, launchSurface, openSurfaceDefault, shouldDeferTerminal, shouldSyncBlankTabSurface, stripAnsiLog, topBarModeSpec } from "../src/tab-surface.ts";

test("设置只认 terminal，缺省与乱值都是聊天", () => {
  assert.equal(openSurfaceDefault(undefined), "chat");
  assert.equal(openSurfaceDefault(null), "chat");
  assert.equal(openSurfaceDefault("chat"), "chat");
  assert.equal(openSurfaceDefault("terminal"), "terminal");
  assert.equal(openSurfaceDefault("split"), "chat");
});

test("新开的对话标签跟设置走；列表点开历史预览（resumeLazy）先看聊天记录", () => {
  assert.equal(launchSurface({ reused: false, setting: undefined }), "chat");
  assert.equal(launchSurface({ reused: false, setting: "terminal" }), "terminal");
  assert.equal(launchSurface({ reused: false, setting: "terminal", resumeLazy: true }), "chat");
  assert.equal(launchSurface({ reused: true, setting: "terminal", resumeLazy: true }), null);
});

test("切回已开着的标签不改它当前的显示", () => {
  assert.equal(launchSurface({ reused: true, setting: "terminal" }), null);
  assert.equal(launchSurface({ reused: true, setting: "chat" }), null);
});

test("入口写死的照写：纯终端类入口固定终端，复用时也一样", () => {
  assert.equal(launchSurface({ surface: "chat", reused: false, setting: "terminal" }), "chat");
  assert.equal(launchSurface({ surface: "terminal", reused: true, setting: "chat" }), "terminal");
});

test("shouldSyncBlankTabSurface：只同步尚未启动且无会话的空白普通对话标签", () => {
  assert.equal(shouldSyncBlankTabSurface({}, undefined), true);
  assert.equal(shouldSyncBlankTabSurface({}, { alive: false, running: false, sessionId: null }), true);
  assert.equal(shouldSyncBlankTabSurface({}, { alive: true, running: true, sessionId: null }), false);
  assert.equal(shouldSyncBlankTabSurface({}, { alive: false, running: false, sessionId: "s1" }), false);
  assert.equal(shouldSyncBlankTabSurface({ shellOnly: true }, undefined), false);
  assert.equal(shouldSyncBlankTabSurface({ customRuntimeId: "rt-1" }, undefined), false);
  assert.equal(shouldSyncBlankTabSurface({ resumeSessionId: "s1" }, undefined), false);
  assert.equal(shouldSyncBlankTabSurface({ forkSessionId: "s1" }, undefined), false);
});

test("登录、更新、run 脚本永远落终端；纯协议原生运行中点「去终端回答」改落聊天页", () => {
  assert.equal(launchSurface({ shellOnly: true, reused: false, setting: "chat" }), "terminal");
  assert.equal(launchSurface({ prefillCommand: "claude update", surface: "chat", reused: true, setting: "chat" }), "terminal");
  assert.equal(
    launchSurface({ surface: "terminal", reused: true, setting: "terminal", nativeRuntime: true }),
    "chat",
  );
  assert.equal(
    launchSurface({ shellOnly: true, surface: "terminal", reused: false, setting: "chat", nativeRuntime: true }),
    "terminal",
  );
});

test("顶栏分流：全模式统一三键（不放 >_），按运行方式决定 ⋯ 菜单切换语义", () => {
  // 纯协议原生运行中：⋯ 改用终端模式（需重启接回）
  assert.deepEqual(
    topBarModeSpec({
      surface: "chat",
      terminalOnly: false,
      actualNativeRuntime: true,
      plannedNativeRuntime: true,
      dualClientNative: false,
      hasPty: true,
    }),
    {
      menuSwitch: { label: "改用终端模式打开", targetSurface: "terminal", switchNative: true },
      showAsideButton: true,
    },
  );
  // 纯协议原生未启动前同样走重启接回语义
  assert.deepEqual(
    topBarModeSpec({
      surface: "chat",
      terminalOnly: false,
      actualNativeRuntime: false,
      plannedNativeRuntime: true,
      dualClientNative: false,
      hasPty: false,
    }),
    {
      menuSwitch: { label: "改用终端模式打开", targetSurface: "terminal", switchNative: true },
      showAsideButton: true,
    },
  );
  // 双客户端（Codex / OpenCode）：⋯ 同进程当场切换
  assert.deepEqual(
    topBarModeSpec({
      surface: "chat",
      terminalOnly: false,
      actualNativeRuntime: false,
      plannedNativeRuntime: false,
      dualClientNative: true,
      hasPty: true,
    }),
    {
      menuSwitch: { label: "改用终端模式打开", targetSurface: "terminal", switchNative: false },
      showAsideButton: true,
    },
  );
  // 兼容模式（Claude 官方订阅 / agy 网关 / 自动回落）：同样不放 >_，⋯ 同进程当场切换
  assert.deepEqual(
    topBarModeSpec({
      surface: "chat",
      terminalOnly: false,
      actualNativeRuntime: false,
      plannedNativeRuntime: false,
      dualClientNative: false,
      hasPty: true,
    }),
    {
      menuSwitch: { label: "改用终端模式打开", targetSurface: "terminal", switchNative: false },
      showAsideButton: true,
    },
  );
  // 终端模式：去掉侧边提问，⋯ 放「改用聊天模式打开」
  assert.deepEqual(
    topBarModeSpec({
      surface: "terminal",
      terminalOnly: false,
      actualNativeRuntime: false,
      plannedNativeRuntime: false,
      dualClientNative: false,
      hasPty: true,
    }),
    {
      menuSwitch: { label: "改用聊天模式打开", targetSurface: "chat", switchNative: true },
      showAsideButton: false,
    },
  );
  // 纯 shell / 自定义运行时：不给模式切换
  assert.deepEqual(
    topBarModeSpec({
      surface: "terminal",
      terminalOnly: true,
      actualNativeRuntime: false,
      plannedNativeRuntime: false,
      dualClientNative: false,
      hasPty: true,
    }),
    { menuSwitch: null, showAsideButton: false },
  );
});

test("stripAnsiLog 剥除 CSI/OSC 控制序列并统一换行为 LF", () => {
  assert.equal(stripAnsiLog("\x1b[32mhello\x1b[0m\r\n\x1b]0;title\x07world\r"), "hello\nworld\n");
});

test("shouldDeferTerminal：纯协议原生聊天即使 autoStart 也推迟建 xterm，终端可见或非原生自动启动立即建", () => {
  assert.equal(
    shouldDeferTerminal({ coveredByChat: true, autoStart: true, resumeKick: false, expectPureProtocolNative: true }),
    true,
  );
  assert.equal(
    shouldDeferTerminal({ coveredByChat: true, autoStart: false, resumeKick: true, expectPureProtocolNative: true }),
    true,
  );
  assert.equal(
    shouldDeferTerminal({ coveredByChat: false, autoStart: true, resumeKick: false, expectPureProtocolNative: true }),
    false,
  );
  assert.equal(
    shouldDeferTerminal({ coveredByChat: true, autoStart: true, resumeKick: false, expectPureProtocolNative: false }),
    false,
  );
  assert.equal(
    shouldDeferTerminal({ coveredByChat: true, autoStart: false, resumeKick: false, expectPureProtocolNative: false }),
    true,
  );
});

test("分叉跟工作界面走；设为终端但只有聊天协议能整段分叉的留在聊天里", () => {
  const fork = (setting: string, over: Partial<Parameters<typeof forkSurface>[0]> = {}) =>
    forkSurface({ setting, partial: false, cliFork: true, protocolFork: true, ...over });
  assert.equal(fork("chat"), "chat");
  assert.equal(fork("terminal"), "terminal");
  assert.equal(fork("terminal", { cliFork: false }), "chat");
  assert.equal(fork("terminal", { cliFork: false, protocolFork: false }), "terminal", "都不能分叉：依据摘要新开，仍在终端");
  assert.equal(fork("terminal", { cliFork: false, partial: true }), "terminal");
});

test("旧对话直接进终端：只在工作界面是终端时生效，默认关", () => {
  assert.equal(historyGoesToTerminal(null), false);
  assert.equal(historyGoesToTerminal({ openSurface: "terminal" }), false);
  assert.equal(historyGoesToTerminal({ openSurface: "terminal", openHistoryInTerminal: true }), true);
  assert.equal(historyGoesToTerminal({ openSurface: "chat", openHistoryInTerminal: true }), false);
});
