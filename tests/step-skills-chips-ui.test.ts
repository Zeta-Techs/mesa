import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

test("内置技能移除后：点一下让自己的技能顶替，再点取消", async () => {
  const compiled = await build({
    stdin: { contents: `export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client'; export { default as Chips } from './src/components/StepSkillsChips';`, resolveDir: process.cwd(), loader: "tsx" },
    loader: { ".css": "empty" }, bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    plugins: [{ name: "page-frame", setup(b) {
      b.onResolve({ filter: /\/(PageFrame|Select)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `export const quietActionClass = ""; export default () => null;`, loader: "js" }));
    } }],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const calls: unknown[] = [];
  let fail = false;
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: unknown) => {
    if (fail) throw "技能库正被占用";
    calls.push([command, args]);
    return null;
  } } });
  const module = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  const { createElement: h, act, createRoot, Chips } = module.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  let reloads = 0;
  const lib = (picked: string[]) => [
    { name: "my-notes", source: "github", provides: picked, pickedSlots: picked, outputs: [], inputs: [] },
    { name: "quarto-render", source: "builtin", provides: ["quarto-render"], outputs: [], inputs: [] },
  ];
  const render = (picked: string[]) => act(async () => root.render(h(Chips, {
    skills: ["my-notes", "quarto-render"], skillMeta: {}, available: [], skillLib: lib(picked),
    brief: "写法按 {skill:lit-notes} 技能。", onChange() {}, onSlotsChange: () => { reloads += 1; },
  })));
  const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent!.trim() === text);
  const click = (text: string) => act(async () => { button(text)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  try {
    await render([]);
    assert.match(host.textContent!, /这一步要用 lit-notes，还没挂/);
    assert.equal(button("由 quarto-render 顶替"), undefined, "内置技能不能去顶替别的位");
    await click("由 my-notes 顶替");
    assert.deepEqual(calls.at(-1), ["set_skill_slot", { name: "my-notes", slot: "lit-notes", on: true }]);
    assert.equal(reloads, 1);

    await render(["lit-notes"]);
    assert.doesNotMatch(host.textContent!, /还没挂/);
    assert.match(host.textContent!, /my-notes 顶替 lit-notes/);
    await click("取消");
    assert.deepEqual(calls.at(-1), ["set_skill_slot", { name: "my-notes", slot: "lit-notes", on: false }]);

    fail = true;
    await render([]);
    await click("由 my-notes 顶替");
    assert.match(host.textContent!, /没改成：技能库正被占用/);
    assert.equal(reloads, 2, "没改成就不重读技能库");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
