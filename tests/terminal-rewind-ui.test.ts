import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 终端 ⋯ 菜单「回退到某一步…」与「在终端里按回车也留快照」。esbuild 内联打包 + JSDOM，口径同 conversation-rewind-ui
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client';
      export {default as TerminalRewind} from './src/components/TerminalRewind';
      export {useTurnCheckpoints} from './src/use-turn-checkpoints';`,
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

const T0 = Date.parse("2026-12-25T01:00:00.000Z");
const says = (role: string, text: string, ms: number) => ({
  role, blocks: [{ kind: "text", text, toolName: null }], timestamp: new Date(T0 + ms).toISOString(), usage: null,
});
const conv = [says("user", "改摘要", 0), says("assistant", "好", 9_000), says("user", "改结论", 60_000)];
const typed = (id: string, ms: number) => ({
  id, sessionKey: "session:s1", turnIndex: 0, label: "在终端里发出的一句", cwd: "/repo", kind: "git", createdAtMs: T0 + ms, fileCount: 1, captureMode: "terminal_typed",
});

async function withDom(run: (kit: any) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const calls: Array<[string, any]> = [];
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: any) => {
        calls.push([cmd, args]);
        if (cmd === "checkpoint_preview") return { id: args.checkpointId, cwd: "/repo", kind: "git", unchangedCount: 0, files: [{ path: "a.md", action: "restore" }] };
        if (cmd === "checkpoint_restore") return { restored: 1, deleted: 0, processedPaths: ["a.md"], failedPaths: [] };
        if (cmd === "checkpoint_list") return [];
        if (cmd === "checkpoint_capture") return typed("cap", 0);
        return null;
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
  const host = dom.window.document.getElementById("root")!;
  const root = compiled.exports.createRoot(host);
  try {
    await run({ ...compiled.exports, host, root, calls });
  } finally {
    await compiled.exports.act(async () => root.unmount());
    for (const [key, desc] of restore) desc ? Object.defineProperty(globalThis, key, desc) : delete (globalThis as any)[key];
    dom.window.close();
  }
}

test("先选一句提问再确认：恢复那份快照、原话放回输入行，然后收起", async () => {
  await withDom(async ({ createElement: h, act, TerminalRewind, host, root, calls }) => {
    const inserted: string[] = [], notices: string[] = [];
    let closed = 0;
    const draw = (checkpoints: unknown[]) =>
      act(async () => root.render(h(TerminalRewind, {
        messages: conv, checkpoints, paginated: false, generating: false,
        onInsertText: (t: string) => inserted.push(t), onClose: () => (closed += 1), onNotice: (t: string) => notices.push(t),
      })));
    await draw([]);
    assert.match(host.textContent!, /还没有能退回的一步/);

    await draw([typed("c1", 300), typed("c2", 60_200)]);
    const rows = [...host.querySelectorAll("[data-rewind-turn]")] as HTMLButtonElement[];
    assert.deepEqual(rows.map((r) => [r.dataset.rewindTurn, r.querySelector("span")!.textContent]), [["c2", "改结论"], ["c1", "改摘要"]]);
    await act(async () => rows[1].click());
    assert.match(host.textContent!, /对话记录保持不变/);

    // 取消回到选提问这一步，不整个收起
    const button = (name: string) => ([...host.querySelectorAll("button")] as HTMLButtonElement[]).find((b) => b.textContent!.startsWith(name))!;
    await act(async () => button("取消").click());
    assert.equal(closed, 0);
    await act(async () => (host.querySelector('[data-rewind-turn="c1"]') as HTMLButtonElement).click());
    await act(async () => button("确认回退文件").click());
    assert.equal(calls.find(([cmd]: [string]) => cmd === "checkpoint_restore")[1].checkpointId, "c1");
    assert.deepEqual([inserted, notices, closed], [["改摘要"], ["已恢复 1 个文件"], 1]);
  });
});

test("终端里按回车发出一句就拍一份；普通终端、选菜单、只讨论的对话不拍", async () => {
  await withDom(async ({ createElement: h, act, useTurnCheckpoints, root, calls }) => {
    let agent = true, menu = false, readOnly = false, api: any = null;
    function Harness() {
      api = useTurnCheckpoints({
        tabId: "t1", sessionId: "s1", conv, readOnly, cwd: () => "/repo", canType: () => agent, menuOpen: () => menu, enter: "\r",
      });
      return null;
    }
    const draw = () => act(async () => root.render(h(Harness)));
    const type = (...keys: string[]) => act(async () => keys.forEach((k) => api.noteInputRef.current(k)));
    const taken = () => calls.filter(([cmd]: [string]) => cmd === "checkpoint_capture").map(([, a]: [string, any]) => [a.captureMode, a.turnIndex, a.sessionKey]);
    await draw();
    await type("改", "一下", "\r");
    assert.deepEqual(taken(), [["terminal_typed", 2, "session:s1"]]);
    assert.deepEqual(api.checkpoints.map((c: any) => c.id), ["cap"]);

    menu = true;
    await type("\x1b[B", "\r");
    menu = false;
    agent = false;
    await type("ls", "\r");
    agent = true;
    readOnly = true;
    await draw();
    await type("聊聊", "\r");
    assert.equal(taken().length, 1);
  });
});
