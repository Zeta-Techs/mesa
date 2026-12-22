import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import type { ProjectAgentProfile, ProjectAgentTaskRef } from "../src/project-agents.ts";
import type { ProjectDto } from "../src/types.ts";

const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as View} from './src/components/ProjectAgentsView';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [{ name: "store-boundary", setup(b) {
    b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: "store", namespace: "test-store" }));
    b.onLoad({ filter: /.*/, namespace: "test-store" }, () => ({
      contents: "export const useAppStore = selector => selector(window.__projectAgentsStore); export const selectHiddenProfiles = s => s.settings?.hiddenProfiles ?? [];",
      loader: "js",
    }));
    // AgentIcon 的厂商图标以 ?raw 内联，测试里桩成空 svg 字符串
    b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: "svg-raw" }));
    b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({ contents: `export default "<svg></svg>";`, loader: "js" }));
  } }],
});

const profiles: ProjectAgentProfile[] = [
  { id: "codex-a", agent: "codex", name: "Codex-GPT-6", models: ["gpt-6-astra"] },
  { id: "codex-b", agent: "codex", name: "科研 · 精读", models: ["gpt-6-astra-review"] },
  { id: "gemini-a", agent: "gemini", name: "Zeta", models: ["deepseek-v4-flash-0731"] },
  { id: "qwen-a", agent: "qwen", name: "CLI", models: [] },
  { id: "open-a", agent: "opencode", name: "Zeta-1", models: ["kimi-k3"] },
  { id: "kimi-a", agent: "kimi", name: "Zeta-1", models: ["kimi-k3"] },
  { id: "grok-a", agent: "grok", name: "Zeta-1", models: ["kimi-k3"] },
];

async function renderView(options: {
  profiles?: ProjectAgentProfile[];
  project?: Partial<ProjectDto>;
  tasks?: ProjectAgentTaskRef[];
  pipelineSteps?: { name: string; skills?: string[]; workspaceName?: string }[];
  runs?: Array<Record<string, unknown>>;
  workspaces?: Array<Record<string, unknown>>;
  schedules?: Array<Record<string, unknown>>;
  combo?: { injectEffortAllowed?: boolean; effortLevels?: string[] };
  experts?: Array<Record<string, unknown>>;
  catalog?: Array<Record<string, unknown>>;
  write?: (command: string) => Promise<void>;
} = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    // 添加专家弹框（Modal）挂载时要
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const calls: Array<{ command: string; args: unknown }> = [];
  const changes: ProjectDto[] = [];
  const errors: string[] = [];
  const pages: string[] = [];
  let openGoals = 0;
  Object.assign(dom.window, {
    __projectAgentsStore: {
      profiles: options.profiles ?? profiles,
      settings: { hiddenProfiles: [] },
      setPage: (page: string) => pages.push(page),
    },
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: unknown) => {
        calls.push({ command, args });
        if (command === "task_list") return options.tasks ?? [];
        if (command === "list_schedules") return options.schedules ?? [];
        if (command === "agent_capabilities") return [];
        if (command === "coding_overview") return { worktrees: [] };
        if (command === "experts_list") return options.experts ?? [];
        if (command === "experts_builtin_catalog") return options.catalog ?? [];
        if (command === "experts_save") return (args as { draft: unknown }).draft;
        if (command === "experts_delete") return null;
        if (command === "plugin:dialog|open") return "/tmp/imported-role.md";
        if (command === "experts_import_file") {
          return {
            sourceFormat: "claude-or-markdown",
            strippedFields: ["profileId", "permissionMode", "apiKey"],
            draft: {
              id: "imported-auditor",
              name: "外部核查顾问",
              role: "advisor",
              permission: "discuss",
              summary: "核查外部导入统计口径",
              boundary: "只读不改文件",
              deliver: "核查报告",
              scopeDirs: [],
              instructions: "按核查清单逐项对照",
            },
          };
        }
        if (command === "delegation_read") return null;
        if (command === "run_list") return options.runs ?? [];
        if (command === "list_workspaces") return options.workspaces ?? [];
        // B1 流程步骤组：挂载读一次步骤清单（组件 catch 降级，这里正常回）
        if (command === "read_project_config") {
          return { config: { steps: options.pipelineSteps ?? [] }, warnings: [] };
        }
        if (command === "combo_surface") {
          return options.combo ?? { injectEffortAllowed: true, effortLevels: ["low", "medium", "high"] };
        }
        if (command === "model_capabilities") {
          return [];
        }
        if (
          [
            "set_project_default_agent",
            "set_project_default_profile",
            "set_project_agent_binding",
            "set_project_default_preset",
          ].includes(command)
        ) {
          await options.write?.(command);
          return;
        }
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), compiled, compiled.exports,
  );
  const { createElement: h, act, createRoot, View } = compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => root.render(h(View, {
    project: {
      path: "/project", workMode: "coding", defaultAgent: "codex",
      defaultProfiles: { codex: "codex-a", gemini: "gemini-a" }, ...options.project,
    },
    onProjectChanged: (project: ProjectDto) => changes.push(project),
    onError: (message: string) => errors.push(message),
    onOpenGoals: () => { openGoals++; },
  })));
  // 挂载期的 read_project_config 不算交互：清零后既有断言（展示不写配置等）语义不变
  calls.length = 0;
  const button = (label: string) => {
    const found = Array.from(host.querySelectorAll("button")).find((item) =>
      (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
    );
    assert.ok(found, `缺少按钮：${label}`);
    return found;
  };
  return {
    dom, host, act, button, calls, changes, errors, pages,
    get openGoals() { return openGoals; },
    click: async (label: string) => act(async () => button(label).click()),
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of restore) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("本项目默认聚光灯卡置顶展示当前连接与模型，其余家收为快速切换胶囊", async () => {
  const view = await renderView();
  try {
    const spotlight = view.host.querySelector('[aria-label="项目 Agent 名册"]')!;
    assert.ok(spotlight.classList.contains("ccode-well"));
    assert.match(spotlight.textContent!, /Codex/);
    assert.match(spotlight.textContent!, /Codex-GPT-6 \/ gpt-6-astra/);
    assert.match(spotlight.textContent!, /切换默认到：/);
    assert.equal(view.button("更换 Codex 的项目连接").textContent?.trim(), "换默认模型");
    assert.match(spotlight.textContent!, /项目默认/);
    assert.equal(view.host.querySelector('[aria-label="取消 Codex 的项目默认"]'), null, "「项目默认」标为纯展示徽章，防误点取消");
    // 其余 ≤5 家收在底部单行精简胶囊：胶囊内只写 Agent 名（不再塞模型串造成杂乱），连接与模型放在悬停说明
    assert.equal(view.button("将 Qwen Code 设为项目默认").textContent?.trim(), "Qwen Code");
    assert.match(view.button("将 Qwen Code 设为项目默认").getAttribute("title") ?? "", /CLI \/ CLI 默认/);
    assert.equal(view.button("将 Gemini CLI 设为项目默认").textContent?.trim(), "Gemini CLI");
    assert.match(view.button("将 Gemini CLI 设为项目默认").getAttribute("title") ?? "", /Zeta \/ deepseek-v4-flash-0731/);
    // 默认那张卡下不再写「下方未单独指定的…· 默认选择仅对本项目生效。」（2026-11-16 用户删）
    assert.doesNotMatch(view.host.textContent!, /默认选择仅对本项目生效|下方未单独指定/);
    assert.ok(!view.host.textContent!.includes("在工作树里选谁开工"));
    assert.equal(view.calls.length, 0, "展示名册不写配置，编程页不轮询声明目标");
    await view.click("管理连接");
    assert.deepEqual(view.pages, ["profiles"]);
  } finally {
    await view.close();
  }

  // 十家全配齐（其余 9 家 > 5）：底栏只露前 4 家常用一等 CLI +「更多 5 家」菜单，不铺成两排杂乱胶囊
  const tenProfiles: ProjectAgentProfile[] = [
    { id: "cc-1", agent: "claude-code", name: "GLM", models: ["glm-5.3"] },
    { id: "cx-1", agent: "codex", name: "GLM", models: ["glm-5.3"] },
    { id: "gm-1", agent: "gemini", name: "G", models: ["gemini-4-argon"] },
    { id: "qw-1", agent: "qwen", name: "GLM", models: ["glm-5.3"] },
    { id: "oc-1", agent: "opencode", name: "CLI", models: [] },
    { id: "km-1", agent: "kimi", name: "GLM", models: ["glm-5.3"] },
    { id: "cb-1", agent: "codebuddy", name: "GLM", models: ["glm-5.3"] },
    { id: "cu-1", agent: "cursor", name: "Auto", models: ["auto"] },
    { id: "gk-1", agent: "grok", name: "GLM", models: ["glm-5.3"] },
    { id: "ag-1", agent: "agy", name: "G", models: ["gemini-4-carbon"] },
  ];
  const full = await renderView({
    profiles: tenProfiles,
    project: { defaultAgent: "claude-code", defaultProfiles: { "claude-code": "cc-1" } },
  });
  try {
    assert.ok(full.button("展开其余 5 家 Agent").textContent?.includes("更多 5 家"));
    assert.equal(full.host.querySelector('[role="menu"]'), null);
    await full.click("展开其余 5 家 Agent");
    const menu = full.host.querySelector('[role="menu"][aria-label="其余可用 Agent"]')!;
    assert.ok(menu);
    assert.match(menu.textContent!, /Grok Build/);
    await full.click("将 Grok Build 设为项目默认");
    assert.equal(full.host.querySelector('[role="menu"]'), null);
    assert.deepEqual(full.calls.at(-1), {
      command: "set_project_default_agent",
      args: { projectRoot: "/project", agent: "grok" },
    });
  } finally {
    await full.close();
  }
});

test("默认 Agent 的设置和取消仅调用项目接口，不改变各家的连接", async () => {
  const view = await renderView();
  try {
    await view.click("将 Gemini CLI 设为项目默认");
    assert.deepEqual(view.calls, [{
      command: "set_project_default_agent", args: { projectRoot: "/project", agent: "gemini" },
    }]);
    assert.match(view.host.querySelector('[aria-label="项目 Agent 名册"]')!.textContent!, /Gemini CLI.*项目默认/);
    assert.deepEqual(view.changes.at(-1)!.defaultProfiles, { codex: "codex-a", gemini: "gemini-a" });
    await view.click("更换 Gemini CLI 的项目连接");
    await view.click("取消 Gemini CLI 的项目默认");
    assert.equal(view.host.querySelector('[aria-label="项目 Agent 名册"] .ccode-bound-pill'), null);
    assert.deepEqual(writes(view.calls).at(-1), {
      command: "set_project_default_agent", args: { projectRoot: "/project", agent: null },
    });
    assert.equal(view.changes.at(-1)!.defaultAgent, null);
  } finally {
    await view.close();
  }
});

/** 打开「换默认模型」会现查一次思考强度能力（combo_surface），只看写操作 */
function writes(calls: Array<{ command: string; args: unknown }>) {
  return calls.filter((call) => call.command !== "combo_surface");
}

test("连接菜单分行显示并保持原有选择、回退和保存范围", async () => {
  const view = await renderView({ project: { defaultProfiles: { gemini: "gemini-a" } } });
  try {
    const spotlight = view.host.querySelector('[aria-label="项目 Agent 名册"]')!;
    assert.match(spotlight.textContent!, /Codex-GPT-6 \/ gpt-6-astra/, "未绑定时仍展示第一条连接");
    await view.click("更换 Codex 的项目连接");
    const panel = view.host.querySelector('[role="dialog"][aria-label="Codex 的项目默认"]')!;
    assert.ok(panel.classList.contains("right-0"));
    assert.ok(panel.classList.contains("z-50"));
    const menu = panel.querySelector('[role="listbox"]')!;
    assert.ok(menu.classList.contains("shrink-0"), "面板限高滚动时列表不能被压成零高");
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    assert.equal(items[0].getAttribute("aria-selected"), "true");
    assert.equal(items[1].querySelector(".font-medium")!.textContent, "科研 · 精读");
    assert.equal(items[1].querySelector(".text-l3")!.textContent, "gpt-6-astra-review");
    await view.act(async () => items[1].click());
    assert.ok(view.host.querySelector('[role="listbox"]'), "选完模型面板留着，下面还能接着调预设");
    assert.match(spotlight.textContent!, /科研 · 精读 \/ gpt-6-astra-review/);
    assert.deepEqual(writes(view.calls), [{
      command: "set_project_default_profile",
      args: {
        projectRoot: "/project",
        agent: "codex",
        profileId: "codex-b",
        model: "gpt-6-astra-review",
      },
    }]);
    assert.equal(view.changes.at(-1)!.defaultAgent, "codex");
    assert.deepEqual(view.changes.at(-1)!.defaultProfiles, { codex: "codex-b", gemini: "gemini-a" });
    assert.deepEqual(view.changes.at(-1)!.defaultModels, { codex: "gpt-6-astra-review" });
    await view.click("将 Gemini CLI 设为项目默认");
    await view.click("更换 Gemini CLI 的项目连接");
    assert.equal(view.host.querySelectorAll('[role="option"]').length, 1, "单连接仍能打开菜单");
    await view.click("去连接页添加");
    assert.deepEqual(view.pages, ["profiles"]);
    assert.equal(writes(view.calls).length, 2);
  } finally {
    await view.close();
  }
});

test("同一条连接的其他模型可以点选，不再只留第一个", async () => {
  const view = await renderView({
    profiles: profiles.map((profile) =>
      profile.id === "grok-a"
        ? { ...profile, name: "Test", models: ["deepseek-v4-flash-0731", "deepseek-v4.1-flash"] }
        : profile,
    ),
    project: {
      defaultAgent: "grok",
      defaultProfiles: { grok: "grok-a" },
      defaultModels: { grok: "deepseek-v4-flash-0731" },
    },
  });
  try {
    const spotlight = view.host.querySelector('[aria-label="项目 Agent 名册"]')!;
    assert.match(spotlight.textContent!, /Test \/ deepseek-v4-flash-0731/);
    await view.click("更换 Grok Build 的项目连接");
    const items = Array.from(view.host.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    assert.deepEqual(items.map((item) => item.querySelector(".text-l3")!.textContent), [
      "deepseek-v4-flash-0731",
      "deepseek-v4.1-flash",
    ]);
    assert.equal(items[0].getAttribute("aria-selected"), "true");
    assert.equal(items[1].getAttribute("aria-selected"), "false");
    await view.act(async () => items[1].click());
    assert.match(spotlight.textContent!, /Test \/ deepseek-v4\.1-flash/);
    assert.deepEqual(writes(view.calls), [{
      command: "set_project_default_profile",
      args: {
        projectRoot: "/project",
        agent: "grok",
        profileId: "grok-a",
        model: "deepseek-v4.1-flash",
      },
    }]);
    assert.deepEqual(view.changes.at(-1)!.defaultModels, { grok: "deepseek-v4.1-flash" });
  } finally {
    await view.close();
  }
});

test("连接菜单支持 Escape 归还焦点与点击外部关闭", async () => {
  const view = await renderView();
  try {
    await view.click("更换 Codex 的项目连接");
    await view.act(async () => {
      const option = view.host.querySelector<HTMLButtonElement>('[role="option"]')!;
      option.focus();
      option.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(view.host.querySelector('[role="listbox"]'), null);
    assert.equal(view.dom.window.document.activeElement, view.button("更换 Codex 的项目连接"));
    await view.click("更换 Codex 的项目连接");
    await view.act(async () => view.host.dispatchEvent(new view.dom.window.MouseEvent("mousedown", { bubbles: true })));
    assert.equal(view.host.querySelector('[role="listbox"]'), null);
    assert.equal(writes(view.calls).length, 0);
  } finally {
    await view.close();
  }
});

test("保存中的默认操作和已打开菜单都禁用，失败不冒充成功", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const view = await renderView({ write: () => pending });
  try {
    await view.click("更换 Codex 的项目连接");
    await view.click("将 Gemini CLI 设为项目默认");
    assert.ok(view.button("更换 Codex 的项目连接").disabled);
    assert.ok(view.button("将 Gemini CLI 设为项目默认").disabled);
    const option = view.host.querySelector<HTMLButtonElement>('[role="option"]')!;
    assert.ok(option.disabled);
    await view.act(async () => option.click());
    assert.equal(writes(view.calls).length, 1);
    await view.act(async () => finish());
    assert.ok(!view.button("更换 Gemini CLI 的项目连接").disabled);
  } finally {
    finish();
    await view.close();
  }
  for (const type of ["agent", "profile"]) {
    const failed = await renderView({ write: async () => { throw new Error("只读项目"); } });
    try {
      if (type === "agent") await failed.click("将 Gemini CLI 设为项目默认");
      else {
        await failed.click("更换 Codex 的项目连接");
        await failed.act(async () => failed.host.querySelectorAll<HTMLButtonElement>('[role="option"]')[1].click());
      }
      assert.equal(failed.changes.length, 0);
      assert.match(failed.errors[0], /失败.*只读项目/);
      assert.match(failed.host.querySelector('[aria-label="项目 Agent 名册"]')!.textContent!, /Codex.*项目默认/);
      assert.match(failed.host.querySelector('[aria-label="项目 Agent 名册"]')!.textContent!, /Codex-GPT-6/);
    } finally {
      await failed.close();
    }
  }
});

test("空名册保持连接入口，只有真实关联目标才在 Agent 下显示", async () => {
  const empty = await renderView({ profiles: [], project: { defaultAgent: null, defaultProfiles: {} } });
  try {
    assert.match(empty.host.textContent!, /还没有可用连接/);
    await empty.click("去连接页");
    assert.deepEqual(empty.pages, ["profiles"]);
  } finally {
    await empty.close();
  }
  const tasks: ProjectAgentTaskRef[] = [
    { id: "declared", name: "整理文献", status: "running", kind: "free_research", agent: "gemini", inputPaths: [], declared: true },
    { id: "unassigned", name: "起草提纲", status: "pending", kind: "free_research", agent: null, inputPaths: [], declared: true },
    { id: "internal", name: "内部运行", status: "running", kind: "free_research", agent: "codex", inputPaths: [], declared: false },
  ];
  const assigned = await renderView({ profiles: [], tasks, project: { workMode: "research", defaultAgent: null } });
  try {
    assert.match(assigned.host.textContent!, /Gemini CLI/);
    assert.match(assigned.host.textContent!, /还没有连接/);
    assert.match(assigned.host.textContent!, /整理文献进行中/);
    assert.ok(!assigned.host.textContent!.includes("内部运行"));
    assert.match(assigned.host.textContent!, /还没指定 Agent 的目标起草提纲/);
    await assigned.click("整理文献");
    assert.equal(assigned.openGoals, 1);
    assert.ok(assigned.calls.every(({ command }) => command === "task_list"));
  } finally {
    await assigned.close();
  }
});


test("目标绑定连接已删：卡片如实标「已失效」，不再显示伪当前", async () => {
  const tasks: ProjectAgentTaskRef[] = [
    { id: "g1", name: "整理周报", status: "pending", kind: "office_doc", agent: "gemini", profileId: "ghost-profile", inputPaths: [], declared: true },
  ];
  const view = await renderView({
    tasks,
    project: { workMode: "office", defaultAgent: null },
  });
  try {
    assert.match(view.host.textContent!, /整理周报/);
    assert.match(view.host.textContent!, /已失效/);
    assert.match(view.host.textContent!, /连接已删除，可清除或换绑/);
    assert.ok(!view.host.textContent!.includes("已指定"), "死引用不再显示「已指定」伪状态");
  } finally {
    await view.close();
  }
});

test("没设默认时如实说开始时再选；跟随项目默认只说一次；设了默认的那家置顶聚光灯展示", async () => {
  const none = await renderView({ project: { workMode: "research", defaultAgent: null, defaultProfiles: {} } });
  try {
    assert.match(none.host.textContent!, /还没设默认：点「开始」或开对话时再选/);
    assert.match(none.host.textContent!, /还没设项目默认/);
    assert.ok(!none.host.textContent!.includes("跟随默认"), "卡片右上角不再挂「跟随默认」");
  } finally {
    await none.close();
  }
  const gem = await renderView({ project: { defaultAgent: "gemini" } });
  try {
    const spotlight = gem.host.querySelector('[aria-label="项目 Agent 名册"]')!;
    assert.match(spotlight.querySelector("h3")!.textContent!, /Gemini CLI/);
    assert.ok(spotlight.classList.contains("ccode-well"));
  } finally {
    await gem.close();
  }
});

test("专属绑定筛选面板：按 Agent→连接→模型分层选择，并支持提前预设思考强度与权限档位", async () => {
  const view = await renderView({
    project: {
      workMode: "research",
      defaultAgent: "codex",
      defaultProfiles: { codex: "codex-a" },
    },
    pipelineSteps: [{ name: "综述大纲", skills: ["review-framework"] }],
  });
  try {
    // 1. 打开科研步骤「综述大纲」专属绑定筛选面板（3 档写权限 + 思考强度）
    await view.click("更换 综述大纲 的项目连接");
    const dialog = view.host.querySelector('[role="dialog"][aria-label="综述大纲 的项目连接"]')!;
    assert.ok(dialog, "应打开专属绑定分层筛选面板");
    assert.match(dialog.textContent!, /筛选 Agent/);
    assert.match(dialog.textContent!, /思考强度预设/);
    assert.match(dialog.textContent!, /权限预设/);
    assert.match(dialog.textContent!, /请求批准/);
    assert.match(dialog.textContent!, /帮我批准/);
    assert.match(dialog.textContent!, /完全访问/);
    assert.ok(!dialog.textContent!.includes("先出方案"), "科研步骤不提供先出方案档");

    // 2. 同家（Codex）有两条连接时显示切换胶囊，点选「科研 · 精读」立即绑定
    const connBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "科研 · 精读",
    )!;
    assert.ok(connBtn, "应显示同家连接胶囊「科研 · 精读」");
    await view.act(async () => connBtn.click());

    // 3. 预设思考强度 high + 权限「帮我批准」（auto）
    const highBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "high",
    )!;
    await view.act(async () => highBtn.click());

    const autoBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("帮我批准"),
    )!;
    await view.act(async () => autoBtn.click());

    const saveCalls = view.calls.filter((c) => c.command === "set_project_agent_binding");
    assert.deepEqual(saveCalls.at(-1)?.args, {
      projectRoot: "/project",
      slot: "step:综述大纲",
      profileId: "codex-b",
      model: "gpt-6-astra-review",
      effort: "high",
      permissionTier: "auto",
    });

    // 卡片触发器第二行展示微标胶囊（权限 + 思考强度）
    const stepTrigger = view.button("更换 综述大纲 的项目连接");
    assert.match(stepTrigger.textContent!, /Codex · 科研 · 精读/);
    assert.match(stepTrigger.textContent!, /gpt-6-astra-review/);
    const presetChips = Array.from(stepTrigger.querySelectorAll(".ccode-preset-chip")).map((el) =>
      el.textContent?.trim(),
    );
    assert.deepEqual(presetChips, ["帮我批准", "high"]);

    // 4. 点首行「跟随项目默认」清空绑定与预设
    const clearBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("跟随项目默认"),
    )!;
    await view.act(async () => clearBtn.click());
    assert.equal(view.host.querySelector('[role="dialog"][aria-label="综述大纲 的项目连接"]'), null);
    assert.deepEqual(view.calls.at(-1)?.args, {
      projectRoot: "/project",
      slot: "step:综述大纲",
      profileId: null,
      model: null,
      effort: null,
      permissionTier: null,
    });

    // 5. 「主对话与只读诊断」固定只读核查、不画写权限按钮，且切换思考强度可透传保存
    await view.click("更换 主对话与只读诊断 的项目连接");
    const assistantDialog = view.host.querySelector('[role="dialog"][aria-label="主对话与只读诊断 的项目连接"]')!;
    assert.match(assistantDialog.textContent!, /固定只读核查/);
    assert.match(assistantDialog.textContent!, /思考强度预设/);
    assert.ok(!assistantDialog.textContent!.includes("帮我批准"));
    const assistantHighBtn = Array.from(assistantDialog.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "high",
    )!;
    await view.act(async () => assistantHighBtn.click());
    assert.deepEqual(
      view.calls.filter((c) => c.command === "set_project_agent_binding").at(-1)?.args,
      {
        projectRoot: "/project",
        slot: "assistant",
        profileId: "codex-a",
        model: "gpt-6-astra",
        effort: "high",
        permissionTier: null,
      },
      "主对话与只读诊断卡切换思考强度必须把 effort 透传保存，不能静默丢掉",
    );
    const assistantTrigger = view.button("更换 主对话与只读诊断 的项目连接");
    assert.match(assistantTrigger.textContent!, /high/);
  } finally {
    await view.close();
  }
});

test("项目默认面板可设思考强度与权限预设，名册上出预设微标，再点一次撤掉", async () => {
  const view = await renderView({ project: { defaultAgent: "codex", defaultProfiles: { codex: "codex-a" } } });
  try {
    await view.click("更换 Codex 的项目连接");
    const panel = () => view.host.querySelector('[role="dialog"][aria-label="Codex 的项目默认"]')!;
    assert.match(panel().textContent!, /思考强度预设/);
    assert.match(panel().textContent!, /权限预设/);
    const tierLabels = Array.from(panel().querySelectorAll(".grid button")).map((b) => b.textContent?.trim());
    assert.deepEqual(tierLabels, ["请求批准", "帮我批准", "完全访问"], "项目默认只给写树三档");
    const pick = async (text: string) => {
      const target = Array.from(panel().querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === text,
      )!;
      await view.act(async () => target.click());
    };
    await pick("high");
    assert.deepEqual(writes(view.calls).at(-1), {
      command: "set_project_default_preset",
      args: { projectRoot: "/project", agent: "codex", effort: "high", permissionTier: null },
    });
    await pick("帮我批准");
    assert.deepEqual(writes(view.calls).at(-1), {
      command: "set_project_default_preset",
      args: { projectRoot: "/project", agent: "codex", effort: "high", permissionTier: "auto" },
    });
    assert.deepEqual(view.changes.at(-1)!.defaultPresets, { codex: { effort: "high", permissionTier: "auto" } });
    const spotlight = view.host.querySelector('[aria-label="项目 Agent 名册"]')!;
    assert.match(spotlight.textContent!, /帮我批准/);
    assert.match(spotlight.textContent!, /high/);
    await pick("帮我批准");
    await pick("默认");
    assert.deepEqual(writes(view.calls).at(-1), {
      command: "set_project_default_preset",
      args: { projectRoot: "/project", agent: "codex", effort: null, permissionTier: null },
    });
    assert.deepEqual(view.changes.at(-1)!.defaultPresets, {});
  } finally {
    await view.close();
  }
});

// 成员页清爽结构：项目默认 → 项目助手 → 工作单元 → 审稿与专家；去除可在各自聊天框现切的 4 个冗余入口，仅在存在定时任务时展示底部定时任务栏
const sectionOrder = (host: HTMLElement) =>
  Array.from(host.querySelectorAll("h2")).map((h) => (h.textContent ?? "").replace(/（.*$/, ""));

test("成员页主次分明：去掉冗余入口卡片，仅在有定时任务时独立显示定时任务栏", async () => {
  const coding = await renderView();
  try {
    assert.deepEqual(sectionOrder(coding.host), ["本项目用哪家 Agent", "主对话与只读诊断", "开工", "专家"]);
    coding.button("全部跟随项目默认");
    assert.equal(coding.host.querySelector('[aria-label="更多入口模型"]'), null, "不再展示多余的「更多入口模型」区");
    assert.equal(coding.host.querySelector('[aria-label="定时任务模型"]'), null, "无定时任务时不渲染定时任务栏");
  } finally {
    await coding.close();
  }

  const office = await renderView({ project: { workMode: "office" } });
  try {
    assert.deepEqual(sectionOrder(office.host), ["本项目用哪家 Agent", "主对话与只读诊断", "工作目标", "专家"]);
  } finally {
    await office.close();
  }

  const research = await renderView({
    project: { workMode: "research" },
    pipelineSteps: [{ name: "文献检索" }],
  });
  try {
    assert.deepEqual(sectionOrder(research.host), ["本项目用哪家 Agent", "主对话与只读诊断", "任务级偏好", "审稿人与额外专家"]);
    const text = research.host.textContent ?? "";
    assert.ok(text.includes("审稿人（只读）"), "审稿人归入「审稿人与额外专家」");
    assert.ok(!text.includes("进程级只读"), "审稿人说明改为大白话，不露内部词");
    assert.ok(!text.includes("可后台跑") && !text.includes("可问一句"), "默认去掉步骤卡底下重复刷屏的灰标签");
    assert.ok(!text.includes("按任务单独指定"), "无子任务覆写时不给每张步骤卡外露子菜单");
    for (const removed of ["更多入口模型", "项目助手 · 动手", "项目对话", "问 AI / 聊想法", "沉浸阅读对话"]) {
      assert.ok(!text.includes(removed), `不应再显示冗余卡片：${removed}`);
    }
    assert.equal(research.host.querySelector('[aria-label="定时任务模型"]'), null, "无定时任务时隐藏定时任务栏");

    // 点「按子任务细配」按需展开步骤子任务覆写入口
    await research.click("按子任务细配");
    assert.ok(research.host.textContent!.includes("按任务单独指定"));
  } finally {
    await research.close();
  }

  // 有定时任务时底部独立展示「定时任务」折叠栏，有失效连接自动展开
  const withSchedules = await renderView({
    project: {
      workMode: "research",
      taskBindings: {
        "step:文献检索#discuss": { profile: "gemini-a", model: "deepseek-v4-flash-0731" },
      },
    },
    pipelineSteps: [{ name: "文献检索" }],
    schedules: [
      {
        id: "sch-1",
        name: "每日文献雷达",
        projectRoot: "/project",
        enabled: true,
        profileId: "codex-b",
        model: "gpt-6-astra-review",
      },
    ],
  });
  try {
    assert.ok(withSchedules.host.textContent!.includes("子任务覆写（1）"), "已有子任务覆写的步骤直接露入口");
    const schedSection = withSchedules.host.querySelector('[aria-label="定时任务模型"]')!;
    assert.ok(schedSection, "存在定时任务时展示底部「定时任务」栏");
    assert.match(schedSection.textContent!, /已单独指定 1 条/);
    await withSchedules.click("展开定时任务模型");
    assert.match(schedSection.textContent!, /每日文献雷达/);
  } finally {
    await withSchedules.close();
  }

  const staleSchedule = await renderView({
    project: { workMode: "research" },
    pipelineSteps: [{ name: "文献检索" }],
    schedules: [
      {
        id: "sch-2",
        name: "每周文献巡检",
        projectRoot: "/project",
        enabled: true,
        profileId: "deleted-profile",
      },
    ],
  });
  try {
    const staleSection = staleSchedule.host.querySelector('[aria-label="定时任务模型"]')!;
    assert.ok(staleSection, "定时任务失效时展示底部「定时任务」栏");
    assert.match(staleSection.textContent!, /1 条失效/);
    assert.match(staleSection.textContent!, /每周文献巡检/, "定时任务连接失效时自动展开不隐藏");
  } finally {
    await staleSchedule.close();
  }
});

test("编程项目也能请专家：同时支持只读顾问与动手专家，内置按编程给，分别给作答/动手连接；编辑保留原角色，移除先确认", async () => {
  const view = await renderView({
    experts: [
      { id: "sec", name: "全栈开发", role: "specialist", permission: "work", summary: "独立分支开发", boundary: "", deliver: "", scopeDirs: [], instructions: "x" },
      { id: "rev", name: "安全审查", role: "advisor", permission: "discuss", summary: "看漏洞", boundary: "", deliver: "", scopeDirs: [], instructions: "x" },
    ],
    catalog: [
      { id: "code-review", name: "代码审查", role: "advisor", permission: "discuss", summary: "看改动", boundary: "只读", deliver: "", scopeDirs: [], instructions: "x" },
      { id: "fixer", name: "修复专员", role: "specialist", permission: "work", summary: "动手修", boundary: "隔离副本", deliver: "", scopeDirs: [], instructions: "x" },
    ],
  });
  const text = () => view.host.ownerDocument.body.textContent ?? "";
  const buttons = () => Array.from(view.host.ownerDocument.querySelectorAll("button"));
  assert.ok(text().includes("专家（已添加 2/"));
  assert.ok(text().includes("常请代码审查、安全审查"));
  assert.ok(text().includes("全栈开发 · 动手连接"), "编程项目里能动手的专家可单独绑动手连接");
  assert.ok(text().includes("安全审查 · 作答连接"), "只读顾问可单独指定研讨与问一句连接");
  assert.ok(text().includes("自动挑一条别家的"));
  assert.ok(!text().includes(".ccode/experts/"), "卡片不写内部路径");

  // 移除先确认：确认框没点之前不删
  await view.act(async () => buttons().find((b) => b.textContent?.trim() === "移除")!.click());
  assert.ok(!view.calls.some((c) => c.command === "experts_delete"), "没确认不删");

  await view.click("＋ 添加专家");
  assert.ok(text().includes("代码审查"));
  assert.ok(text().includes("修复专员"), "编程项目也支持添加能动手的岗位专家");
  const catalogCall = view.calls.find((c) => c.command === "experts_builtin_catalog");
  assert.deepEqual(catalogCall?.args, { workMode: "coding" }, "内置按编程项目给");
  await view.act(async () => buttons().find((b) => b.textContent?.includes("起草一位"))!.click());
  assert.ok(text().includes("能动手：在隔离副本里做单件活"), "起草允许选择能动手专家");
  assert.ok(text().includes("AI 起草"));
  await view.act(async () => buttons().find((b) => b.textContent?.trim() === "取消")!.click());

  // 编辑：改动手专家，存回时角色不变、覆盖原文件
  await view.act(async () => buttons().find((b) => b.textContent?.trim() === "编辑")!.click());
  await view.act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.ok(text().includes("编辑「全栈开发」"));
  await view.act(async () => buttons().find((b) => b.textContent?.trim() === "保存")!.click());
  await view.act(async () => new Promise((r) => setTimeout(r, 20)));
  const save = view.calls.find((c) => c.command === "experts_save")?.args as { draft: { id: string; role: string }; replace: boolean };
  assert.equal(save.replace, true);
  assert.equal(save.draft.id, "sec");
  assert.equal(save.draft.role, "specialist");
  await view.close();
});

test("R23（V23A）：专家编辑器支持输入/停止条件/依赖技能、同一 Agent 双职责独立预览、无密角色预设生成及导入后重选本机连接", async () => {
  const view = await renderView({
    experts: [
      {
        id: "table-fixer",
        name: "表格整理专员",
        role: "specialist",
        permission: "work",
        summary: "在隔离副本整理表格",
        boundary: "仅在隔离副本修改",
        deliver: "候选表格",
        scopeDirs: [],
        instructions: "按获准意见整理表格",
      },
    ],
  });
  try {
    const doc = view.host.ownerDocument;
    const typeInto = async (el: HTMLInputElement | HTMLTextAreaElement, val: string) => {
      const proto =
        el.tagName === "TEXTAREA"
          ? view.dom.window.HTMLTextAreaElement.prototype
          : view.dom.window.HTMLInputElement.prototype;
      await view.act(async () => {
        Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, val);
        el.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
        el.dispatchEvent(new view.dom.window.Event("change", { bubbles: true }));
      });
    };

    await view.click("＋ 添加专家");
    await view.act(async () => {
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("起草一位"))!
        .click();
    });

    await typeInto(doc.querySelector<HTMLInputElement>('input[aria-label="专家名称"]')!, "原文核查顾问");
    await typeInto(doc.querySelector<HTMLInputElement>('input[aria-label="一句话职责"]')!, "逐条对照数字与原文页码");
    await typeInto(doc.querySelector<HTMLInputElement>('input[aria-label="交付什么"]')!, "出处问题清单");
    await typeInto(doc.querySelector<HTMLInputElement>('input[aria-label="所需输入"]')!, "tables/table2.csv");
    await typeInto(doc.querySelector<HTMLInputElement>('input[aria-label="停止条件"]')!, "缺原文页码或需改正式稿时停下询问");
    await typeInto(doc.querySelector<HTMLInputElement>('input[aria-label="依赖技能"]')!, "lit-search");
    await typeInto(doc.querySelector<HTMLTextAreaElement>('textarea[aria-label="工作规范"]')!, "只读核对每一项指标定义");

    // 1. 同一 Agent（Codex）在两种不同职责下分别预览 + 无密预设生成
    await view.act(async () => {
      doc.querySelector<HTMLButtonElement>('[data-testid="toggle-expert-role-preview"]')!.click();
    });
    const dualPreview = doc.querySelector('[data-testid="expert-dual-role-preview"]')!;
    assert.ok(dualPreview, "应渲染同一 Agent 在两种职责下的对比预览");
    assert.match(dualPreview.textContent ?? "", /职责 A：原文核查顾问（只读）/);
    assert.match(dualPreview.textContent ?? "", /职责 B：表格整理专员（隔离写入）/);
    assert.match(dualPreview.textContent ?? "", /缺原文页码或需改正式稿时停下询问/);

    await view.act(async () => {
      doc.querySelector<HTMLButtonElement>('[data-testid="export-sanitized-role-preset"]')!.click();
    });
    const presetOut = doc.querySelector('[data-testid="sanitized-preset-output"]')!;
    assert.ok(presetOut, "应生成不含项目正文、密钥与授权的纯净角色预设");
    assert.match(presetOut.textContent ?? "", /rp-[0-9a-f]{16}/);
    assert.ok(!(presetOut.textContent ?? "").includes("codex-a"));

    // 提交保存验证停止条件、输入与依赖技能编码进角色规范
    await view.act(async () => {
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "添加")!
        .click();
    });
    const savedRole = view.calls.find((c) => c.command === "experts_save")?.args as {
      draft: { instructions: string };
    };
    assert.match(savedRole.draft.instructions, /停止并询问条件：缺原文页码或需改正式稿时停下询问/);
    assert.match(savedRole.draft.instructions, /依赖技能：lit-search/);

    // 2. 导入角色预设后不带原连接与授权，支持直接重新选本机连接（codex-b）
    view.calls.length = 0;
    await view.click("＋ 添加专家");
    await view.act(async () => {
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("导入角色文件"))!
        .click();
    });
    await view.act(async () => {
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("选择文件"))!
        .click();
    });
    await view.act(async () => new Promise((r) => setTimeout(r, 20)));

    const connSelect = doc.querySelector<HTMLSelectElement>(
      '[data-testid="import-expert-local-profile-select"]',
    )!;
    assert.ok(connSelect, "导入角色预览应提供本机连接重选下拉框");
    await view.act(async () => {
      connSelect.value = "codex-b";
      connSelect.dispatchEvent(new view.dom.window.Event("change", { bubbles: true }));
    });
    await view.act(async () => {
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "添加")!
        .click();
    });
    await view.act(async () => new Promise((r) => setTimeout(r, 20)));

    const bindCall = view.calls.find((c) => c.command === "set_project_agent_binding");
    assert.deepEqual(bindCall?.args, {
      projectRoot: "/project",
      slot: "expert:imported-auditor",
      profileId: "codex-b",
      model: "gpt-6-astra-review",
      effort: null,
      permissionTier: null,
    });
  } finally {
    await view.close();
  }
});

test("步骤与专家卡写出实际会带上的思考、权限、技能，以及上次运行用的是谁", async () => {
  const view = await renderView({
    project: {
      workMode: "research",
      defaultPresets: { codex: { effort: "high", permissionTier: "ask" } },
    },
    pipelineSteps: [
      { name: "精读", skills: ["lit-notes"], workspaceName: "notes" },
      { name: "写作", skills: [], workspaceName: "draft" },
    ],
    workspaces: [
      { name: "notes", repoPath: "/project", worktreePath: "/wt/notes" },
      { name: "draft", repoPath: "/project", worktreePath: "/wt/draft" },
    ],
    runs: [{ agent: "gemini", profileId: "gemini-a", createdAt: "2026-12-05T00:00:00Z", isolationPath: "/wt/notes", internal: false }],
    experts: [{ id: "stat", name: "统计顾问", role: "advisor", summary: "看统计", boundary: "", deliver: "" }],
  });
  const text = view.host.textContent ?? "";
  assert.match(text, /思考 high · 权限 请求批准 · 技能 lit-notes/);
  assert.match(text, /上次运行（2026-12-05）：[^上]*Zeta/);
  assert.match(text, /没有运行记录/, "没跑过的步骤要写没有记录");
  assert.match(text, /思考 按 CLI 默认 · 权限 只读/);
  await view.close();
});
