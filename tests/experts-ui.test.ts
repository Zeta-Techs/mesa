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
      export { default as AddExpertModal } from './src/components/AddExpertModal';
      export { default as GroupConsultCard } from './src/components/GroupConsultCard';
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
      name: "experts-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, () => ({
          path: "dialog-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^dialog-stub$/, namespace: "stub" }, () => ({
          contents: `export const open = async () => "/tmp/biostat.md";`,
          loader: "js",
        }));
        b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
          path: "core-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^core-stub$/, namespace: "stub" }, () => ({
          contents: `export const invoke = (...a) => globalThis.__MOCK_INVOKE__(...a);`,
          loader: "js",
        }));
      },
    },
  ],
});

const req = createRequire(import.meta.url);
const mod = { exports: {} as Record<string, unknown> };
new Function("require", "exports", "module", bundle.outputFiles[0].text)(req, mod.exports, mod);
const { createElement, act, createRoot, AddExpertModal, GroupConsultCard } = mod.exports as {
  createElement: typeof import("react").createElement;
  act: typeof import("react").act;
  createRoot: typeof import("react-dom/client").createRoot;
  AddExpertModal: (props: Record<string, unknown>) => unknown;
  GroupConsultCard: (props: Record<string, unknown>) => unknown;
};

test("AddExpertModal imports .claude/agents file showing stripped fields and GroupConsultCard renders member conclusions without Mesa summary", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17576",
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
    cb: () => void,
  ) => setTimeout(cb, 0);
  (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (
    id: ReturnType<typeof setTimeout>,
  ) => clearTimeout(id);

  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  let openedConsult = "";

  (globalThis as unknown as { __MOCK_INVOKE__: unknown }).__MOCK_INVOKE__ = async (
    cmd: string,
    args: Record<string, unknown>,
  ) => {
    calls.push({ cmd, args });
    if (cmd === "experts_builtin_catalog") {
      return [
        {
          id: "stat-advisor",
          name: "统计顾问",
          role: "advisor",
          permission: "discuss",
          summary: "核对统计检验",
          boundary: "只读不改文件",
          deliver: "",
          scopeDirs: [],
          instructions: "只读",
        },
      ];
    }
    if (cmd === "experts_import_file") {
      return {
        sourceFormat: "claude-or-markdown",
        strippedFields: ["model", "tools", "permissionMode"],
        draft: {
          id: "biostat",
          name: "生物统计顾问",
          role: "advisor",
          permission: "discuss",
          summary: "审查混合效应模型",
          boundary: "只读",
          deliver: "",
          scopeDirs: [],
          instructions: "检查模型设定",
        },
      };
    }
    if (cmd === "experts_save") {
      return args.draft;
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
          createElement(GroupConsultCard as never, {
            consult: {
              id: "c-1",
              title: "纳排标准边界讨论",
              question: "是否排除样本量小于 20 的研究？",
              updatedAt: "2026-12-02T15:00:00Z",
              memberCount: 2,
              answeredCount: 2,
              sameFamilyWarning: true,
              conclusions: [
                { name: "Claude", agent: "claude-code", answered: true, conclusion: "建议保留但放进敏感性分析" },
                { name: "GPT", agent: "codex", answered: true, conclusion: "可排除但须在方法节写明阈值依据" },
              ],
            },
            onOpen: (id: string) => {
              openedConsult = id;
            },
          }),
          createElement(AddExpertModal as never, {
            open: true,
            projectRoot: "/tmp/demo",
            existingIds: [],
            onClose: () => {},
            onSaved: () => {},
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const fullText = dom.window.document.body.textContent ?? "";
    assert.match(fullText, /纳排标准边界讨论/);
    assert.match(fullText, /研讨 · 2\/2 位已答/);
    assert.match(fullText, /含同模型族/);
    assert.match(fullText, /建议保留但放进敏感性分析/);
    assert.match(fullText, /统计顾问/);

    // 点击研讨卡应回调 onOpen
    const consultBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("纳排标准边界讨论"),
    );
    assert.ok(consultBtn);
    await act(async () => {
      consultBtn!.click();
    });
    assert.equal(openedConsult, "c-1");

    // 切到「导入现成角色」页签并点「选文件…」验证剥除提示
    const importTab = Array.from(dom.window.document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("导入现成角色"),
    );
    assert.ok(importTab);
    await act(async () => {
      importTab!.click();
    });
    const pickBtn = Array.from(dom.window.document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("选文件"),
    );
    assert.ok(pickBtn);
    await act(async () => {
      pickBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const afterText = dom.window.document.body.textContent ?? "";
    assert.match(afterText, /已自动剥除禁止字段：model、tools、permissionMode/);
    assert.match(afterText, /生物统计顾问/);

    await act(async () => {
      root.unmount();
    });
  } finally {
    dom.window.close();
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
});
