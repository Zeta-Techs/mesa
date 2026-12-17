import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import { build } from "esbuild";
import {
  NON_CREATABLE_BINARY_EXTS,
  failedSourcePathsForRetry,
  markdownTableToCsv,
  summarizeMaterialSources,
  tableToCsv,
  validateCreatableTextFilename,
  validateSaveAsFilename,
} from "../src/file-material-ops.ts";

/** 文件页交互链路：预览步进抢键口径（打字焦点放行）、Esc 关预览、
 *  右键菜单、最近视图。口径照抄 md-jump-ui.test.ts：esbuild 打包真组件 +
 *  JSDOM 全局 + Tauri invoke 桩 + monaco 桩；read_file_preview 的调用路径
 *  记录下来当「当前预览是谁」的观测点。 */
const ROOT = "/p";

test("文件页：↑/↓ 步进、打字焦点放行、Esc 关预览、右键菜单、最近视图、多选、文件夹数量、PDF 阅读状态", async () => {
  const bundle = await build({
    stdin: {
      contents:
        "export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {useState} from 'react'; export {default as View} from './src/components/ProjectFilesView';",
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    loader: { ".css": "empty" },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    plugins: [
      {
        name: "host",
        setup(b) {
          b.onResolve({ filter: /^monaco-editor$/ }, () => ({
            path: "monaco",
            namespace: "stub",
          }));
          b.onResolve({ filter: /\?(worker|url)$/ }, () => ({
            path: "asset",
            namespace: "stub",
          }));
          b.onResolve({ filter: /\/MdToc$/ }, () => ({
            path: "toc",
            namespace: "stub",
          }));
          b.onResolve({ filter: /\/MermaidDiagrams$/ }, () => ({
            path: "mermaid",
            namespace: "stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
            loader: "js",
            contents:
              args.path === "asset"
                ? 'export default "data:text/javascript,";'
                : args.path === "monaco"
                  ? `const doc = "# a\\n";
const model={getValue(){return doc},setValue(){},getFullModelRange(){return{}},getLineCount(){return 2}};
const ed={dispose(){},updateOptions(){},layout(){},focus(){},hasTextFocus(){return false},addCommand(){},getDomNode(){return null},getSelection(){return null},executeEdits(){},pushUndoStop(){},onDidChangeModelContent(){return{dispose(){}}},getModel(){return model},getValue(){return doc},revealLineInCenter(){},setPosition(){}};
export const editor={defineTheme(){},setTheme(){},create(){return ed}};
export const KeyMod={CtrlCmd:2048,Shift:1024,WinCtrl:256};
export const KeyCode={Enter:3,KeyB:32,KeyC:33,KeyI:39,KeyX:54};
export const languages={register(){},setMonarchTokensProvider(){},getLanguages(){return[]}};`
                  : "export default function Stub(){return null;}",
          }));
        },
      },
    ],
  });
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  class FakeObserver {
    observe() {}
    disconnect() {}
    unobserve() {}
    takeRecords() {
      return [];
    }
  }
  // jsdom 不实现 scrollIntoView；文件页预览切换后的滚动定位需要它
  (dom.window.HTMLElement.prototype as unknown as Record<string, unknown>)
    .scrollIntoView = () => {};
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    IntersectionObserver: FakeObserver,
    MutationObserver: FakeObserver,
    // ProjectFilesView 的滚动定位用 CSS.escape
    CSS: dom.window.CSS,
    DOMMatrix: class {
      multiplySelf() {
        return this;
      }
    },
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 0;
    },
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    self: dom.window,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }
  const reads: string[] = [];
  const openedWindows: Record<string, unknown>[] = [];
  const officeDocs = [
    {
      path: `${ROOT}/papers/c.md`,
      name: "c.md",
      rel: "papers/c.md",
      size: 5,
      modified: "2026-10-16T02:00:00Z",
    },
    {
      path: `${ROOT}/a.md`,
      name: "a.md",
      rel: "a.md",
      size: 10,
      modified: "2026-10-16T01:00:00Z",
    },
  ];
  Object.assign(dom.window, {
    // 事件插件（@tauri-apps/api/event）的注销钩子走这个 internals（区别于 invoke 的那套）
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      invoke: async (command: string, payload: Record<string, unknown>) => {
        if (command === "read_file_preview") {
          reads.push(String(payload?.path));
          return {
            text: "# a\n",
            truncated: false,
            readOnlyReason: null,
            revision: "o1",
          };
        }
        if (command === "list_dir") {
          const p = String(payload?.path);
          if (p === ROOT)
            return [
              {
                name: "papers",
                path: `${ROOT}/papers`,
                isDir: true,
                size: 0,
                modified: "2026-10-16T01:00:00Z",
                childCount: 2,
              },
              {
                name: "a.md",
                path: `${ROOT}/a.md`,
                isDir: false,
                size: 10,
                modified: "2026-10-16T01:00:00Z",
              },
              {
                name: "b.md",
                path: `${ROOT}/b.md`,
                isDir: false,
                size: 10,
                modified: "2026-10-16T00:00:00Z",
              },
            ];
          if (p === `${ROOT}/papers`)
            return [
              {
                name: "Boride catalysts for hydrogen evolution.pdf",
                path: `${ROOT}/papers/Boride catalysts for hydrogen evolution.pdf`,
                isDir: false,
                size: 5,
                modified: "2026-10-16T02:00:00Z",
              },
              {
                name: "c.md",
                path: `${ROOT}/papers/c.md`,
                isDir: false,
                size: 5,
                modified: "2026-10-16T02:00:00Z",
              },
            ];
          return [];
        }
        if (command === "list_office_docs") return officeDocs;
        if (command === "read_project_config") {
          return {
            config: {
              resources: [
                {
                  name: "Amorphous Cobalt Boride",
                  path: "/Users/tester/Zotero/storage/E9I6GU6N/Co2B-HER.pdf",
                  kind: "paper",
                  readonly: true,
                  note: "Zotero 1:E9I6GU6N",
                },
              ],
            },
            warnings: [],
          };
        }
        if (command === "list_paper_notes") return [];
        if (command === "list_included_entries")
          return [{ title: "Boride catalysts for hydrogen evolution" }];
        if (command === "list_reading_list_entries") return [];
        if (command === "watch_dir") return "w1";
        if (command === "file_viewer_open") {
          openedWindows.push(payload?.state as Record<string, unknown>);
          return null;
        }
        return null;
      },
      transformCallback: () => 1,
      unregisterListener: async () => {},
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, View } = mod.exports;
  const errors: string[] = [];

  const rootEl = dom.window.document.getElementById("root")!;
  const root = createRoot(rootEl);
  await act(async () => {
    root.render(
      h(View, {
        projectPath: ROOT,
        workMode: null,
        onError: (m: string) => errors.push(m),
      }),
    );
  });

  const body = dom.window.document.body;
  // 树渲染：根下两份 md + 一个文件夹
  assert.ok(body.textContent!.includes("a.md"));
  assert.ok(body.textContent!.includes("b.md"));
  assert.ok(body.textContent!.includes("papers"));
  // 类型筛选写字：「文档」带数量，不再只有图标
  const filterBar = body.querySelector('[role="radiogroup"][aria-label="文件类型"]')!;
  assert.ok(filterBar.textContent!.includes("文档"));
  // 收起的文件夹写里面有几项
  const papersRow = [...body.querySelectorAll("button[aria-expanded]")].find((b) =>
    b.textContent!.includes("papers"),
  )!;
  assert.ok(papersRow.textContent!.includes("2"));

  // 多选：Ctrl/⌘ 点两份 → 批量操作条；Esc 取消选择
  const click = (el: Element, mods: Record<string, boolean> = {}) =>
    act(async () => {
      el.dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, ...mods }),
      );
    });
  const readsBeforePick = reads.length;
  await click(body.querySelector(`[data-file-path="${ROOT}/a.md"]`)!, { metaKey: true, ctrlKey: true });
  await click(body.querySelector(`[data-file-path="${ROOT}/b.md"]`)!, { metaKey: true, ctrlKey: true });
  const bar = () => body.querySelector('[role="toolbar"][aria-label="批量操作"]');
  assert.ok(bar()?.textContent!.includes("已选 2 个文件"));
  assert.equal(reads.length, readsBeforePick, "⌘ 点只选不预览");
  // 没有 PDF 就不出「加入积累」
  assert.ok(!bar()!.textContent!.includes("加入积累"));
  // 右键选中的那行 = 批量菜单
  await act(async () => {
    body.querySelector(`[data-file-path="${ROOT}/a.md"]`)!.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  assert.ok(body.textContent!.includes("删除 2 个文件"));
  // 第一下 Esc 先收菜单（菜单退场有动画，等它卸载），第二下才取消选择
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await new Promise((r) => setTimeout(r, 400));
  });
  assert.ok(bar(), "收菜单的那一下不取消选择");
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  assert.equal(bar(), null, "Esc 取消选择");

  // 展开 papers：PDF 行标出阅读状态（在精读清单里 = 已在清单），展开后文件夹不再写数量
  await click(papersRow);
  const pdfRow = body.querySelector(
    `[data-file-path="${ROOT}/papers/Boride catalysts for hydrogen evolution.pdf"]`,
  )!;
  assert.ok(pdfRow.textContent!.includes("已在清单"));
  // Shift 连选：从 a.md 点到 PDF，中间的 b.md 一起选上；有 PDF 才出「加入积累」
  await click(body.querySelector(`[data-file-path="${ROOT}/papers/c.md"]`)!, { metaKey: true, ctrlKey: true });
  await click(pdfRow, { shiftKey: true });
  assert.ok(bar()?.textContent!.includes("已选 2 个文件"));
  assert.ok(bar()!.textContent!.includes("加入积累"));
  await click(body.querySelector('[aria-label="取消选择"]')!);
  assert.equal(bar(), null);
  // 收起 papers，后面的步进断言照旧只在根下两份之间走
  await click(papersRow);

  // 点文件 → 预览打开（同一文件初次加载可能读两次：初次 + 编辑器 ready 后刷新，
  //  断言只看「最后一次读到谁」）
  const rowA = body.querySelector(`[data-file-path="${ROOT}/a.md"]`)!;
  await act(async () => {
    rowA.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  assert.equal(reads[reads.length - 1], `${ROOT}/a.md`);

  // 窗口方向键（焦点不在打字控件上）→ 步进到下一个文件
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.equal(reads[reads.length - 1], `${ROOT}/b.md`);

  // 打字焦点（Monaco 编辑面是 textarea）→ 方向键放行，不换文件
  const ta = dom.window.document.createElement("textarea");
  body.appendChild(ta);
  const readsBefore = reads.length;
  await act(async () => {
    ta.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.equal(reads.length, readsBefore);
  assert.equal(reads[reads.length - 1], `${ROOT}/b.md`);

  // 打字焦点里的 Esc 归输入自己（新建文件夹输入/Monaco 同类）：不关预览
  const input = dom.window.document.createElement("input");
  body.appendChild(input);
  await act(async () => {
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.ok(body.querySelector('[aria-label="关闭预览"]'));
  body.removeChild(input);

  // Esc（焦点不在预览内）→ 关预览
  assert.ok(body.querySelector('[aria-label="关闭预览"]'));
  await act(async () => {
    body.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.ok(!body.querySelector('[aria-label="关闭预览"]'));

  // 窗口预览里步进不收窗：大窗的 ↑/↓ 按钮与全局方向键都应保持 Modal 打开
  await act(async () => {
    rowA.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  assert.ok(body.querySelector('[aria-label="在新窗口打开"]'), "预览顶栏提供新窗口按钮");
  const moreBtn = body.querySelector<HTMLButtonElement>('[aria-label="更多文件操作"]')!;
  assert.ok(moreBtn, "预览顶栏将低频操作收进更多菜单");
  await act(async () => {
    moreBtn.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  assert.ok(body.textContent!.includes("两份并排对照"));
  assert.ok(body.textContent!.includes("用系统默认应用打开"));
  await act(async () => {
    moreBtn.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  const windowBtn = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("窗口预览"),
  )!;
  await act(async () => {
    windowBtn.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  assert.ok(body.querySelector('[role="dialog"]'));
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.ok(body.querySelector('[role="dialog"]'));
  assert.equal(reads[reads.length - 1], `${ROOT}/b.md`);
  // Esc 在窗口态归 Modal：从 Modal 内按钮派发（冒泡到 document 才进 Modal 的监听）。
  // 窗口预览的 Modal 是条件渲染整棵卸载（不经 open 翻转退场动画），断言已卸载
  const modalBtn = body.querySelector<HTMLButtonElement>(
    '[role="dialog"] button',
  )!;
  await act(async () => {
    modalBtn.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.ok(!body.querySelector('[role="dialog"]'));

  // 右键文件行 → 菜单（在新窗口打开 / 复制路径 / 删除）
  await act(async () => {
    rowA.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.ok(body.textContent!.includes("在新窗口打开"));
  assert.ok(body.textContent!.includes("复制路径"));
  assert.ok(body.textContent!.includes("删除文件"));
  const ctxOpenWin = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("在新窗口打开"),
  )!;
  await act(async () => {
    ctxOpenWin.click();
  });
  assert.equal(openedWindows.length, 1);
  assert.equal(openedWindows[0]?.path, `${ROOT}/a.md`);

  // 「最近」视图：officeDocs 按修改时间降序平铺，rel 与 name 不同时带目录上下文
  const recentBtn = [
    ...body.querySelectorAll("button"),
  ].find((b) => b.textContent!.includes("最近"))!;
  await act(async () => {
    recentBtn.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  assert.ok(body.textContent!.includes("papers/c.md"));

  // 退回「最近」查看目录树中的「关联的 Zotero 文献（只读）」虚拟分组，右键菜单不给删除 / 重命名
  await act(async () => {
    recentBtn.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  const zoteroGroupBtn = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("关联的 Zotero 文献"),
  );
  assert.ok(zoteroGroupBtn, "目录树应展示关联的 Zotero 文献虚拟分组");
  await act(async () => {
    zoteroGroupBtn!.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  const zoteroRow = body.querySelector<HTMLButtonElement>(
    '[data-file-path="/Users/tester/Zotero/storage/E9I6GU6N/Co2B-HER.pdf"]',
  );
  assert.ok(zoteroRow, "展开分组后应显示 Zotero PDF 行");
  await act(async () => {
    zoteroRow!.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  assert.ok(body.textContent!.includes("在新窗口打开"));
  assert.ok(body.textContent!.includes("沉浸阅读"));
  assert.ok(!body.textContent!.includes("删除文件"), "外链只读 Zotero 文件右键不得出现删除");
  assert.ok(!body.textContent!.includes("重命名"), "外链只读 Zotero 文件右键不得出现重命名");

  await act(async () => {
    root.unmount();
  });
  // 卸载触发的 unwatch/unlisten 清理是异步 promise：等它落定再还原全局，
  // 否则迟到的清理在 window 已删的裸环境里炸 unhandledRejection
  await new Promise((r) => setTimeout(r, 20));
  for (const [key, desc] of restore.reverse()) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

test("R07 跨端镜像与纯逻辑：伪二进制黑名单对齐、对话表格转 CSV、仅重试失败项与来源统计", () => {
  const rustSrc = fs.readFileSync("src-tauri/src/fs_tree/material_ops.rs", "utf8");
  const match = rustSrc.match(/NON_CREATABLE_BINARY_EXTS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  assert.ok(match, "Rust material_ops.rs 应定义 NON_CREATABLE_BINARY_EXTS");
  const rustExts = [...match![1].matchAll(/"([a-z0-9]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...NON_CREATABLE_BINARY_EXTS].sort(), [...rustExts].sort());

  // 严禁伪二进制空白新建，允许 Markdown / CSV / SVG / BibTeX
  assert.ok(validateCreatableTextFilename("draft.docx")?.includes(".docx"));
  assert.ok(validateCreatableTextFilename("table.xlsx")?.includes(".xlsx"));
  assert.ok(validateCreatableTextFilename("paper.pdf")?.includes(".pdf"));
  assert.equal(validateCreatableTextFilename("notes.md"), null);
  assert.equal(validateCreatableTextFilename("table-2.csv"), null);
  assert.equal(validateCreatableTextFilename("diagram.svg"), null);

  // 另存为：文本改写成二进制拒绝；原样同后缀二进制允许
  assert.ok(validateSaveAsFilename("/p/notes.md", "notes.docx", true)?.includes(".docx"));
  assert.ok(validateSaveAsFilename("/p/notes.md", "notes.docx", false)?.includes(".docx"));
  assert.equal(validateSaveAsFilename("/ext/template.docx", "manuscript-v1.docx", false), null);

  // 对话 HTML 表格与 Markdown 管道表格 -> RFC 4180 CSV
  const fakeTable = {
    rows: [
      { cells: [{ textContent: "Paper" }, { textContent: "Catalyst, wt%" }, { textContent: "Note" }] },
      { cells: [{ textContent: "Smith 2025" }, { textContent: "Co2B, 12%" }, { textContent: 'High "stability"' }] },
    ],
  };
  assert.equal(
    tableToCsv(fakeTable),
    'Paper,"Catalyst, wt%",Note\nSmith 2025,"Co2B, 12%","High ""stability"""\n',
  );
  assert.equal(
    markdownTableToCsv("| paper | overpotential_mv |\n| --- | ---: |\n| PaperA | 128 |\n| PaperB | 94 |"),
    "paper,overpotential_mv\nPaperA,128\nPaperB,94\n",
  );

  // 批量导入回执仅提取 failed 源路径重试，跳过 copied / linked / skipped
  const retry = failedSourcePathsForRetry({
    mode: "copy",
    succeededCount: 1,
    skippedCount: 1,
    failedCount: 1,
    items: [
      { sourcePath: "/ext/ok.pdf", name: "ok.pdf", status: "copied", targetPath: "/p/ok.pdf", size: 10, message: "ok" },
      { sourcePath: "/ext/same.pdf", name: "same.pdf", status: "skipped_identical", targetPath: "/p/same.pdf", size: 10, message: "same" },
      { sourcePath: "/ext/fail.pdf", name: "fail.pdf", status: "failed", targetPath: null, size: 0, message: "offline" },
    ],
  });
  assert.deepEqual(retry, ["/ext/fail.pdf"]);

  const stats = summarizeMaterialSources(2, [
    { exists: true, isZotero: true },
    { exists: false, isZotero: false },
  ]);
  assert.deepEqual(stats, {
    localCount: 2,
    linkedCount: 2,
    healthyLinkedCount: 1,
    brokenLinkedCount: 1,
    zoteroLinkedCount: 1,
  });
});

test("R07 右栏 FileTree 验收（V07A / V07B）：从对话创建 Markdown 和 CSV、引用与复制重开一致、单次附带、断链解除与仅重试失败项", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export {createElement, act} from 'react';
        export {createRoot} from 'react-dom/client';
        export {default as FileTree} from './src/components/FileTree';
        export {requestRightPaneCreateFile} from './src/file-material-ops';
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    loader: { ".css": "empty" },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
  });

  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  (dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView = () => {};
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    CSS: dom.window.CSS,
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 0;
    },
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => "", fontSize: "14px" }),
    self: dom.window,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  // 虚拟磁盘：分别追踪项目本地文件、project.toml 外链记录与外部原件字节（核对取消/解除引用零改动原件）
  const localFiles = new Map<string, string>();
  const externalOriginals = new Map<string, string>([
    ["/ext/paper-a.pdf", "%PDF-1.7-paper-a-original"],
    ["/ext/paper-b.pdf", "%PDF-1.7-paper-b-original"],
    ["/ext/once-only.csv", "col1,col2\n1,2\n"],
    ["/ext/broken-paper.pdf", "%PDF-1.7-moved-away"],
  ]);
  const linkedResources = new Map<string, { path: string; name: string; exists: boolean; brokenReason: string | null }>();
  let nextPickedFiles: string[] = [];
  let failPathOnce: string | null = null;
  const executeCalls: Array<{ mode: string; paths: string[] }> = [];
  const attachedOnceBatches: string[][] = [];
  const openedFiles: string[] = [];

  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      invoke: async (command: string, payload: Record<string, unknown>) => {
        if (command === "path_context") return { kind: "main", workspaceName: null, branch: null };
        if (command === "git_status_map") return {};
        if (command === "watch_dir") return "w-r07";
        if (command === "unwatch_dir") return null;
        if (command === "existing_files") return [`${ROOT}/papers/to-fetch.md`];
        if (command === "list_dir") {
          const dir = String(payload?.path);
          if (dir === ROOT) {
            return [...localFiles.keys()].map((p) => ({
              name: p.split("/").pop()!,
              path: p,
              isDir: false,
              size: localFiles.get(p)!.length,
              modified: "2026-12-16T10:00:00Z",
            }));
          }
          return [];
        }
        if (command === "fs_inspect_external_links") {
          return [...linkedResources.values()].map((item) => ({
            path: item.path,
            name: item.name,
            title: item.name,
            kind: "paper",
            isZotero: false,
            exists: item.exists,
            size: item.exists ? 128 : 0,
            modified: "2026-12-16T10:00:00Z",
            brokenReason: item.brokenReason,
          }));
        }
        if (command === "fs_create_file_with_content") {
          const name = String(payload?.name);
          const content = String(payload?.content ?? "");
          const policy = String(payload?.conflictPolicy ?? "reject");
          let dst = `${ROOT}/${name}`;
          if (localFiles.has(dst)) {
            if (policy === "reject") throw new Error(`已存在同名文件或目录「${name}」`);
            if (policy === "keep_both") {
              const dot = name.lastIndexOf(".");
              dst = `${ROOT}/${name.slice(0, dot)} (1)${name.slice(dot)}`;
            }
          }
          localFiles.set(dst, content);
          return dst;
        }
        if (command === "pick_attachment_files") {
          return [...nextPickedFiles];
        }
        if (command === "fs_inspect_import_sources") {
          const paths = (payload?.paths as string[]) ?? [];
          return paths.map((sp) => {
            const name = sp.split("/").pop()!;
            const dst = `${ROOT}/${name}`;
            return {
              sourcePath: sp,
              name,
              exists: externalOriginals.has(sp),
              isDir: false,
              size: externalOriginals.get(sp)?.length ?? 0,
              destPath: dst,
              conflictKind: localFiles.has(dst) ? "different_content" : "none",
              alreadyLinked: linkedResources.has(sp),
              suggestedResourceKind: "paper",
              error: null,
            };
          });
        }
        if (command === "fs_execute_material_import") {
          const paths = (payload?.paths as string[]) ?? [];
          const mode = String(payload?.mode);
          executeCalls.push({ mode, paths: [...paths] });
          const items = paths.map((sp) => {
            const name = sp.split("/").pop()!;
            if (failPathOnce === sp) {
              failPathOnce = null;
              return {
                sourcePath: sp,
                name,
                status: "failed",
                targetPath: null,
                size: 0,
                message: "模拟磁盘暂时繁忙",
              };
            }
            if (mode === "link") {
              linkedResources.set(sp, { path: sp, name, exists: true, brokenReason: null });
              return {
                sourcePath: sp,
                name,
                status: "linked",
                targetPath: sp,
                size: externalOriginals.get(sp)?.length ?? 0,
                message: "已登记为只读引用",
              };
            }
            const dst = `${ROOT}/${name}`;
            localFiles.set(dst, externalOriginals.get(sp) ?? "");
            return {
              sourcePath: sp,
              name,
              status: "copied",
              targetPath: dst,
              size: externalOriginals.get(sp)?.length ?? 0,
              message: "已复制进项目",
            };
          });
          return {
            mode,
            items,
            succeededCount: items.filter((i) => i.status === "copied" || i.status === "linked").length,
            skippedCount: 0,
            failedCount: items.filter((i) => i.status === "failed").length,
          };
        }
        if (command === "project_unlink_resource") {
          const rp = String(payload?.resourcePath);
          linkedResources.delete(rp);
          return true;
        }
        return null;
      },
      transformCallback: () => 1,
      unregisterListener: async () => {},
    },
  });

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, FileTree, requestRightPaneCreateFile } = mod.exports;

  const setInputValue = (el: HTMLInputElement | HTMLTextAreaElement, val: string) => {
    const proto =
      el instanceof dom.window.HTMLTextAreaElement
        ? dom.window.HTMLTextAreaElement.prototype
        : dom.window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(el, val);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };

  const host = dom.window.document.getElementById("root")!;
  let root = createRoot(host);
  const renderTree = async (refreshKey = 0) => {
    await act(async () => {
      root.render(
        h(FileTree, {
          cwd: ROOT,
          showHidden: false,
          refreshKey,
          watchActive: true,
          onOpenFile: (p: string) => openedFiles.push(p),
          onOpenTerminal: () => {},
          onAttachToChat: (paths: string[]) => attachedOnceBatches.push(paths),
        }),
      );
    });
  };
  await renderTree(0);
  const body = dom.window.document.body;

  // 1. V07A：从对话发起创建 Markdown 与 CSV；同时 V07B 拦截伪造 .docx 二进制文件名
  await act(async () => {
    requestRightPaneCreateFile({
      format: "md",
      suggestedName: "summary.md",
      initialContent: "# 对话总结\n\n要点一\n",
      sourceLabel: "对话选区",
    });
  });
  assert.ok(body.textContent!.includes("从对话选区创建文件"));

  // V07B：改为 fake.docx 时即时显示二进制拦截错误且创建按钮禁用
  const nameInput = body.querySelector<HTMLInputElement>("#r07-material-name-input")!;
  await act(async () => {
    setInputValue(nameInput, "fake.docx");
  });
  assert.ok(body.textContent!.includes("不能直接创建空白或纯文本伪装的 .docx 二进制文件"));
  const createConfirmBtn = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("创建并打开"),
  )!;
  assert.equal(createConfirmBtn.disabled, true);
  assert.equal(localFiles.has(`${ROOT}/fake.docx`), false);

  // 改回合法 summary.md 并确认创建
  await act(async () => {
    setInputValue(nameInput, "summary.md");
  });
  assert.equal(createConfirmBtn.disabled, false);
  await act(async () => {
    createConfirmBtn.click();
  });
  assert.equal(localFiles.get(`${ROOT}/summary.md`), "# 对话总结\n\n要点一\n");
  assert.equal(openedFiles[openedFiles.length - 1], `${ROOT}/summary.md`);

  // 从对话表格创建 CSV
  await act(async () => {
    requestRightPaneCreateFile({
      format: "csv",
      suggestedName: "table-2.csv",
      initialContent: "catalyst,overpotential_mv\nCo2B,128\n",
      sourceLabel: "对话表格",
    });
  });
  const createCsvBtn = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("创建并打开"),
  )!;
  await act(async () => {
    createCsvBtn.click();
  });
  assert.equal(localFiles.get(`${ROOT}/table-2.csv`), "catalyst,overpotential_mv\nCo2B,128\n");

  // 2. V07A & V07B：引用一篇文献（paper-a.pdf），复制另一篇（paper-b.pdf，首轮模拟失败后点「仅重试失败项」），单次附带第三份
  const importBtn = body.querySelector<HTMLButtonElement>('[aria-label="导入资料"]')!;
  nextPickedFiles = ["/ext/once-only.csv"];
  await act(async () => {
    importBtn.click();
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.includes("选择文件…"))!.click();
  });
  // 切换为「只用于本次提问」：零落盘、零引用，仅入草稿附件
  await act(async () => {
    [...body.querySelectorAll('[role="radio"]')].find((b) => b.textContent!.includes("只用于本次提问"))!.click();
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.includes("加入本次提问草稿"))!.click();
  });
  assert.deepEqual(attachedOnceBatches, [["/ext/once-only.csv"]]);
  assert.equal(localFiles.has(`${ROOT}/once-only.csv`), false);
  assert.equal(linkedResources.has("/ext/once-only.csv"), false);

  // 引用原位置 paper-a.pdf
  nextPickedFiles = ["/ext/paper-a.pdf"];
  await act(async () => {
    importBtn.click();
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.includes("选择文件…"))!.click();
  });
  await act(async () => {
    [...body.querySelectorAll('[role="radio"]')].find((b) => b.textContent!.includes("引用原位置"))!.click();
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.includes("确认登记只读引用"))!.click();
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.trim() === "完成")!.click();
  });
  assert.equal(linkedResources.has("/ext/paper-a.pdf"), true);
  assert.equal(localFiles.has(`${ROOT}/paper-a.pdf`), false);

  // 批量复制进项目（含 1 项已存在或成功 + 1 项模拟失败 -> 验证「仅重试失败项」只重跑失败项）
  localFiles.set(`${ROOT}/preexisting.txt`, "keep");
  nextPickedFiles = ["/ext/once-only.csv", "/ext/paper-b.pdf"];
  failPathOnce = "/ext/paper-b.pdf";
  await act(async () => {
    importBtn.click();
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.includes("选择文件…"))!.click();
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.includes("确认复制进项目"))!.click();
  });
  assert.ok(body.textContent!.includes("成功 1 项"));
  assert.ok(body.textContent!.includes("失败 1 项"));
  const retryFailedBtn = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("仅重试失败项（1）"),
  )!;
  assert.ok(retryFailedBtn, "部分导入失败应提供仅重试失败项按钮");
  await act(async () => {
    retryFailedBtn.click();
  });
  // 最后一次批量调用只包含失败的 paper-b.pdf，绝不重复复制 once-only.csv
  assert.deepEqual(executeCalls[executeCalls.length - 1], {
    mode: "copy",
    paths: ["/ext/paper-b.pdf"],
  });
  await act(async () => {
    [...body.querySelectorAll("button")].find((b) => b.textContent!.trim() === "完成")!.click();
  });

  // 3. 模拟加入一条断开的外链，卸载并重开组件：验证本地文件与外部引用来源及计数一致，解除引用不改原件
  linkedResources.set("/ext/broken-paper.pdf", {
    path: "/ext/broken-paper.pdf",
    name: "broken-paper.pdf",
    exists: false,
    brokenReason: "原文件不存在、已被移走或所在磁盘离线",
  });

  await act(async () => {
    root.unmount();
  });
  root = createRoot(host);
  await renderTree(1);

  assert.ok(body.textContent!.includes("summary.md"));
  assert.ok(body.textContent!.includes("table-2.csv"));
  assert.ok(body.textContent!.includes("paper-b.pdf"));
  assert.ok(body.textContent!.includes("引用 2"), "重开后外部引用计数一致");
  assert.ok(body.textContent!.includes("1 断开"), "断开的外链明确提示数量");

  // 展开外部引用分组并解除 broken-paper.pdf 的引用 -> 原件字典毫发无损
  const extGroupBtn = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("关联的外部文件"),
  )!;
  await act(async () => {
    extGroupBtn.click();
  });
  assert.ok(body.textContent!.includes("paper-a.pdf"));
  assert.ok(body.textContent!.includes("外链断开"));

  const brokenRow = body.querySelector<HTMLButtonElement>('[data-file-path="/ext/broken-paper.pdf"]')!;
  await act(async () => {
    brokenRow.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  assert.ok(body.textContent!.includes("重新定位原文件…"));
  const unlinkBtn = [...body.querySelectorAll("button")].find((b) =>
    b.textContent!.includes("解除引用（保留原文件）"),
  )!;
  await act(async () => {
    unlinkBtn.click();
  });
  assert.equal(linkedResources.has("/ext/broken-paper.pdf"), false);
  assert.equal(linkedResources.has("/ext/paper-a.pdf"), true);
  assert.equal(
    externalOriginals.get("/ext/broken-paper.pdf"),
    "%PDF-1.7-moved-away",
    "解除引用绝不能修改原件",
  );
  assert.equal(
    externalOriginals.get("/ext/paper-a.pdf"),
    "%PDF-1.7-paper-a-original",
    "外部只读引用原件保持原样",
  );

  await act(async () => {
    root.unmount();
  });
  await new Promise((r) => setTimeout(r, 20));
  for (const [key, desc] of restore.reverse()) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});
