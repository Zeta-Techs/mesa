/** 项目设置弹窗开着时切换项目类型：分类比项目刷新晚到，类型标签与分区也要跟上 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

test("分类晚到时，设置弹窗从普通项目改为科研项目，出现「高级流程」", async () => {
  const compiled = await build({
    stdin: { contents: `export {createElement,act} from "react"; export {createRoot} from "react-dom/client"; export {default as Host} from "./src/components/ProjectSettingsHost"; export {useAppStore} from "./src/store"; export {pathKey} from "./src/path-utils"; export {IS_WINDOWS} from "./src/hotkeys";`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", logLevel: "silent",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".wasm": "dataurl" }, define: { "import.meta.env": "{}", "import.meta.url": '"file:///x"' },
    plugins: [{
      name: "lazy-panels",
      setup(b) {
        const lazyPanels = /\/(ProjectAgentsView|ProjectSchedulesView|PipelineEditor|HistoryOverlay|TemplatePickModal)$/;
        b.onResolve({ filter: lazyPanels }, () => ({ path: "empty", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "js", contents: "export default () => null;" }));
      },
    }],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  Object.assign(dom.window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  for (const [k, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => Number(setTimeout(() => cb(0), 0)), cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  let workMode = "coding";
  Object.assign(dom.window, { __TAURI_INTERNALS__: { transformCallback: () => 0, invoke: async (command: string) => {
    if (command === "list_projects") return [{ id: "p", name: "合成项目", path: "/p", workMode }];
    if (command === "read_project_config") return { config: { steps: [], settings: [], resources: [] }, warnings: [] };
    return [];
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled.outputFiles[0]!.text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Host, useAppStore, pathKey, IS_WINDOWS } = mod.exports;
  const key = pathKey("/p", IS_WINDOWS);
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const text = () => dom.window.document.body.textContent ?? "";
  try {
    useAppStore.setState({ projectKinds: { [key]: "chat" }, projectSettingsReq: { path: "/p", tab: "general" } });
    await act(async () => root.render(h(Host)));
    await flush();
    assert.match(text(), /合成项目/);
    assert.doesNotMatch(text(), /高级流程/);

    // 项目信息先刷新，侧栏分类随后才更新
    workMode = "research";
    await act(async () => useAppStore.setState((s: { projectsVersion: number }) => ({ projectsVersion: s.projectsVersion + 1 })));
    await flush();
    await act(async () => useAppStore.setState({ projectKinds: { [key]: "pipeline" } }));
    await flush();
    assert.match(text(), /高级流程/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, d] of restore) d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k);
  }
});
