import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { checkOutline } from "../src/outline-check.ts";

const bundle = await build({
  stdin: {
    contents: `export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';
      export { default as Panel } from './src/components/OutlineQuestionMatrixPanel';`,
    resolveDir: process.cwd(), loader: "tsx",
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [{ name: "outline-citations-ipc", setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps/ }, ({ path }) => ({ path, namespace: "tauri" }));
    builder.onLoad({ filter: /.*/, namespace: "tauri" }, () => ({
      contents: "export const invoke = (...args) => globalThis.__outlineInvoke(...args); export const listen = async () => () => {};",
    }));
  } }],
});
const req = createRequire(import.meta.url);
const evaluated = { exports: {} as Record<string, unknown> };
new Function("require", "exports", "module", bundle.outputFiles[0].text)(req, evaluated.exports, evaluated);
const { createElement, act, createRoot, Panel } = evaluated.exports as {
  createElement: typeof import("react").createElement;
  act: typeof import("react").act;
  createRoot: typeof import("react-dom/client").createRoot;
  Panel: typeof import("../src/components/OutlineQuestionMatrixPanel").default;
};

test("R44 三视图读取大纲证据并隔离复用论断编号的作者裁决", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>");
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const projectRoot = "C:/science/project";
  const outlineRoot = "C:/science/worktree";
  const notes = JSON.stringify([
    { id: "A", bibKey: "A2024", reviewStatus: "reviewed", fulltextStatus: "fulltext", sourceVersion: "a1", datasetId: "trial-a", conditions: { 负载: "10 mA/cm²", 时长: "100 h" }, sourceLocation: "p.8" },
    { id: "B", bibKey: "B2025", reviewStatus: "reviewed", fulltextStatus: "fulltext", sourceVersion: "b1", datasetId: "trial-a", conditions: { 负载: "100 mA/cm²", 时长: "20 h" }, sourceLocation: "图 2" },
    { id: "C", bibKey: "C2026", reviewStatus: "reviewed", fulltextStatus: "abstract" },
  ]);
  const outline = (label: string, wording: string) => `## 稳定性\n研究问题：负载与时长如何对应？\n- ${label}：${wording}\n\n## 证据矩阵\n| 论断编号 | 论文 | 证据关系 | 页码 |\n| --- | --- | --- | --- |\n| ${label} | [@A2024] | 支持 | p.8 |\n| ${label} | [@B2025] | 条件不可比 | 图 2 |\n| ${label} | [@C2026] | 缺全文 | — |`;
  const included = JSON.stringify(["A", "B", "C"].map((id) => ({ id, decision: "included", title: "题录 " + id })));
  const saved: Record<string, { action: string; decidedAt: string }> = {};
  const revisions: string[] = [];
  const fetches: unknown[][] = [];
  const jumps: number[] = [];
  Reflect.set(globalThis, "__outlineInvoke", async (command: string, args: {
    projectRoot: string; outlineRoot: string; outlineRevision: string; fingerprint: string; action: string;
  }) => {
    assert.equal(args.projectRoot, projectRoot);
    assert.equal(args.outlineRoot, outlineRoot);
    revisions.push(args.outlineRevision);
    if (command === "outline_claim_decision_save") {
      assert.match(args.fingerprint, /^[0-9a-f]{64}$/);
      saved[args.fingerprint] = { action: args.action, decidedAt: "2026-12-17T00:00:00Z" };
    } else assert.equal(command, "outline_claim_decisions_read");
    return { ...saved };
  });
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const find = (label: string) => [...container.querySelectorAll("button")]
    .find((button) => button.getAttribute("aria-label") === label || button.textContent === label);
  const click = async (label: string) => { const button = find(label); assert(button, label); await act(async () => { button.click(); }); };
  const render = async (revision: string, label: string, wording: string) => {
    const { claims } = checkOutline({ outline: outline(label, wording), indexes: [notes], included });
    assert.equal(claims.length, 1);
    assert.equal(claims[0].evidence.length, 3);
    await act(async () => { root.render(createElement(Panel, { claims, projectRoot, outlineRoot,
      outlineRevision: revision, onJump: (line) => jumps.push(line), onFetch: (...args: unknown[]) => { fetches.push(args); } })); });
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
  };

  try {
    await render("a".repeat(64), "C1", "在各自条件下观察到差异");
    assert.equal(container.querySelector("summary")?.textContent, "稳定性");
    await click("按问题看");
    assert.match(container.querySelector("summary")?.textContent ?? "", /负载与时长/);
    assert.match(container.textContent!, /1 份独立一手全文/);
    assert.match(container.textContent!, /条件不可比 · @B2025.*100 mA\/cm².*20 h/);
    await click("回到补全文 · C2026");
    assert.equal(fetches.length, 1);
    await click("跳到论断第 3 行");
    assert.deepEqual(jumps, [3]);
    assert(find("确认论断 · C1")?.disabled);
    await click("保留分歧 · C1");
    assert.match(container.textContent!, /作者已裁决 · 保留分歧/);
    await click("按论文看");
    assert.equal(container.querySelectorAll("summary").length, 3);
    assert.ok([...container.querySelectorAll("summary")].some((row) => row.textContent?.includes("C2026")));
    await click("按问题看");
    await render("b".repeat(64), "C8", "在各自条件下观察到差异");
    assert.match(container.textContent!, /作者已裁决 · 保留分歧/);
    await render("c".repeat(64), "C8", "负载是差异的唯一原因");
    assert.doesNotMatch(container.textContent!, /作者已裁决/);
    assert.match(container.textContent!, /待作者重新裁决/);
    assert.deepEqual(revisions, ["a".repeat(64), "a".repeat(64), "b".repeat(64), "c".repeat(64)]);
    assert.equal(Object.keys(saved).length, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previous);
    Reflect.deleteProperty(globalThis, "__outlineInvoke");
  }
});
