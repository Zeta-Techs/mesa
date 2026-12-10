import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

test("第 3 步：右侧图片原位直接拖框写批注、点框编辑/单删，并在发送时合成单张编号标注图发给 Agent", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { createElement, act } from 'react';
        export { createRoot } from 'react-dom/client';
        export { default as ImagePreview } from './src/components/ImagePreview';
        export { default as ChatComposer } from './src/components/ChatComposer';
        export { useChatAnnotationsStore } from './src/chat-annotations';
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
        name: "img-region-stubs",
        setup(b) {
          const stubs: Record<string, string> = {
            "./ConfirmDialog": "export const confirmDialog = async () => true; export const alertDialog = async () => {};",
            "@tauri-apps/plugin-opener": "export const openUrl = async () => {}; export const openPath = async () => {}; export const revealItemInDir = async () => {};",
            "@tauri-apps/plugin-dialog": "export const open = async () => null;",
            "./pdf-thumb": "export const pdfFirstPageThumb = async () => null;",
            "./docx-thumb": "export const docxFirstPageThumb = async () => null;",
            "./ImageMarkDialog": "export default function ImageMarkDialog() { return null; }",
          };
          b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: "svg-raw" }));
          b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({ contents: `export default "<svg></svg>";`, loader: "js" }));
          b.onResolve({ filter: /.*/ }, (args) =>
            args.path in stubs ? { path: args.path, namespace: "stub" } : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
        },
      },
    ],
  });

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  class FakeImage {
    src = "";
    decode = async () => {};
  }
  for (const [k, v] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    NodeFilter: dom.window.NodeFilter,
    Image: FakeImage,
    URL: Object.assign(Object.create(URL), {
      createObjectURL: () => "blob:fake-img",
      revokeObjectURL: () => {},
    }),
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }

  Object.defineProperty(dom.window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
  const origCreate = dom.window.document.createElement.bind(dom.window.document);
  let savedCount = 0;
  dom.window.document.createElement = ((tag: string, opts?: ElementCreationOptions) => {
    const el = origCreate(tag, opts);
    if (tag === "canvas") {
      (el as unknown as { getContext: () => unknown }).getContext = () => ({
        save() {},
        restore() {},
        translate() {},
        drawImage() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        closePath() {},
        arc() {},
        rect() {},
        fill() {},
        stroke() {},
        fillRect() {},
        fillText() {},
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineJoin: "",
        lineCap: "",
        font: "",
        textAlign: "",
        textBaseline: "",
      });
      (el as unknown as { toBlob: (cb: (b: Blob | null) => void) => void }).toBlob = (cb) =>
        cb(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));
    }
    return el;
  }) as typeof dom.window.document.createElement;

  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "read_image_raw") return new ArrayBuffer(16);
        if (cmd === "read_image_bytes") return { mime: "image/png", data: "iVBORw0KGgo=" };
        if (cmd === "save_clipboard_image") {
          savedCount += 1;
          return `/tmp/ccode/baked-${savedCount}.png`;
        }
        if (cmd === "list_prompts") return [];
        if (cmd === "list_sessions") return [];
        if (cmd === "list_recent_files") return [];
        if (cmd === "git_status") return { isRepo: false, branch: "" };
        return null;
      },
    },
  });

  const mod = { exports: {} as Record<string, unknown> };
  const req = createRequire(import.meta.url);
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(req, mod, mod.exports);
  const { createElement: h, act, createRoot, ImagePreview, ChatComposer, useChatAnnotationsStore } = mod.exports as {
    createElement: typeof import("react").createElement;
    act: (fn: () => void | Promise<void>) => Promise<void>;
    createRoot: typeof import("react-dom/client").createRoot;
    ImagePreview: React.ComponentType<Record<string, unknown>>;
    ChatComposer: React.ComponentType<Record<string, unknown>>;
    useChatAnnotationsStore: typeof import("../src/chat-annotations").useChatAnnotationsStore;
  };

  const rootEl = dom.window.document.getElementById("root")!;
  const root = createRoot(rootEl);
  const scope = "tab-img-region-ui";
  const sent: string[] = [];
  const editCalls: Array<string | undefined> = [];
  useChatAnnotationsStore.getState().clear(scope);

  try {
    await act(async () => {
      root.render(
        h(
          "div",
          null,
          h(ImagePreview, {
            path: "/proj/figures/sheet.png",
            cwdHint: "/proj",
            chatAnnotationScope: scope,
            onEditInChat: (mode?: string) => editCalls.push(mode),
          }),
          h(ChatComposer, {
            cwd: "/proj",
            draftKey: "tab:img-region",
            annotationScope: scope,
            onSend: async (text: string) => {
              sent.push(text);
              return null;
            },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 40));
    });

    const img = rootEl.querySelector("img")!;
    assert.ok(img, "图片已渲染");
    Object.defineProperty(img, "naturalWidth", { value: 1000 });
    Object.defineProperty(img, "naturalHeight", { value: 500 });
    await act(async () => img.dispatchEvent(new dom.window.Event("load")));

    // 顶栏应显示「出图改图」与「画笔 / 裁剪」，下方提示「拖动框选区域添加批注」
    assert.match(rootEl.textContent ?? "", /拖动框选区域添加批注/);
    assert.match(rootEl.textContent ?? "", /出图改图/);
    assert.match(rootEl.textContent ?? "", /画笔 \/ 裁剪/);

    const overlay = rootEl.querySelector<HTMLDivElement>("[data-image-region-overlay]")!;
    assert.ok(overlay, "已挂出原位拖框层");
    overlay.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 500, height: 250, right: 500, bottom: 250, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    const dragBox = async (x1: number, y1: number, x2: number, y2: number, note: string) => {
      await act(async () => {
        overlay.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: x1, clientY: y1 }));
      });
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.MouseEvent("pointermove", { bubbles: true, clientX: x2, clientY: y2 }));
      });
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true, clientX: x2, clientY: y2 }));
      });
      const input = rootEl.querySelector<HTMLInputElement>("[data-region-popover] input")!;
      assert.ok(input, "松手紧贴框下弹出就地批注框");
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, note);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
    };

    // 连续在原图上画两个框并写批注
    await dragBox(50, 25, 200, 125, "这个纳米管细一点");
    await dragBox(250, 125, 400, 200, "这里颜色换浅蓝");

    const boxes = rootEl.querySelectorAll("[data-region-box]");
    assert.equal(boxes.length, 2, "原图上同时显示 2 个编号框");
    assert.match(rootEl.querySelector('[aria-label="待发批注"]')?.textContent ?? "", /2 条批注/);

    // 点第 2 个框原地删掉，验证图和批注条同步剩 1 个
    await act(async () => {
      boxes[1].dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 300, clientY: 160 }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true, clientX: 300, clientY: 160 }));
    });
    const delBtn = rootEl.querySelector<HTMLButtonElement>('button[aria-label="删除这条图片批注"]')!;
    assert.ok(delBtn);
    await act(async () => delBtn.click());
    assert.equal(rootEl.querySelectorAll("[data-region-box]").length, 1);
    assert.match(rootEl.querySelector('[aria-label="待发批注"]')?.textContent ?? "", /1 条批注/);

    // 点击发送：一次性烘焙带编号红框图 + 百分比坐标 + 批注意见直发给 Agent（无原图：/image-gen 前缀）
    await act(async () => {
      rootEl.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0],
      "请按以下 1 条批注处理：\n\n1. 《sheet.png》（图片框 1：横向 10%–40%、纵向 10%–50%）\n   批注：这个纳米管细一点\n/tmp/ccode/baked-1.png",
    );
    assert.equal(rootEl.querySelectorAll("[data-region-box]").length, 0, "发完后原图上的框自动清空");
    assert.equal(rootEl.querySelector('[aria-label="待发批注"]'), null, "发完后待发批注条自动收起");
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
