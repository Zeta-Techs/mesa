import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { useAppStore } from './src/store';
      export { default as ChatSlotModelMenu } from './src/components/ChatSlotModelMenu';
      export { default as ProjectAssistantPanel } from './src/components/ProjectAssistantPanel';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "text" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "chat-slot-model-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /\?worker$|\?url$/ }, (args) => ({
          path: args.path,
          namespace: "url-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "url-stub" }, () => ({
          contents: `export default "";`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/ProjectFilePreview$/ }, () => ({
          path: "file-preview-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^file-preview-stub$/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react'; export default function ProjectFilePreview({ path }) { return createElement('div', null, path); }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/ConfirmDialog$/ }, () => ({
          path: "confirm-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^confirm-stub$/, namespace: "stub" }, () => ({
          contents: `export async function confirmDialog() { return true; }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/GuideSectionModal$/ }, () => ({
          path: "guide-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^guide-stub$/, namespace: "stub" }, () => ({
          contents: `export default function GuideSectionModal() { return null; }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/ProjectMemoryPanel$/ }, () => ({
          path: "mem-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^mem-stub$/, namespace: "stub" }, () => ({
          contents: `export default function ProjectMemoryPanel() { return null; }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, () => ({
          path: "dialog-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^dialog-stub$/, namespace: "stub" }, () => ({
          contents: `export async function open() { return null; } export async function save() { return null; }`,
          loader: "js",
        }));
      },
    },
  ],
});

function loadMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", bundle.outputFiles[0].text);
  fn(req, mod, mod.exports);
  return mod.exports;
}

async function withDom(
  invokeImpl: (cmd: string, args?: any) => Promise<any>,
  run: (ctx: { doc: Document; rootEl: HTMLElement; mod: Record<string, any> }) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  if (!dom.window.HTMLElement.prototype.scrollIntoView) {
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: invokeImpl,
      transformCallback: () => 1,
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: () => {},
    },
  });
  const mod = loadMod();
  const rootEl = dom.window.document.getElementById("root")!;
  try {
    await run({ doc: dom.window.document, rootEl, mod });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

test("ChatSlotModelMenu opens effort slider when injectable, switches models, and resets to default", async () => {
  await withDom(
    async (cmd) => {
      if (cmd === "combo_surface") {
        return { injectEffortAllowed: true, effortLevels: ["low", "medium", "high"] };
      }
      if (cmd === "model_capabilities") {
        return [
          { model: "claude-sonnet-4-6", contextK: 200, thinking: true, vision: true },
          { model: "claude-opus-4-6", contextK: 200, thinking: true, vision: true },
        ];
      }
      return [];
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, useAppStore, ChatSlotModelMenu } = mod;
      useAppStore.setState({
        profiles: [
          {
            id: "p-cc",
            agent: "claude-code",
            name: "主力",
            models: ["claude-sonnet-4-6", "claude-opus-4-6"],
          },
          {
            id: "p-cx",
            agent: "codex",
            name: "Codex 主力",
            models: ["gpt-5.4"],
          },
        ],
        agents: [
          { id: "claude-code", binaryPath: "/usr/local/bin/claude", effort: { levels: ["low", "medium", "high"] } },
          { id: "codex", binaryPath: "/usr/local/bin/codex", effort: { levels: ["low", "medium", "high"] } },
        ],
        settings: { hiddenProfiles: [] },
      });

      const saved: any[] = [];
      const root = createRoot(rootEl);
      await act(async () => {
        root.render(
          createElement(ChatSlotModelMenu, {
            slotKind: "assistant",
            binding: { profile: "p-cc", model: "claude-sonnet-4-6", effort: "medium" },
            resolved: {
              agentId: "claude-code",
              profileId: "p-cc",
              model: "claude-sonnet-4-6",
              effort: "medium",
            },
            defaultSummary: "Claude Code · 主力 · claude-sonnet-4-6",
            onSave: (next: any) => saved.push(next),
          }),
        );
      });
      // 等 combo_surface 预加载完成
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });

      const trigger = doc.querySelector('[data-testid="slot-model-trigger"]') as HTMLButtonElement;
      assert.ok(trigger);
      assert.match(trigger.textContent ?? "", /claude-sonnet-4-6 · medium/);

      await act(async () => {
        trigger.click();
      });
      const dialog = doc.querySelector('[role="dialog"]')!;
      assert.ok(dialog, "点击模型芯片必须弹出菜单");
      assert.match(dialog.textContent ?? "", /medium/);
      assert.match(dialog.textContent ?? "", /同步保存到项目助手配置/);
      assert.ok(dialog.querySelector('nav[aria-label="选择 Agent"]'), "多 Agent 时一屏式菜单应显示左栏 Agent 图标轨");
      assert.ok(dialog.querySelector('[data-quick-search]'), "右上应提供速达搜索入口");
      assert.ok(dialog.querySelector('[data-quick-fav]'), "右上应提供常用收藏入口");

      // 一屏直选 claude-opus-4-6（不再需要切屏）
      const opusBtn = Array.from(doc.querySelectorAll('[role="option"]')).find((b) =>
        b.textContent?.includes("claude-opus-4-6"),
      ) as HTMLButtonElement;
      assert.ok(opusBtn, "一屏式菜单打开即直接露出当前连接的模型列表");
      await act(async () => {
        opusBtn.click();
      });
      assert.deepEqual(saved.at(-1), {
        profileId: "p-cc",
        model: "claude-opus-4-6",
        effort: "medium",
      });

      // 重新点开：切左轨 Codex → 露出 gpt-5.4 并可点击选中；也支持速达搜索直选
      await act(async () => {
        trigger.click();
      });
      const codexRailBtn = doc.querySelector('[data-rail-agent="codex"]') as HTMLButtonElement;
      assert.ok(codexRailBtn);
      await act(async () => {
        codexRailBtn.click();
      });
      const gptOption = Array.from(doc.querySelectorAll('[role="option"]')).find((b) =>
        b.textContent?.includes("gpt-5.4"),
      ) as HTMLButtonElement;
      assert.ok(gptOption, "点击左轨 Codex 应切换右侧模型列表");
      await act(async () => {
        gptOption.click();
      });
      assert.deepEqual(saved.at(-1), {
        profileId: "p-cx",
        model: "gpt-5.4",
        effort: null,
      });

      // 重新点开并恢复默认
      await act(async () => {
        trigger.click();
      });
      const resetBtn = Array.from(doc.querySelectorAll('[role="dialog"] button')).find(
        (b) => b.textContent?.trim() === "恢复默认",
      ) as HTMLButtonElement;
      assert.ok(resetBtn);
      await act(async () => {
        resetBtn.click();
      });
      assert.equal(saved.at(-1), null);

      await act(async () => root.unmount());
    },
  );
});

test("ProjectAssistantPanel embedded mode renders chat-layer composer and syncs assistant slot directly", async () => {
  const calls: Array<{ cmd: string; args: any }> = [];
  await withDom(
    async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "assistant_project_brief") {
        return {
          hasFlow: true,
          steps: [],
          goals: [],
          since: null,
          knowledgeEmpty: false,
          uncertainSchedules: 0,
        };
      }
      if (cmd === "assistant_log_read") return [];
      if (cmd === "project_memory_for_ai") return { included: 0, omitted: 0 };
      if (cmd === "combo_surface") {
        return { injectEffortAllowed: false, effortLevels: [] };
      }
      if (cmd === "model_capabilities") return [];
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, useAppStore, ProjectAssistantPanel } = mod;
      useAppStore.setState({
        profiles: [
          {
            id: "p-glm",
            agent: "claude-code",
            name: "GLM-flash",
            models: ["glm-5.3-flash", "glm-5.3-pro"],
          },
        ],
        agents: [{ id: "claude-code", binaryPath: "/usr/local/bin/claude" }],
        settings: { hiddenProfiles: [] },
        terminalRunInputs: [],
      });

      const changed: any[] = [];
      const project = {
        path: "/proj/demo",
        name: "演示课题",
        defaultAgent: "claude-code",
        defaultProfiles: { "claude-code": "p-glm" },
        defaultModels: { "claude-code": "glm-5.3-flash" },
        taskBindings: {},
      };

      const root = createRoot(rootEl);
      await act(async () => {
        root.render(
          createElement(ProjectAssistantPanel, {
            embedded: true,
            hideDesk: true,
            open: true,
            onClose: () => {},
            projectPath: "/proj/demo",
            projectName: "演示课题",
            project,
            stepCount: 2,
            ask: null,
            onAction: () => {},
            onDispatch: async () => ({ mode: "goal", note: "ok" }),
            onProjectChanged: (next: any) => changed.push(next),
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      // 聊天层视觉骨架：bg-chat-canvas、ComposerAura、.ccode-composer-box、.ccode-composer-row、slot-model-trigger、+菜单/语音/宠物
      assert.ok(doc.querySelector(".bg-chat-canvas"), "嵌入项目群应使用聊天层画布底色");
      assert.ok(doc.querySelector('[data-composer-aura-dock="1"]'), "应挂载聊天层 ComposerAura");
      assert.ok(doc.querySelector(".ccode-composer-box"), "应使用聊天层同款输入卡 .ccode-composer-box");
      assert.ok(doc.querySelector(".ccode-composer-row"), "应使用聊天层单排紧凑行 .ccode-composer-row");
      assert.ok(doc.querySelector('[data-testid="team-composer-plus"]'), "嵌入项目群应挂载「＋」添加菜单");
      assert.ok(doc.querySelector('[data-testid="team-composer-voice"]'), "嵌入项目群应挂载语音输入按钮");
      assert.ok(doc.querySelector(".ccode-composer-pet"), "嵌入项目群应挂载框沿栖息宠物");

      const trigger = doc.querySelector('[data-testid="slot-model-trigger"]') as HTMLButtonElement;
      assert.ok(trigger);
      assert.match(trigger.textContent ?? "", /glm-5\.3-flash/);

      // 直接在项目群底栏选 glm-5.3-pro，验证立即写回 set_project_agent_binding (slot: "assistant") 并通知宿主
      await act(async () => {
        trigger.click();
      });
      const proOption = Array.from(doc.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes("glm-5.3-pro"),
      ) as HTMLButtonElement;
      assert.ok(proOption, "不支持思考档时应直接打开模型列表");
      await act(async () => {
        proOption.click();
      });

      const bindCall = calls.find((c) => c.cmd === "set_project_agent_binding");
      assert.ok(bindCall, "选完模型应直接同步保存项目助手槽位");
      assert.deepEqual(bindCall.args, {
        projectRoot: "/proj/demo",
        slot: "assistant",
        profileId: "p-glm",
        model: "glm-5.3-pro",
        effort: null,
        permissionTier: null,
      });
      assert.equal(changed.length, 1);
      assert.equal(changed[0].taskBindings.assistant.model, "glm-5.3-pro");
      assert.match(trigger.textContent ?? "", /glm-5\.3-pro/);

      await act(async () => root.unmount());
    },
  );
});



test("ProjectAssistantPanel windows long history, skips redundant brief when hideDesk with turns, and caches per project", async () => {
  const briefCalls: string[] = [];
  const manyTurns = Array.from({ length: 40 }, (_, i) => ({
    at: `2026-12-04T10:${String(i).padStart(2, "0")}:00.000Z`,
    question: `历史提问-${String(i + 1).padStart(2, "0")}`,
    answer: `历史回答-${String(i + 1).padStart(2, "0")}`,
    connection: "Claude Code · 主力",
  }));
  let resolveSecondProject: ((list: any[]) => void) | null = null;

  await withDom(
    (cmd, args) => {
      if (cmd === "assistant_project_brief") {
        briefCalls.push(String(args?.projectRoot ?? ""));
        return { hasFlow: true, steps: [], goals: [], since: null, knowledgeEmpty: false, uncertainSchedules: [] };
      }
      if (cmd === "assistant_log_read") {
        if (args?.projectRoot === "/proj/long-history") return Promise.resolve(manyTurns);
        return new Promise((resolve) => {
          resolveSecondProject = resolve;
        });
      }
      if (cmd === "project_memory_for_ai") return { included: 0, omitted: 0, text: "" };
      if (cmd === "combo_surface") return { injectEffortAllowed: false, effortLevels: [] };
      return null;
    },
    async ({ doc, mod }) => {
      const { createElement, act, createRoot, useAppStore, ProjectAssistantPanel } = mod;
      useAppStore.setState({
        profiles: [
          {
            id: "p-cc",
            name: "主力",
            agent: "claude-code",
            models: ["claude-sonnet-4-6"],
            hasKey: true,
          },
        ],
        agents: [
          { id: "claude-code", label: "Claude Code", installed: true, effort: { levels: ["low", "medium", "high"] } },
        ],
        settings: {},
      });
      const proj1 = {
        id: "p1",
        name: "长历史项目",
        path: "/proj/long-history",
        workMode: "research",
        defaultAgent: "claude-code",
        defaultProfiles: { "claude-code": "p-cc" },
        defaultModels: { "claude-code": "claude-sonnet-4-6" },
        defaultPresets: {},
        taskBindings: {},
      };
      const proj2 = { ...proj1, id: "p2", name: "新切换项目", path: "/proj/cold-next" };

      const host = doc.createElement("div");
      doc.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(
          createElement(ProjectAssistantPanel, {
            embedded: true,
            hideDesk: true,
            open: true,
            onClose: () => {},
            projectPath: proj1.path,
            projectName: proj1.name,
            project: proj1,
            stepCount: 3,
            ask: null,
            onAction: () => {},
            onDispatch: async () => ({ mode: "mail", note: "ok" }),
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      assert.equal(briefCalls.length, 0, "hideDesk 且已有历史记录时不应抢跑重型 assistant_project_brief");
      assert.ok(host.textContent?.includes("历史提问-40"), "首屏应渲染最新轮次");
      assert.ok(host.querySelector('[data-testid="chat-outline-trigger"]'), "长对话应挂载左缘极细提问刻度轨");
      assert.ok(!host.textContent?.includes("历史回答-01"), "超过 30 轮时早期轮次默认折叠");
      const expandBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("显示更早 10 轮对话"),
      ) as HTMLButtonElement;
      assert.ok(expandBtn, "应展示「显示更早 10 轮对话」按钮");
      await act(async () => {
        expandBtn.click();
      });
      assert.ok(host.textContent?.includes("历史回答-01"), "点击展开后应显示更早对话");

      // 切到未加载完成的第二个项目：既不串显项目 1 的历史，也不在读回前误闪空态推荐问题
      await act(async () => {
        root.render(
          createElement(ProjectAssistantPanel, {
            embedded: true,
            hideDesk: true,
            open: true,
            onClose: () => {},
            projectPath: proj2.path,
            projectName: proj2.name,
            project: proj2,
            stepCount: 3,
            ask: null,
            onAction: () => {},
            onDispatch: async () => ({ mode: "mail", note: "ok" }),
          }),
        );
      });
      assert.ok(!host.textContent?.includes("历史回答-40"), "切到新项目时不得残留上一个项目的聊天记录");
      assert.ok(!host.textContent?.includes("可以直接问项目里的进展"), "冷加载未完成前不得先闪空态推荐问题");

      await act(async () => {
        resolveSecondProject?.([]);
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.ok(host.textContent?.includes("可以直接问项目里的进展"), "确认新项目真为 0 轮后再展示空态推荐问题");

      await act(async () => root.unmount());
    },
  );
});

test("ChatSlotModelMenu 多配置微卡改用供应商小图标并去掉常驻状态绿点，认不出的中转留白", async () => {
  const zhipuQuotaRow = {
    gatewayId: "gw-zhipu",
    gatewayName: "智谱",
    provider: "zhipu",
    ok: true,
    error: null,
    level: "Pro",
    windows: [{ window: "five_hour", usedPercent: 56, resetsAt: null, used: null, total: null }],
    queriedAt: 1,
  };
  await withDom(
    async (cmd) => {
      if (cmd === "combo_surface") {
        return { injectEffortAllowed: true, effortLevels: ["low", "medium", "high"] };
      }
      if (cmd === "plan_quota_overview") {
        return [zhipuQuotaRow];
      }
      return [];
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, useAppStore, ChatSlotModelMenu } = mod;
      useAppStore.setState({
        gateways: [
          {
            id: "gw-zhipu",
            name: "智谱",
            slots: { anthropic: "https://open.bigmodel.cn/api/anthropic" },
            models: [],
          },
          {
            id: "gw-custom",
            name: "私有中转",
            slots: { anthropic: "https://private-relay.example.org" },
            models: [],
          },
        ],
        profiles: [
          {
            id: "p-glm",
            agent: "claude-code",
            name: "GLM",
            baseUrl: "https://open.bigmodel.cn/api/anthropic",
            gatewayId: "gw-zhipu",
            models: ["glm-5"],
          },
          {
            id: "p-official",
            agent: "claude-code",
            name: "官方账号",
            accountType: "official",
            models: ["claude-sonnet-4-6"],
          },
          {
            id: "p-custom",
            agent: "claude-code",
            name: "私有中转",
            baseUrl: "https://private-relay.example.org",
            gatewayId: "gw-custom",
            models: ["claude-opus-4-6"],
          },
        ],
        planQuotaRows: [zhipuQuotaRow],
        agents: [
          { id: "claude-code", binaryPath: "/usr/local/bin/claude", effort: { levels: ["low", "medium", "high"] } },
        ],
        settings: { hiddenProfiles: [] },
      });

      const root = createRoot(rootEl);
      await act(async () => {
        root.render(
          createElement(ChatSlotModelMenu, {
            slotKind: "assistant",
            binding: { profile: "p-glm", model: "glm-5" },
            resolved: {
              agentId: "claude-code",
              profileId: "p-glm",
              model: "glm-5",
            },
            defaultSummary: "Claude Code · GLM · glm-5",
            onSave: () => {},
          }),
        );
      });

      const trigger = doc.querySelector('[data-testid="slot-model-trigger"]') as HTMLButtonElement;
      await act(async () => {
        trigger.click();
      });

      const chips = Array.from(doc.querySelectorAll(".ccode-picker-pchip")) as HTMLButtonElement[];
      assert.equal(chips.length, 3);
      for (const chip of chips) {
        assert.equal(chip.querySelector(".rounded-full"), null, "配置微卡不应再显示状态圆点");
      }

      const glmChip = chips.find((c) => c.textContent?.includes("GLM"))!;
      assert.ok(glmChip.querySelector("img"), "智谱官方域名配置微卡应展示供应商图标");
      assert.ok(glmChip.querySelector(".ccode-picker-pchip-bar"), "有订阅余量时应继续保留底部细进度条");

      const officialChip = chips.find((c) => c.textContent?.includes("官方账号"))!;
      assert.ok(
        officialChip.querySelector('span[aria-hidden="true"]'),
        "官方账号配置微卡应展示对应厂商单色图标",
      );

      const customChip = chips.find((c) => c.textContent?.includes("私有中转"))!;
      assert.equal(customChip.querySelector("img"), null, "认不出的第三方中转不画图标");
      assert.equal(customChip.querySelector('[aria-hidden="true"]'), null, "认不出的第三方中转不画首字框，保持纯文字留白");

      await act(async () => root.unmount());
    },
  );
});



test("ChatSlotModelMenu ignores direct-typing inside contentEditable and catches rejected onSave promises", async () => {
  await withDom(
    async (cmd) => {
      if (cmd === "combo_surface") return { injectEffortAllowed: false, effortLevels: [] };
      return [];
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, useAppStore, ChatSlotModelMenu } = mod;
      useAppStore.setState({
        profiles: [{ id: "p-cc", agent: "claude-code", name: "主力", models: ["claude-sonnet-4-6", "claude-opus-4-6"] }],
        agents: [{ id: "claude-code", binaryPath: "/usr/local/bin/claude" }],
        settings: { hiddenProfiles: [] },
      });

      let unhandled: unknown = null;
      const onUnhandled = (reason: unknown) => {
        unhandled = reason;
      };
      process.on("unhandledRejection", onUnhandled);

      try {
        const editable = doc.createElement("div");
        editable.setAttribute("contenteditable", "true");
        doc.body.appendChild(editable);

        const root = createRoot(rootEl);
        await act(async () => {
          root.render(
            createElement(ChatSlotModelMenu, {
              slotKind: "assistant",
              binding: { profile: "p-cc", model: "claude-sonnet-4-6" },
              resolved: { agentId: "claude-code", profileId: "p-cc", model: "claude-sonnet-4-6" },
              defaultSummary: "Claude Code · 主力",
              onSave: () => Promise.reject(new Error("写配置失败")),
            }),
          );
        });

        const trigger = doc.querySelector('[data-testid="slot-model-trigger"]') as HTMLButtonElement;
        await act(async () => {
          trigger.click();
        });

        // 在 contenteditable 元素上敲字母，不应触发弹层的无感直打秒搜
        await act(async () => {
          editable.dispatchEvent(new window.KeyboardEvent("keydown", { key: "g", bubbles: true }));
        });
        assert.equal(
          doc.querySelector('input[aria-label="搜索模型、配置或 Agent"]'),
          null,
          "contentEditable 内敲字时模型菜单不得抢跑展开搜索框",
        );

        // 点击模型触发异步拒绝的 onSave，应被内部安全捕获而不冒泡为 unhandledRejection
        const opusBtn = Array.from(doc.querySelectorAll('[role="option"]')).find((b) =>
          b.textContent?.includes("claude-opus-4-6"),
        ) as HTMLButtonElement;
        assert.ok(opusBtn);
        await act(async () => {
          opusBtn.click();
          await new Promise((r) => setTimeout(r, 25));
        });
        assert.equal(unhandled, null, "onSave 返回 rejected Promise 时必须被安全捕获");

        await act(async () => root.unmount());
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );
});
