/** 离开后回到主对话的接续小结：没有记录就写没有记录；变化与下一步只来自本机记录 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { buildReturnNote, isReturnAfterGap, type ReturnNoteInput } from "../src/main-chat-return.ts";

const steps = [
  { name: "文献检索", workspaceName: "lit-search" },
  { name: "文献精读", workspaceName: "lit-notes" },
] as ReturnNoteInput["steps"];
const save = (goalName: string, decidedAt: string, paths = ["a.md"]) =>
  ({ goalId: "", goalName, runId: "", paths, note: "", frozen: true, decidedAt, kind: "pipeline_merge" });
const receipt = (seq: number, kind: string, taskLabel: string, title: string, occurredAt: string, worktreePath: string | null = null) =>
  ({ seq, idempotencyKey: String(seq), kind, taskLabel, title, summary: "", occurredAt, worktreePath, workspaceName: null, runId: null, sourceKind: "task_block", sourceRef: null, notifiedAt: null });
const base = (over: Partial<Record<keyof ReturnNoteInput, unknown>> = {}) =>
  ({
    lastSeenAt: "2026-12-20T08:00:00Z", now: new Date("2026-12-21T08:00:00Z"),
    steps, workspaces: [], acceptanceLog: [], receipts: [], isWindows: true, ...over,
  }) as ReturnNoteInput;

test("没离开过、离开不久都不出小结", () => {
  assert.equal(buildReturnNote(base({ lastSeenAt: null })), null);
  assert.equal(isReturnAfterGap("2026-12-21T05:00:00Z", new Date("2026-12-21T08:00:00Z")), false);
  assert.equal(isReturnAfterGap("不是时间", new Date()), false);
});

test("没有任何记录时照实写，不说「没有变化」", () => {
  const note = buildReturnNote(base())!;
  assert.equal(note.last, "没有保存或任务记录");
  assert.deepEqual(note.changes, ["没有新的保存或任务记录"]);
  assert.equal(note.next, "可以开始「文献检索」");
  assert.equal(buildReturnNote(base({ steps: [] }))!.next, "还没有排步骤");
});

test("分清离开前后；同一任务只留最后一条；下一步跟着未完成的步骤走", () => {
  const ws = { id: "w2", name: "lit-notes", status: "active", mergedAt: null, worktreePath: "C:/ws/lit-notes", repoPath: "C:/p" };
  const note = buildReturnNote(base({
    workspaces: [ws],
    acceptanceLog: [save("lit-search / b1", "2026-12-20T07:00:00Z", ["papers/included.json", "papers/screening.md"])],
    receipts: [
      receipt(1, "awaiting_answer", "文献精读", "「文献精读」等你回答", "2026-12-20T10:00:00Z", "C:\\ws\\lit-notes"),
      receipt(2, "review_ready", "文献精读", "「文献精读」可以审阅", "2026-12-20T12:00:00Z", "C:\\ws\\lit-notes"),
      receipt(3, "adopted", "文献检索", "「文献检索」已保存", "2026-12-20T07:00:01Z"),
    ],
  }))!;
  assert.equal(note.last, "「文献检索」存进了项目（2 个文件）");
  assert.deepEqual(note.changes, ["「文献精读」可以审阅"]);
  assert.equal(note.next, "审阅「文献精读」的结果");
});

test("变化多时只列最近 4 条并写明还有几条；全部存完时如实说", () => {
  const names = ["甲", "乙", "丙", "丁", "戊", "己"];
  const note = buildReturnNote(base({
    steps: [{ name: "文献检索", workspaceName: "lit-search" }],
    acceptanceLog: [save("lit-search / b", "2026-12-19T00:00:00Z"), ...names.map((n, i) => save(n, `2026-12-20T1${i}:00:00Z`))],
  }))!;
  assert.equal(note.changes.length, 4);
  assert.match(note.changes[0]!, /「己」/);
  assert.equal(note.moreChanges, 2);
  assert.equal(note.next, "已排的步骤都存进了项目");
});

test("界面：离开够久才出现，点「知道了」收起；读记录失败时不出现", async () => {
  const compiled = await build({
    stdin: { contents: `export {createElement,act} from "react"; export {createRoot} from "react-dom/client"; export {default as Note} from "./src/components/MainChatReturnNote"; export {projectMainReuseKey} from "./src/quick-chat"; export {useAppStore} from "./src/store";`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", logLevel: "silent",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" }, define: { "import.meta.env": "{}", "import.meta.url": '"file:///x"' },
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  Object.assign(dom.window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  for (const [k, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  let broken = false;
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string) => {
    if (command === "list_projects") return [{ id: "p", name: "p", path: "/p", workMode: "research" }];
    if (command === "read_project_config") return { config: { steps, settings: [] } };
    if (command === "read_acceptance_log" && broken) throw new Error("读不了");
    return [];
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled.outputFiles[0]!.text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Note, projectMainReuseKey, useAppStore } = mod.exports;
  useAppStore.setState({ page: "terminal" });
  const host = dom.window.document.getElementById("root")!;
  const show = async () => {
    const root = createRoot(host);
    await act(async () => root.render(h(Note, { cwd: "/p", reuseKey: projectMainReuseKey("/p") })));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    return root;
  };
  try {
    let root = await show();
    assert.equal(host.textContent, "", "第一次来没有离开记录");
    await act(async () => root.unmount());
    const seen = Object.keys(dom.window.localStorage).find((k) => k.startsWith("ccode.mainChatLastSeen:"))!;
    assert.ok(seen);

    dom.window.localStorage.setItem(seen, "2020-01-01T00:00:00Z");
    root = await show();
    assert.match(host.textContent!, /离开前：没有保存或任务记录/);
    assert.match(host.textContent!, /下一步：可以开始「文献检索」/);
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "知道了")!.click());
    assert.equal(host.textContent, "");

    // 对话页切走后只是隐藏：在 Mesa 里去了别的页面也算离开，回来再判断
    await act(async () => useAppStore.setState({ page: "library" }));
    assert.notEqual(dom.window.localStorage.getItem(seen), "2020-01-01T00:00:00Z", "离开时记下时间");
    dom.window.localStorage.setItem(seen, "2020-01-01T00:00:00Z");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.equal(host.textContent, "", "人还在别的页面，不出小结");
    await act(async () => useAppStore.setState({ page: "terminal" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.match(host.textContent!, /下一步：可以开始「文献检索」/);
    await act(async () => root.unmount());

    broken = true;
    dom.window.localStorage.setItem(seen, "2020-01-01T00:00:00Z");
    root = await show();
    assert.equal(host.textContent, "", "读不全就不出小结");
    await act(async () => root.unmount());
  } finally {
    dom.window.close();
    for (const [k, d] of restore) d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k);
  }
});
