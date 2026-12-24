import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { supportsConversationRewind } from "../src/chat-channel.ts";

// 「回退到此步」连对话一起退（后端 chat_channel/rewind.rs）。esbuild 内联打包 + JSDOM，口径同 turn-checkpoints
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client';
      export {default as CheckpointRewindDialog, useCheckpointRewind, laterSamePrompts} from './src/components/CheckpointRewindDialog';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

const says = (role: string, text: string, id: string) => ({ id, role, blocks: [{ kind: "text", text }], timestamp: null, usage: null });
const messages = [says("user", "继续", "u1"), says("assistant", "好", "a1"), says("user", "继续 ", "u2"), says("assistant", "好了", "a2")];
const checkpoint = { id: "cp-1", tabId: "t1", cwd: "/repo", turnIndex: 0, createdAt: 0 };

test("只有接了退回接口、正由 Mesa 直连、已有会话文件的对话才能退", () => {
  const snap = (over: object) => ({ tabId: "t1", agent: "codex", kind: "codex", connection: "connected", transcriptPath: "/s.jsonl", ...over }) as any;
  assert.equal(supportsConversationRewind(snap({}), true), true);
  assert.equal(supportsConversationRewind(snap({}), false), false);
  assert.equal(supportsConversationRewind(snap({ connection: "lost" }), true), false);
  assert.equal(supportsConversationRewind(snap({ transcriptPath: null }), true), false);
  // OpenCode 退对话会自己动文件，绕过 Mesa 的勾选与备份，不接
  assert.equal(supportsConversationRewind(snap({ agent: "opencode" }), true), false);
});

test("连对话一起退：默认不勾；先退对话再恢复文件，对话没退成就不动文件", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const calls: Array<[string, any]> = [];
  const broken = new Set<string>();
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: any) => {
        if (cmd === "checkpoint_preview") {
          return { id: "cp-1", cwd: "/repo", kind: "git", unchangedCount: 0, previewToken: "v1", files: [{ path: "a.md", action: "restore", diskFingerprint: "x" }] };
        }
        calls.push([cmd, args]);
        if (broken.has(cmd)) throw `${cmd} 失败`;
        return cmd === "checkpoint_restore" ? { restored: 1, deleted: 0, processedPaths: ["a.md"], failedPaths: [] } : null;
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
  const { createElement: h, act, createRoot, CheckpointRewindDialog, useCheckpointRewind, laterSamePrompts } = compiled.exports;
  assert.equal(laterSamePrompts(messages, messages[0]), 1);
  assert.equal(laterSamePrompts(messages, messages[2]), 0);

  let ctrl: any = null;
  let generating = false;
  let conversation: unknown = { tabId: "t1", messages };
  function Harness() {
    ctrl = useCheckpointRewind({ generating, conversation, onRestoreTextToComposer: () => {} });
    const s = ctrl.modalState;
    return h("div", null, h("p", { id: "notice" }, ctrl.notice),
      s && h(CheckpointRewindDialog, { ...s, generating, onToggleSelectPath: ctrl.toggleSelectPath, onToggleSelectAll: ctrl.toggleSelectAll,
        onRefreshPreview: ctrl.refreshPreview, onToggleRestoreToComposer: ctrl.setRestoreToComposer, onToggleConversation: ctrl.setConversation,
        onConfirm: () => void ctrl.confirmRewind(), onClose: ctrl.closeDialog }));
  }
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const draw = () => act(async () => root.render(h(Harness)));
  const open = async () => {
    await draw();
    await act(async () => ctrl.openDialog(checkpoint, "继续", messages[0]));
  };
  const box = () => Array.from(host.querySelectorAll("label")).find((l) => l.textContent!.includes("对话一起退回"))?.querySelector("input");
  const confirm = () => Array.from(host.querySelectorAll("button")).find((b) => b.textContent!.startsWith("确认退回") || b.textContent!.startsWith("确认回退"))!;
  const names = () => calls.map(([cmd]) => cmd);
  try {
    await open();
    assert.equal(box()!.checked, false);
    await act(async () => box()!.click());
    assert.match(confirm().textContent!, /确认退回对话和文件（1）/);
    await act(async () => confirm().click());
    assert.deepEqual(names(), ["chat_channel_rewind", "checkpoint_restore"]);
    assert.deepEqual(calls[0][1], { tabId: "t1", text: "继续", messageId: "u1", laterSame: 1 });
    assert.match(host.querySelector("#notice")!.textContent!, /对话已退回到这一句之前；.*1 个文件/);

    // 对话没退成：文件不动，窗口留着说明原因
    calls.length = 0;
    broken.add("chat_channel_rewind");
    await open();
    await act(async () => box()!.click());
    await act(async () => confirm().click());
    assert.deepEqual(names(), ["chat_channel_rewind"]);
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /chat_channel_rewind 失败/);

    // 对话退了、文件没恢复：说清楚退到哪一步，重新预览后再点只重试文件
    const refresh = () => act(async () => host.querySelector<HTMLButtonElement>('[data-checkpoint-refresh="1"]')!.click());
    await refresh();
    assert.equal(box()!.checked, true);
    broken.clear();
    broken.add("checkpoint_restore");
    calls.length = 0;
    await act(async () => confirm().click());
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /对话已经退回，文件没有恢复/);
    assert.equal(box(), undefined);
    broken.clear();
    calls.length = 0;
    await refresh();
    await act(async () => confirm().click());
    assert.deepEqual(names(), ["checkpoint_restore"]);

    // 生成中勾了对话就不能确认
    generating = true;
    await open();
    await act(async () => box()!.click());
    assert.equal(confirm().disabled, true);
    await act(async () => ctrl.closeDialog());

    // 退不了的家：没有这一项
    generating = false;
    conversation = null;
    await open();
    assert.equal(box(), undefined);
    assert.ok(host.textContent!.includes("对话记录保持不变"));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
