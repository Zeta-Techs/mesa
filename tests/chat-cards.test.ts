import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  formatCardFormReply,
  hasMesaCardFence,
  parseMesaCardSpec,
  safeCardUrl,
  splitMesaCardBlocks,
  type FormCardSpec,
} from "../src/chat-cards.ts";

/* ============================================================================
   纯逻辑单测（src/chat-cards.ts）
   ============================================================================ */

test("splitMesaCardBlocks：无 mesa-card 时走快路径且原样保留", () => {
  const md = "普通回复，含 `mesa-card` 行内字样与代码块：\n```ts\nconst x = 1;\n```";
  assert.equal(hasMesaCardFence(md), false);
  const segs = splitMesaCardBlocks(md);
  assert.deepEqual(segs, [{ kind: "markdown", text: md }]);
});

test("splitMesaCardBlocks：正确切分前后正文与合法卡片，并忽略普通代码块里的示例", () => {
  const md = [
    "先看关键结论：",
    "```mesa-card",
    JSON.stringify({
      type: "metrics",
      title: "实验摘要",
      items: [
        { label: "纳入文献", value: "48", delta: "精简 81%", tone: "ok" },
        { label: "F1", value: 0.914, tone: "neutral" },
      ],
    }),
    "```",
    "下面是普通示例代码块，不应被当成真卡片：",
    "````markdown",
    "```mesa-card",
    '{"type":"metrics","items":[{"label":"假","value":"0"}]}',
    "```",
    "````",
  ].join("\n");

  const segs = splitMesaCardBlocks(md);
  assert.equal(segs.length, 3);
  assert.equal(segs[0].kind, "markdown");
  assert.equal(segs[1].kind, "card");
  if (segs[1].kind === "card") {
    assert.equal(segs[1].spec.type, "metrics");
    assert.equal(segs[1].spec.items.length, 2);
    assert.equal(segs[1].spec.items[1].value, "0.914");
  }
  assert.equal(segs[2].kind, "markdown");
  assert.match(segs[2].kind === "markdown" ? segs[2].text : "", /不应被当成真卡片/);
});

test("parseMesaCardSpec：坏 JSON、未知类型、未闭合围栏一律 fail-closed 回落为原 Markdown", () => {
  assert.equal(parseMesaCardSpec("{bad json"), null);
  assert.equal(parseMesaCardSpec('{"type":"unknown","items":[]}'), null);
  assert.equal(parseMesaCardSpec('{"type":"metrics","items":[]}'), null);

  const broken = "前文\n```mesa-card\n{not-json}\n```\n后文";
  const segs = splitMesaCardBlocks(broken);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, "markdown");
  assert.equal(segs[0].kind === "markdown" ? segs[0].text : "", broken);

  const unclosed = "前文\n```mesa-card\n{\"type\":\"metrics\",\"items\":[{\"label\":\"a\",\"value\":\"1\"}]}";
  const segs2 = splitMesaCardBlocks(unclosed);
  assert.equal(segs2.length, 1);
  assert.equal(segs2[0].kind, "markdown");
});

test("safeCardUrl：仅放行 http(s)，拒绝 javascript / data / file 协议", () => {
  assert.equal(safeCardUrl("https://nature.com/articles/123"), "https://nature.com/articles/123");
  assert.equal(safeCardUrl("http://localhost:5173/demo"), "http://localhost:5173/demo");
  assert.equal(safeCardUrl("javascript:alert(1)"), undefined);
  assert.equal(safeCardUrl("data:text/html,<script>alert(1)</script>"), undefined);
  assert.equal(safeCardUrl("file:///etc/passwd"), undefined);
});

test("formatCardFormReply：把表单各字段整理成清晰回复文本", () => {
  const spec: FormCardSpec = {
    type: "form",
    title: "综述偏好确认",
    fields: [
      {
        kind: "radio",
        id: "len",
        label: "篇幅",
        options: [
          { value: "short", label: "精炼版" },
          { value: "std", label: "标准版" },
        ],
      },
      { kind: "multi", id: "sec", label: "板块", options: ["机理", "对比表", "空白"] },
      { kind: "range", id: "detail", label: "详略度", min: 20, max: 100, unit: "%" },
      { kind: "text", id: "note", label: "补充" },
    ],
  };
  const out = formatCardFormReply(spec, {
    len: "std",
    sec: ["机理", "空白"],
    detail: 80,
    note: "重点覆盖 2025 年论文",
  });
  assert.equal(
    out,
    [
      "关于「综述偏好确认」的回复：",
      "- 篇幅：标准版",
      "- 板块：机理、空白",
      "- 详略度：80%",
      "- 补充：重点覆盖 2025 年论文",
    ].join("\n"),
  );
});

/* ============================================================================
   UI 交互与渲染测试（ChatCards.tsx + ChatMarkdown.tsx）
   ============================================================================ */

const bundle = await build({
  stdin: {
    contents: `import { createElement } from 'react';
      import ChatMarkdown from './src/components/ChatMarkdown';
      import MesaChatCard, { ChatCardReplyContext } from './src/components/ChatCards';
      export { act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { createElement, ChatMarkdown, MesaChatCard, ChatCardReplyContext };`,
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
      name: "chat-cards-stubs",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, () => ({ path: "tauri-stub", namespace: "stub" }));
        b.onLoad({ filter: /^tauri-stub$/, namespace: "stub" }, () => ({
          contents: `
            export async function invoke() { return null; }
            export function convertFileSrc(s) { return s; }
            export class Channel { constructor() { this.onmessage = () => {}; } }
            export class Resource {}
            export async function openUrl(u) { globalThis.__openedUrls.push(u); }
            export async function openPath() {}
            export async function revealItemInDir() {}
            export async function listen() { return () => {}; }
            export async function check() { return null; }
            export function getCurrentWindow() { return { listen: async () => () => {} }; }
            export function getCurrentWebview() { return { onDragDropEvent: async () => () => {} }; }
            export function getCurrentWebviewWindow() { return { listen: async () => () => {}, label: "main" }; }
            export const platform = () => "macos";
          `,
          loader: "js",
        }));
        b.onResolve({ filter: /\?url$/ }, () => ({ path: "url-stub", namespace: "stub" }));
        b.onLoad({ filter: /^url-stub$/, namespace: "stub" }, () => ({
          contents: `export default "";`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/MermaidDiagrams$/ }, () => ({ path: "mermaid-stub", namespace: "stub" }));
        b.onLoad({ filter: /^mermaid-stub$/, namespace: "stub" }, () => ({
          contents: `export default function MermaidDiagrams() { return null; }`,
          loader: "js",
        }));
      },
    },
  ],
});

const bootDom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const hasWorkingStorage = (() => {
  try {
    return typeof globalThis.localStorage?.getItem === "function";
  } catch {
    return false;
  }
})();
if (!hasWorkingStorage) {
  Object.defineProperty(globalThis, "localStorage", { value: bootDom.window.localStorage, configurable: true });
}
const req = createRequire(import.meta.url);
const mod: { exports: Record<string, unknown> } = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(req, mod, mod.exports);
bootDom.window.close();
const ui = mod.exports as {
  act: (fn: () => void | Promise<void>) => Promise<void>;
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void };
  createElement: typeof import("react").createElement;
  ChatMarkdown: React.ComponentType<{ text: string; cwd?: string | null }>;
  MesaChatCard: React.ComponentType<{ spec: unknown }>;
  ChatCardReplyContext: React.Context<((text: string) => Promise<string | null>) | null>;
};

function withDom(run: (ctx: { doc: Document; host: HTMLElement }) => Promise<void>) {
  return async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "http://localhost/",
    });
    const prev = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      Element: globalThis.Element,
      Node: globalThis.Node,
      Event: globalThis.Event,
      MouseEvent: globalThis.MouseEvent,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      Event: dom.window.Event,
      MouseEvent: dom.window.MouseEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
      __openedUrls: [],
    });
    try {
      await run({ doc: dom.window.document, host: dom.window.document.getElementById("root")! });
    } finally {
      Object.assign(globalThis, prev);
      dom.window.close();
    }
  };
}

test(
  "ChatMarkdown 渲染内嵌风格 A 卡片：步骤勾选、图表切柱状、配比缩放与表单回传全链路",
  withDom(async ({ doc, host }) => {
    const replies: string[] = [];
    const md = [
      "请看以下汇总与选项：",
      "```mesa-card",
      JSON.stringify({
        type: "steps",
        title: "投稿核对",
        items: [
          { title: "检查图表尺寸", done: true },
          { title: "核对引用闭环", done: false },
        ],
      }),
      "```",
      "```mesa-card",
      JSON.stringify({
        type: "chart",
        title: "准确率变化",
        labels: ["R1", "R2", "R3"],
        series: [{ name: "改进版", values: [75, 84, 91] }],
      }),
      "```",
      "```mesa-card",
      JSON.stringify({
        type: "scale",
        title: "PBS 缓冲液",
        base: 500,
        steps: [500, 1000],
        unitSuffix: "mL",
        items: [{ name: "NaCl", amount: 4, unit: "g" }],
      }),
      "```",
      "```mesa-card",
      JSON.stringify({
        type: "form",
        title: "导出规格",
        fields: [
          { kind: "radio", id: "col", label: "栏宽", options: ["单栏", "双栏"], defaultValue: "单栏" },
          { kind: "multi", id: "fmt", label: "格式", options: ["PDF", "SVG"], defaultValue: ["PDF"] },
        ],
      }),
      "```",
    ].join("\n");

    const root = ui.createRoot(host);
    await ui.act(async () => {
      root.render(
        ui.createElement(
          ui.ChatCardReplyContext.Provider,
          {
            value: async (text: string) => {
              replies.push(text);
              return null;
            },
          },
          ui.createElement(ui.ChatMarkdown, { text: md }),
        ),
      );
    });

    // 1. 步骤勾选进度更新：1 / 2 -> 2 / 2
    const stepsCard = doc.querySelector('[data-mesa-card="steps"]')!;
    assert.ok(stepsCard, "steps 卡片应渲染");
    assert.match(stepsCard.textContent ?? "", /1 \/ 2/);
    const stepBtns = stepsCard.querySelectorAll("ul button");
    await ui.act(async () => {
      (stepBtns[1] as HTMLButtonElement).click();
    });
    assert.match(stepsCard.textContent ?? "", /2 \/ 2/);

    // 2. 图表切柱状图
    const chartCard = doc.querySelector('[data-mesa-card="chart"]')!;
    assert.ok(chartCard.querySelector("polyline"), "默认应为折线图");
    const barBtn = [...chartCard.querySelectorAll("button")].find((b) => b.textContent === "柱状图")!;
    await ui.act(async () => {
      barBtn.click();
    });
    assert.equal(chartCard.querySelector("polyline"), null);
    assert.ok(chartCard.querySelectorAll("rect").length >= 3, "切到柱状图后应画出柱子");

    // 3. 配比缩放：500 mL (4 g) -> 1000 mL (8 g)
    const scaleCard = doc.querySelector('[data-mesa-card="scale"]')!;
    assert.match(scaleCard.textContent ?? "", /4 g/);
    const incBtn = scaleCard.querySelector('button[aria-label="增加份量"]') as HTMLButtonElement;
    await ui.act(async () => {
      incBtn.click();
    });
    assert.match(scaleCard.textContent ?? "", /1000 mL/);
    assert.match(scaleCard.textContent ?? "", /8 g/);

    // 4. 表单点选并回传对话
    const formCard = doc.querySelector('[data-mesa-card="form"]') as HTMLFormElement;
    const dblBtn = [...formCard.querySelectorAll("button")].find((b) => b.textContent?.includes("双栏"))!;
    const svgBtn = [...formCard.querySelectorAll("button")].find((b) => b.textContent?.includes("SVG"))!;
    await ui.act(async () => {
      dblBtn.click();
      svgBtn.click();
    });
    const submitBtn = formCard.querySelector('button[type="submit"]') as HTMLButtonElement;
    await ui.act(async () => {
      submitBtn.click();
    });
    assert.equal(replies.length, 1);
    assert.match(replies[0], /栏宽：双栏/);
    assert.match(replies[0], /格式：PDF、SVG/);
    assert.match(formCard.textContent ?? "", /已将你的选择发给 AI/);

    await ui.act(async () => {
      root.unmount();
    });
  }),
);

test(
  "ChatMarkdown 渲染 quiz / compare / drafts / links，危险链接被剥离且测验可评分",
  withDom(async ({ doc, host }) => {
    const md = [
      "```mesa-card",
      JSON.stringify({
        type: "links",
        items: [
          { title: "危险项", url: "javascript:alert(1)", citeKey: "bad2025" },
          { title: "安全项", url: "https://example.org/paper", badge: "Q1", badgeTone: "accent" },
        ],
      }),
      "```",
      "```mesa-card",
      JSON.stringify({
        type: "quiz",
        title: "小测",
        items: [{ question: "1+1=?", options: ["1", "2"], answer: 1, explanation: "等于 2" }],
      }),
      "```",
    ].join("\n");

    const root = ui.createRoot(host);
    await ui.act(async () => {
      root.render(ui.createElement(ui.ChatMarkdown, { text: md }));
    });

    const linksCard = doc.querySelector('[data-mesa-card="links"]')!;
    const openBtns = [...linksCard.querySelectorAll("button")].filter((b) => b.textContent?.includes("打开链接"));
    assert.equal(openBtns.length, 1, "javascript: 链接不应渲染打开按钮");

    const quizCard = doc.querySelector('[data-mesa-card="quiz"]')!;
    const opt2 = [...quizCard.querySelectorAll("button")].find((b) => b.textContent?.includes("2"))!;
    await ui.act(async () => {
      opt2.click();
    });
    assert.match(quizCard.textContent ?? "", /等于 2/);
    const finishBtn = [...quizCard.querySelectorAll("button")].find((b) => b.textContent?.includes("查看成绩"))!;
    await ui.act(async () => {
      finishBtn.click();
    });
    assert.match(quizCard.textContent ?? "", /得分 1 \/ 1/);

    await ui.act(async () => {
      root.unmount();
    });
  }),
);

test(
  "parseMesaCardSpec 与 ChatMarkdown 兼容自然字段别名（metrics[]/unit/trend/footnote、questions[]/single_choice/multi_choice/submit_label）",
  withDom(async ({ doc, host }) => {
    const md = [
      "```mesa-card",
      JSON.stringify({
        type: "metrics",
        title: "本周科研流水线概览",
        subtitle: "2026-11-28 ~ 2026-12-04",
        metrics: [
          { label: "累计成稿字数", value: "12,480", unit: "字", delta: "+8.2%", trend: "up" },
          { label: "投稿级图表", value: "9", unit: "张", delta: "-1", trend: "down" },
        ],
        footnote: "数据来源：manuscript 统计脚本",
      }),
      "```",
      "```mesa-card",
      JSON.stringify({
        type: "form",
        title: "润色偏好调研",
        description: "回答以下几个问题，我会按你的偏好调整下一轮润色策略。",
        submit_label: "提交反馈",
        questions: [
          {
            id: "q1",
            type: "single_choice",
            label: "这一轮润色最优先改什么？",
            options: ["学术语气", "句子流畅度"],
          },
          {
            id: "q2",
            type: "multi_choice",
            label: "哪些章节需要重点处理？",
            options: ["Introduction", "Methods", "Results"],
          },
          {
            id: "q3",
            type: "text",
            label: "还有其他补充要求吗？",
            placeholder: "选填…",
          },
        ],
      }),
      "```",
    ].join("\n");

    const replies: string[] = [];
    const root = ui.createRoot(host);
    await ui.act(async () => {
      root.render(
        ui.createElement(
          ui.ChatCardReplyContext.Provider,
          {
            value: async (text: string) => {
              replies.push(text);
              return null;
            },
          },
          ui.createElement(ui.ChatMarkdown, { text: md }),
        ),
      );
    });

    const metricsCard = doc.querySelector('[data-mesa-card="metrics"]')!;
    assert.ok(metricsCard, "使用 metrics[] 别名的指标卡应渲染");
    assert.match(metricsCard.textContent ?? "", /12,480字/);
    assert.match(metricsCard.textContent ?? "", /数据来源：manuscript 统计脚本/);

    const formCard = doc.querySelector('[data-mesa-card="form"]') as HTMLFormElement;
    assert.ok(formCard, "使用 questions[] + single_choice/multi_choice 的表单卡应渲染");
    assert.match(formCard.textContent ?? "", /回答以下几个问题/);
    const submitBtn = formCard.querySelector('button[type="submit"]') as HTMLButtonElement;
    assert.equal(submitBtn.textContent, "提交反馈");

    const optFluency = [...formCard.querySelectorAll("button")].find((b) => b.textContent?.includes("句子流畅度"))!;
    const optMethods = [...formCard.querySelectorAll("button")].find((b) => b.textContent?.includes("Methods"))!;
    await ui.act(async () => {
      optFluency.click();
      optMethods.click();
    });
    await ui.act(async () => {
      submitBtn.click();
    });
    assert.equal(replies.length, 1);
    assert.match(replies[0], /这一轮润色最优先改什么？：句子流畅度/);
    assert.match(replies[0], /哪些章节需要重点处理？：Methods/);

    await ui.act(async () => {
      root.unmount();
    });
  }),
);
