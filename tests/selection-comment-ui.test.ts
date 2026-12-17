import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const DOC = `# 使用指南

第一段介绍如何管理科研文献。

第二段介绍如何导出与核对引用。
`;

test("右侧 Markdown 聊天模式划选：浮出「批注 C / 引用 ⌘L」，就地批注进入统一批注池并支持快捷键", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { createElement, act } from 'react';
        export { createRoot } from 'react-dom/client';
        export { default as FilePreviewEditor } from './src/components/FilePreviewEditor';
        export { useChatAnnotationsStore } from './src/chat-annotations';
        export { planReviewEntry, projectReviewParagraphPath } from './src/review-entry-routing';
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    plugins: [
      {
        name: "selection-comment-stubs",
        setup(b) {
          const stubs: Record<string, string> = {
            "monaco-editor": `const model={getValue(){return ""},setValue(){},getFullModelRange(){return{}}};
              const ed={dispose(){},updateOptions(){},layout(){},focus(){},hasTextFocus(){return false},addCommand(){},getDomNode(){return null},getSelection(){return null},executeEdits(){},pushUndoStop(){},onDidChangeModelContent(){return{dispose(){}}},onDidChangeCursorSelection(){return{dispose(){}}},onDidScrollChange(){return{dispose(){}}},getModel(){return model},getValue(){return ""},saveViewState(){return null},restoreViewState(){}};
              export const editor={defineTheme(){},setTheme(){},create(){return ed}};
              export const KeyMod={CtrlCmd:2048,Shift:1024,WinCtrl:2048};
              export const KeyCode={Enter:3,KeyB:41,KeyC:42,KeyI:53,KeyX:56};
              export const languages={register(){},setMonarchTokensProvider(){},getLanguages(){return[]}};`,
            "@tauri-apps/plugin-opener": "export const openPath = async () => {}; export const openUrl = async () => {}; export const revealItemInDir = async () => {};",
            "@tauri-apps/api/event": "export const listen = async () => () => {};",
            "../md-math": "export const renderMathInto = async () => {};",
            "../chat-inline-refs": "export const citeTipFor = () => null; export const decorateCitations = async () => {};",
            "./MermaidDiagrams": "export default function MermaidDiagrams() { return null; }",
            "./HtmlPreview": "export default function HtmlPreview() { return null; }",
            "./NotebookPreview": "export default function NotebookPreview() { return null; }",
            "./SlidesPreview": "export default function SlidesPreview() { return null; }",
            "./MediaPreview": "export default function MediaPreview() { return null; }",
            "./ImagePreview": "export default function ImagePreview() { return null; }",
            "./ImageMarkDialog": "export default function ImageMarkDialog() { return null; }",
            "./ChatImageViewer": "export default function ChatImageViewer() { return null; }",
            "./ConfirmDialog": "export const confirmDialog = async () => true;",
            "../md-image-hydrate": "export const hydrateMdImages = () => {}; export const revalidateMdImages = () => {};",
            "../md-code-chrome": "export const decorateMdCodeBlocks = () => {}; export const handleMdCodeCopyClick = () => false;",
            "../note-pdf-pair": "export const useNotePaired = () => false;",
          };
          b.onResolve({ filter: /\?(worker|url)$/ }, () => ({ path: "asset", namespace: "stub" }));
          b.onResolve({ filter: /.*/ }, (args) =>
            args.path in stubs ? { path: args.path, namespace: "stub" } : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
            contents: args.path === "asset" ? 'export default "data:text/javascript,";' : stubs[args.path],
            loader: "js",
          }));
        },
      },
    ],
  });

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [k, v] of Object.entries({
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Range: dom.window.Range,
    Selection: dom.window.Selection,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "read_file_preview") {
          return { text: DOC, truncated: false, revision: "r1", readOnlyReason: null, encoding: "utf-8" };
        }
        return null;
      },
    },
  });

  const mod = { exports: {} as Record<string, unknown> };
  const req = createRequire(import.meta.url);
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(req, mod, mod.exports);
  const { createElement: h, act, createRoot, FilePreviewEditor, useChatAnnotationsStore, planReviewEntry, projectReviewParagraphPath } = mod.exports as {
    createElement: typeof import("react").createElement;
    act: (fn: () => void | Promise<void>) => Promise<void>;
    createRoot: typeof import("react-dom/client").createRoot;
    FilePreviewEditor: React.ComponentType<Record<string, unknown>>;
    useChatAnnotationsStore: typeof import("../src/chat-annotations").useChatAnnotationsStore;
    planReviewEntry: typeof import("../src/review-entry-routing").planReviewEntry;
    projectReviewParagraphPath: typeof import("../src/review-entry-routing").projectReviewParagraphPath;
  };

  const rootEl = dom.window.document.getElementById("root")!;
  const root = createRoot(rootEl);
  const quoted: Array<[string, string, boolean | undefined]> = [];
  const feedback: string[] = [];
  const scope = "tab-md-test";
  useChatAnnotationsStore.getState().clear(scope);

  try {
    await act(async () => {
      root.render(
        h(FilePreviewEditor, {
          path: "/proj/manuscript/draft.md",
          root: "/proj",
          chatAnnotationScope: scope,
          onDiscuss: (text: string, fileName: string, send?: boolean) => {
            quoted.push([text, fileName, send]);
            return null;
          },
          onParagraphReview: (text: string) => {
            const path = projectReviewParagraphPath("/proj/manuscript/draft.md", "/proj", false)!;
            const plan = planReviewEntry({ intent: "feedback", files: [], activeTasks: [], selection: { path, text } });
            assert.equal(plan?.kind, "paragraph-feedback");
            feedback.push(text);
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
    });

    const selectParagraph = async (index: number) => {
      const p = rootEl.querySelectorAll(".md-body p")[index]!;
      assert.ok(p, "找到段落");
      const range = dom.window.document.createRange();
      range.selectNodeContents(p);
      range.getClientRects = () =>
        [{ left: 20, top: 60 + index * 30, right: 180, bottom: 80 + index * 30, width: 160, height: 20 }] as unknown as DOMRectList;
      range.getBoundingClientRect = () =>
        ({ left: 20, top: 60 + index * 30, right: 180, bottom: 80 + index * 30, width: 160, height: 20, x: 20, y: 60 + index * 30, toJSON: () => ({}) }) as DOMRect;
      const sel = dom.window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"));
      });
    };

    await selectParagraph(0);
    const floatBar = rootEl.querySelector("[data-selection-float-bar]")!;
    assert.ok(floatBar, "划选文字后出现浮条");
    assert.match(floatBar.textContent ?? "", /批注/);
    assert.match(floatBar.textContent ?? "", /引用/);

    // 按快捷键 C 打开就地批注框，输入意见回车加入待发批注池
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "c", bubbles: true }));
    });
    const input = rootEl.querySelector<HTMLInputElement>("[data-selection-float-bar] input")!;
    assert.ok(input, "按 C 就地打开批注输入框");
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "补充 BibTeX 示例");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const list = useChatAnnotationsStore.getState().byScope[scope] ?? [];
    assert.equal(list.length, 1);
    assert.equal(list[0].fileName, "draft.md");
    assert.equal(list[0].filePath, "/proj/manuscript/draft.md");
    assert.match(list[0].excerpt, /管理科研文献/);
    assert.equal(list[0].comment, "补充 BibTeX 示例");

    // 选第二段，点击「引用」走 onDiscuss(text, fileName, false)
    await selectParagraph(1);
    const quoteBtn = Array.from(rootEl.querySelectorAll<HTMLButtonElement>("[data-selection-float-bar] button")).find(
      (b) => b.textContent?.includes("引用"),
    )!;
    assert.ok(quoteBtn);
    await act(async () => quoteBtn.click());
    assert.equal(quoted.length, 1);
    assert.match(quoted[0][0], /导出与核对引用/);
    assert.equal(quoted[0][1], "draft.md");
    assert.equal(quoted[0][2], undefined);
    await selectParagraph(0);
    const feedbackButton = rootEl.querySelector<HTMLButtonElement>('button[aria-label="审我这一段"]')!;
    await act(async () => { feedbackButton.focus(); feedbackButton.click(); });
    assert.deepEqual(feedback, ["第一段介绍如何管理科研文献。"]);
    assert.equal(quoted.length, 1, "段落反馈不进入通常的主对话引用");
  } finally {
    useChatAnnotationsStore.getState().clear(scope);
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, d] of restore) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});
