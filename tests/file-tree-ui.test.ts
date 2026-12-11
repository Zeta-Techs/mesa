import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 运行页左栏（2026-10-24 重做，原「上下文」）：栏头就是这段对话的目录，只留搜索与树；搜到的在树里逐级展开，不换根
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as FileTree} from './src/components/FileTree';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom/client", "react/jsx-runtime"],
});

const ROOT = "/Users/u/ccode/scratch";
const dirs: Record<string, { name: string; path: string; isDir: boolean }[]> = {
  [ROOT]: [
    { name: "papers", path: `${ROOT}/papers`, isDir: true },
    { name: "plan.txt", path: `${ROOT}/plan.txt`, isDir: false },
  ],
  [`${ROOT}/papers`]: [{ name: "2026", path: `${ROOT}/papers/2026`, isDir: true }],
  [`${ROOT}/papers/2026`]: [{ name: "smith.pdf", path: `${ROOT}/papers/2026/smith.pdf`, isDir: false }],
};

async function renderTree(cwd: string, extraProps?: Record<string, unknown>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  // JSDOM 没有 scrollIntoView
  (dom.window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
  const listed: string[] = [];
  const openedFiles: string[] = [];
  const openedWindows: Record<string, unknown>[] = [];
  let cb = 1;
  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => cb++,
      invoke: async (command: string, args: Record<string, unknown>) => {
        if (command === "plugin:event|listen") return cb++;
        if (command === "plugin:event|unlisten") return null;
        if (command === "list_dir") {
          listed.push(String(args.path));
          return dirs[String(args.path)] ?? [];
        }
        if (command === "file_viewer_open") {
          openedWindows.push(args.state as Record<string, unknown>);
          return null;
        }
        if (command === "path_context") return { kind: "other", workspaceName: null, branch: null };
        if (command === "git_status_map") return {};
        if (command === "watch_dir") return "w1";
        if (command === "unwatch_dir") return null;
        if (command === "search_files")
          return [{ name: "smith.pdf", path: `${ROOT}/papers/2026/smith.pdf`, isDir: false, rel: "papers/2026/smith.pdf" }];
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, FileTree } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => {
    root.render(
      h(FileTree, {
        cwd,
        showHidden: false,
        refreshKey: 0,
        activePath: `${ROOT}/plan.txt`,
        onOpenFile: (path: string) => {
          openedFiles.push(path);
        },
        onOpenTerminal: () => {},
        actions: h("button", { type: "button", "aria-label": "收起文件树" }),
        ...(extraProps ?? {}),
      }),
    );
  });
  const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));
  await settle();
  return {
    dom,
    host,
    act,
    listed,
    openedFiles,
    openedWindows,
    settle,
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of restore) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("栏头就是这段对话的目录（随手聊写「随手聊」），行尾是传进来的动作；不再有项目区、最近项目、进入、上一级", async () => {
  const view = await renderTree(ROOT);
  try {
    const text = view.host.textContent ?? "";
    assert.ok(text.startsWith("随手聊"), "栏头写「随手聊」而不是 scratch");
    assert.ok(view.host.querySelector('[aria-label="收起文件树"]'), "行尾动作由运行页给");
    for (const gone of ["上下文", "进行中的项目", "进入", "←", "回到当前目录", "⇄", "⌄"]) {
      assert.ok(!text.includes(gone), `不该再有「${gone}」`);
    }
    assert.ok(text.includes("papers") && text.includes("plan.txt"));
  } finally {
    await view.close();
  }
});

test("搜到的文件：从根逐级展开到它所在的文件夹，不换根", async () => {
  const view = await renderTree(ROOT);
  try {
    const input = view.host.querySelector<HTMLInputElement>('input[aria-label="搜这个目录里的文件"]')!;
    await view.act(async () => {
      Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "smith");
      input.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    });
    await view.act(async () => new Promise((r) => setTimeout(r, 350)));
    const hit = Array.from(view.host.querySelectorAll("div[title]")).find((d) =>
      d.getAttribute("title")?.includes("点一下在树里找到它"),
    ) as HTMLElement | undefined;
    assert.ok(hit, "搜索结果列出来了");
    await view.act(async () => hit!.click());
    await view.settle();
    const text = view.host.textContent ?? "";
    assert.ok(text.startsWith("随手聊"), "根没换");
    assert.ok(text.includes("2026") && text.includes("smith.pdf"), "逐级展开到了那一项");
    assert.ok(view.listed.includes(`${ROOT}/papers`) && view.listed.includes(`${ROOT}/papers/2026`));
  } finally {
    await view.close();
  }
});

test("右键文件项支持「在新窗口打开」，调起独立文件窗口并附带同目录文件队列", async () => {
  const view = await renderTree(ROOT);
  try {
    const fileRow = Array.from(view.host.querySelectorAll<HTMLElement>("div[title]")).find((el) =>
      el.getAttribute("title")?.startsWith(`${ROOT}/plan.txt`),
    )!;
    assert.ok(fileRow, "找到了 plan.txt 文件行");
    await view.act(async () => {
      fileRow.dispatchEvent(
        new view.dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
    });
    const openWinBtn = Array.from(view.dom.window.document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("在新窗口打开"),
    );
    assert.ok(openWinBtn, "右键菜单含「在新窗口打开」");
    await view.act(async () => {
      openWinBtn!.click();
    });
    await view.settle();
    assert.equal(view.openedWindows.length, 1);
    assert.equal(view.openedWindows[0]?.path, `${ROOT}/plan.txt`);
    assert.equal(view.openedWindows[0]?.root, ROOT);
  } finally {
    await view.close();
  }
});

test("栏头支持根目录新建文件/文件夹、当前预览文件常驻高亮、搜索框 Esc 不冒泡、搜索文件可直开预览", async () => {
  const view = await renderTree(ROOT);
  try {
    assert.ok(view.host.querySelector('button[aria-label="新建文件"]'), "根目录新建文件按钮存在");
    assert.ok(view.host.querySelector('button[aria-label="新建文件夹"]'), "根目录新建文件夹按钮存在");
    const activeRow = view.host.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"]');
    assert.ok(activeRow?.textContent?.includes("plan.txt"), "当前预览文件在树中常驻选中");

    let windowSawEsc = false;
    view.dom.window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") windowSawEsc = true;
    });
    const input = view.host.querySelector<HTMLInputElement>('input[aria-label="搜这个目录里的文件"]')!;
    await view.act(async () => {
      Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "smith");
      input.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    });
    await view.act(async () => new Promise((r) => setTimeout(r, 350)));
    const hit = Array.from(view.host.querySelectorAll("div[title]")).find((d) =>
      d.getAttribute("title")?.includes("点一下在树里找到它"),
    ) as HTMLElement | undefined;
    assert.ok(hit);
    await view.act(async () => hit!.click());
    await view.settle();
    assert.ok(view.openedFiles.includes(`${ROOT}/papers/2026/smith.pdf`), "点搜索到的文件直接打开预览");

    await view.act(async () => {
      input.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(windowSawEsc, false, "搜索框按 Escape 不冒泡到外层铺满监听");
  } finally {
    await view.close();
  }
});

test("并排紧凑头（compactHeader）：单行搜索框 + 刷新 + 更多菜单收拢新建与显示隐藏文件", async () => {
  let refreshed = 0;
  let toggledHidden: boolean | null = null;
  const view = await renderTree(ROOT, {
    compactHeader: true,
    onRefresh: () => {
      refreshed += 1;
    },
    onShowHidden: (v: boolean) => {
      toggledHidden = v;
    },
  });
  try {
    // 紧凑头不再单独占一行渲染目录名标题，搜索框与刷新、更多并排在单行内
    assert.ok(!view.host.textContent?.startsWith("随手聊"), "紧凑头不另起目录标题行");
    const refreshBtn = view.host.querySelector<HTMLButtonElement>('button[aria-label="刷新文件树"]');
    const moreBtn = view.host.querySelector<HTMLButtonElement>('button[aria-label="文件树更多操作"]');
    assert.ok(refreshBtn && moreBtn, "紧凑头含刷新与更多按钮");
    await view.act(async () => {
      refreshBtn!.click();
      moreBtn!.click();
    });
    assert.equal(refreshed, 1);
    const showHiddenItem = Array.from(view.dom.window.document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("显示隐藏文件"),
    );
    assert.ok(showHiddenItem, "更多菜单含显示隐藏文件与新建入口");
    await view.act(async () => {
      showHiddenItem!.click();
    });
    assert.equal(toggledHidden, true);
  } finally {
    await view.close();
  }
});
