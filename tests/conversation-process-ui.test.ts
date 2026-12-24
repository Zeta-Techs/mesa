import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 对话里一轮的过程：「已工作 X 秒」收起 / 展开、一行一行的动作、点开看差异与输出（2026-10-18 用户：过程显示太粗糙）
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client';
      export {default as Conversation} from './src/components/ConversationView';
      export {useAppStore} from './src/store';`,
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
      name: "conversation-host",
      setup(b) {
        const stubs: Record<string, string> = {
          "./ChatMarkdown": `import { createElement } from 'react';
            export default function ChatMarkdown(p) { return createElement('div', { 'data-md': '1' }, p.text); }
            export function ChatImageCard() { return null; }
            export function ChatFileCard() { return null; }
            export function ChatCodeBlock(p) { return createElement('pre', { 'data-code': p.lang }, p.text); }`,
        };
        b.onResolve({ filter: /.*/ }, (args) =>
          args.path in stubs ? { path: args.path, namespace: "conv-stub" } : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: "conv-stub" }, (args) => ({
          contents: stubs[args.path],
          loader: "js",
          resolveDir: process.cwd(),
        }));
      },
    },
  ],
});

async function mount() {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement: h, act, createRoot, Conversation, useAppStore } = compiled.exports;
  const el = dom.window.document.getElementById("root")!;
  const root = createRoot(el);
  const render = (props: Record<string, unknown>) => act(async () => root.render(h(Conversation, props)));
  const button = (text: string) => {
    // 先按文字找；只有图标的按钮（消息悬停操作）按 aria-label 找
    const all = Array.from(el.querySelectorAll("button"));
    const found = all.find((b) => b.textContent?.includes(text)) ?? all.find((b) => b.getAttribute("aria-label") === text);
    assert.ok(found, `缺少按钮：${text}`);
    return found as HTMLButtonElement;
  };
  const click = (text: string) => act(async () => button(text).click());
  return {
    el,
    render,
    button,
    click,
    store: useAppStore,
    act,
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, d] of restore) {
        if (d) Object.defineProperty(globalThis, key, d);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

const at = (s: number) => new Date(Date.UTC(2026, 9, 18, 1, 0, s)).toISOString();
const block = (kind: string, text: string, toolName: string | null = null) => ({ kind, text, toolName });
const m = (role: string, blocks: unknown[], s: number) => ({ role, blocks, timestamp: at(s), usage: null });

const CWD = "/Users/me/proj";
const MESSAGES = [
  m("user", [block("text", "把 toast 文案改成白话")], 0),
  m("assistant", [block("thinking", "Let me look at the card first.")], 3),
  m(
    "assistant",
    [
      block(
        "tool_use",
        JSON.stringify({
          file_path: `${CWD}/src/components/LitWatchCard.tsx`,
          old_string: "a\n已在流程清单 不在积累\nc\n旧",
          new_string: "a\n已在流程清单，还没加入积累\nc\n新",
        }),
        "Edit",
      ),
      block("tool_result", "The file has been updated successfully."),
    ],
    9,
  ),
  m("assistant", [block("text", "先把文案改成白话，再跑验证：")], 10),
  m(
    "assistant",
    [
      block("tool_use", JSON.stringify({ command: "npm test", description: "跑前端测试" }), "Bash"),
      block("tool_result", "# pass 12\n# fail 0"),
    ],
    250,
  ),
  m("assistant", [block("text", "改完并全绿了。")], 253),
];

test("一轮结束后收成「已工作 4 分 13 秒」，回答露在外面；不再原样摆 JSON 参数", async () => {
  const ui = await mount();
  try {
    await ui.render({ messages: MESSAGES, cwd: CWD });
    const text = ui.el.textContent ?? "";
    assert.match(text, /已工作 4 分 13 秒/);
    assert.match(text, /1 个文件操作 · 运行 1 条命令/);
    assert.match(text, /改完并全绿了/);
    assert.doesNotMatch(text, /先把文案改成白话/, "中途说明收在过程里");
    assert.doesNotMatch(text, /file_path|old_string/);
    assert.equal(ui.button("已工作").getAttribute("aria-expanded"), "false");

    await ui.click("已工作");
    assert.equal(ui.button("已工作").getAttribute("aria-expanded"), "true");
    assert.match(ui.button("已工作").querySelector("svg")?.getAttribute("class") ?? "", /(^|\s)rotate-0/);
    const open = ui.el.textContent ?? "";
    assert.match(open, /思考3 秒/);
    assert.match(open, /编辑LitWatchCard\.tsxsrc\/components\/\+2−2/);
    assert.match(open, /先把文案改成白话/);
    assert.match(open, /运行跑前端测试npm test/);
    assert.doesNotMatch(open, /Let me look/, "思考正文要点开才看");
    assert.doesNotMatch(open, /file_path|old_string/);
  } finally {
    await ui.close();
  }
});

test("点一行看细节：编辑画差异、能跳到改动面板；命令给命令与输出；思考给正文", async () => {
  const ui = await mount();
  try {
    await ui.render({ messages: MESSAGES, cwd: CWD });
    await ui.click("已工作");
    await ui.click("编辑LitWatchCard.tsx");
    const diff = ui.el.textContent ?? "";
    assert.match(diff, /已在流程清单 不在积累/);
    assert.match(diff, /已在流程清单，还没加入积累/);
    assert.ok(ui.el.querySelector(".bg-diff-add-bg") && ui.el.querySelector(".bg-diff-del-bg"));
    await ui.click("在改动里查看");
    assert.deepEqual(ui.store.getState().diffFocusReq, { cwd: CWD, path: "src/components/LitWatchCard.tsx" });

    await ui.click("跑前端测试");
    assert.match(ui.el.textContent ?? "", /\$ npm test# pass 12/);
    await ui.click("思考");
    assert.match(ui.el.textContent ?? "", /Let me look at the card first\./);
  } finally {
    await ui.close();
  }
});

test("过程详细程度：显示思考列出每步并露出思考正文；详尽连命令输出和差异一起露出；人收起的不再弹开", async () => {
  const ui = await mount();
  try {
    ui.store.setState({ settings: { chatProcess: "thinking" } });
    await ui.render({ messages: MESSAGES, cwd: CWD });
    assert.equal(ui.button("已工作").getAttribute("aria-expanded"), "true");
    let text = ui.el.textContent ?? "";
    assert.match(text, /Let me look at the card first\./);
    assert.match(text, /运行跑前端测试npm test/);
    assert.doesNotMatch(text, /# pass 12/, "命令输出仍要点开");

    await ui.click("思考");
    // 收起有 200ms 动画、正文还在 DOM 里，按展开状态判断
    assert.equal(ui.button("思考").getAttribute("aria-expanded"), "false", "点一下就收起");

    await ui.act(async () => ui.store.setState({ settings: { chatProcess: "full" } }));
    text = ui.el.textContent ?? "";
    assert.match(text, /\$ npm test# pass 12/);
    assert.match(text, /已在流程清单，还没加入积累/);
    assert.equal(ui.button("思考").getAttribute("aria-expanded"), "false", "换档不翻开自己收起过的");

    await ui.click("已工作");
    assert.equal(ui.button("已工作").getAttribute("aria-expanded"), "false");
  } finally {
    await ui.close();
  }
});

test("简洁：进行中不列思考和工具、只留正文；没有底部状态行的地方不传就照常列；做完仍收成一行可点开", async () => {
  const ui = await mount();
  try {
    ui.store.setState({ settings: { chatProcess: "brief" } });
    const live = {
      cwd: CWD,
      working: true,
      messages: [
        m("user", [block("text", "跑一下")], 0),
        m("assistant", [block("thinking", "先想想"), block("text", "我先跑测试。"), block("tool_use", JSON.stringify({ command: "npm test" }), "Bash")], 1),
      ],
    };
    await ui.render({ ...live, hideLiveSteps: true });
    assert.match(ui.el.textContent ?? "", /我先跑测试。/);
    assert.doesNotMatch(ui.el.textContent ?? "", /npm test|思考/);
    await ui.render(live);
    assert.match(ui.el.textContent ?? "", /npm test/);

    await ui.render({ messages: MESSAGES, cwd: CWD, hideLiveSteps: true });
    assert.equal(ui.button("已工作").getAttribute("aria-expanded"), "false");
    await ui.click("已工作");
    assert.match(ui.el.textContent ?? "", /运行跑前端测试npm test/);
  } finally {
    await ui.close();
  }
});

test("详尽：读文件、搜索仍只列出查了哪些，不把内容铺出来", async () => {
  const ui = await mount();
  try {
    ui.store.setState({ settings: { chatProcess: "full" } });
    const read = (name: string, s: number) =>
      m("assistant", [
        block("tool_use", JSON.stringify({ file_path: `${CWD}/${name}` }), "Read"),
        block("tool_result", `内容-${name}`),
      ], s);
    await ui.render({
      messages: [m("user", [block("text", "看看")], 0), read("a.ts", 1), read("b.ts", 2), m("assistant", [block("text", "看完了。")], 5)],
      cwd: CWD,
    });
    const text = ui.el.textContent ?? "";
    assert.match(text, /a\.ts/);
    assert.match(text, /b\.ts/);
    assert.doesNotMatch(text, /内容-a\.ts/);
  } finally {
    await ui.close();
  }
});

test("文件名可点：聊天层传了 onOpenFile 才成链接，点了交出路径不展开；回放页不传就照旧整行展开", async () => {
  const ui = await mount();
  try {
    const opened: unknown[] = [];
    await ui.render({ messages: MESSAGES, cwd: CWD, onOpenFile: (f: unknown) => opened.push(f) });
    await ui.click("已工作");
    const link = ui.el.querySelector<HTMLButtonElement>('button[title^="在右侧预览打开"]');
    assert.ok(link, "文件名应是单独的链接");
    assert.equal(link.textContent, "LitWatchCard.tsx");
    const row = Array.from(ui.el.querySelectorAll("button[aria-expanded]")).find((b) => b.textContent === "编辑")!;
    assert.equal(row.getAttribute("aria-expanded"), "false");
    await ui.click("LitWatchCard.tsx");
    assert.deepEqual(opened, [{ path: `${CWD}/src/components/LitWatchCard.tsx`, root: CWD, line: null }]);
    assert.equal(row.getAttribute("aria-expanded"), "false", "点文件名不展开差异");
    await ui.click("编辑");
    assert.equal(row.getAttribute("aria-expanded"), "true");

    await ui.render({ messages: MESSAGES, cwd: CWD });
    assert.equal(ui.el.querySelector('button[title^="在右侧预览打开"]'), null);
  } finally {
    await ui.close();
  }
});

test("还在生成的一轮：不收起、没有「已工作」，说到一半的正文跟在过程后面", async () => {
  const ui = await mount();
  try {
    await ui.render({ messages: MESSAGES.slice(0, 4), cwd: CWD, working: true });
    const text = ui.el.textContent ?? "";
    assert.doesNotMatch(text, /已工作/);
    assert.match(text, /编辑LitWatchCard\.tsx/);
    assert.match(text, /先把文案改成白话/);
  } finally {
    await ui.close();
  }
});

test("生成结束：过程直接落在收起态，不先铺开思考全文再播收起动画", async () => {
  const ui = await mount();
  try {
    const thought = [
      m("user", [block("text", "这道题怎么想")], 0),
      m("assistant", [block("thinking", "THOUGHT-BODY 先拆成两步")], 4),
      m("assistant", [block("text", "答案是 42")], 6),
    ];
    await ui.render({ messages: thought, cwd: CWD, working: true });
    await ui.render({ messages: thought, cwd: CWD, working: false });
    assert.match(ui.el.textContent ?? "", /已思考/);
    assert.equal(ui.el.querySelector(".ccode-collapse"), null, "结束那一刻不应留着一个正在收起的折叠区");
    assert.doesNotMatch(ui.el.textContent ?? "", /THOUGHT-BODY/);
  } finally {
    await ui.close();
  }
});

test("失败的步骤：收起时标在「已工作」后面，展开后那一行写明", async () => {
  const ui = await mount();
  try {
    await ui.render({
      messages: [
        m("user", [block("text", "跑测试")], 0),
        m(
          "assistant",
          [block("tool_use", JSON.stringify({ command: "npm test" }), "Bash"), block("tool_result", "Exit code 1\nnpm ERR!")],
          5,
        ),
        m("assistant", [block("text", "测试挂了")], 6),
      ],
      cwd: CWD,
    });
    assert.match(ui.el.textContent ?? "", /1 步失败/);
    await ui.click("已工作");
    assert.match(ui.el.textContent ?? "", /运行npm test失败/);
  } finally {
    await ui.close();
  }
});

test("没有时长的一轮：摘要本身就是那一行，不再前缀「过程 ·」（2026-10-25）", async () => {
  const ui = await mount();
  try {
    const noTime = MESSAGES.map((x) => ({ ...x, timestamp: null }));
    await ui.render({ messages: noTime, cwd: CWD });
    const text = ui.el.textContent ?? "";
    assert.match(text, /1 个文件操作 · 运行 1 条命令/);
    assert.doesNotMatch(text, /过程/);
    assert.equal(ui.button("运行 1 条命令").getAttribute("aria-expanded"), "false");
  } finally {
    await ui.close();
  }
});

test("悬停操作浮着不占高度：用户的挂在气泡下面靠右缘，回答的挂在回答下面（2026-10-25）", async () => {
  const ui = await mount();
  try {
    await ui.render({
      messages: [m("user", [block("text", "你好")], 0), m("assistant", [block("text", "你好！")], 2)],
      onEditResend: () => {},
    });
    const edit = ui.button("编辑后重发").parentElement!;
    assert.match(edit.className, /(^|\s)absolute(\s|$)/);
    assert.ok(edit.closest(".rounded-2xl"), "用户消息的操作挂在气泡上");
    assert.match(edit.className, /\btop-full\b/, "在气泡下面");
    assert.match(edit.className, /\bright-0\b/, "靠气泡右缘，不跑到左边");
    const copies = Array.from(ui.el.querySelectorAll("button")).filter((b) => b.getAttribute("aria-label") === "复制");
    assert.equal(copies.length, 2);
    for (const b of copies) assert.match(b.parentElement!.className, /(^|\s)absolute(\s|$)/);
  } finally {
    await ui.close();
  }
});

test("正在跑的步骤由 M▁ 字标领衔并按工具类型切换五态光标（动作合一，2026-11-15）", async () => {
  const ui = await mount();
  try {
    // 1. 正在编辑文件 → write 步进光标
    await ui.render({
      messages: [
        m("user", [block("text", "改一下初稿")], 0),
        m("assistant", [block("tool_use", JSON.stringify({ file_path: `${CWD}/a.qmd`, old_string: "x", new_string: "y" }), "Edit")], 1),
      ],
      cwd: CWD,
      working: true,
    });
    assert.equal(ui.el.querySelectorAll(".ccode-status-mark").length, 1, "全屏只挂一处 M▁");
    assert.equal(ui.el.querySelector(".ccode-status-caret")?.getAttribute("data-motion"), "write");

    // 2. 正在查阅一组文件 → read 导轨扫描光标
    await ui.render({
      messages: [
        m("user", [block("text", "查一下资料")], 0),
        m("assistant", [block("tool_use", JSON.stringify({ file_path: `${CWD}/papers/included.json` }), "Read")], 1),
      ],
      cwd: CWD,
      working: true,
    });
    assert.equal(ui.el.querySelector(".ccode-status-caret")?.getAttribute("data-motion"), "read");

    // 3. 正在运行命令 → cmd 脉冲光标 + 命令微胶囊
    await ui.render({
      messages: [
        m("user", [block("text", "跑校验")], 0),
        m("assistant", [block("tool_use", JSON.stringify({ command: "npm test" }), "Bash")], 1),
      ],
      cwd: CWD,
      working: true,
    });
    assert.equal(ui.el.querySelector(".ccode-status-caret")?.getAttribute("data-motion"), "cmd");
    assert.ok(ui.el.querySelector(".ccode-status-cmd"), "运行中裸命令带微胶囊样式");

    // 4. 等你决定时 → steady 常亮琥珀锁定 + 等你决定高亮
    await ui.render({
      messages: [
        m("user", [block("text", "跑校验")], 0),
        m("assistant", [block("tool_use", JSON.stringify({ command: "npm test" }), "Bash")], 1),
      ],
      cwd: CWD,
      working: false,
      awaiting: true,
    });
    assert.equal(ui.el.querySelector(".ccode-status-caret")?.getAttribute("data-motion"), "steady");
    assert.match(ui.el.textContent ?? "", /等你决定/);

    // 5. 底部状态行已单独显示 M▁（suppressLiveMark）或回放页（working=false）时，不重复挂第二个 M▁
    await ui.render({
      messages: [
        m("user", [block("text", "跑校验")], 0),
        m("assistant", [block("tool_use", JSON.stringify({ command: "npm test" }), "Bash")], 1),
      ],
      cwd: CWD,
      working: true,
      suppressLiveMark: true,
    });
    assert.equal(ui.el.querySelectorAll(".ccode-status-mark").length, 0);
  } finally {
    await ui.close();
  }
});
