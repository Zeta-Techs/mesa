/** 跟进链面板写出上游改判（4.5）：文件没变也列出改判；旧快照写明无法比较；「需复核」到上限时注明可能还有 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const compiled = await build({
  stdin: {
    contents: `
      export { createElement } from "react";
      export { renderToStaticMarkup } from "react-dom/server";
      export { default as Panel } from "./src/components/FollowupChainStatusPanel";
      export * as lifecycle from "./src/project-memory-lifecycle";
    `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  logLevel: "silent",
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".wasm": "dataurl" },
  define: { "import.meta.env": "{}", "import.meta.url": '"file:///x"' },
});

function load() {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
  const w = dom.window as unknown as Record<string, unknown>;
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const names = ["window", "document", "navigator", "localStorage", "HTMLElement", "Element", "Node", "getComputedStyle"];
  const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)] as const);
  for (const n of names) {
    Object.defineProperty(globalThis, n, { configurable: true, writable: true, value: n === "window" ? dom.window : w[n] });
  }
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled.outputFiles[0]!.text)(createRequire(import.meta.url), mod, mod.exports);
  return {
    mod: mod.exports,
    done() {
      dom.window.close();
      for (const [n, d] of saved) d ? Object.defineProperty(globalThis, n, d) : Reflect.deleteProperty(globalThis, n);
    },
  };
}

const chainWith = (upstreamDrift: Record<string, unknown>) => ({
  reworkId: "r1",
  rework: { id: "r1", chain: ["文献精读"], stopped: false, createdAt: "2026-12-16T00:00:00Z", from: "文献检索", items: [] },
  sourceStepName: "文献检索",
  anchorSavedAt: "2026-12-16T00:00:00Z",
  selectedOptionIds: [],
  chainStatus: "active",
  autoSaveCandidates: false,
  stepSavedAt: {},
  steps: [{
    stepName: "文献精读", workspaceName: "lit-notes", scopeMode: "notes_incremental",
    approvedOptionIds: [], approvedLabels: [], allowedWritePrefixes: ["notes/"],
    allowFullManuscriptRewrite: false, allowOutbound: false,
    addedRecordKeys: [], completedRecordKeys: [], removedRecordKeys: [],
    status: "running", currentAttempt: 1, startedAt: "2026-12-16T01:00:00Z", upstreamDrift,
  }],
});

test("【4.5】只有上游改判、文件没变时，面板写出改判并给出两种选择；旧快照写明无法比较", () => {
  const { mod, done } = load();
  try {
    const html = (drift: Record<string, unknown>) =>
      mod.renderToStaticMarkup(mod.createElement(mod.Panel, {
        projectRoot: "/p", chain: chainWith(drift), impact: {}, onChainUpdated() {},
      })) as string;
    const changed = html({
      detected: true, resolution: "pending_decision", summary: "上游裁决有变化（1 项）", changes: [],
      verdictChanges: ["「文献检索」：开工时已接受（可用于精读） → 现在正式版已退回（检索式有误）"],
    });
    assert.match(changed, /现在正式版已退回（检索式有误）/);
    assert.match(changed, /继续旧目标/);
    assert.match(changed, /按新版重开/);

    const old = html({
      detected: false, resolution: "none", summary: "", changes: [],
      verdictChanges: [], verdictNote: "开工时未记录裁决，无法比较",
    });
    assert.match(old, /开工时未记录裁决，无法比较/);
    assert.doesNotMatch(old, /按新版重开/);
  } finally {
    done();
  }
});

test("【4.5】「需复核」文件到了上限要注明可能还有未列出的", () => {
  const { mod, done } = load();
  try {
    const text = mod.lifecycle.affectedArtifactsText;
    assert.equal(text(["a.md", "b.md"]), "a.md、b.md");
    assert.equal(text(["a.md"], true), "a.md（可能还有未列出的）");
  } finally {
    done();
  }
});
