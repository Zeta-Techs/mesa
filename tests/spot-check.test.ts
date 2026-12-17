import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { buildSpotCheckPrompt, spotCheckFocus, spotQuote, type SpotCheckItem } from "../src/spot-check.ts";

const items: SpotCheckItem[] = [
  { notePath: "notes/012-镁正极.md", fulltext: true, id: "p12" },
  { notePath: "notes\\020-电解液.md", fulltext: false, id: "p20" },
  { notePath: "notes/031-界面.md", fulltext: true, id: "p31" },
];

test("抽查问题单：按篇分组、带出处，没问题的篇不出现，空说明给兜底一句", () => {
  const prompt = buildSpotCheckPrompt(items, [
    { item: 0, source: "pdf", page: 3, quote: "capacity of 250 mAh/g", comment: "笔记写成 205" },
    { item: 2, source: "note", page: null, quote: "图 4 显示循环 500 圈", comment: "" },
    { item: 0, source: "note", page: null, quote: "一句话总结", comment: "结论反了" },
  ]);
  assert.match(prompt, /抽查了 3 篇/);
  assert.match(prompt, /1\. notes\/012-镁正极\.md（全文精读）/);
  assert.match(prompt, /原文第 3 页「capacity of 250 mAh\/g」：笔记写成 205/);
  assert.match(prompt, /笔记「一句话总结」：结论反了/);
  assert.match(prompt, /2\. notes\/031-界面\.md（全文精读）/);
  assert.match(prompt, /没写说明，请对照原文判断/);
  assert.doesNotMatch(prompt, /020-电解液/);
  // 同篇两条挂在同一编号下，不另起一篇
  assert.equal(prompt.match(/012-镁正极/g)?.length, 1);
  // 要求改这几篇、保留用户内容、复查同类
  assert.match(prompt, /「标注」「译段」「我的想法」原样保留/);
  assert.match(prompt, /复查其他已写的笔记/);
});

test("抽查：仅摘要的篇看的是有没有写成读过全文；划段折叠空白并限长", () => {
  assert.match(spotCheckFocus(false), /摘要以外/);
  assert.match(spotCheckFocus(true), /图号/);
  assert.equal(spotQuote("  a\n  b\tc  "), "a b c");
  assert.equal(spotQuote("x".repeat(400)).length, 301);
});

test("R43 阅读区显示缺原件，纠偏预览只把同批一手字段带入问题单", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export {createElement,act} from 'react';
        export {createRoot} from 'react-dom/client';
        export {SpotAbstractPane,SpotCheckPanel,useSpotCheck} from './src/components/SpotCheckPanel';
      `, resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "@tauri-apps/api/core"],
    define: { "import.meta.env.DEV": "false" },
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const restore = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const calls: string[] = [];
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: { notePath: string; path: string }) => {
    calls.push(command);
    if (command === "spot_check_item") return {
      notePath: "/batch/" + args.notePath, title: args.notePath, abstractText: "摘要",
      pdfPath: args.notePath.endsWith("missing.md") ? null : "/project/papers/original.pdf",
      evidenceKind: args.notePath.endsWith("review.md") ? "review" : "research", sourceVersion: "v2", readOnly: true,
    };
    if (command === "read_file_preview") return args.path.endsWith("a.md")
      ? { text: "## 主要结果\n10 mA/cm²（第 8 页）\n## 局限\n原文未报告", truncated: false }
      : { text: "## 主要结果\n100 mA/cm²", truncated: false };
    throw new Error(command);
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, SpotAbstractPane, SpotCheckPanel, useSpotCheck } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const session = {
    projectRoot: "/project", base: "/batch", stepName: "精读", taskTitle: "抽查笔记", ws: null, index: 0,
    items: ["a", "b", "review", "missing"].map((id) => ({ id, notePath: "notes/" + id + ".md", fulltext: true })),
  };
  const Panel = () => {
    const spot = useSpotCheck(session);
    return h(SpotCheckPanel, { session, spot, busy: false, error: null, onSend() {}, onAllClear() {} });
  };
  try {
    await act(async () => root.render(h(SpotAbstractPane, { fulltext: true, evidenceKind: "research", title: "原件缺失的文章", abstractText: "现存摘要" })));
    assert.match(host.textContent!, /缺原件（0 条一手全文可比较，1 条待核实/);
    await act(async () => root.render(h(SpotAbstractPane, { fulltext: false, evidenceKind: "research", title: null, abstractText: "仅有摘要" })));
    assert.match(host.textContent!, /仅摘要.*摘要不计入一手精读可比较数据/s);
    await act(async () => root.render(h(Panel)));
    await act(async () => {
      const details = host.querySelector<HTMLDetailsElement>("details")!;
      details.open = true;
      details.dispatchEvent(new dom.window.Event("toggle"));
    });
    assert.match(host.textContent!, /核心发现.*10.*mA\/cm².*第 8 页.*v2.*未报告/s);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="换算目标单位"]')!.click());
    const option = [...dom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent === "A/cm²")!;
    await act(async () => option.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="预览同批字段复查"]')!.click());
    const candidates = host.querySelector('[aria-label="同批字段复查候选"]')!.textContent!;
    assert.match(candidates, /换算候选 0\.01 A\/cm² · 待核实/s);
    assert.match(candidates, /2 篇同批候选.*notes\/a\.md.*notes\/b\.md/s);
    assert.match(candidates, /notes\/review\.md · 保留待查.*notes\/missing\.md · 保留待查/s);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="将字段纠偏加入问题单"]')!.click());
    const stored = JSON.parse(dom.window.localStorage.getItem("ccode.spotCheck./batch")!);
    const prompt = buildSpotCheckPrompt(session.items, stored);
    assert.match(prompt, /同批待复查笔记：notes\/a\.md、notes\/b\.md/);
    assert.doesNotMatch(prompt, /review\.md|missing\.md/);
    assert.doesNotMatch(prompt, /复查其他已写的笔记/);
    assert.ok(calls.every((name) => name === "spot_check_item" || name === "read_file_preview"));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
