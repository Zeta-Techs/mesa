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
// react-dom 在求值那一刻判断有没有 DOM（决定输入框走 input 事件），先挂一个临时 window 再求值
const bootDom = new JSDOM("<!doctype html><html><body></body></html>");
const g = globalThis as unknown as { window?: unknown; document?: unknown };
const [bootPrevWindow, bootPrevDocument] = [g.window, g.document];
g.window = bootDom.window;
g.document = bootDom.window.document;
new Function("require", "exports", "module", bundle.outputFiles[0].text)(req, mod.exports, mod);
g.window = bootPrevWindow;
g.document = bootPrevDocument;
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
            existing: [],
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

    // 切到「导入角色文件」页签并点「选择文件…」验证不带进来的设置
    const importTab = Array.from(dom.window.document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("导入角色文件"),
    );
    assert.ok(importTab);
    await act(async () => {
      importTab!.click();
    });
    const pickBtn = Array.from(dom.window.document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("选择文件"),
    );
    assert.ok(pickBtn);
    await act(async () => {
      pickBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const afterText = dom.window.document.body.textContent ?? "";
    assert.match(afterText, /这几项设置不带进来：model、tools、permissionMode/);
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

test("AddExpertModal：只读与能动手分两段、模板先填领域、AI 起草填表、导入撞标识另存一位、编辑才覆盖且保留原角色", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17576",
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: () => void) =>
    setTimeout(cb, 0);
  (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (
    id: ReturnType<typeof setTimeout>,
  ) => clearTimeout(id);

  const saves: Array<{ draft: Record<string, unknown>; replace: boolean }> = [];
  const catalogArgs: unknown[] = [];
  const builtin = (id: string, name: string, role: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    role,
    permission: role === "specialist" ? "work" : "discuss",
    summary: `${name}的职责`,
    boundary: "只读",
    deliver: "意见清单",
    scopeDirs: [],
    instructions: "规范",
    ...extra,
  });
  (globalThis as unknown as { __MOCK_INVOKE__: unknown }).__MOCK_INVOKE__ = async (
    cmd: string,
    args: Record<string, unknown>,
  ) => {
    if (cmd === "experts_builtin_catalog") {
      catalogArgs.push(args);
      return [
        builtin("stat-advisor", "统计顾问", "advisor"),
        builtin("domain-advisor", "领域专家模板", "advisor", { summary: "领域把关（可按课题自改）", scopeDirs: ["notes/"] }),
        builtin("lit-specialist", "文献调研专家", "specialist"),
      ];
    }
    if (cmd === "ai_prompt") {
      return '{"id":"clinical-stat","name":"临床统计顾问","role":"advisor","summary":"把关试验统计设计","boundary":"只读","deliver":"问题清单","instructions":"看样本量与随机化"}';
    }
    if (cmd === "experts_import_file") {
      return {
        sourceFormat: "claude-or-markdown",
        strippedFields: [],
        draft: builtin("biostat", "生物统计顾问", "advisor"),
      };
    }
    if (cmd === "experts_save") {
      saves.push({ draft: args.draft as Record<string, unknown>, replace: args.replace as boolean });
      return args.draft;
    }
    return null;
  };

  const doc = dom.window.document;
  const text = () => doc.body.textContent ?? "";
  const btn = (label: string) =>
    Array.from(doc.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  const flush = () => act(async () => new Promise((r) => setTimeout(r, 20)));
  const typeInto = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const existing = [builtin("biostat", "老的统计顾问", "advisor")];
  const root = createRoot(doc.getElementById("root")!);
  const render = (props: Record<string, unknown>) =>
    act(async () =>
      root.render(
        createElement(AddExpertModal as never, {
          open: true,
          projectRoot: "/tmp/demo",
          existing,
          workMode: "research",
          onClose: () => {},
          onSaved: () => {},
          ...props,
        }),
      ),
    );
  try {
    await render({});
    await flush();
    assert.deepEqual(catalogArgs[0], { workMode: "research" }, "内置按项目类型取");
    assert.ok(doc.querySelector('section[aria-label="只读"]'), text());
    assert.ok(doc.querySelector('section[aria-label="能动手"]'));
    assert.match(text(), /已有 1 位/);
    assert.doesNotMatch(text(), /\.ccode\/experts/, "说明里不写内部路径");

    // 模板：不直接添加，转到起草页、名字留空等你填领域，目录沿用模板
    await act(async () => btn("填好领域…").click());
    assert.match(text(), /照「领域专家模板」填好了/);
    const name = doc.querySelector('input[aria-label="专家名称"]') as HTMLInputElement;
    assert.equal(name.value, "");
    assert.equal((doc.querySelector('input[aria-label="一句话职责"]') as HTMLInputElement).value, "领域把关");
    await typeInto(name, "肠道菌群领域专家");
    await act(async () => btn("添加").click());
    await flush();
    assert.equal(saves.length, 1);
    assert.equal(saves[0].replace, false);
    assert.equal(saves[0].draft.id, "domain-advisor");
    assert.equal(saves[0].draft.name, "肠道菌群领域专家");
    assert.deepEqual(saves[0].draft.scopeDirs, ["notes/"]);

    // AI 起草：说一句 → 表填好 → 添加
    await act(async () => btn("起草一位").click());
    await typeInto(doc.querySelector('input[aria-label="说一句要什么样的专家"]') as HTMLInputElement, "把关临床试验统计");
    await act(async () => btn("AI 起草").click());
    await flush();
    assert.equal((doc.querySelector('input[aria-label="专家名称"]') as HTMLInputElement).value, "临床统计顾问");
    assert.match(text(), /AI 起草好了/);
    await act(async () => btn("添加").click());
    await flush();
    assert.equal(saves[1].draft.id, "clinical-stat");
    assert.equal(saves[1].draft.role, "advisor");

    // 导入：标识和已有的撞了 → 提示另存，存成 biostat-2，不覆盖
    await act(async () => btn("导入角色文件").click());
    await act(async () => btn("选择文件…").click());
    await flush();
    assert.match(text(), /和已有的「老的统计顾问」标识相同，会存成新的一位/);
    await act(async () => btn("添加").click());
    await flush();
    assert.equal(saves[2].draft.id, "biostat-2");
    assert.equal(saves[2].replace, false);

    // 编辑：只有表单，覆盖原文件；只读项目里编辑能动手的那位，角色照旧
    const spec = builtin("sec", "安全审查", "specialist");
    await render({ editing: spec, allowSpecialist: false });
    await flush();
    assert.match(text(), /编辑「安全审查」/);
    assert.ok(!btn("从内置挑选"), "编辑时不出页签");
    await typeInto(doc.querySelector('input[aria-label="一句话职责"]') as HTMLInputElement, "看漏洞与越权");
    await act(async () => btn("保存").click());
    await flush();
    assert.equal(saves[3].replace, true);
    assert.equal(saves[3].draft.id, "sec");
    assert.equal(saves[3].draft.role, "specialist");
    assert.equal(saves[3].draft.summary, "看漏洞与越权");

    await act(async () => root.unmount());
  } finally {
    dom.window.close();
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
});
