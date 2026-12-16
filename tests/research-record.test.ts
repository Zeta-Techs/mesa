import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  formatRecordIntegrityWarning,
  mergePaginatedRuns,
  normalizeResearchRecordDto,
  RESEARCH_EXPORTS,
  runRecordLine,
  type RunRecordDto,
} from "../src/research-record.ts";

const run = (over: Partial<RunRecordDto> = {}): RunRecordDto => ({
  runId: "r1",
  taskKind: "pipeline_step",
  purpose: "研究流程：综述初稿",
  agent: "claude-code",
  models: ["claude-opus"],
  createdAt: "2026-11-02T08:00:00Z",
  status: "completed",
  ...over,
});

test("研究记录一行：用途、AI 工具与模型、结果；核验只标拦下与待判断", () => {
  assert.deepEqual(runRecordLine(run()), { title: "研究流程：综述初稿", meta: "Claude Code · claude-opus · 完成", flag: "" });
  assert.equal(runRecordLine(run({ models: [], status: "failed" })).meta, "Claude Code · 模型未记录 · 失败");
  assert.equal(runRecordLine(run({ checks: { passed: 3, blocked: 1, needsHuman: 2 } })).flag, "拦下 1 · 待判断 2");
  assert.equal(runRecordLine(run({ checks: { passed: 3, blocked: 0, needsHuman: 0 } })).flag, "");
  assert.deepEqual(RESEARCH_EXPORTS.map((e) => e.kind), ["ai_statement", "repro_pack", "process_report"]);
  assert.match(RESEARCH_EXPORTS[2].hint, /不含对话原文/);
});

test("研究记录面板：没有记录不出现；有记录可展开、导出后给出文件名", async () => {
  const bundle = await build({
    stdin: {
      contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/ResearchRecordPanel';`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    plugins: [
      {
        name: "stub",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/plugin-opener$/ }, () => ({ path: "opener", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            loader: "js",
            contents: "export const revealItemInDir=async(p)=>{globalThis.__revealed=p;};",
          }));
        },
      },
    ],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  let runs: RunRecordDto[] = [];
  const exported: string[] = [];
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
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: { path: string; kind?: string; details?: boolean }) => {
        if (command === "research_record_read") return { runs };
        if (command === "research_export") {
          exported.push(`${args.kind}:${args.details}`);
          return `/Users/x/Downloads/ccode-exports/课题-研究过程报告-20261102.html`;
        }
        throw new Error(command);
      },
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Panel } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(Panel, { projectPath: "/p" })));
    assert.equal(host.textContent, "");
    runs = [run(), run({ runId: "r2", purpose: "目标", agent: "codex", models: ["gpt-5"] })];
    await act(async () => root.render(h(Panel, { key: "2", projectPath: "/p" })));
    assert.match(host.textContent!, /研究记录2/);
    assert.doesNotMatch(host.textContent!, /Codex · gpt-5/);
    await act(async () => (host.querySelector("button[aria-expanded]") as HTMLButtonElement).click());
    assert.match(host.textContent!, /Codex · gpt-5 · 完成/);
    const report = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "研究过程报告") as HTMLButtonElement;
    await act(async () => report.click());
    assert.deepEqual(exported, ["process_report:false"], "默认不附原文");
    const box = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => box.click());
    await act(async () => report.click());
    assert.equal(exported[1], "process_report:true");
    assert.match(host.textContent!, /已导出到下载文件夹：课题-研究过程报告-20261102\.html/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("R31 V31A/V31B：全量计数与分页展示分离、加载更多追加去重，坏行或截断时明确显示不完整告警", async () => {
  const normalized = normalizeResearchRecordDto({
    runs: [run({ runId: "r-newest" })],
    totalRuns: 4102,
    hasMore: true,
    isComplete: false,
    corruptLines: [{ lineNumber: 128, reason: "JSON 解析失败或记录截断" }],
    ioError: null,
  });
  assert.equal(normalized.totalRuns, 4102);
  assert.equal(normalized.hasMore, true);
  assert.equal(normalized.isComplete, false);
  const warning = formatRecordIntegrityWarning(normalized);
  assert.ok(warning);
  assert.match(warning, /第 128 行/);
  assert.match(warning, /保留既有 \.ccode\/ai-usage\.md/);

  const merged = mergePaginatedRuns(
    [run({ runId: "r3" }), run({ runId: "r2" })],
    [run({ runId: "r2" }), run({ runId: "r1" })],
  );
  assert.deepEqual(merged.map((r) => r.runId), ["r3", "r2", "r1"]);

  const bundle = await build({
    stdin: {
      contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/ResearchRecordPanel';`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    plugins: [
      {
        name: "stub",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/plugin-opener$/ }, () => ({ path: "opener", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            loader: "js",
            contents: "export const revealItemInDir=async()=>{};",
          }));
        },
      },
    ],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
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
  const readOffsets: number[] = [];
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: { path: string; offset?: number; limit?: number }) => {
        if (command === "research_record_read") {
          const offset = args.offset ?? 0;
          readOffsets.push(offset);
          if (offset === 0) {
            return {
              runs: [run({ runId: "r2", purpose: "阶段二" })],
              totalRuns: 2,
              hasMore: true,
              isComplete: false,
              corruptLines: [{ lineNumber: 9, reason: "包含非 UTF-8 编码字节" }],
              ioError: null,
            };
          }
          return {
            runs: [run({ runId: "r1", purpose: "阶段一" })],
            totalRuns: 2,
            hasMore: false,
            isComplete: false,
            corruptLines: [{ lineNumber: 9, reason: "包含非 UTF-8 编码字节" }],
            ioError: null,
          };
        }
        throw new Error(command);
      },
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Panel } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(Panel, { projectPath: "/p" })));
    assert.match(host.textContent!, /研究记录2/);
    assert.match(host.textContent!, /记录不完整/);
    assert.match(host.textContent!, /第 9 行（包含非 UTF-8 编码字节）/);
    await act(async () => (host.querySelector("button[aria-expanded]") as HTMLButtonElement).click());
    assert.match(host.textContent!, /阶段二/);
    const moreBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("加载更多（已显示 1 / 2）"),
    ) as HTMLButtonElement;
    assert.ok(moreBtn, "存在更多分页记录时应显示加载更多按钮");
    await act(async () => moreBtn.click());
    assert.deepEqual(readOffsets, [0, 1]);
    assert.match(host.textContent!, /阶段一/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
