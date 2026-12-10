import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 长对话左缘动态折叠刻度轨与问答书签 UI 行为测试（components/ChatOutlineButton.tsx）：
// 覆盖短对话单卡预览与书签开关、少于 4 轮有标记时立刻露轨、长对话压页软块在标记处截断、
// 独立标记横杠直达与悬停软块时间清单 / 「全部已标记」切换。
const bundle = await build({
  stdin: {
    contents: `export { act, createElement } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ChatOutlineButton, flashOutlineLanding } from './src/components/ChatOutlineButton';
      export { default as ChatComparePane } from './src/components/ChatComparePane';
      export { extractChatOutline, resolveCompareTurns } from './src/chat-outline';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "stub-chat-markdown",
      setup(b) {
        b.onResolve({ filter: /^\.\/ChatMarkdown$/ }, () => ({ path: "stub-md", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react';
            export default function ChatMarkdown({ text }) {
              return createElement('div', { 'data-testid': 'stub-markdown' }, text);
            }`,
          loader: "js",
        }));
      },
    },
  ],
});

const require = createRequire(import.meta.url);
const mod = { exports: {} as Record<string, unknown> };
new Function("exports", "require", "module", bundle.outputFiles[0]!.text)(mod.exports, require, mod);
const {
  act,
  createElement,
  createRoot,
  ChatOutlineButton,
  ChatComparePane,
  flashOutlineLanding,
  extractChatOutline,
  resolveCompareTurns,
} = mod.exports as {
  act: (fn: () => void | Promise<void>) => Promise<void>;
  createElement: typeof import("react").createElement;
  createRoot: typeof import("react-dom/client").createRoot;
  ChatOutlineButton: typeof import("../src/components/ChatOutlineButton").default;
  ChatComparePane: typeof import("../src/components/ChatComparePane").default;
  flashOutlineLanding: typeof import("../src/components/ChatOutlineButton").flashOutlineLanding;
  extractChatOutline: typeof import("../src/chat-outline").extractChatOutline;
  resolveCompareTurns: typeof import("../src/chat-outline").resolveCompareTurns;
};

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const w = dom.window as unknown as Record<string, unknown>;
  const keys = ["window", "document", "HTMLElement", "Node", "Event", "MouseEvent", "KeyboardEvent", "FocusEvent"];
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: w[k] });
  }
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  return {
    dom,
    cleanup() {
      for (const [k, d] of prev) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as unknown as Record<string, unknown>)[k];
      }
      dom.window.close();
    },
  };
}

test("ChatOutlineButton renders on left rail, tracks active turn, toggles bookmark in card, and jumps on click", async () => {
  const { dom, cleanup } = installDom();
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    const items = extractChatOutline([
      { id: "m1", role: "user", timestamp: "2026-12-04T14:01:00", usage: null, blocks: [{ kind: "text", text: "第一轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第一轮 AI 答复内容" }] },
      { id: "m2", role: "user", timestamp: "2026-12-04T14:02:00", usage: null, blocks: [{ kind: "text", text: "第二轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第二轮 AI 答复内容" }] },
      { id: "m3", role: "user", timestamp: "2026-12-04T14:03:00", usage: null, blocks: [{ kind: "text", text: "第三轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第三轮 AI 答复内容" }] },
      { id: "m4", role: "user", timestamp: "2026-12-04T14:04:00", usage: null, blocks: [{ kind: "text", text: "第四轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第四轮 AI 答复内容" }] },
    ]);

    const jumped: number[] = [];
    const toggled: string[] = [];

    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: 2,
          viewportHeight: 680,
          markedKeys: new Set<string>(),
          onToggleMark: (k: string) => toggled.push(k),
          onJump: (idx: number) => jumped.push(idx),
        }),
      );
    });

    const trigger = host.querySelector("[data-testid='chat-outline-trigger']") as HTMLElement | null;
    assert.ok(trigger, "刻度轨应渲染");
    assert.equal(host.querySelector("[data-testid='chat-outline-preview']"), null, "平时不应自动弹预览卡");

    const tickButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button[data-outline-turn]"));
    assert.equal(tickButtons.length, 4);
    assert.equal(tickButtons[1]!.dataset.outlineActive, "1", "第 2 轮刻度应高亮");

    // 滚动切到第 4 轮（activeIndex = 6）时，高亮刻度跟着移动且不弹预览卡
    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: 6,
          viewportHeight: 680,
          markedKeys: new Set(["id:m3"]),
          onToggleMark: (k: string) => toggled.push(k),
          onJump: (idx: number) => jumped.push(idx),
        }),
      );
    });
    assert.equal(tickButtons[3]!.dataset.outlineActive, "1", "滚动后第 4 轮刻度应高亮");
    assert.equal(tickButtons[2]!.dataset.outlineMarked, "1", "第 3 轮应标为已标记强调色");

    // 聚焦第 3 轮刻度：单卡预览显示提问、回复摘要、已标记徽标与右上书签开关
    await act(async () => {
      tickButtons[2]!.focus();
    });
    const card = host.querySelector("[data-testid='chat-outline-preview']") as HTMLElement | null;
    assert.ok(card, "聚焦刻度后应显示单卡预览");
    const text = card.textContent ?? "";
    assert.ok(text.includes("第三轮提问"));
    assert.ok(text.includes("第三轮 AI 答复内容"));
    assert.ok(text.includes("已标记 · 第 3 / 4 轮"));
    assert.ok(text.includes("2026年12月4日 14:03"));

    // 在单卡里点书签按钮切换标记，不会误触发跳转
    const cardMarkBtn = host.querySelector("[data-testid='chat-outline-card-mark']") as HTMLButtonElement | null;
    assert.ok(cardMarkBtn);
    await act(async () => {
      cardMarkBtn.click();
    });
    assert.deepEqual(toggled, ["id:m3"]);
    assert.deepEqual(jumped, []);

    // 点击第 3 轮刻度：触发跳转（messageIndex = 4）并自动收起单卡
    await act(async () => {
      tickButtons[2]!.click();
    });
    assert.deepEqual(jumped, [4]);
    assert.equal(host.querySelector("[data-testid='chat-outline-preview']"), null);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test("ChatOutlineButton renders the reading page as dots with page capsules and standalone marked dots on long chats", async () => {
  const { dom, cleanup } = installDom();
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    const msgs = [];
    for (let i = 0; i < 64; i++) {
      const hour = String(8 + Math.floor(i / 10)).padStart(2, "0");
      const min = String((i % 10) * 5).padStart(2, "0");
      msgs.push({
        id: `t-${i + 1}`,
        role: "user" as const,
        timestamp: `2026-12-09T${hour}:${min}:00`,
        usage: null,
        blocks: [{ kind: "text" as const, text: `第 ${i + 1} 轮讨论要点` }],
      });
      msgs.push({
        role: "assistant" as const,
        timestamp: null,
        usage: null,
        blocks: [{ kind: "text" as const, text: `第 ${i + 1} 轮回复摘要` }],
      });
    }
    const items = extractChatOutline(msgs);
    const jumped: number[] = [];

    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: -1,
          viewportHeight: 680,
          markedKeys: new Set(["id:t-11", "id:t-29"]),
          onToggleMark: () => {},
          onJump: (idx: number) => jumped.push(idx),
        }),
      );
    });

    const folds = Array.from(host.querySelectorAll<HTMLButtonElement>("button[data-outline-fold]"));
    assert.equal(folds.length, 3, "64 轮停在底部时上方应有 3 根页胶囊（1–19 / 20–34 / 35–49）");
    assert.ok(folds.every((f) => f.dataset.foldSide === "above"));
    assert.equal(host.querySelectorAll("button[data-outline-turn]").length, 15 + 2, "当前页 15 颗圆点 + 2 颗页外标记圆点");
    const mark11 = host.querySelector<HTMLButtonElement>("button[data-outline-turn='11'][data-outline-marked='1']");
    assert.ok(mark11, "第 11 轮应独立暴露为可直接点击的强调色圆点");

    // 聚焦最上方胶囊（第 1–19 轮，同一天）：弹出极简单行时间抬头，不含冗余字样
    await act(async () => {
      folds[0]!.focus();
    });
    const foldCard = host.querySelector("[data-testid='chat-outline-fold-preview']") as HTMLElement | null;
    assert.ok(foldCard, "聚焦页胶囊应弹出该页轮次清单卡");
    const foldText = foldCard.textContent ?? "";
    assert.ok(foldText.includes("12月9日") && foldText.includes("19 轮"));
    assert.ok(!foldText.includes("已折叠"), "不应出现冗余的「已折叠」字样");

    const markedToggle = host.querySelector<HTMLButtonElement>("[data-testid='chat-outline-marked-toggle']");
    assert.ok(markedToggle);
    await act(async () => {
      markedToggle.click();
    });
    assert.ok((foldCard.textContent ?? "").includes("已标记 · 2 轮"));
    assert.ok((foldCard.textContent ?? "").includes("第 29 轮讨论要点"));

    // 直接点击独立的第 11 轮强调色短线直达对应消息（messageIndex = 20）
    await act(async () => {
      mark11.click();
    });
    assert.deepEqual(jumped, [20]);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test("ChatOutlineButton appears on short (<4 turns) chats as soon as a turn is marked", async () => {
  const { dom, cleanup } = installDom();
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    const items = extractChatOutline([
      { id: "s1", role: "user", timestamp: null, usage: null, blocks: [{ kind: "text", text: "短问题 1" }] },
      { id: "s2", role: "user", timestamp: null, usage: null, blocks: [{ kind: "text", text: "短问题 2" }] },
    ]);

    await act(async () => {
      root.render(createElement(ChatOutlineButton, { items, activeIndex: -1, onJump: () => {} }));
    });
    assert.equal(host.querySelector("[data-testid='chat-outline-trigger']"), null, "无标记且不足 4 轮应保持安静隐藏");

    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: -1,
          markedKeys: new Set(["id:s1"]),
          onJump: () => {},
        }),
      );
    });
    assert.ok(host.querySelector("[data-testid='chat-outline-trigger']"), "主动打标后应立刻露出左侧刻度轨与强调色");
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test("ChatOutlineButton preserves active indicator on marked turn, shows proximity ripple, supports press-and-scrub, and flashes landing bubble", async () => {
  const { dom, cleanup } = installDom();
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    const msgs = [];
    for (let i = 0; i < 20; i++) {
      msgs.push({
        id: `d-${i + 1}`,
        role: "user" as const,
        timestamp: `2026-12-10T10:${String(i).padStart(2, "0")}:00`,
        usage: null,
        blocks: [{ kind: "text" as const, text: `第 ${i + 1} 轮问题` }],
      });
      msgs.push({
        role: "assistant" as const,
        timestamp: null,
        usage: null,
        blocks: [{ kind: "text" as const, text: `第 ${i + 1} 轮回复` }],
      });
    }
    const items = extractChatOutline(msgs);
    const jumped: number[] = [];

    // 停在最新一轮（第 20 轮，messageIndex = 38）且同时给第 20 轮打书签
    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: 38,
          viewportHeight: 680,
          markedKeys: new Set(["id:d-20"]),
          onToggleMark: () => {},
          onJump: (idx: number) => jumped.push(idx),
        }),
      );
    });

    const trigger = host.querySelector<HTMLElement>("[data-testid='chat-outline-trigger']")!;
    const folds = Array.from(host.querySelectorAll<HTMLButtonElement>("button[data-outline-fold]"));
    const ticks = Array.from(host.querySelectorAll<HTMLButtonElement>("button[data-outline-turn]"));
    assert.equal(folds.length, 1, "20 轮停在底部时上方应有 1 根折叠胶囊（1–5）");

    // 当前位且已标记：必须输出 active-marked 双态，不被单一已标记样式吞掉
    const lastDot = ticks[ticks.length - 1]!.querySelector<HTMLElement>("[data-outline-dot-state]")!;
    assert.equal(lastDot.dataset.outlineDotState, "active-marked");

    // 聚焦第 3 颗圆点：当前点放大 1.48x、紧邻上下各 1 颗连带放大 1.18x、再远保持 1x，且轨道底衬保持激活
    await act(async () => {
      ticks[2]!.focus();
    });
    assert.equal(trigger.dataset.railEngaged, "1");
    assert.ok(ticks[2]!.querySelector("span")!.className.includes("scale-[1.48]"));
    assert.ok(ticks[1]!.querySelector("span")!.className.includes("scale-[1.18]"));
    assert.ok(ticks[3]!.querySelector("span")!.className.includes("scale-[1.18]"));
    assert.ok(ticks[5]!.querySelector("span")!.className.includes("scale-100"));

    // 按住轨道拖拽扫读：从第 1 颗圆点拖到第 5 颗圆点松手，过程中实时切换预览、松手直达对应轮次
    trigger.getBoundingClientRect = () =>
      ({ top: 100, left: 7, right: 32, bottom: 320, width: 25, height: 220, x: 7, y: 100, toJSON: () => ({}) }) as DOMRect;
    // 轨道布局：paddingY(7) + capsule(16) = 23 起为圆点；第 5 颗圆点中心在 23 + 4 * 11 + 5.5 = 72.5 → clientY = 172.5
    const makePtr = (type: string, clientY: number) => {
      const ev = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 16, clientY });
      return ev;
    };
    await act(async () => {
      ticks[0]!.dispatchEvent(makePtr("pointerdown", 128.5));
    });
    await act(async () => {
      dom.window.dispatchEvent(makePtr("pointermove", 172.5));
    });
    const preview = host.querySelector<HTMLElement>("[data-testid='chat-outline-preview']");
    assert.ok(preview, "按住拖拽扫读应立即展开实时预览卡");
    assert.ok((preview.textContent ?? "").includes("第 10 轮问题"), "拖到展开页第 5 颗（总第 10 轮）应显示对应预览");
    await act(async () => {
      dom.window.dispatchEvent(makePtr("pointerup", 172.5));
    });
    // 总第 10 轮的 messageIndex = 18
    assert.deepEqual(jumped, [18]);

    // 落点轻闪提示：作用在用户气泡上，并在动画结束后自动清除
    const msgWrap = dom.window.document.createElement("div");
    const bubble = dom.window.document.createElement("div");
    bubble.className = "ccode-chat-user";
    msgWrap.appendChild(bubble);
    host.appendChild(msgWrap);
    flashOutlineLanding(msgWrap);
    assert.ok(bubble.classList.contains("ccode-outline-land"));
    bubble.dispatchEvent(new dom.window.Event("animationend"));
    assert.ok(!bubble.classList.contains("ccode-outline-land"));
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test("ChatOutlineButton triggers compare actions and ChatComparePane renders multi-turn side-by-side comparison with copy/insert/jump/remove", async () => {
  const { dom, cleanup } = installDom();
  const host = dom.window.document.getElementById("root")!;
  const slot = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(slot);
  const root = createRoot(host);

  const copiedTexts: string[] = [];
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    },
  });

  try {
    const msgs = [];
    for (let i = 0; i < 20; i++) {
      msgs.push({
        id: `c-${i + 1}`,
        role: "user" as const,
        timestamp: `2026-12-10T11:${String(i).padStart(2, "0")}:00`,
        usage: null,
        blocks: [{ kind: "text" as const, text: `对照提问 ${i + 1}` }],
      });
      msgs.push({
        role: "assistant" as const,
        timestamp: null,
        usage: null,
        blocks: [{ kind: "text" as const, text: `对照完整回复 **#${i + 1}**` }],
      });
    }
    const items = extractChatOutline(msgs);
    const openedCompare: string[] = [];
    let openedMarkedCount = 0;

    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: -1,
          viewportHeight: 680,
          markedKeys: new Set(["id:c-2", "id:c-18"]),
          onToggleMark: () => {},
          onOpenCompare: (k: string) => openedCompare.push(k),
          onOpenCompareMarked: () => {
            openedMarkedCount += 1;
          },
          onJump: () => {},
        }),
      );
    });

    // 单卡预览里点「放到右侧对照」会传出 markKey 并自动收起浮卡
    const ticks = Array.from(host.querySelectorAll<HTMLButtonElement>("button[data-outline-turn]"));
    await act(async () => {
      ticks[ticks.length - 1]!.focus();
    });
    const cardCompareBtn = host.querySelector<HTMLButtonElement>("[data-testid='chat-outline-card-compare']");
    assert.ok(cardCompareBtn, "单卡预览右上应有「放到右侧对照」按钮");
    await act(async () => {
      cardCompareBtn.click();
    });
    assert.deepEqual(openedCompare, ["id:c-20"]);
    assert.equal(host.querySelector("[data-testid='chat-outline-preview']"), null);

    // 折叠胶囊清单卡里点「对照」会一键载入全部已标记轮次
    const foldBtn = host.querySelector<HTMLButtonElement>("button[data-outline-fold]");
    assert.ok(foldBtn);
    await act(async () => {
      foldBtn.focus();
    });
    const foldCompareMarked = host.querySelector<HTMLButtonElement>("[data-testid='chat-outline-compare-marked']");
    assert.ok(foldCompareMarked, "存在已标记轮次时，清单卡抬头应提供一键「对照」");
    await act(async () => {
      foldCompareMarked.click();
    });
    assert.equal(openedMarkedCount, 1);

    // ChatComparePane 空态提供一键「载入已标记的 2 轮」；有内容时支持复制、填入主输入框、定位原处与移出
    const inserted: string[] = [];
    const jumped: number[] = [];
    const removed: string[] = [];
    let loadedMarked = 0;
    let cleared = 0;
    const toggledCompare: string[] = [];

    await act(async () => {
      root.render(
        createElement(ChatComparePane, {
          slot,
          turns: [],
          allItems: items,
          markedKeys: new Set(["id:c-2", "id:c-18"]),
          onToggleCompareKey: (k: string) => toggledCompare.push(k),
          onAddAllMarked: () => {
            loadedMarked += 1;
          },
          onRemoveKey: (k: string) => removed.push(k),
          onClearAll: () => {
            cleared += 1;
          },
          onJumpToTurn: (idx: number) => jumped.push(idx),
          onInsertToMain: (txt: string) => inserted.push(txt),
        }),
      );
    });
    const emptyLoadBtn = slot.querySelector<HTMLButtonElement>("[data-testid='chat-compare-empty-load-marked']");
    assert.ok(emptyLoadBtn);
    await act(async () => {
      emptyLoadBtn.click();
    });
    assert.equal(loadedMarked, 1);

    const turns = resolveCompareTurns(msgs, items, ["id:c-2", "id:c-18"]);
    await act(async () => {
      root.render(
        createElement(ChatComparePane, {
          slot,
          turns,
          allItems: items,
          markedKeys: new Set(["id:c-2", "id:c-18"]),
          onToggleCompareKey: (k: string) => toggledCompare.push(k),
          onAddAllMarked: () => {},
          onRemoveKey: (k: string) => removed.push(k),
          onClearAll: () => {
            cleared += 1;
          },
          onJumpToTurn: (idx: number) => jumped.push(idx),
          onInsertToMain: (txt: string) => inserted.push(txt),
        }),
      );
    });

    assert.equal(slot.querySelectorAll("[data-compare-turn]").length, 2);
    assert.ok((slot.textContent ?? "").includes("对照完整回复 **#2**"));
    assert.ok((slot.textContent ?? "").includes("对照完整回复 **#18**"));

    await act(async () => {
      slot.querySelector<HTMLButtonElement>("[data-compare-copy='2']")!.click();
      slot.querySelector<HTMLButtonElement>("[data-compare-insert='18']")!.click();
      slot.querySelector<HTMLButtonElement>("[data-compare-jump='2']")!.click();
      slot.querySelector<HTMLButtonElement>("[data-compare-remove='2']")!.click();
      slot.querySelector<HTMLButtonElement>("[data-testid='chat-compare-clear']")!.click();
    });
    assert.equal(copiedTexts.length, 1);
    assert.ok(copiedTexts[0]!.includes("对照提问 2") && copiedTexts[0]!.includes("对照完整回复 **#2**"));
    assert.equal(inserted.length, 1);
    assert.ok(inserted[0]!.includes("第 18 轮"));
    assert.deepEqual(jumped, [2]);
    assert.deepEqual(removed, ["id:c-2"]);
    assert.equal(cleared, 1);

    // 顶栏「选轮次」弹层支持多选切换任意轮次
    await act(async () => {
      slot.querySelector<HTMLButtonElement>("[data-testid='chat-compare-pick-btn']")!.click();
    });
    await act(async () => {
      slot.querySelector<HTMLButtonElement>("[data-compare-pick-turn='5']")!.click();
    });
    assert.deepEqual(toggledCompare, ["id:c-5"]);
  } finally {
    await act(async () => root.unmount());
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
    else delete (globalThis as unknown as Record<string, unknown>).navigator;
    cleanup();
  }
});
