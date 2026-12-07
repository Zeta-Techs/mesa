import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 团项目三期（docs/design-team-project-shell.md §7 三期验收）：项目里请过专家时，研讨弹框能把他请进来——
// 「本项目的专家」一点就加一位（挑一条和已请的不同家的连接），成员卡上能换身份，发起时带上专家 id。
const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ConsultStartDialog } from './src/components/ConsultStartDialog';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  loader: { ".css": "empty", ".png": "dataurl" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "consult-start-stubs",
      setup(b) {
        b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: "store", namespace: "stub" }));
        b.onLoad({ filter: /^store$/, namespace: "stub" }, () => ({
          contents:
            "export const useAppStore = (sel) => sel(window.__store); export const selectHiddenProfiles = (s) => s.settings?.hiddenProfiles ?? [];",
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/ConsultView$/ }, () => ({ path: "consult-view", namespace: "stub" }));
        b.onLoad({ filter: /^consult-view$/, namespace: "stub" }, () => ({
          contents: "export function MemberAvatar() { return null; }",
          loader: "js",
        }));
        b.onResolve({ filter: /\.svg(\?raw)?$/ }, (args) => ({ path: args.path, namespace: "svg" }));
        b.onLoad({ filter: /.*/, namespace: "svg" }, () => ({ contents: `export default "<svg></svg>";`, loader: "js" }));
      },
    },
  ],
});

function loadMod() {
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

const profiles = [
  { id: "cc", agent: "claude-code", name: "Claude 官方", models: ["claude-sonnet-5-5"], lastUsedAt: "2026-12-04T01:00:00Z", accountType: "api" },
  { id: "cx", agent: "codex", name: "Codex", models: ["gpt-6"], lastUsedAt: "2026-12-03T01:00:00Z", accountType: "api" },
  { id: "km", agent: "kimi", name: "Kimi", models: ["kimi-k3"], lastUsedAt: "2026-12-02T01:00:00Z", accountType: "api" },
  { id: "gk", agent: "grok", name: "Grok", models: ["grok-5"], lastUsedAt: "2026-12-01T01:00:00Z", accountType: "api" },
];
const expert = {
  id: "code-review",
  name: "代码审查",
  role: "advisor",
  permission: "discuss",
  summary: "看改动有没有漏洞与回归",
  boundary: "只读提供意见，绝不修改项目文件",
  deliver: "",
  scopeDirs: [],
  instructions: "逐条看 diff",
};

test("编程项目请过只读专家：研讨弹框点「＋ 代码审查」请进来，发起时带专家 id，成员卡能换回模型本身", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const created: any[] = [];
  Object.assign(dom.window, {
    __store: { profiles, settings: { hiddenProfiles: [] } },
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === "consult_cost_stats") return [];
        if (cmd === "consult_existing_files") return [];
        if (cmd === "list_projects") return [{ path: "/repo/app", name: "app", workMode: "coding", taskBindings: {} }];
        if (cmd === "experts_list") return [expert];
        if (cmd === "consult_create") {
          created.push(args);
          return { consult: { meta: { id: "c1", members: args.members } } };
        }
        throw new Error(`Unexpected IPC: ${cmd}`);
      },
    },
  });
  const mod = loadMod();
  const { createElement, act, createRoot, ConsultStartDialog } = mod;
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const text = () => doc.body.textContent ?? "";
  const buttons = () => Array.from(doc.querySelectorAll("button")) as HTMLButtonElement[];
  const flush = () => act(async () => new Promise((r) => setTimeout(r, 10)));
  try {
    await act(async () =>
      root.render(
        createElement(ConsultStartDialog, {
          open: true,
          onClose: () => {},
          projects: [{ path: "/repo/app", name: "app" }],
          initial: { projectRoot: "/repo/app" },
          onCreated: () => {},
        }),
      ),
    );
    await flush();
    assert.ok(text().includes("本项目的专家："), text());
    assert.ok(buttons().some((b) => b.textContent === "＋ 添加专家…"), "那一行末尾能就地添加");
    assert.ok(text().includes("专家用卡上那条连接、按他的说明只读作答"));
    const invite = buttons().find((b) => b.textContent === "＋ 代码审查");
    assert.ok(invite, "列出本项目的专家");
    const before = doc.querySelectorAll('button[aria-label^="不请 "]').length;
    assert.equal(before, 3, "默认请三家");
    await act(async () => invite!.click());
    assert.equal(doc.querySelectorAll('button[aria-label^="不请 "]').length, 4);
    assert.ok(doc.querySelector('button[aria-label="不请 代码审查"]'), "成员卡上写专家的名字");
    assert.ok(!buttons().some((b) => b.textContent === "＋ 代码审查"), "请过的不再列");
    const select = doc.querySelector('select[aria-label="代码审查 以谁的身份答"]') as HTMLSelectElement;
    assert.equal(select.value, "code-review");

    const q = doc.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(q, "这次改动有没有安全问题？");
      q.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await act(async () => buttons().find((b) => b.textContent === "开始研讨")!.click());
    await flush();
    assert.equal(created.length, 1);
    const members = created[0].members as Array<{ name: string; agent: string; expert: string | null }>;
    const reviewer = members.find((m) => m.expert === "code-review");
    assert.ok(reviewer, JSON.stringify(members));
    assert.equal(reviewer!.name, "代码审查");
    assert.equal(reviewer!.agent, "grok", "挑和已请的三家都不同家的那条");
    assert.equal(members.filter((m) => m.expert).length, 1, "其余几位是模型本身");

    // 换回模型本身：名字回到模型族名，「本项目的专家」又列出他
    await act(async () => {
      select.value = "";
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.ok(!doc.querySelector('button[aria-label="不请 代码审查"]'));
    assert.ok(buttons().some((b) => b.textContent === "＋ 代码审查"));
  } finally {
    await act(async () => root.unmount());
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test("从科研步骤发起研讨：自动挂载存在的候选材料，可一键拉下游步骤视角把关并传 roleBrief", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const created: any[] = [];
  Object.assign(dom.window, {
    __store: { profiles, settings: { hiddenProfiles: [] } },
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === "consult_cost_stats") return [];
        if (cmd === "consult_existing_files") return [".ccode/drafts/lit-search.md"];
        if (cmd === "list_projects") return [{ path: "/repo/review", name: "review", workMode: "research", taskBindings: {} }];
        if (cmd === "experts_list") return [];
        if (cmd === "read_project_config") {
          return {
            config: {
              steps: [
                { name: "文献检索与筛选", brief: "检索并筛选", expectedArtifacts: ["papers/included.json"] },
                { name: "文献精读与笔记", brief: "精读并抽表", expectedArtifacts: ["notes/index.json"] },
              ],
            },
          };
        }
        if (cmd === "consult_create") {
          created.push(args);
          return { consult: { meta: { id: "c2", members: args.members } } };
        }
        throw new Error(`Unexpected IPC: ${cmd}`);
      },
    },
  });
  const mod = loadMod();
  const { createElement, act, createRoot, ConsultStartDialog } = mod;
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const text = () => doc.body.textContent ?? "";
  const buttons = () => Array.from(doc.querySelectorAll("button")) as HTMLButtonElement[];
  const flush = () => act(async () => new Promise((r) => setTimeout(r, 15)));
  try {
    await act(async () =>
      root.render(
        createElement(ConsultStartDialog, {
          open: true,
          onClose: () => {},
          projects: [{ path: "/repo/review", name: "review" }],
          initial: {
            projectRoot: "/repo/review",
            step: "文献检索与筛选",
            question: "第 1 步「文献检索与筛选」方案怎么定？",
            autoMaterials: [".ccode/drafts/lit-search.md"],
          },
          onCreated: () => {},
        }),
      ),
    );
    await flush();
    assert.ok(text().includes(".ccode/drafts/lit-search.md"), "存在的候选材料自动挂进材料列表");
    assert.ok(text().includes("拉步骤视角把关："), text());
    const downstreamBtn = buttons().find((b) => b.textContent === "＋ 精读 · 下游把关");
    assert.ok(downstreamBtn, "应列出紧邻下游「精读 · 下游把关」按钮");
    await act(async () => downstreamBtn!.click());
    await act(async () => buttons().find((b) => b.textContent === "开始研讨")!.click());
    await flush();
    assert.equal(created.length, 1);
    const members = created[0].members as Array<{ name: string; expert: string | null; roleBrief?: string }>;
    const down = members.find((m) => m.name === "精读 · 下游把关");
    assert.ok(down, JSON.stringify(members));
    assert.equal(down!.expert, null);
    assert.match(down!.roleBrief ?? "", /文献精读与笔记/);
    assert.deepEqual(created[0].materials, [{ path: ".ccode/drafts/lit-search.md", range: "" }]);
  } finally {
    await act(async () => root.unmount());
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test("名册空着也能在研讨里就地添加一位只读专家，加完直接请进这场研讨", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const saved: any[] = [];
  const catalogArgs: any[] = [];
  const stat = { id: "stat-advisor", name: "统计顾问", role: "advisor", permission: "discuss", summary: "核对统计", boundary: "只读", deliver: "", scopeDirs: [], instructions: "x" };
  const lit = { ...stat, id: "lit-specialist", name: "文献调研专家", role: "specialist", permission: "work" };
  Object.assign(dom.window, {
    __store: { profiles, settings: { hiddenProfiles: [] } },
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === "consult_cost_stats") return [];
        if (cmd === "consult_existing_files") return [];
        if (cmd === "list_projects") return [{ path: "/repo/paper", name: "paper", workMode: "research", taskBindings: {} }];
        if (cmd === "experts_list") return [];
        if (cmd === "experts_builtin_catalog") {
          catalogArgs.push(args);
          return [stat, lit];
        }
        if (cmd === "experts_save") {
          saved.push(args);
          return args.draft;
        }
        throw new Error(`Unexpected IPC: ${cmd}`);
      },
    },
  });
  const mod = loadMod();
  const { createElement, act, createRoot, ConsultStartDialog } = mod;
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const text = () => doc.body.textContent ?? "";
  const buttons = () => Array.from(doc.querySelectorAll("button")) as HTMLButtonElement[];
  const flush = () => act(async () => new Promise((r) => setTimeout(r, 15)));
  try {
    await act(async () =>
      root.render(
        createElement(ConsultStartDialog, {
          open: true,
          onClose: () => {},
          projects: [{ path: "/repo/paper", name: "paper" }],
          initial: { projectRoot: "/repo/paper" },
          onCreated: () => {},
        }),
      ),
    );
    await flush();
    assert.ok(text().includes("本项目还没有专家："), text());
    await act(async () => buttons().find((b) => b.textContent === "＋ 添加专家…")!.click());
    await flush();
    assert.deepEqual(catalogArgs[0], { workMode: "research" });
    assert.ok(text().includes("这个项目的专家都只读"), "研讨里只加只读的");
    assert.ok(!text().includes("文献调研专家"), "能动手的不列");
    await act(async () => buttons().find((b) => b.textContent?.trim() === "添加")!.click());
    await flush();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].replace, false);
    assert.equal(saved[0].draft.id, "stat-advisor");
    assert.ok(doc.querySelector('button[aria-label="不请 统计顾问"]'), "加完直接请进来");
    const select = doc.querySelector('select[aria-label="统计顾问 以谁的身份答"]') as HTMLSelectElement;
    assert.equal(select.value, "stat-advisor");

    // 科研项目提供「一键盲审组」预设：点「三专家基金函评」自动换为三位异构盲审角色并预填问题
    const nsfcBtn = buttons().find((b) => b.textContent?.includes("三专家基金函评"));
    assert.ok(nsfcBtn, "科研项目应露出三专家基金函评预设");
    await act(async () => nsfcBtn!.click());
    await flush();
    assert.ok(doc.querySelector('button[aria-label="不请 大同行专家"]'), "自动挂上大同行专家");
    assert.ok(doc.querySelector('button[aria-label="不请 小同行专家"]'), "自动挂上小同行专家");
    assert.ok(doc.querySelector('button[aria-label="不请 形式与合规专家"]'), "自动挂上形式与合规专家");
    const q = doc.querySelector("textarea") as HTMLTextAreaElement;
    assert.match(q.value, /2026–2027 国自然新提纲/);
  } finally {
    await act(async () => root.unmount());
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
