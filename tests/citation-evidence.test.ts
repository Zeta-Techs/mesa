/** 证据回路：点引用算准行号；对不上的摘录不冒充这一处的；能跳到 PDF 页并原样回到稿件 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { citationLineAt, evidenceHeadline, quoteWhere, type CiteEvidence, type CiteQuote } from "../src/citation-evidence.ts";

const SOURCE = [
  "# 稿件", // 1
  "", // 2
  "提升明显 [@a2024]，", // 3
  "后来又重复了一次 [@b2025; @a2024]。", // 4
  "", // 5
  "| 体系 | 值 |", // 6
  "|---|---|", // 7
  "| 甲 [@a2024] | 12 [@a2024] |", // 8
  "| 乙 | 9 [@b2025] |", // 9
].join("\n");

test("行号按第几处引用算；页面和源文处数对不上时不猜", () => {
  const para = { start: 3, end: 6 };
  assert.equal(citationLineAt(SOURCE, "a2024", para, 0, 2), 3);
  assert.equal(citationLineAt(SOURCE, "a2024", para, 1, 2), 4);
  const table = { start: 6, end: null };
  assert.equal(citationLineAt(SOURCE, "a2024", table, 1, 2), 8);
  assert.equal(citationLineAt(SOURCE, "b2025", table, 0, 1), 9);
  assert.equal(citationLineAt(SOURCE, "a2024", para, 0, 1), null, "两行都有、处数又对不上：不猜");
  assert.equal(citationLineAt(SOURCE, "a2024", table, 0, 1), 8, "只有一行引用它时就是那一行");
  assert.equal(citationLineAt(SOURCE, "nobody", para, 0, 1), null);
});

const quote = (over: Partial<CiteQuote> = {}): CiteQuote =>
  ({ quote: "rose sharply", page: 3, file: "manuscript/draft.md", line: 3, here: true, stale: false, pdfPath: "C:/p/papers/a.pdf", ...over });
const evidence = (over: Partial<CiteEvidence> = {}): CiteEvidence =>
  ({ recorded: true, quotes: [quote()], more: 0, pdfPath: "C:/p/papers/a.pdf", pdfChanged: false, notePath: null, root: "C:/p", ...over });

test("说明分清：这一处的、同一行多条、别处登记的、没有记录", () => {
  assert.equal(evidenceHeadline(evidence(), 3), "这一处登记的原文摘录");
  assert.match(evidenceHeadline(evidence({ quotes: [quote(), quote()] }), 8), /这一行登记了 2 条摘录/);
  assert.match(evidenceHeadline(evidence({ quotes: [quote({ here: false })] }), 4), /这一处没有登记摘录/);
  assert.match(evidenceHeadline(evidence({ quotes: [quote({ here: false })] }), null), /认不出点的是哪一行/);
  assert.equal(evidenceHeadline(evidence({ recorded: false, quotes: [] }), 3), "没有原文摘录记录");
  assert.equal(evidenceHeadline(evidence({ quotes: [] }), 3), "这篇文献没有登记原文摘录");
  assert.equal(quoteWhere(quote()), "");
  assert.match(quoteWhere(quote({ here: false, stale: true, line: 9 })), /第 9 行，那里现在已经没有这处引用/);
});

test("界面：点表格里的引用看到摘录，跳到 PDF 页，再回到稿件那一行；原句不在登记页时说出来", async () => {
  const compiled = await build({
    stdin: {
      contents: `
        export {createElement,act,useRef} from "react"; export {createRoot} from "react-dom/client";
        export {useCitationEvidence} from "./src/components/CitationEvidenceCard";
        export {default as EvidenceReturnBar} from "./src/components/EvidenceReturnBar";
        export {EvidenceJumpContext} from "./src/citation-evidence";
        export {useEvidenceJump} from "./src/use-evidence-jump";`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", logLevel: "silent",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" }, define: { "import.meta.env": "{}", "import.meta.url": '"file:///x"' },
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [k, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  const calls: any[] = [];
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    calls.push([command, args]);
    if (command === "cite_evidence") return evidence({ quotes: [quote({ line: 8, page: 3 }), quote({ line: 8, page: 5, quote: "was 12" })], notePath: "C:/p/notes/a.md" });
    return null;
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled.outputFiles[0]!.text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, useRef, useCitationEvidence, EvidenceReturnBar, EvidenceJumpContext, useEvidenceJump } = mod.exports;

  const chip = (key: string) => `<span class="md-cite-item" data-cite-key="${key}">x</span>`;
  const html = `<h1>稿件</h1><p>${chip("a2024")}${chip("b2025")}${chip("a2024")}</p><table><tbody><tr><td>${chip("a2024")}</td><td id="cell">${chip("a2024")}</td></tr><tr><td>${chip("b2025")}</td></tr></tbody></table>`;
  function Manuscript() {
    const ref = useRef(null);
    const cite = useCitationEvidence("C:/p/manuscript/draft.md", "C:/p", ref);
    return h("div", null, h("div", { ref, onClick: (e: any) => cite.onClick(e.target, () => [1, 3, 6], SOURCE), dangerouslySetInnerHTML: { __html: html } }), cite.card);
  }
  const opened: any[] = [];
  let runCheck: any = null;
  let nonce = 0;
  let render: () => void = () => {};
  let state: { path: string; reveal: any } = { path: "C:/p/manuscript/draft.md", reveal: null };
  const openPreview = (path: string, _name: string, root: string, _files: undefined, line: number | null) => {
    opened.push({ path, root, line });
    state = { path, reveal: line ? { path, line, nonce: ++nonce } : null };
    render();
  };
  let latest: any = null;
  function Host() {
    const ev = useEvidenceJump(openPreview, state.reveal, state.path);
    latest = ev;
    runCheck = ev.onQuoteChecker;
    return h(EvidenceJumpContext.Provider, { value: ev.open },
      state.path.endsWith(".pdf") ? h(EvidenceReturnBar, { from: ev.from, check: ev.check, onBack: ev.back }) : h(Manuscript));
  }
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  render = () => root.render(h(Host));
  const button = (text: string) => [...dom.window.document.querySelectorAll("button")].find((b) => b.textContent!.includes(text));
  try {
    await act(async () => render());
    await act(async () => host.querySelector<HTMLElement>("#cell .md-cite-item")!.click());
    assert.deepEqual(calls[0], ["cite_evidence", { file: "C:/p/manuscript/draft.md", line: 8, key: "a2024" }]);
    const card = dom.window.document.querySelector("[data-cite-evidence]")!;
    assert.match(card.textContent!, /这一行登记了 2 条摘录，请对照着选/);
    assert.match(card.textContent!, /was 12/);
    assert.ok(button("看笔记"));

    await act(async () => button("看原文第 5 页")!.click());
    assert.deepEqual(opened[0], { path: "C:/p/papers/a.pdf", root: "C:/p", line: 5 });
    assert.equal(latest.jumpReq.page, 5);
    assert.equal(latest.jumpReq.quote, "was 12");
    assert.equal(dom.window.document.querySelector("[data-cite-evidence]"), null, "跳走后依据卡收起");
    await act(async () => runCheck(async () => ({ status: "elsewhere", page: 7 })));
    assert.match(host.textContent!, /登记的原句在第 7 页，不在登记的那一页/);

    await act(async () => button("回到 draft.md 第 8 行")!.click());
    assert.deepEqual(opened[1], { path: "C:/p/manuscript/draft.md", root: "C:/p", line: 8 });
    assert.equal(latest.from, null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, d] of restore) d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k);
  }
});
