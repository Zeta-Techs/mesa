import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ReviewerGroupPanel } from './src/components/ReviewerGroupPanel';
      export { default as RememberRuleCard } from './src/components/RememberRuleCard';
    `,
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
      name: "reviewer-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            export const invoke = (...a) => globalThis.__MOCK_INVOKE__(...a);
            export const listen = async () => () => {};
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const req = createRequire(import.meta.url);
const mod = { exports: {} as Record<string, unknown> };
new Function("require", "exports", "module", bundle.outputFiles[0].text)(req, mod.exports, mod);
const { createElement, act, createRoot, ReviewerGroupPanel, RememberRuleCard } = mod.exports as {
  createElement: typeof import("react").createElement;
  act: typeof import("react").act;
  createRoot: typeof import("react-dom/client").createRoot;
  ReviewerGroupPanel: (props: Record<string, unknown>) => unknown;
  RememberRuleCard: (props: Record<string, unknown>) => unknown;
};

test("ReviewerGroupPanel auto-runs once on writing step, renders K12 permits, and RememberRuleCard supports #63 pack sync", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17576",
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;

  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  (globalThis as unknown as { __MOCK_INVOKE__: unknown }).__MOCK_INVOKE__ = async (
    cmd: string,
    args: Record<string, unknown>,
  ) => {
    calls.push({ cmd, args });
    if (cmd === "reviewer_read") {
      return {
        autoReviewEnabled: true,
        eligibleAgent: true,
        connectionLabel: "Claude Code · sonnet",
        report: null,
      };
    }
    if (cmd === "reviewer_scan_figure_permits") {
      return [{ file: "manuscript/draft.md", line: 12, excerpt: "Fig 2 直接引原图自 Smith 2023" }];
    }
    if (cmd === "reviewer_run") {
      return {
        stepKey: "draft",
        stepName: "综述初稿",
        commitSha: "sha-1",
        at: "2026-12-02T15:00:00Z",
        agent: "claude-code",
        modelLabel: "Claude Code · sonnet",
        findings: [{ location: "manuscript/draft.md:12", note: "缺少原图授权声明", severity: "issue" }],
        rawSummary: "缺少原图授权声明",
        readonlyVerified: true,
      };
    }
    if (cmd === "list_task_packs") {
      return [{ id: "pack-1", name: "我的英文综述团", description: "", params: [], steps: [] }];
    }
    if (cmd === "reviewer_remember_rule") {
      return {
        stepName: "综述初稿",
        ruleText: String(args.ruleText ?? ""),
        updatedPackName: args.alsoPackId ? "我的英文综述团" : null,
      };
    }
    return null;
  };

  try {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(ReviewerGroupPanel as never, {
            projectRoot: "/tmp/demo",
            stepName: "综述初稿",
            stepKey: "draft",
            stepKind: "writing",
            worktreePath: "/tmp/demo-wt",
            commitSha: "sha-1",
            changedFiles: ["manuscript/draft.md"],
          }),
          createElement(RememberRuleCard as never, {
            projectRoot: "/tmp/demo",
            stepName: "综述初稿",
            initialRule: "所有原图复用必须标注版权许可状态",
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    assert.equal(calls.filter((c) => c.cmd === "reviewer_run").length, 1, "初稿步骤应自动审阅一次");
    const text = container.textContent ?? "";
    assert.match(text, /转载许可提前提醒 · 发现 1 处直接引原图/);
    assert.match(text, /审稿人看过 1 处（待你判断）/);
    assert.match(text, /缺少原图授权声明/);
    assert.match(text, /也记进我的团/);

    // 勾选「也记进我的团」并保存口径
    const packCheckbox = Array.from(container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).find(
      (el) => el.parentElement?.textContent?.includes("也记进我的团"),
    );
    assert.ok(packCheckbox && !packCheckbox.checked, "也记进我的团默认不勾");
    await act(async () => {
      packCheckbox!.click();
    });
    const saveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("记住这条口径"),
    );
    assert.ok(saveBtn);
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(
      calls.some((c) => c.cmd === "reviewer_remember_rule" && c.args.alsoPackId === "pack-1"),
      "勾选也记进我的团后应传 alsoPackId",
    );

    await act(async () => {
      root.unmount();
    });
  } finally {
    dom.window.close();
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
});
