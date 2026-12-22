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
      export { default as SubmissionReviewPanel } from './src/components/SubmissionReviewPanel';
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
        b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: "store", namespace: "reviewerStore" }));
        b.onLoad({ filter: /.*/, namespace: "reviewerStore" }, () => ({
          contents: "export const useAppStore = Object.assign((select) => select({ profiles: [] }), { getState: () => ({ openProjectFile: (...args) => globalThis.__MOCK_OPEN_FILE__?.(...args) }) });",
          loader: "js",
        }));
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
const { createElement, act, createRoot, ReviewerGroupPanel, RememberRuleCard, SubmissionReviewPanel } = mod.exports as {
  createElement: typeof import("react").createElement;
  act: typeof import("react").act;
  createRoot: typeof import("react-dom/client").createRoot;
  ReviewerGroupPanel: (props: Record<string, unknown>) => unknown;
  RememberRuleCard: (props: Record<string, unknown>) => unknown;
  SubmissionReviewPanel: (props: Record<string, unknown>) => unknown;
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
    assert.match(text, /也记进我的任务/);

    // 勾选「也记进我的任务」并保存口径
    const packCheckbox = Array.from(container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).find(
      (el) => el.parentElement?.textContent?.includes("也记进我的任务"),
    );
    assert.ok(packCheckbox && !packCheckbox.checked, "也记进我的任务默认不勾");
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
      "勾选也记进我的任务后应传 alsoPackId",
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

test("综述定稿逐条裁决提交当前版本，复现清单显示实际待投稿项", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost:17575" });
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const jumps: unknown[] = [];
  const result = {
    revision: "bound-revision", manuscriptPath: "manuscript/review-final.md", status: "partial",
    reports: [{ reportId: "report-1", seat: "argument", model: "a", readonlyVerified: true, state: "completed", summary: "条件仍需确认",
      findings: [{ findingId: "opinion-1", note: "请补反例", location: "manuscript/review-final.md:2", priority: "P1" }] }],
    decisions: [], blockers: ["只有一席当前版本意见，独立评审缺席", "K12 用图转载许可仍未核对"], affectedLocations: [],
    changedLocations: ["manuscript/review-final.md:5"], retainedSections: ["方法"], retainedReports: [], retainedDecisions: [],
  };
  Object.assign(globalThis, {
    __MOCK_OPEN_FILE__: (args: unknown) => jumps.push(args),
    __MOCK_INVOKE__: async (cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "reviewer_submission_read") return result;
      if (cmd === "reviewer_submission_decide") return { ...result, decisions: [{ findingId: args.findingId, action: args.action, note: args.note }] };
      if (cmd === "reviewer_scan_figure_permits") return [];
      return null;
    },
  });
  const scope = { projectRoot: "/project", worktreePath: "/candidate", workspaceId: "workspace-1", stepName: "润色与定稿" };
  try {
    await act(async () => root.render(createElement("div", null,
      createElement(ReviewerGroupPanel as never, { ...scope, submissionWorkspaceId: scope.workspaceId, stepKey: "polish", stepKind: "final", commitSha: "1", changedFiles: [] }),
      createElement(SubmissionReviewPanel as never, { ...scope, revisionToken: "1", summaryOnly: true }),
    )));
    assert.equal(calls.filter((call) => call.cmd === "reviewer_submission_run").length, 0);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="独立评审与作者裁决"]')!.click();
      container.querySelector<HTMLButtonElement>('button[aria-label="投稿门禁"]')!.click();
    });
    assert.match(container.textContent!, /部分意见/);
    assert.match(container.textContent!, /K12 用图转载许可仍未核对/);
    assert.ok(container.querySelector('button[aria-label="查看受影响引用 manuscript/review-final.md:5"]'));
    assert.match(container.textContent!, /方法/);
    assert.doesNotMatch(container.textContent!, /可投稿/);
    const decision = container.querySelector<HTMLSelectElement>('select[aria-label="本条意见的作者裁决"]')!;
    await act(async () => {
      decision.value = "requestEvidence";
      decision.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="保存本条作者裁决"]')!.click();
      container.querySelector<HTMLButtonElement>('button[aria-label="回看原文 manuscript/review-final.md:2"]')!.click();
    });
    assert.deepEqual(calls.find((call) => call.cmd === "reviewer_submission_decide")?.args, {
      input: scope, expectedRevision: "bound-revision", findingId: "opinion-1", action: "requestEvidence", note: "",
    });
    assert.equal((jumps[0] as { line: number }).line, 2);
    assert.match(container.textContent!, /已记录：要求补证/);
    // 核验新增的审阅范围与逐席只读/裁决进度呈现
    const scopeBox = container.querySelector('[data-submission-scope="1"]');
    assert.ok(scopeBox, "定稿评审面板应显性展示本版审阅范围与各席进度");
    assert.match(scopeBox!.textContent!, /增量复审 · 1 处位置/);
    assert.match(scopeBox!.textContent!, /论证席：已出意见 · a/);
    assert.match(scopeBox!.textContent!, /只读已核验/);
    assert.match(scopeBox!.textContent!, /证据席：待启动/);
    const argMeta = container.querySelector('[data-seat-meta="argument"]');
    assert.ok(argMeta, "每席详情内应展示审阅范围、只读核验与裁决进度");
    assert.match(argMeta!.textContent!, /工作区只读已核验/);
    assert.match(argMeta!.textContent!, /1 条意见 · 已裁决 1\/1/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previous, { __MOCK_OPEN_FILE__: undefined, __MOCK_INVOKE__: undefined });
  }
});

test("定稿评审首轮全稿与异常席态显性区分全稿审阅、待补齐与失败补跑引导", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost:17575" });
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const fullRoundSnapshot = {
    revision: "rev-first-round-01",
    manuscriptPath: "manuscript/review-final.md",
    status: "missing",
    reports: [
      {
        reportId: "r-arg",
        seat: "argument",
        model: "claude-opus-4-6",
        readonlyVerified: true,
        state: "incomplete",
        summary: "部分批次待补齐",
        findings: [],
      },
      {
        reportId: "r-ev",
        seat: "evidence",
        model: "gpt-5.4",
        readonlyVerified: false,
        state: "failed",
        summary: "模型返回拒答，未计为有效意见",
        findings: [],
      },
    ],
    decisions: [],
    blockers: ["论证席尚有未覆盖位置", "证据席失败"],
    affectedLocations: [],
    changedLocations: [],
    retainedSections: [],
    retainedReports: [],
    retainedDecisions: [],
  };
  Object.assign(globalThis, {
    __MOCK_INVOKE__: async (cmd: string) => {
      if (cmd === "reviewer_submission_read") return fullRoundSnapshot;
      return null;
    },
  });
  const scope = { projectRoot: "/project", worktreePath: "/candidate", workspaceId: "ws-1", stepName: "润色与定稿" };
  try {
    await act(async () => root.render(createElement(SubmissionReviewPanel as never, { ...scope, revisionToken: "2" })));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="独立评审与作者裁决"]')!.click();
    });
    const text = container.textContent ?? "";
    assert.match(text, /全稿首轮审阅/);
    assert.match(text, /按当前稿件全文独立审阅（非仅摘要）/);
    assert.match(text, /论证席：待补齐位置/);
    assert.match(text, /证据席：本席失败/);
    assert.match(container.querySelector('[data-seat-meta="evidence"]')?.textContent ?? "", /工作区只读未核验/);
    assert.match(text, /本席仍有未覆盖位置/);
    assert.match(text, /本席未产出有效结构化结论/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previous, { __MOCK_INVOKE__: undefined });
  }
});
