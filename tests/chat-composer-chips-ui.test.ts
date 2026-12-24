import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { parseClaudeAsk } from "../src/tui-ask.ts";
import { initialNativeAsk, nativeAskForm, type NativeQuestion } from "../src/native-ask.ts";

// 聊天输入框的三颗芯片（权限徽标 / 模型·思考 / 命令行渲染）：esbuild 内联打包 + JSDOM，口径同 settings-navigation-ui
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client';
      export {default as Badge} from './src/components/ChatPermissionBadge';
      export {default as Menu} from './src/components/ChatModelMenu';
      export {default as Decision} from './src/components/ChatDecisionCard';
      export {default as Conversation} from './src/components/ConversationView';
      export {default as Composer} from './src/components/ChatComposer';
      export {default as OverviewCard} from './src/components/NewChatOverviewCard';
      export {default as ContextRing} from './src/components/ContextRing';
      export {default as ChatQuotaRing} from './src/components/ChatQuotaRing';
      export {useComposerMeterPreview} from './src/components/ComposerAura';
      export {default as ChatSearch} from './src/components/ChatSearch';
      export {default as Picker} from './src/components/ChatProjectPicker';
      export {useAppStore} from './src/store';
      export {subscribeToasts} from './src/toast';
      export {loadImageUrl, cachedImageUrl} from './src/image-cache';
      export {makeTextAnnotation, useChatAnnotationsStore} from './src/chat-annotations';`,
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
      name: "chat-chips-host",
      setup(b) {
        const stubs: Record<string, string> = {
          "./ConfirmDialog": `export const confirmDialog = async (...args) => { window.__chips.confirms.push(args); return window.__chips.confirmAnswer; };
            export const alertDialog = async () => {};`,
          "@tauri-apps/plugin-opener": `export const openUrl = async (url) => { window.__chips.opened.push(url); };
            export const openPath = async () => {}; export const revealItemInDir = async () => {};`,
          "@tauri-apps/plugin-dialog": `export const open = async () => window.__chips.pickFiles;`,
          // 文档首页预览：pdf.js / mammoth 不进测试包，只记谁要了 PDF 缩略图
          "./pdf-thumb": `export const pdfFirstPageThumb = async (path) => { window.__chips.pdfThumbs.push(path); return "data:image/jpeg;base64,AAAA"; };`,
          "./docx-thumb": `export const docxFirstPageThumb = async () => null;`,
          "./ChatMarkdown": `import { createElement } from 'react';
            export default function ChatMarkdown(p) { return createElement('div', null, p.text); }
            export function ChatImageCard() { return null; }
            export function ChatFileCard() { return null; }
            export function ChatCodeBlock(p) { return createElement('pre', null, p.text); }`,
        };
        // AgentIcon 的厂商图标以 ?raw 内联，测试里桩成空 svg 字符串
        b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: "svg-raw" }));
        b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({ contents: `export default "<svg></svg>";`, loader: "js" }));
        b.onResolve({ filter: /.*/ }, (args) =>
          args.path in stubs ? { path: args.path, namespace: "chips-stub" } : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: "chips-stub" }, (args) => ({
          contents: stubs[args.path],
          loader: "js",
          resolveDir: process.cwd(),
        }));
      },
    },
  ],
});

async function mount() {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    NodeFilter: dom.window.NodeFilter,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    // 文档 / 文字缩略图把一页纸序列化进 SVG（doc-thumb htmlPageThumb）
    XMLSerializer: dom.window.XMLSerializer,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const host = {
    confirms: [] as unknown[],
    confirmAnswer: false,
    opened: [] as string[],
    pickFiles: ["/proj/docs/报告.pdf"] as string[] | null,
    searches: [] as unknown[],
    imageReads: [] as string[],
    textReads: [] as string[],
    pdfThumbs: [] as string[],
    pickDirs: [] as unknown[],
    verifiedAdvanced: {} as Record<string, string>,
    settingsPatches: [] as unknown[],
    emptyOverview: false,
  };
  dom.window.HTMLElement.prototype.scrollIntoView = function () { this.dataset.scrolled = "1"; };
  Object.assign(dom.window, {
    __chips: host,
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: unknown) => {
        if (command === "model_capabilities") {
          return [
            { model: "glm-5.3", thinking: true, context: 200000, vision: null },
            { model: "glm-5.2", thinking: true, context: 128000, vision: true },
            { model: "glm-flash", thinking: false, context: 128000, vision: false },
          ];
        }
        if (command === "search_files") {
          host.searches.push(args);
          return [
            { path: "/proj/src/main.rs", rel: "src/main.rs", name: "main.rs", isDir: false },
            { path: "/proj/src/my app.ts", rel: "src/my app.ts", name: "my app.ts", isDir: false },
          ];
        }
        if (command === "read_file_preview") {
          host.textReads.push((args as { path: string }).path);
          return { text: "# 笔记\n第一行", truncated: false, revision: null, readOnlyReason: null, encoding: null };
        }
        if (command === "list_recent_files") {
          return [
            { path: "/proj/figures/cover.png", rel: "figures/cover.png", name: "cover.png", modified: "2026-10-25T01:49:00Z", size: 10 },
            { path: "/proj/data.csv", rel: "data.csv", name: "data.csv", modified: "2026-10-23T05:40:00Z", size: 10 },
            { path: "/proj/notes/a.md", rel: "notes/a.md", name: "a.md", modified: null, size: 10 },
          ];
        }
        if (command === "git_status") {
          return { isRepo: true, branch: "main" };
        }
        if (command === "pick_attachment_files") {
          host.pickDirs.push((args as { defaultDir: string | null }).defaultDir);
          return host.pickFiles ?? [];
        }
        if (command === "read_image_bytes") {
          host.imageReads.push((args as { path: string }).path);
          return { mime: "image/png", data: "iVBORw0KGgo=" };
        }
        if (command === "list_prompts") {
          return [{ id: "p1", title: "审稿回复", body: "逐条回复审稿意见，先列原意见再写修改", updatedAt: 0 }];
        }
        if (command === "combo_surface") {
          return { showNativeEffort: true, effortLevels: [], launchEffort: "high", thinking: true, mixedModelsNote: null, injectEffortAllowed: true };
        }
        if (command === "cli_verified_advanced") {
          return host.verifiedAdvanced;
        }
        if (command === "update_settings") {
          const patch = (args as { patch: Record<string, unknown> }).patch;
          host.settingsPatches.push(patch);
          return { ...(useAppStore.getState().settings ?? {}), ...patch };
        }
        if (command === "plan_quota_overview") {
          return useAppStore.getState().planQuotaRows;
        }
        if (command === "gateway_balance_overview") {
          return useAppStore.getState().walletBalanceRows;
        }
        if (command === "get_usage_stats") {
          if (host.emptyOverview) {
            return {
              cards: { sessions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, officialTokens: 0, internalTokens: 0 },
              byModel: [],
            };
          }
          return {
            cards: { sessions: 12, input: 100_000, output: 50_000, cacheRead: 200_000, cacheWrite: 10_000, officialTokens: 0, internalTokens: 0 },
            byModel: [{ model: "claude-opus-4-6", input: 100_000, output: 50_000, internal: false }],
          };
        }
        if (command === "usage_activity") {
          if (host.emptyOverview) {
            return { today: "2026-12-06", firstDay: "2026-12-06", days: [] };
          }
          return {
            today: "2026-12-06",
            firstDay: "2026-12-04",
            days: [
              { day: "2026-12-05", sessions: 2, input: 30_000, output: 12_000, cacheRead: 40_000, cacheWrite: 2_000, officialTokens: 0, internalTokens: 0, costUsd: 0.4, costPartial: false },
              { day: "2026-12-06", sessions: 1, input: 10_000, output: 4_000, cacheRead: 12_000, cacheWrite: 1_000, officialTokens: 0, internalTokens: 0, costUsd: 0.1, costPartial: false },
            ],
          };
        }
        if (command === "usage_day_detail") {
          const day = (args as { day: string }).day;
          return {
            day,
            totals: { sessions: 2, input: 30_000, output: 12_000, cacheRead: 40_000, cacheWrite: 2_000, officialTokens: 0, internalTokens: 0, costUsd: 0.4, costPartial: false },
            byAgent: [{ agent: "claude", tokens: 84_000, sessions: 2 }],
            sessions: [
              { agent: "claude", sessionId: "s-day-1", title: "固态电解质界面综述", tokens: 56_000, official: false, internal: false },
              { agent: "codex", sessionId: "s-day-2", title: "误差棒图表检查", tokens: 28_000, official: false, internal: false },
              { agent: "claude", sessionId: "s-internal", title: "内部标题", tokens: 2_000, official: false, internal: true },
            ],
          };
        }
        if (command === "list_sessions") {
          return useAppStore.getState().sessions;
        }
        if (command === "run_by_session" || command === "session_resume_config" || command === "read_conversation") {
          return null;
        }
        if (command === "list_projects") {
          return [];
        }
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const {
    createElement: h,
    act,
    createRoot,
    Badge,
    Menu,
    Decision,
    Conversation,
    Composer,
    OverviewCard,
    ContextRing,
    ChatQuotaRing,
    useComposerMeterPreview,
    Picker,
    ChatSearch,
    useAppStore,
    subscribeToasts,
    loadImageUrl,
    cachedImageUrl,
    makeTextAnnotation,
    useChatAnnotationsStore,
  } = compiled.exports;
  const el = dom.window.document.getElementById("root")!;
  const root = createRoot(el);
  const render = (node: unknown) => act(async () => root.render(node));
  const button = (text: string) => {
    // 先按文字找；只有图标的按钮（消息悬停操作）按 aria-label 找
    const all = Array.from(el.querySelectorAll("button"));
    const found = all.find((b) => b.textContent?.includes(text)) ?? all.find((b) => b.getAttribute("aria-label") === text);
    assert.ok(found, `缺少按钮：${text}`);
    return found as HTMLButtonElement;
  };
  const click = (text: string) => act(async () => button(text).click());
  return {
    h, act, el, host, render, button, click, Badge, Menu, Decision, Conversation, Composer, OverviewCard, ContextRing, ChatQuotaRing, useComposerMeterPreview, Picker, ChatSearch, useAppStore, subscribeToasts, loadImageUrl, cachedImageUrl, makeTextAnnotation, useChatAnnotationsStore,
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, d] of restore) {
        if (d) Object.defineProperty(globalThis, key, d);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

/** 右键宠物打开菜单，点那一排里的一件摆件（"auto" = 按时段自动换） */
async function pickPetProp(ui: { el: HTMLElement; act: (fn: () => Promise<void>) => Promise<void> }, target: string) {
  const actor = ui.el.querySelector<HTMLElement>('[data-composer-pet="1"] [role="button"]')!;
  await ui.act(async () => {
    actor.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
  });
  const item = ui.el.querySelector<HTMLButtonElement>(
    target === "auto" ? '[data-pet-menu="1"] .is-auto' : `[data-pet-menu="1"] [data-pet-pick="${target}"]`,
  );
  assert.ok(item, `菜单里有「${target}」`);
  await ui.act(async () => item.click());
}

/** 拖思考强度滑块到某一档再松手（原生 range：先 input 再 pointerup） */
async function slideEffort(ui: { el: HTMLElement; act: (fn: () => Promise<void>) => Promise<void> }, index: number) {
  const range = ui.el.querySelector<HTMLInputElement>('input[type="range"][aria-label="思考强度"]');
  assert.ok(range, "思考强度是滑块");
  await ui.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(range, String(index));
    range.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await ui.act(async () => {
    range.dispatchEvent(new window.Event("pointerup", { bubbles: true }));
  });
}

/** 模型菜单已合并主屏（2026-12-06）：模型列表与星尘思考滑块同屏展开，仅等异步能力查询落定 */
async function waitMenuTick(ui: { act: (fn: () => Promise<void>) => Promise<void> }) {
  await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
}

const menuItem = (ui: { el: HTMLElement }, text: string) => {
  const found = Array.from(ui.el.querySelectorAll('[role="menuitemradio"]')).find((b) =>
    b.textContent?.startsWith(text),
  );
  assert.ok(found, `缺少菜单项：${text}`);
  return found as HTMLButtonElement;
};

test("权限菜单四档：只显示四个权限档位，没有的置灰，完全访问要二次确认", async () => {
  const ui = await mount();
  try {
    const picks: unknown[][] = [];
    const props = {
      agentLabel: "Claude Code",
      permission: "write_tree",
      mode: null,
      modes: ["ask", "auto", "full"],
      readonlySupported: true,
      note: { tier: "full", short: "完全访问", detail: "本机 Claude Code 设为自动批准全部操作：改文件、跑命令都不先问" },
      editable: true,
      onPermission: (...args: unknown[]) => picks.push(args),
    };
    await ui.render(ui.h(ui.Badge, props));
    assert.match(ui.el.textContent ?? "", /完全访问/);
    await ui.click("完全访问");
    // 精简聊天层文字说明：权限菜单保留四个档位与每档一句短说明，不附举例抬头与底部长说明
    assert.doesNotMatch(ui.el.textContent ?? "", /假如它要|只管这一段对话|本机设置|了解更多/);
    assert.equal(ui.el.textContent?.includes("只讨论"), false);
    for (const [label, desc] of [
      ["先出方案", "只读规划，不改文件"],
      ["请求批准", "改文件、跑命令先问"],
      ["帮我批准", "常规放行，风险才问"],
      ["完全访问", "全部操作不再询问"],
    ]) {
      assert.match(menuItem(ui, label).textContent ?? "", new RegExp(desc));
    }
    assert.doesNotMatch(ui.el.textContent ?? "", /自动改文件|按本机设置|先问再改/, "旧的五档已收掉");
    assert.equal(menuItem(ui, "完全访问").getAttribute("aria-checked"), "true");
    // 切到完全访问以外的档不用确认
    await ui.act(async () => menuItem(ui, "帮我批准").click());
    assert.deepEqual(picks.at(-1), ["write_tree", "auto"]);
    assert.equal(ui.host.confirms.length, 0);
    // 选完全访问：确认框取消不动，确认才生效
    await ui.render(ui.h(ui.Badge, { ...props, mode: "ask", note: null }));
    ui.host.confirmAnswer = false;
    await ui.click("请求批准");
    await ui.act(async () => menuItem(ui, "完全访问").click());
    assert.match(String((ui.host.confirms.at(-1) as unknown[])[0]), /^开启完全访问？/);
    assert.deepEqual(picks.at(-1), ["write_tree", "auto"]);
    ui.host.confirmAnswer = true;
    await ui.click("请求批准");
    await ui.act(async () => menuItem(ui, "完全访问").click());
    assert.deepEqual(picks.at(-1), ["write_tree", "full"]);
    // 这家没有的档置灰并把原因放进悬停提示；本机设置对应不上任何一档时不打勾
    await ui.render(
      ui.h(ui.Badge, {
        ...props,
        modes: ["full"],
        note: { tier: null, short: "自动改文件", detail: "本机 Claude Code 设为自动接受改文件，跑命令仍会先问" },
      }),
    );
    await ui.click("自动改文件");
    assert.equal(menuItem(ui, "请求批准").disabled, true);
    assert.match(menuItem(ui, "请求批准").getAttribute("title") ?? "", /没有这一档/);
    assert.equal(ui.el.querySelectorAll('[aria-checked="true"]').length, 0);
    // 运行中：生成时只显示；空闲时换档要确认「会重开」，确认后先改权限再重开
    let restarts = 0;
    await ui.render(ui.h(ui.Badge, { ...props, editable: false, mode: "ask", note: null, live: { busy: true, onRestart: () => restarts++ } }));
    assert.equal(ui.el.querySelector("button"), null);
    await ui.render(ui.h(ui.Badge, { ...props, editable: false, mode: "ask", note: null, live: { busy: false, onRestart: () => restarts++ } }));
    await ui.click("请求批准");
    await ui.act(async () => menuItem(ui, "帮我批准").click());
    assert.match(String((ui.host.confirms.at(-1) as unknown[])[0]), /要重开一次/);
    assert.deepEqual(picks.at(-1), ["write_tree", "auto"]);
    assert.equal(restarts, 1);
  } finally {
    await ui.close();
  }
});

const status = (over: Record<string, unknown> = {}) => ({
  agentId: "claude-code",
  profileId: "p1",
  model: "glm-5.3",
  launchModel: "glm-5.3",
  cwd: "/tmp",
  running: true,
  ptyId: "pty-1",
  effortSeen: "high",
  modelSeen: null,
  effortOverride: null,
  ...over,
});

test("模型菜单开聊前（方案 1）：左轨换 Agent、配置微卡一键换配置、模型列表与底部星光尘轨同屏呈现", async () => {
  const ui = await mount();
  try {
    const calls: string[] = [];
    const pick = {
      editable: true,
      resumeSessionId: null,
      agentId: "claude-code",
      profileId: "p1",
      model: "",
      profiles: [{ value: "p1", label: "GLM-flash" }, { value: "p2", label: "官方" }],
      models: ["glm-5.3", "glm-5.2"],
      effort: "",
      effortLevels: ["low", "medium", "high"],
      permission: "write_tree",
      permissionMode: null,
      permissionModes: ["ask", "auto", "full"],
      readonlySupported: true,
      permissionNote: null,
    };
    await ui.render(
      ui.h(ui.Menu, {
        kind: "launch",
        pick,
        onAgent: (id: string) => calls.push(`agent:${id}`),
        onProfile: (id: string) => calls.push(`profile:${id}`),
        onModel: (m: string) => calls.push(`model:${m}`),
        onEffort: (l: string) => calls.push(`effort:${l}`),
        onPermission: () => calls.push("permission"),
      }),
    );
    // 芯片：Agent 图标说明哪家 Agent（不再写名字），后面是模型
    assert.ok(ui.el.querySelector('[data-agent-mark][role="img"][aria-label="Claude Code"]'), "Agent 图标带 Agent 名供读屏");
    await ui.click("glm-5.3");
    await waitMenuTick(ui);
    // 方案 1 主屏：左栏纯净 Agent 轨 + 配置微卡带 + 模型能力灰字 + 底部星光尘轨同屏可见
    assert.ok(!ui.el.ownerDocument.activeElement?.hasAttribute("data-beta-hint"), "打开时焦点不落到右上角测试版符号上");
    assert.ok(ui.el.querySelector('nav[aria-label="选择 Agent"]'), "左侧呈现纯净 Agent 图标轨");
    assert.ok(ui.el.querySelector('[data-quick-fav]') && ui.el.querySelector('[data-quick-search]'), "右上角呈现 ★|🔍 合体微胶囊");
    assert.match(ui.el.textContent ?? "", /默认思考强度/);
    assert.match(ui.el.textContent ?? "", /200K · 思考/);
    assert.match(ui.el.textContent ?? "", /128K · 思考 · 看图/);
    const sliderWrap = ui.el.querySelector(".ccode-stardust-slider");
    assert.equal(sliderWrap?.getAttribute("data-effort-tone"), "default");
    const range = ui.el.querySelector<HTMLInputElement>('input[type="range"][aria-label="思考强度"]');
    assert.equal(range?.getAttribute("aria-valuetext"), "默认");
    assert.equal(range?.max, "3", "默认 + low / medium / high 四个刻度");
    // 拖到 high（第 3 格）松手才提交
    await slideEffort(ui, 3);
    assert.deepEqual(calls.at(-1), "effort:high");
    // 配置微卡就在主屏：直接一键换配置，不用再钻二级屏
    await ui.click("官方");
    assert.deepEqual(calls.at(-1), "profile:p2");
    assert.match(ui.el.textContent ?? "", /200K · 思考/, "换完配置仍停在主屏");
    // 开聊前直接同屏选模型，仍停在主屏方便顺手调思考档
    await ui.click("glm-5.2");
    assert.deepEqual(calls.at(-1), "model:glm-5.2");
    assert.ok(ui.el.querySelector('input[type="range"]'), "选完模型仍保留底部思考滑块");
  } finally {
    await ui.close();
  }
});

test("模型菜单接回旧对话（还没发第一句）：不写「接回用」，无接力时隐藏左栏 Agent 轨并提示不能换 Agent", async () => {
  const ui = await mount();
  try {
    await ui.render(
      ui.h(ui.Menu, {
        kind: "launch",
        pick: {
          editable: true,
          resumeSessionId: "s1",
          resumePick: true,
          agentId: "claude-code",
          profileId: "p1",
          model: "glm-5.3",
          profiles: [{ value: "p1", label: "GLM-flash" }, { value: "p2", label: "官方" }],
          models: ["glm-5.3"],
          effort: "",
          effortLevels: ["low", "high"],
          permission: "write_tree",
          permissionMode: null,
          permissionModes: ["ask"],
          readonlySupported: true,
          permissionNote: null,
        },
        onAgent: () => {},
        onProfile: () => {},
        onModel: () => {},
        onEffort: () => {},
        onPermission: () => {},
      }),
    );
    await ui.click("glm-5.3");
    assert.doesNotMatch(ui.el.textContent ?? "", /接回用/);
    assert.doesNotMatch(ui.el.textContent ?? "", /发第一句时/);
    assert.equal(ui.el.querySelector('nav[aria-label="选择 Agent"]'), null, "无接力时不展示左栏别家 Agent");
    assert.match(ui.el.textContent ?? "", /要换 Agent 请新开一段对话/);
    assert.doesNotMatch(ui.el.textContent ?? "", /Codex/, "不列别家 Agent");
    assert.ok(ui.button("官方"), "同家配置微卡直接在主屏可切");
  } finally {
    await ui.close();
  }
});

test("输入区收字（2026-10-23）：框里只有 + 与发送，下面那一行由调用方给；权限平时灰字、切到时同步亮；测试版收进模型菜单", async () => {
  const ui = await mount();
  try {
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async () => null,
        footer: ui.h("div", { "data-testid": "meta" }, "权限 · 项目"),
      }),
    );
    const box = ui.el.querySelector(".ccode-composer-box")!;
    assert.deepEqual(
      Array.from(box.querySelectorAll("button")).map((b) => b.getAttribute("aria-label")),
      ["添加", "语音输入", "发送"],
      "框里只留 +、语音输入与发送",
    );
    const meta = ui.el.querySelector('[data-testid="meta"]')!;
    assert.ok(meta && !box.contains(meta), "那一行画在框外");

    // 权限：完全访问平时灰字，flash 时与输入框细线同一条曲线亮一下
    const badge = {
      agentLabel: "Claude Code",
      permission: "write_tree",
      mode: "full",
      modes: ["ask", "auto", "full"],
      readonlySupported: true,
      note: null,
      editable: true,
    };
    await ui.render(ui.h(ui.Badge, badge));
    const chip = () => ui.button("完全访问");
    assert.match(chip().className, /text-l3/);
    assert.doesNotMatch(chip().className, /caution|ccode-perm-flash/, "常驻不染色");
    await ui.render(ui.h(ui.Badge, { ...badge, flash: true }));
    assert.match(chip().className, /ccode-perm-flash/);

    // 测试版：模型菜单右上角一个提示符号（2026-11-16），悬停就有一句话说明，不再有底部那一行；点它仍进说明与「切到终端」
    let toTerminal = 0;
    await ui.render(
      ui.h(ui.Menu, {
        kind: "runtime",
        status: status(),
        profileModels: ["glm-5.3"],
        modelSwitch: { kind: "direct", command: "/model {model}" },
        effort: null,
        submitCsiU: false,
        onTuiCommand: () => {},
        onOpenTerminal: () => toTerminal++,
      }),
    );
    assert.doesNotMatch(ui.el.textContent ?? "", /测试版/, "芯片上不写测试版");
    await ui.click("glm-5.3");
    assert.doesNotMatch(ui.el.textContent ?? "", /聊天里能做到哪一步/, "底部那一行删掉");
    const hint = ui.el.querySelector<HTMLButtonElement>("[data-beta-hint]");
    assert.ok(hint, "右上角有测试版提示符号");
    assert.match(hint.getAttribute("aria-label") ?? "", /以终端为准/, "一句话说明直接挂在符号上");
    assert.notStrictEqual(hint.ownerDocument.activeElement, hint, "打开菜单时焦点不落到提示符号上（否则一打开就冒提示）");
    await ui.act(async () => hint.click());
    assert.match(ui.el.textContent ?? "", /以终端为准/);
    await ui.click("切到终端");
    assert.equal(toTerminal, 1);
  } finally {
    await ui.close();
  }
});

test("模型菜单运行中：切模型写命令、显示「待确认」，读回后以读回为准；思考分段只写命令", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    const props = {
      kind: "runtime",
      status: status(),
      profileModels: ["glm-5.3", "glm-5.2"],
      modelSwitch: { kind: "direct", command: "/model {model}" },
      effort: { levels: ["low", "medium", "high", "max"], command: "/effort {level}" },
      submitCsiU: false,
      onTuiCommand: (cmd: string) => sent.push(cmd),
    };
    await ui.render(ui.h(ui.Menu, props));
    assert.match(ui.el.textContent ?? "", /glm-5\.3 · high/);
    await ui.click("glm-5.3 · high");
    // 没接「重开接回」时只能写命令：Claude 会把思考档存成默认，底部如实写
    assert.match(ui.el.textContent ?? "", /会把它存成以后的默认/);
    await ui.click("glm-5.2");
    assert.deepEqual(sent, ["/model glm-5.2"]);
    assert.match(ui.el.textContent ?? "", /glm-5\.2 · high待确认/);
    await ui.click("glm-5.2 · high");
    await slideEffort(ui, 3);
    assert.equal(sent.at(-1), "/effort max");
    // 松手后回到真值：中途换档 Claude 会先弹确认，等 CLI 回显才变
    assert.equal(
      ui.el.querySelector('input[type="range"]')?.getAttribute("aria-valuetext"),
      "high",
    );
    await ui.render(ui.h(ui.Menu, { ...props, status: status({ modelSeen: "glm-5.2" }) }));
    assert.doesNotMatch(ui.el.textContent ?? "", /待确认/);
  } finally {
    await ui.close();
  }
});

test("模型菜单运行中：会写回 CLI 全局配置的切换改走重开接回，不写命令；生成中不让换", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    const relaunched: unknown[] = [];
    const props = {
      kind: "runtime",
      status: status(),
      profileModels: ["glm-5.3", "glm-5.2"],
      modelSwitch: { kind: "direct", command: "/model {model}" },
      effort: { levels: ["low", "medium", "high", "max"], command: "/effort {level}" },
      submitCsiU: false,
      onTuiCommand: (cmd: string) => sent.push(cmd),
      onRelaunch: (patch: unknown) => relaunched.push(patch),
    };
    await ui.render(ui.h(ui.Menu, props));
    await ui.click("glm-5.3 · high");
    assert.doesNotMatch(ui.el.textContent ?? "", /不改它的全局配置/);
    await ui.click("glm-5.2");
    assert.deepEqual(relaunched, [{ model: "glm-5.2" }]);
    assert.deepEqual(sent, [], "不写 /model：Claude 会把它存成全局默认");
    await ui.click("glm-5.3 · high");
    await slideEffort(ui, 3);
    assert.deepEqual(relaunched.at(-1), { effort: "max" });
    assert.deepEqual(sent, []);
    // 生成中：重开会打断这一轮，先不让换
    await ui.render(ui.h(ui.Menu, { ...props, status: status({ attention: "working" }) }));
    assert.match(ui.el.textContent ?? "", /正在生成，等这一轮结束再换/);
    assert.equal(ui.button("glm-5.2").disabled, true);
  } finally {
    await ui.close();
  }
});

test("模型菜单运行中：同家其他连接以配置微卡直接平铺，确认后停下按原会话接回；生成中置灰", async () => {
  const ui = await mount();
  try {
    await ui.act(async () =>
      ui.useAppStore.setState({
        profiles: [
          { id: "p1", agent: "claude-code", name: "GLM", models: ["glm-5.3"] },
          { id: "p2", agent: "claude-code", name: "Kimi", models: ["kimi-k3"] },
          { id: "p3", agent: "codex", name: "OpenAI", models: ["gpt-6"] },
          { id: "p4", agent: "claude-code", name: "藏起来的", models: ["x"] },
        ],
        settings: { ...(ui.useAppStore.getState().settings ?? {}), hiddenProfiles: ["p4"] },
      }),
    );
    const switched: string[] = [];
    const props = {
      kind: "runtime",
      status: status({ sessionId: "s1" }),
      profileModels: ["glm-5.3"],
      modelSwitch: { kind: "direct", command: "/model {model}" },
      effort: { levels: ["low", "high"], command: "/effort {level}" },
      submitCsiU: false,
      onTuiCommand: () => {},
      onSwitchConnection: (id: string) => switched.push(id),
    };
    await ui.render(ui.h(ui.Menu, props));
    await ui.click("glm-5.3 · high");
    const text = ui.el.textContent ?? "";
    assert.match(text, /Kimi/);
    assert.doesNotMatch(text, /OpenAI|藏起来的/, "只列同家、没隐藏的连接");
    ui.host.confirmAnswer = true;
    await ui.click("Kimi");
    assert.match(String((ui.host.confirms.at(-1) as unknown[])[0]), /这条连接里没有 glm-5\.3，会改用 kimi-k3/);
    assert.deepEqual(switched, ["p2"]);
    // 生成中：换连接会打断这一轮，配置微卡置灰并提示
    await ui.render(ui.h(ui.Menu, { ...props, busy: true }));
    await ui.click("glm-5.3 · high");
    assert.equal(ui.button("Kimi").disabled, true);
    assert.match(ui.el.textContent ?? "", /正在回复，等这一轮结束再换/);
    // 没传换连接（没有会话可接回）：不展示同家配置切换带
    await ui.render(ui.h(ui.Menu, { ...props, onSwitchConnection: null }));
    assert.equal(ui.el.querySelector('[role="tablist"]'), null);
  } finally {
    await ui.close();
  }
});

test("模型菜单：Agent 停了还能接着聊时，改选「接着聊用」的模型", async () => {
  const ui = await mount();
  try {
    const picked: string[] = [];
    await ui.render(
      ui.h(ui.Menu, {
        kind: "runtime",
        status: status({ running: false, ptyId: null }),
        profileModels: ["glm-5.3"],
        modelSwitch: { kind: "direct", command: "/model {model}" },
        effort: null,
        submitCsiU: false,
        onTuiCommand: () => assert.fail("停了不该写终端"),
        next: {
          models: ["glm-5.3", "glm-5.2"],
          model: "",
          onModel: (m: string) => picked.push(m),
          effortLevels: [],
          effort: "",
          onEffort: () => {},
        },
      }),
    );
    assert.equal(ui.button("glm-5.3").disabled, false);
    await ui.click("glm-5.3");
    assert.match(ui.el.textContent ?? "", /接着聊用/);
    await ui.click("glm-5.2");
    assert.deepEqual(picked, ["glm-5.2"]);
  } finally {
    await ui.close();
  }
});

test("等你决定卡片：照 CLI 原文摆选项，高亮项是风格 A 主题主按钮（最右带键帽），总有「打开终端」；原生模式右上角不放终端去处", async () => {
  const ui = await mount();
  try {
    const hits: string[] = [];
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "menu:Switch model?",
          title: "Switch model?",
          detail: "Your next response will be slower and use more tokens",
          options: [
            { label: "Yes, switch to glm-other", primary: true, onClick: () => hits.push("yes") },
            { label: "No, go back", onClick: () => hits.push("no") },
          ],
        },
        onOpenTerminal: () => hits.push("terminal"),
      }),
    );
    assert.match(ui.el.textContent ?? "", /Switch model\?/);
    const yes = ui.button("Yes, switch to glm-other");
    assert.match(yes.className, /\bbg-cta\b/);
    assert.match(yes.className, /\btext-cta-text\b/);
    // 主按钮在最右：底栏最后一个按钮
    const footerButtons = Array.from(ui.el.querySelectorAll("footer button"));
    assert.equal(footerButtons[footerButtons.length - 1], yes);
    await ui.click("No, go back");
    await ui.click("打开终端");
    assert.deepEqual(hits, ["no", "terminal"]);

    // 纯协议原生模式 + 错误语气：右上角不放去处（2026-11-29 起不出「查看日志」），卡片挂 data-tone="error"
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "approval:native",
          tone: "error",
          title: "Claude Code 要改文件 · a.ts",
          detail: "~/proj/a.ts",
          detailMono: true,
          options: [
            { label: "允许", primary: true, onClick: () => {} },
            { label: "拒绝", tone: "deny", onClick: () => {} },
          ],
        },
        nativeRuntime: true,
        onOpenTerminal: () => {},
      }),
    );
    const section = ui.el.querySelector("section");
    assert.equal(section?.getAttribute("data-tone"), "error");
    const top = Array.from(ui.el.querySelectorAll("header button")).map((b) => b.textContent ?? "");
    assert.equal(top.some((t) => /查看日志|打开终端|露出终端|对不上/.test(t)), false, "纯协议原生卡片右上角不放日志 / 终端入口");
    assert.match(ui.button("拒绝").className, /hover:text-err-text/);
  } finally {
    await ui.close();
  }
});

test("对话里的斜杠命令渲染成一行「命令 → 结果」，不当用户气泡", async () => {
  const ui = await mount();
  try {
    await ui.render(
      ui.h(ui.Conversation, {
        messages: [
          {
            role: "user",
            timestamp: "t1",
            usage: null,
            blocks: [
              { kind: "command", text: "/model glm-5.2", toolName: null },
              { kind: "command_output", text: "Set model to `glm-5.2` and saved as your default", toolName: null },
            ],
          },
          { role: "user", timestamp: "t2", usage: null, blocks: [{ kind: "text", text: "真正的问题", toolName: null }] },
        ],
      }),
    );
    const code = ui.el.querySelector("code");
    assert.equal(code?.textContent, "/model glm-5.2");
    assert.match(ui.el.textContent ?? "", /Set model to/);
    assert.equal(ui.el.querySelectorAll(".bg-chat-bubble").length, 1, "只有真正的问题是气泡");
    assert.doesNotMatch(ui.el.innerHTML, /command-name|local-command-stdout/);

    // 多行命令输出（如 /usage）：等宽可折叠卡片展示，点标题可收起与展开
    await ui.render(
      ui.h(ui.Conversation, {
        messages: [
          {
            role: "user",
            timestamp: "t3",
            usage: null,
            blocks: [
              { kind: "command", text: "/usage", toolName: null },
              {
                kind: "command_output",
                text: "Estimated cost:     $0.0889\nTotal duration (API): 2s\nTotal duration (wall): 23s",
                toolName: null,
              },
            ],
          },
        ],
      }),
    );
    const card = ui.el.querySelector("[data-command-card='1']") as HTMLElement;
    assert.ok(card, "多行斜杠命令结果应渲染为轻量卡片");
    assert.ok(card.querySelector("pre.font-mono"), "命令输出正文应使用等宽字体对齐列");
    const toggle = card.querySelector("button[aria-expanded]") as HTMLButtonElement;
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    await ui.act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(card.querySelector("pre"), null, "折叠后隐藏多行输出正文");
  } finally {
    await ui.close();
  }
});

/** 往受控 textarea 里「打字」：原生 setter + input 事件（React 认 input），光标落在末尾 */
async function typeInto(ui: { el: HTMLElement; act: (fn: () => Promise<void>) => Promise<void> }, text: string) {
  const box = ui.el.querySelector("textarea")!;
  await ui.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(box, text);
    box.setSelectionRange(text.length, text.length);
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  return box;
}

const key = (ui: { el: HTMLElement; act: (fn: () => Promise<void>) => Promise<void> }, k: string) =>
  ui.act(async () => {
    ui.el.querySelector("textarea")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true }));
  });

test("输入框「+」：选文件成文件卡、随消息按路径发出；没有工作目录时不能引用项目文件", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    const props = {
      onSend: async (t: string) => {
        sent.push(t);
        return null;
      },
      cwd: "/proj",
    };
    await ui.render(ui.h(ui.Composer, props));
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    assert.match(ui.el.textContent ?? "", /引用项目文件/);
    await ui.click("文件或图片");
    assert.match(ui.el.textContent ?? "", /报告\.pdf/, "选中的文件显示成文件卡");
    assert.deepEqual(ui.host.pickDirs, ["/proj"], "选择器从工作目录打开（Rust 侧弹，选中的才进读取白名单）");
    await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
    assert.deepEqual(ui.host.pdfThumbs, ["/proj/docs/报告.pdf"], "PDF 要首页缩略图");
    assert.ok(ui.el.querySelector('img[src="data:image/jpeg;base64,AAAA"]'), "PDF 卡带首页缩略图");
    assert.match(ui.el.textContent ?? "", /PDF/, "文件名下写类型");
    await typeInto(ui, "帮我看看");
    // 发送钮是光标块（只有图标），按 aria-label 找
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.deepEqual(sent, ["帮我看看\n/proj/docs/报告.pdf"]);

    await ui.render(ui.h(ui.Composer, { ...props, cwd: null }));
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    assert.equal(ui.button("引用项目文件").disabled, true);
  } finally {
    await ui.close();
  }
});

test("输入框「+ → 引用项目文件」：弹层列最近改过的文件、能搜、可多选，添加后成附件卡随消息发出", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    await ui.render(ui.h(ui.Composer, { onSend: async (t: string) => (sent.push(t), null), cwd: "/proj" }));
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    await ui.click("引用项目文件");
    const dialog = () => ui.el.querySelector('[role="dialog"]');
    assert.ok(dialog(), "点了弹出挑文件的弹层，不再只往输入框插 @");
    assert.equal(ui.el.querySelector("textarea")!.value, "", "输入框不被插 @");
    await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
    const options = () => Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    assert.deepEqual(options().map((o) => o.title), ["figures/cover.png", "data.csv", "notes/a.md"], "最近改过的在前");
    assert.ok(ui.host.imageReads.includes("/proj/figures/cover.png"), "图片带缩略图");
    assert.ok(ui.host.textReads.includes("/proj/notes/a.md"), "文字文件也排成一页纸当缩略图");
    await ui.act(async () => new Promise((r) => setTimeout(r, 20)));
    assert.match(options()[0].textContent ?? "", /figures/, "默认列表，第二行写所在文件夹");
    assert.equal(options().filter((o) => o.querySelector("img")).length, 3, "列表每行也带缩略图（CSV 排成小表）");
    await ui.act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="网格显示"]')!.click());
    assert.equal(options().filter((o) => o.querySelector("img")).length, 3, "换网格看大缩略图");
    assert.equal(ui.button("添加").disabled, true, "没勾不能添加");

    await ui.act(async () => options()[1].click());
    await ui.act(async () => options()[0].click());
    assert.equal(options()[0].getAttribute("aria-selected"), "true");
    await ui.click("添加 2 个");
    // 弹层退场动画 150ms 后才卸载
    await ui.act(async () => new Promise((r) => setTimeout(r, 200)));
    assert.equal(dialog(), null, "添加后弹层收起");
    assert.match(ui.el.textContent ?? "", /data\.csv/, "文件成附件卡");
    assert.ok(ui.el.querySelector('button[aria-label="看图与标注"]'), "图片成缩略卡");
    await typeInto(ui, "看看这两个");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.deepEqual(sent, ["看看这两个\n/proj/data.csv\n/proj/figures/cover.png"], "按勾选顺序随消息发出");

    // 搜索整个项目：文件夹不进列表
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    await ui.click("引用项目文件");
    assert.ok(dialog()!.querySelector('button[aria-label="网格显示"]'), "上次换了网格，再打开仍是列表");
    const search = dialog()!.querySelector<HTMLInputElement>('input[aria-label="搜索项目文件"]')!;
    await ui.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "main");
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await ui.act(async () => new Promise((r) => setTimeout(r, 200)));
    assert.match(options()[0]?.textContent ?? "", /main\.rs/);
  } finally {
    await ui.close();
  }
});

test("输入框单排紧凑结构与长文：框内仅留「+ · 正文 · 发送」无嵌套托槽，控件稳贴框下；聚焦无蓝框；换行不重建框；超出高度给渐隐和「展开」，Esc 收回", async () => {
  const ui = await mount();
  try {
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async () => null,
        cwd: "/proj",
        footer: ui.h(
          "div",
          { "data-composer-footer": "1" },
          ui.h("span", { "data-testid": "perm-slot" }, "完全访问"),
          ui.h("span", { "data-testid": "project-slot" }, "Ccode · main"),
          ui.h("span", { "data-testid": "model-slot" }, "gpt-5"),
        ),
      }),
    );
    const card = ui.el.querySelector(".ccode-composer-box")!;
    assert.equal(card.getAttribute("data-has-dock"), null, "回归单层紧凑输入框，不再套外槽");
    assert.equal(card.querySelector(".ccode-composer-inner"), null, "不再渲染内嵌双层卡");
    assert.ok(card.querySelector(".ccode-composer-row"), "框内保持「+ · 正文 · 发送」单排结构");
    assert.ok(card.querySelector('[data-slot="add"]'), "左侧保留 + 入口");
    assert.ok(card.querySelector('[data-slot="send"]'), "右侧保留发送块");
    const footer = ui.el.querySelector('[data-composer-footer="1"]')!;
    assert.ok(footer, "控件行紧贴在输入框正下方渲染");
    assert.equal(card.contains(footer), false, "控件行位于输入框外下方而非框内");
    assert.match(footer.textContent ?? "", /完全访问.*Ccode · main.*gpt-5/);
    const composerRoot = ui.el.querySelector(".ccode-chat-composer")!;
    assert.match(composerRoot.className, /\bpb-1\.5\b/, "带框下控件行时底留白收敛到 pb-1.5（6px），与左侧底栏操作坞对齐");

    // 聚焦无蓝色边框回归检查（App.css 中所有 .ccode-composer-box:focus-within 块不得引用 --color-cta）
    const appCss = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
    const focusBlocks = appCss.match(/\.ccode-composer-box[^\{]*:focus-within[^\{]*\{[^}]*\}/g) ?? [];
    assert.ok(focusBlocks.length > 0, "应能匹配到输入框聚焦样式块");
    for (const block of focusBlocks) {
      assert.doesNotMatch(block, /--color-cta/, `输入框聚焦不得带主题蓝框：${block}`);
    }

    const box = await typeInto(ui, "一句话");
    await typeInto(ui, "第一行\n第二行");
    assert.equal(ui.el.querySelector("textarea"), box, "不重建输入框（焦点、光标不丢）");
    assert.equal(ui.el.querySelector('button[aria-label="展开输入框"]'), null, "没超出高度不给展开");

    // JSDOM 不做布局：假装内容比框高、停在顶上
    Object.defineProperty(box, "scrollHeight", { configurable: true, get: () => 600 });
    Object.defineProperty(box, "clientHeight", { configurable: true, get: () => 216 });
    await typeInto(ui, "第一行\n第二行\n第三行");
    assert.equal(box.hasAttribute("data-fade-bottom"), true, "下面还有字：下沿渐隐");
    assert.equal(box.hasAttribute("data-fade-top"), false);
    await ui.act(async () => {
      box.dispatchEvent(new window.Event("scroll"));
    });
    assert.equal(box.dataset.scrolling, "1", "滚动时打标、滚动条显出来（同侧栏树，停 0.9 秒摘掉）");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="展开输入框"]')!.click());
    assert.match(box.className, /min-h-/, "展开后至少占一大块高度");
    await key(ui, "Escape");
    assert.ok(ui.el.querySelector('button[aria-label="展开输入框"]'), "Esc 收回原来的高度");
    assert.equal(box.value, "第一行\n第二行\n第三行", "收回不动字");

    Object.defineProperty(box, "scrollHeight", { configurable: true, get: () => 36 });
    Object.defineProperty(box, "clientHeight", { configurable: true, get: () => 36 });
    await typeInto(ui, "");
    assert.equal(ui.el.querySelector('button[aria-label="展开输入框"]'), null, "清空后收起展开按钮");
  } finally {
    await ui.close();
  }
});

test("输入框图片：编辑后重发还原成缩略卡；点图在输入框上方看图标注、消息照常写；意见框编号接进消息", async () => {
  const ui = await mount();
  try {
    const win = ui.el.ownerDocument.defaultView!;
    // JSDOM 不做布局：给显示区和标注层一个尺寸，图按 1000×500 读进来
    Object.defineProperty(win.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
    Object.defineProperty(win.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
    win.SVGElement.prototype.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 768, height: 384, right: 768, bottom: 384, x: 0, y: 0 }) as DOMRect;
    const sent: string[] = [];
    const props = {
      onSend: async (t: string) => {
        sent.push(t);
        return null;
      },
      cwd: "/proj",
      seedInsert: { text: "这张图哪里不对", paths: ["/tmp/ccode/paste-1.png", "/tmp/ccode/paste-2.png"] },
      onSeedConsumed: () => undefined,
    };
    await ui.render(ui.h(ui.Composer, props));
    const box = ui.el.querySelector("textarea")!;
    assert.equal(box.value, "这张图哪里不对", "正文回输入框，路径不当文字塞回去");
    const thumbs = () => ui.el.querySelectorAll<HTMLButtonElement>('button[aria-label="看图与标注"]');
    assert.equal(thumbs().length, 2, "两张图都还原成缩略卡");
    assert.deepEqual(ui.host.imageReads, ["/tmp/ccode/paste-1.png", "/tmp/ccode/paste-2.png"]);

    await ui.act(async () => thumbs()[0].click());
    const stage = () => ui.el.querySelector('[role="region"][aria-label="看图与标注"]');
    assert.ok(stage(), "点缩略图在输入框上方展开看图台");
    assert.equal(ui.el.ownerDocument.querySelector('[role="dialog"]'), null, "不是挡住输入框的弹窗");
    assert.equal(box.disabled, false, "看图时输入框照常能写");
    assert.equal(thumbs()[0].getAttribute("aria-pressed"), "true");

    const img = stage()!.querySelector("img")!;
    Object.defineProperty(img, "naturalWidth", { value: 1000 });
    Object.defineProperty(img, "naturalHeight", { value: 500 });
    await ui.act(async () => img.dispatchEvent(new win.Event("load")));
    await ui.click("意见框");
    const svg = () => stage()!.querySelector<SVGSVGElement>('svg[aria-label="标注"]')!;
    const pointer = (type: string, x: number, y: number) =>
      ui.act(async () => {
        svg().dispatchEvent(new win.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }));
      });
    await pointer("pointerdown", 100, 100);
    await pointer("pointermove", 300, 250);
    await pointer("pointerup", 300, 250);
    assert.equal(box.value, "这张图哪里不对\n① ", "画好意见框，消息末尾另起一行接上 ①");
    assert.ok(svg().querySelector("rect"), "图上出现框");
    assert.ok(thumbs()[0].querySelector('svg[aria-label="已标注"]'), "缩略图上也看得到标注");

    await ui.click("撤销");
    assert.equal(thumbs()[0].querySelector('svg[aria-label="已标注"]'), null, "撤销后标注没了，消息里的字不动");
    assert.equal(box.value, "这张图哪里不对\n① ");

    await ui.act(async () => {
      box.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(stage(), null, "Esc 收起看图台");

    await ui.act(async () => ui.el.querySelectorAll<HTMLButtonElement>('button[aria-label="移除图片"]')[0].click());
    assert.equal(thumbs().length, 1);
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.deepEqual(sent, ["这张图哪里不对\n①\n/tmp/ccode/paste-2.png"], "没标注的图照原路径发，正文 + 一行一个路径");

    ui.host.pickFiles = ["/proj/fig/结果.png"];
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    await ui.click("文件或图片");
    assert.equal(thumbs().length, 1, "选来的图片也出缩略图、能点开");
  } finally {
    await ui.close();
  }
});

test("点对话里的图接着改：图进输入框、直接展开看图台，占位字与常用说法按改图口径", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    const kinds: (string | null)[] = [];
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async (t: string) => (sent.push(t), null),
        cwd: "/proj",
        seedInsert: { text: "", paths: [], edit: "/proj/scratch/puppy.jpg" },
        onSeedConsumed: () => undefined,
        onImagesChange: (k: string | null) => kinds.push(k),
        imageWarning: "glm-5.3 看不了图：带图发出去会报错",
      }),
    );
    assert.equal(kinds.at(-1), null, "没标过的改图不算要模型看图");
    assert.doesNotMatch(ui.el.textContent ?? "", /看不了图/, "也就不出看不了图的提示");
    const stage = () => ui.el.querySelector('[role="region"][aria-label="看图与标注"]');
    assert.ok(stage(), "不用再点缩略图，看图台直接展开");
    assert.deepEqual(ui.host.imageReads, ["/proj/scratch/puppy.jpg"]);
    const box = ui.el.querySelector("textarea")!;
    assert.equal(box.placeholder, "描述修改内容");
    assert.match(stage()!.textContent ?? "", /在下面写怎么改或要问什么/);
    await ui.click("移除背景");
    assert.equal(box.value, "去掉背景，只留主体（透明或纯白底），其余不变", "常用说法写进输入框，不直接发");
    assert.deepEqual(sent, []);
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.deepEqual(sent, ["去掉背景，只留主体（透明或纯白底），其余不变\n原图：/proj/scratch/puppy.jpg"], "没标注就发「原图：」一行（Claude Code 不会当图片附件）");
    assert.equal(stage(), null);
  } finally {
    await ui.close();
  }
});

test("灯箱里点「标注 / 改图」：聊天里看过的图直接借缓存那份进看图台，不重读；发出去后还回去、不释放缓存的地址", async () => {
  const ui = await mount();
  const revoked: string[] = [];
  const realRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => void revoked.push(url);
  try {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const base = internals.invoke;
    internals.invoke = async (command, args) => (command === "read_image_raw" ? new ArrayBuffer(8) : base(command, args));
    const path = "/proj/scratch/puppy.jpg";
    // 聊天图片卡先读过这张（进了缓存）
    const cached: string = await ui.loadImageUrl(path, "/proj");
    assert.equal(ui.cachedImageUrl(path), cached);
    const sent: string[] = [];
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async (t: string) => (sent.push(t), null),
        cwd: "/proj",
        seedInsert: { text: "", paths: [], edit: path },
        onSeedConsumed: () => undefined,
      }),
    );
    const stage = ui.el.querySelector('[role="region"][aria-label="看图与标注"]');
    assert.ok(stage, "同一次渲染就挂出看图台，不等重读");
    assert.deepEqual(ui.host.imageReads, [], "不再走 read_image_bytes 重读一遍");
    assert.equal(stage!.querySelector("img")?.getAttribute("src"), cached, "用的就是缓存里那份");
    assert.doesNotMatch(stage!.className, /ccode-fade/, "不淡入：灯箱淡出时不露出后面的对话");
    await typeInto(ui, "帽子换蓝色");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.deepEqual(sent, [`帽子换蓝色\n原图：${path}`]);
    assert.ok(!revoked.includes(cached), "借来的地址还回去，不释放（聊天里的图卡还在用）");
    assert.equal(ui.cachedImageUrl(path), cached);
  } finally {
    URL.revokeObjectURL = realRevoke;
    await ui.close();
  }
});

test("输入框 @：打 @ 列最近改过的文件，接着打字搜，选中换成相对路径，带空格的加引号", async () => {
  const ui = await mount();
  // 一个字一个字地打：面板只为亲手刚打的 @ 弹
  const typeChars = async (text: string) => {
    for (const ch of text) await typeInto(ui, ui.el.querySelector("textarea")!.value + ch);
  };
  const settle = () =>
    ui.act(async () => {
      await new Promise((r) => setTimeout(r, 220));
    });
  try {
    await ui.render(ui.h(ui.Composer, { onSend: async () => null, cwd: "/proj" }));
    await typeChars("看看 @");
    await settle();
    assert.match(ui.el.textContent ?? "", /最近改过的文件/, "只打了 @ 就列最近改过的文件");
    assert.match(ui.el.textContent ?? "", /cover\.png/);
    await typeChars("ma");
    await settle();
    assert.deepEqual(ui.host.searches.at(-1), { root: "/proj", query: "ma", showHidden: false });
    await ui.click("main.rs");
    assert.equal(ui.el.querySelector("textarea")!.value, "看看 @src/main.rs ");

    await typeInto(ui, "");
    await typeChars("再看 @my");
    await settle();
    await key(ui, "ArrowDown");
    await key(ui, "Enter");
    assert.equal(ui.el.querySelector("textarea")!.value, '再看 @"src/my app.ts" ');

    const before = ui.host.searches.length;
    await typeInto(ui, "粘贴进来的 @ma");
    await settle();
    assert.equal(ui.host.searches.length, before, "粘贴进来的 @ 不搜");
    assert.doesNotMatch(ui.el.textContent ?? "", /main\.rs/, "也不弹面板");

    await typeInto(ui, "");
    await typeChars("@ma ");
    await settle();
    assert.doesNotMatch(ui.el.textContent ?? "", /main\.rs/, "打了空格就当普通 @");
  } finally {
    await ui.close();
  }
});

test("斜杠面板：上半组 Mesa 操作由 Mesa 执行、不写进终端；空输入框按 ↑ 取回上一句", async () => {
  const ui = await mount();
  try {
    const ran: string[] = [];
    const sent: string[] = [];
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async (t: string) => {
          sent.push(t);
          return null;
        },
        agentId: "claude-code",
        recallHistory: ["上一句问题", "更早一句"],
        mesaCommands: [
          { cmd: "/new", label: "新对话", hint: "另开一段", run: () => ran.push("new") },
          { cmd: "/diff", label: "查看改动", hint: "右侧打开改动", run: () => ran.push("diff") },
        ],
      }),
    );
    await typeInto(ui, "/");
    const text = ui.el.textContent ?? "";
    assert.match(text, /Mesa/);
    assert.match(text, /命令（写进终端）/);
    assert.ok(text.indexOf("新对话") < text.indexOf("/compact"), "Mesa 组在上");
    await ui.click("新对话");
    assert.deepEqual(ran, ["new"]);
    assert.deepEqual(sent, [], "Mesa 操作不写终端");
    assert.equal(ui.el.querySelector("textarea")!.value, "");

    await typeInto(ui, "/改动");
    assert.match(ui.el.textContent ?? "", /查看改动/, "中文名也能搜到");
    await key(ui, "Enter");
    assert.deepEqual(ran, ["new", "diff"]);

    await key(ui, "ArrowUp");
    assert.equal(ui.el.querySelector("textarea")!.value, "上一句问题");
    // 接着 ↑ 一路往回，↓ 往回走，走过头清空（2026-10-22）
    await key(ui, "ArrowUp");
    assert.equal(ui.el.querySelector("textarea")!.value, "更早一句");
    await key(ui, "ArrowUp");
    assert.equal(ui.el.querySelector("textarea")!.value, "更早一句", "到头了不动");
    await key(ui, "ArrowDown");
    assert.equal(ui.el.querySelector("textarea")!.value, "上一句问题");
    await key(ui, "ArrowDown");
    assert.equal(ui.el.querySelector("textarea")!.value, "");
  } finally {
    await ui.close();
  }
});

test("常用提示词：「+」里点名字填进输入框、/ 搜得到且回车只填不发；有字时能存成提示词", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async (t: string) => (sent.push(t), null),
        agentId: "claude-code",
      }),
    );
    const add = () => ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    await add();
    await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
    assert.equal(ui.button("把输入框存成提示词").disabled, true, "输入框空着不能存");
    await ui.click("审稿回复");
    const box = ui.el.querySelector("textarea")!;
    assert.equal(box.value, "逐条回复审稿意见，先列原意见再写修改");
    assert.deepEqual(sent, [], "只填进输入框，不发");

    await typeInto(ui, "先说一句");
    await add();
    await ui.click("审稿回复");
    assert.equal(box.value, "先说一句\n逐条回复审稿意见，先列原意见再写修改", "有字时另起一行接上");
    await add();
    assert.equal(ui.button("把输入框存成提示词").disabled, false);
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());

    await typeInto(ui, "/审稿");
    const text = ui.el.textContent ?? "";
    assert.match(text, /提示词（填进输入框，不直接发）/);
    await key(ui, "Enter");
    assert.equal(box.value, "逐条回复审稿意见，先列原意见再写修改", "/ 那段整个换成正文");
    assert.deepEqual(sent, [], "回车选提示词不发送");

    await typeInto(ui, "/");
    const all = ui.el.textContent ?? "";
    assert.ok(all.indexOf("/compact") < all.indexOf("审稿回复"), "提示词排在命令后面，不改原来回车选中谁");
  } finally {
    await ui.close();
  }
});

test("消息悬停操作：用户消息「编辑后重发」，助手消息「从这里分叉」；排队中的气泡标注且不给操作", async () => {
  const ui = await mount();
  try {
    const edits: string[] = [];
    const forks: string[] = [];
    const text = (role: string, t: string, queued = false) => ({
      role,
      timestamp: null,
      usage: null,
      blocks: [{ kind: "text", text: t, toolName: null }],
      ...(queued ? { queued: true } : {}),
    });
    await ui.render(
      ui.h(ui.Conversation, {
        messages: [text("user", "第一问"), text("assistant", "第一答"), text("user", "补一句", true)],
        onEditResend: (t: string) => edits.push(t),
        onForkHere: (t: string) => forks.push(t),
      }),
    );
    const editButtons = Array.from(ui.el.querySelectorAll("button")).filter((b) => b.getAttribute("aria-label") === "编辑后重发");
    assert.equal(editButtons.length, 1, "排队中的那条不给编辑");
    await ui.click("编辑后重发");
    await ui.click("从这里分叉");
    assert.deepEqual(edits, ["第一问"]);
    assert.deepEqual(forks, ["第一答"]);
    assert.match(ui.el.textContent ?? "", /排队中 · 这一轮结束后处理/);

    // 回放页不传回调 = 只有复制
    await ui.render(ui.h(ui.Conversation, { messages: [text("user", "a"), text("assistant", "b")] }));
    assert.doesNotMatch(ui.el.textContent ?? "", /编辑后重发|从这里分叉/);
    assert.equal(ui.el.querySelectorAll('button[aria-label="编辑后重发"], button[aria-label="从这里分叉"]').length, 0);
  } finally {
    await ui.close();
  }
});

test("输入框（2026-10-22）：发送钮是光标块，生成中有字时停止 + 排队；⇧Tab 轮换权限；权限写在框上", async () => {
  const ui = await mount();
  try {
    let cycles = 0;
    let stops = 0;
    const sent: string[] = [];
    const base = {
      onSend: async (t: string) => {
        sent.push(t);
        return null;
      },
      onCyclePermission: () => cycles++,
    };
    await ui.render(ui.h(ui.Composer, { ...base, tone: "full" }));
    assert.equal(ui.el.querySelector(".ccode-composer-box")?.getAttribute("data-tone"), "full");
    assert.equal(
      ui.el.querySelector(".ccode-composer-box")?.hasAttribute("data-tone-flash"),
      false,
      "打开时已是完全访问：细线不亮（只在切换那一下亮）",
    );
    const send = () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    assert.equal(send().getAttribute("data-state"), "empty");
    assert.equal(send().disabled, true);
    await typeInto(ui, "你好");
    assert.equal(send().getAttribute("data-state"), "ready");
    await ui.act(async () => {
      ui.el.querySelector("textarea")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    });
    assert.equal(cycles, 1, "⇧Tab 轮换权限");
    // 生成中：停止钮在，有字时旁边写「排队」并给发送钮
    await ui.render(ui.h(ui.Composer, { ...base, tone: "discuss", running: true, onInterrupt: () => stops++ }));
    assert.equal(ui.el.querySelector(".ccode-composer-box")?.getAttribute("data-tone"), "discuss");
    assert.ok(ui.el.querySelector('button[aria-label="暂停当前生成"]'));
    assert.match(ui.el.textContent ?? "", /排队/);
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="排队发送"]')!.click());
    assert.deepEqual(sent, ["你好"]);
    assert.doesNotMatch(ui.el.textContent ?? "", /排队/, "发出去了、输入框空了就只剩停止钮");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="暂停当前生成"]')!.click());
    assert.equal(stops, 1);
    // 从别的档切到完全访问：细线亮一下（data-tone-flash），过后自己撤掉
    await ui.render(ui.h(ui.Composer, { ...base, tone: "full" }));
    assert.equal(ui.el.querySelector(".ccode-composer-box")?.hasAttribute("data-tone-flash"), true);
    await ui.act(async () => {
      await new Promise((r) => setTimeout(r, 2000));
    });
    assert.equal(ui.el.querySelector(".ccode-composer-box")?.hasAttribute("data-tone-flash"), false, "1.8s 扫光亮完即淡掉，不常驻");
    assert.equal(ui.el.querySelector(".ccode-composer-box")?.getAttribute("data-tone"), "full");
  } finally {
    await ui.close();
  }
});

test("完全访问细线：聊天层给定亮不亮时以它为准，切换对话档位读进来不亮（2026-10-25）", async () => {
  const flashing = (ui: Awaited<ReturnType<typeof mount>>) =>
    ui.el.querySelector(".ccode-composer-box")?.hasAttribute("data-tone-flash");
  const base = { onSend: async () => null };
  const ui = await mount();
  try {
    await ui.render(ui.h(ui.Composer, { ...base, tone: null, toneFlash: false }));
    // 切到一段完全访问的对话：档位从没读到变成 full，但不是人换的档
    await ui.render(ui.h(ui.Composer, { ...base, tone: "full", toneFlash: false }));
    assert.equal(flashing(ui), false, "切换对话不亮");
    // 人亲手切到完全访问：聊天层给 true
    await ui.render(ui.h(ui.Composer, { ...base, tone: "full", toneFlash: true }));
    assert.equal(flashing(ui), true);
  } finally {
    await ui.close();
  }
});

/** 预付钱包账号 + 一条余额：聊天底栏的钱包圆环按它显示 */
function seedWallet(ui: { useAppStore: { setState: (s: unknown) => void } }) {
  ui.useAppStore.setState({
    profiles: [
      {
        id: "p-wallet",
        name: "Zeta",
        agent: "codex",
        accountType: "gateway",
        gatewayId: "gw-zeta",
        hasKey: true,
        noAuth: false,
        models: [],
        defaultModel: null,
        env: {},
      },
    ],
    gateways: [
      {
        id: "gw-zeta",
        name: "Zeta",
        slots: { openai: "https://ent.zetatechs.com/v1" },
      },
    ],
    walletBalanceRows: [
      {
        gatewayId: "gw-zeta",
        gatewayName: "Zeta",
        origin: "https://ent.zetatechs.com",
        account: "u1",
        kind: "newapi",
        ok: true,
        error: null,
        source: "wallet",
        unlimited: false,
        currency: "USD",
        remaining: 9.2,
        used: 40.8,
        total: 50,
        expiresAt: null,
        hasWalletToken: true,
        tokenRemaining: null,
        tokenUsed: null,
        tokenTotal: null,
        tokenUnlimited: true,
        tokenName: null,
        queriedAt: Date.now(),
        fromCache: false,
      },
    ],
  });
}

test("输入框上方光学刻度仪表与 1.8s 沿框完全访问扫光：空态与打字保持素净、悬停上下文/钱包圆环点亮刻度、点击才弹详情", async () => {
  const ui = await mount();
  try {
    seedWallet(ui);

    function Harness({ tone = "full", toneFlash = true }: { tone?: "full" | "discuss" | null; toneFlash?: boolean }) {
      const { preview, showPreview, clearPreview } = ui.useComposerMeterPreview();
      return ui.h(ui.Composer, {
        onSend: async () => null,
        queueTray: ui.h("div", { "data-acp-queue": "1" }, "待发队列 1"),
        tone,
        toneFlash,
        meterPreview: preview,
        footer: ui.h(
          "div",
          null,
          ui.h(ui.ContextRing, {
            showPercent: true,
            ratio: 0.64,
            used: 128000,
            window: 200000,
            agentId: "claude-code",
            onMeterPreview: showPreview,
            onMeterClear: clearPreview,
          }),
          ui.h(ui.ChatQuotaRing, {
            profileId: "p-wallet",
            onMeterPreview: showPreview,
            onMeterClear: clearPreview,
          }),
        ),
      });
    }

    await ui.render(ui.h(Harness, { tone: "full", toneFlash: true }));

    const dock = ui.el.querySelector("[data-composer-aura-dock='1']");
    assert.ok(dock, "渲染光学刻度尺宿主容器");
    assert.equal(dock.getAttribute("data-has-queue"), "true");
    assert.equal(dock.hasAttribute("data-tone-flash"), true);
    assert.ok(dock.querySelector("[data-acp-queue='1']"), "待发队列位于宿主容器内");
    assert.equal(dock.hasAttribute("data-inspecting"), false, "空输入框平时无刻度显示");
    assert.equal(dock.querySelectorAll("[data-aura-ruler='1'] .ccode-vernier-tick").length, 64, "渲染 64 格精密光学刻度");
    assert.ok(dock.querySelector("[data-aura-surge-ring='1']"), "完全访问切档渲染精简沿框扫光");
    assert.equal(dock.querySelector("[data-aura-ruler='1']")?.getAttribute("data-lit-count"), "0", "空态与完全访问扫光时不点亮刻度");

    // 切回常态并在输入框打字：保持干干净净，不再冒出打字随行刻度或隐藏特效胶囊
    await ui.render(ui.h(Harness, { tone: null, toneFlash: false }));
    await typeInto(ui, "帮我把这段实验分析结果做成对比表并检查显著性");
    assert.equal(dock.hasAttribute("data-typing"), false, "打字时不冒出随行刻度");
    assert.equal(dock.hasAttribute("data-inspecting"), false);
    assert.equal(dock.querySelector("[data-aura-ruler='1']")?.getAttribute("data-lit-count"), "0", "打字时不点亮刻度");
    assert.equal(dock.querySelector("[data-aura-close='1']"), null, "不再渲染隐藏特效胶囊");

    // 钱包底栏使用同款圆环（含 2 个 circle 的 MicroRing SVG）而非 Wallet 图标，并带余额文本
    const walletBtn = ui.el.querySelector<HTMLButtonElement>('button[aria-label*="钱包余额"]');
    assert.ok(walletBtn, "渲染钱包余额圆环按钮");
    assert.match(walletBtn.textContent ?? "", /\$9\.20/);
    assert.equal(walletBtn.querySelectorAll("svg circle").length, 2, "钱包底栏改用 MicroRing 圆环展示");

    // 悬停上下文圆环：输入框上方刻度尺按 64% 点亮 41 格、显示读数，且不弹出详情浮层
    const ctxBtn = ui.el.querySelector<HTMLButtonElement>('button[aria-label*="上下文已用 64%"]');
    assert.ok(ctxBtn, "渲染上下文圆环按钮");
    await ui.act(async () => {
      ctxBtn.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    assert.equal(dock.getAttribute("data-inspecting"), "1");
    assert.equal(dock.querySelector("[data-aura-ruler='1']")?.getAttribute("data-lit-count"), "41");
    assert.match(dock.querySelector("[data-aura-hud='1']")?.textContent ?? "", /上下文已用 64%.*128K \/ 200K/);
    assert.equal(document.querySelector('[role="dialog"][aria-label="上下文"]'), null, "悬停不弹上下文详情卡");

    // 点击上下文圆环：弹出详情浮层，同时收起上方悬停读数避免重叠
    await ui.act(async () => ctxBtn.click());
    assert.ok(document.querySelector('[role="dialog"][aria-label="上下文"]'), "点击才展开上下文详情卡");
    assert.equal(dock.hasAttribute("data-inspecting"), false, "点开详情卡时自动收起上方读数");
    await ui.act(async () => ctxBtn.click());
    assert.equal(document.querySelector('[role="dialog"][aria-label="上下文"]'), null, "再次点击收起详情卡");

    // 悬停钱包圆环：上方刻度尺切到预付钱包纯余额与三色状态（未设参考满额时不造假百分比），且不弹出详情卡
    await ui.act(async () => {
      walletBtn.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    assert.equal(dock.getAttribute("data-inspecting"), "1");
    assert.equal(dock.getAttribute("data-meter-kind"), "wallet");
    assert.match(dock.querySelector("[data-aura-hud='1']")?.textContent ?? "", /Zeta 余额 \$9\.20.*余额偏低.*点击可设参考满额/);
    assert.equal(document.querySelector('[role="dialog"][aria-label="当前账号余量详情"]'), null, "悬停不弹钱包详情卡");

    // 点击钱包圆环：弹出钱包详情卡（纯余额模式提示可设参考满额）；切「隐藏金额」后底栏改显状态词而非假百分比
    await ui.act(async () => walletBtn.click());
    const walletDialog = document.querySelector('[role="dialog"][aria-label="当前账号余量详情"]');
    assert.ok(walletDialog, "点击才展开钱包详情卡");
    assert.match(walletDialog.textContent ?? "", /\$9\.20/);
    assert.match(walletDialog.textContent ?? "", /设参考满额/);
    const eyeBtn = walletDialog.querySelector<HTMLButtonElement>('button[aria-label*="隐藏金额"]');
    assert.ok(eyeBtn, "钱包详情卡有切换隐藏金额按钮");
    await ui.act(async () => eyeBtn.click());
    assert.match(walletBtn.textContent ?? "", /余额.*偏低/, "纯余额模式隐藏具体金额后底栏改显状态词，不画假百分比");
    const eyeRestoreBtn = walletDialog.querySelector<HTMLButtonElement>('button[aria-label*="显示余额数字"]');
    assert.ok(eyeRestoreBtn);
    await ui.act(async () => eyeRestoreBtn.click());
    assert.match(walletBtn.textContent ?? "", /\$9\.20/, "切回显示金额后恢复余额数字");
    await ui.act(async () => walletBtn.click());

    // 鼠标移开钱包圆环：恢复完全素净态，不残留刻度点亮
    await ui.act(async () => {
      walletBtn.dispatchEvent(new window.MouseEvent("mouseout", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
    });
    assert.equal(dock.hasAttribute("data-inspecting"), false, "移开圆环后收起上方刻度读数");
    assert.equal(dock.querySelector("[data-aura-ruler='1']")?.getAttribute("data-lit-count"), "0");
  } finally {
    await ui.close();
  }
});

test("刻度尺不残留：圆环的 mouseleave 丢了，指针落到圆环外、点输入框或窗口失焦都会收起；快速划过也不会卡住", async () => {
  const ui = await mount();
  try {
    seedWallet(ui);
    function Harness() {
      const { preview, showPreview, clearPreview } = ui.useComposerMeterPreview();
      return ui.h(ui.Composer, {
        onSend: async () => null,
        meterPreview: preview,
        footer: ui.h(
          "div",
          null,
          ui.h(ui.ContextRing, {
            showPercent: true,
            ratio: 0.64,
            used: 128000,
            window: 200000,
            agentId: "claude-code",
            onMeterPreview: showPreview,
            onMeterClear: clearPreview,
          }),
          ui.h(ui.ChatQuotaRing, { profileId: "p-wallet", onMeterPreview: showPreview, onMeterClear: clearPreview }),
        ),
      });
    }
    await ui.render(ui.h(Harness));
    const dock = ui.el.querySelector("[data-composer-aura-dock='1']")!;
    const input = ui.el.querySelector("textarea")!;
    const shown = () => dock.hasAttribute("data-inspecting");
    const settle = () => new Promise((r) => setTimeout(r, 200));
    const fire = (target: EventTarget, type: string, init: MouseEventInit = {}) =>
      target.dispatchEvent(new window.MouseEvent(type, { bubbles: true, ...init }));

    for (const label of ["上下文已用 64%", "钱包余额"]) {
      const ring = ui.el.querySelector<HTMLButtonElement>(`button[aria-label*="${label}"]`)!;
      const hover = () => ui.act(async () => void fire(ring, "mouseover"));

      // 指针还在圆环里动：读数一直在
      await hover();
      await ui.act(async () => {
        fire(ring.querySelector("svg")!, "pointermove");
        await settle();
      });
      assert.equal(shown(), true, `${label}：指针在圆环内移动不收起`);

      // 以下都不派发 mouseout，模拟移开事件丢失
      for (const [how, leave] of [
        ["指针移到输入框", () => fire(input, "pointermove")],
        ["点输入框", () => fire(input, "pointerdown")],
        ["窗口失焦", () => window.dispatchEvent(new window.Event("blur"))],
      ] as const) {
        await hover();
        assert.equal(shown(), true, `${label}：悬停点亮`);
        await ui.act(async () => {
          leave();
          await settle();
        });
        assert.equal(shown(), false, `${label}：${how}后收起`);
      }

      // 快速划过：刻度尺刚画出来、悬停同步 effect 还没跑，鼠标就已移开
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
      let left = false;
      const observer = new window.MutationObserver(() => {
        if (left || !shown()) return;
        left = true;
        fire(ring, "mouseout");
      });
      observer.observe(dock, { attributes: true, attributeFilter: ["data-inspecting"] });
      fire(ring, "mouseover");
      await settle();
      await settle();
      observer.disconnect();
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
      assert.equal(left, true, `${label}：确实在刚点亮时移开`);
      assert.equal(shown(), false, `${label}：快速划过后不残留`);
    }
  } finally {
    await ui.close();
  }
});

test("模型菜单开聊前：最近在这个项目用过的搭配一点四样一起换；输入框有图时标出看不了图的模型", async () => {
  const ui = await mount();
  try {
    const combos: unknown[] = [];
    const warnings: (string | null)[] = [];
    const pick = {
      editable: true,
      resumeSessionId: null,
      agentId: "claude-code",
      profileId: "p1",
      model: "glm-flash",
      profiles: [{ value: "p1", label: "GLM" }],
      models: ["glm-flash", "glm-5.2"],
      effort: "",
      effortLevels: ["low", "medium", "high"],
      permission: "write_tree",
      permissionMode: null,
      permissionModes: ["ask", "auto", "full"],
      readonlySupported: true,
      permissionNote: null,
      autoNote: null,
      rememberPermission: false,
    };
    const props = {
      kind: "launch",
      pick,
      onAgent: () => {},
      onProfile: () => {},
      onModel: () => {},
      onEffort: () => {},
      onPermission: () => {},
      combosWhere: "Ccode",
      combos: [
        { agentId: "codex", profileId: "cx", model: "gpt-5.5", effort: "medium" },
        // 和当前选择一样的那套不列
        { agentId: "claude-code", profileId: "p1", model: "glm-flash", effort: "" },
      ],
      onCombo: (c: unknown) => combos.push(c),
      imageKind: "plain",
      onImageWarning: (w: string | null) => warnings.push(w),
    };
    await ui.render(ui.h(ui.Menu, props));
    await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
    assert.match(String(warnings.at(-1)), /glm-flash 看不了图：带图发出去会报错.*先移除图片/, "当前模型看不了图：告诉输入框会报错、怎么办");
    // 接着改的图标过：不会报错（标注图按文字行交），只是标注白画
    await ui.render(ui.h(ui.Menu, { ...props, imageKind: "marks" }));
    await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
    assert.match(String(warnings.at(-1)), /glm-flash 看不了图，图上的标注它看不到，只会按你写的字在原图上改/);
    await ui.render(ui.h(ui.Menu, props));
    await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
    await ui.click("glm-flash");
    await waitMenuTick(ui);
    assert.match(ui.el.textContent ?? "", /看不了图/);
    // 做法 A：最近用过收进右上角 ★ 速达抽屉，点一下即显并支持一键四样全换
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>("[data-quick-fav]")!.click());
    const text = ui.el.textContent ?? "";
    assert.match(text, /最近在 Ccode 用过/, "右上 ★ 速达抽屉列出最近搭配");
    // 「最近用过」只剩 Codex 一行：和当前一样的那套不列
    const comboRows = Array.from(ui.el.querySelectorAll('[role="dialog"] [data-agent-mark][role="img"]')).map((m) => m.getAttribute("aria-label"));
    assert.deepEqual(comboRows, ["Codex"], "仅保留不同于当前选择的最近搭配");
    await ui.click("Codex");
    assert.deepEqual(combos, [{ agentId: "codex", profileId: "cx", model: "gpt-5.5", effort: "medium" }]);
  } finally {
    await ui.close();
  }
});

test("项目弹层：能搜、带项目类型与项目默认、编程项目写分支，选了交给标签；随手聊 / 选择文件夹在下面", async () => {
  const ui = await mount();
  try {
    const picks: unknown[] = [];
    let folders = 0;
    let created = 0;
    await ui.render(
      ui.h(ui.Picker, {
        cwd: "/u/code/ccode",
        homeDir: "/u",
        label: "Ccode",
        projects: [
          { path: "/u/code/ccode", name: "Ccode", workMode: "coding", lastOpenedAt: "2026-10-22", createdAt: null },
          { path: "/u/res/gut", name: "肠道菌群综述", workMode: "research", defaultAgent: "codex", lastOpenedAt: "2026-10-21", createdAt: null },
        ],
        recentRepos: [],
        isWindows: false,
        onPick: (p: unknown) => picks.push(p),
        onChooseFolder: () => folders++,
        onNewProject: () => created++,
      }),
    );
    await ui.click("Ccode");
    await ui.act(async () => new Promise((r) => setTimeout(r, 0)));
    const text = ui.el.textContent ?? "";
    assert.match(text, /main/, "编程项目写当前分支");
    assert.match(text, /科研\s*· 默认 Codex/);
    assert.match(text, /随手聊/);
    await ui.click("肠道菌群综述");
    assert.deepEqual(picks.at(-1), { kind: "project", path: "/u/res/gut" });
    await ui.click("Ccode");
    const input = ui.el.querySelector<HTMLInputElement>('input[aria-label="找项目或文件夹"]')!;
    await ui.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "肠道");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.doesNotMatch(ui.el.textContent ?? "", /随手聊/, "搜的时候固定两行对不上就不列");
    await ui.click("选择文件夹");
    assert.equal(folders, 1);
  } finally {
    await ui.close();
  }
});

// Claude 提问表单（tui-ask.ts 同一份实录，横线截短）
const ASK_RULE = "─".repeat(60);
const ASK_SINGLE = [
  ASK_RULE,
  " ☐ 颜色",
  "",
  "红、绿、蓝三种颜色里，你更喜欢哪一种？",
  "",
  "❯ 1. 红",
  "     选择红色",
  "  2. 绿",
  "     选择绿色",
  "  3. 蓝",
  "     选择蓝色",
  "  4. Type something.",
  ASK_RULE,
  "  5. Chat about this",
];

async function fillInput(ui: { el: HTMLElement; act: (fn: () => Promise<void>) => Promise<void> }, label: string, text: string) {
  const box = ui.el.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await ui.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(box, text);
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("Claude 提问卡片：选项名和说明分开竖排，可以自己写答案、先不答；不再写「高亮的是终端默认项」", async () => {
  const ui = await mount();
  try {
    const actions: unknown[] = [];
    let terminal = 0;
    const form = parseClaudeAsk(ASK_SINGLE)!;
    await ui.render(
      ui.h(ui.Decision, {
        decision: { key: "ask", title: "q", options: [], ask: { form, pending: false, onAction: (a: unknown) => actions.push(a) } },
        onOpenTerminal: () => terminal++,
      }),
    );
    const text = ui.el.textContent ?? "";
    assert.match(text, /红、绿、蓝三种颜色里，你更喜欢哪一种？/);
    assert.match(text, /颜色/);
    assert.doesNotMatch(text, /Type something|高亮的是|☐/);
    // 选项名与说明是两段字，不是「红 选择红色」一个按钮
    const second = ui.button("选择绿色");
    assert.equal(second.querySelector("span span")?.textContent, "绿");
    await ui.act(async () => second.click());
    await fillInput(ui, "自己写答案", "紫色");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="就答这个"]')!.click());
    assert.equal(ui.el.querySelector<HTMLInputElement>('input[aria-label="自己写答案"]')!.value, "", "交了就清空");
    await ui.click("先不答，直接聊");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="打开终端"]')!.click());
    assert.deepEqual(actions, [{ kind: "pick", index: 1 }, { kind: "text", text: "紫色" }, { kind: "chat" }]);
    assert.equal(terminal, 1);

    // 刚点过、终端还没换画面：按钮先停用
    await ui.render(
      ui.h(ui.Decision, {
        decision: { key: "ask", title: "q", options: [], ask: { form, pending: true, onAction: (a: unknown) => actions.push(a) } },
        onOpenTerminal: () => {},
      }),
    );
    assert.equal(ui.button("选择红色").disabled, true);
  } finally {
    await ui.close();
  }
});

test("Claude 提问卡片：多选打勾、提交这一题、点题签切题；确认页列出每题答案", async () => {
  const ui = await mount();
  try {
    const actions: unknown[] = [];
    const tabs = "←  ☒ 颜色  ☐ 水果  ✔ Submit  →";
    const lines = [
      ASK_RULE,
      tabs,
      "下面这些水果你平时会吃哪些？",
      "  1. [✔] 苹果",
      "         脆甜，一年四季都有",
      "❯ 2. [ ] 香蕉",
      "         软糯，适合当早餐",
      "  3. [ ] Type something",
      "     Submit",
      ASK_RULE,
      "  4. Chat about this",
    ];
    const at = tabs.indexOf("☐ 水果");
    const form = parseClaudeAsk(lines, (row) =>
      lines[row] === tabs ? [...tabs].map((ch, i) => ({ ch, dim: false, inverse: false, bg: i >= at - 1 && i <= at + 4 })) : [],
    )!;
    const render = (f: typeof form) =>
      ui.render(
        ui.h(ui.Decision, {
          decision: { key: "ask", title: "q", options: [], ask: { form: f, pending: false, onAction: (a: unknown) => actions.push(a) } },
          onOpenTerminal: () => {},
        }),
      );
    await render(form);
    const boxes = Array.from(ui.el.querySelectorAll('[role="checkbox"]'));
    assert.deepEqual(
      boxes.map((b) => b.getAttribute("aria-checked")),
      ["true", "false"],
    );
    await ui.act(async () => (boxes[1] as HTMLButtonElement).click());
    await ui.click("提交这一题");
    // 右上角翻页：第 2 / 2 题，往前翻到第一题；往后翻是确认页
    assert.match(ui.el.textContent ?? "", /2 \/ 2/);
    assert.match(ui.el.textContent ?? "", /水果/, "当前题签是问句上方的小标签");
    const prev = ui.el.querySelector<HTMLButtonElement>('button[aria-label="上一题"]')!;
    assert.equal(ui.el.querySelector<HTMLButtonElement>('button[aria-label="下一题"]')!.disabled, false);
    await ui.act(async () => prev.click());
    assert.deepEqual(actions, [{ kind: "pick", index: 1 }, { kind: "submit" }, { kind: "tab", index: 0 }]);

    actions.length = 0;
    const review = parseClaudeAsk([
      ASK_RULE,
      "←  ☒ 颜色  ☒ 水果  ✔ Submit  →",
      "Review your answers",
      " ● 红、绿、蓝三种颜色里，你更喜欢哪一种？",
      "   → 红",
      " ● 下面这些水果你平时会吃哪些？",
      "   → 苹果",
      "Ready to submit your answers?",
      "❯ 1. Submit answers",
      "  2. Cancel",
    ])!;
    await render(review);
    const text = ui.el.textContent ?? "";
    assert.match(text, /确认提交这些回答？/);
    assert.match(text, /下面这些水果你平时会吃哪些？苹果/);
    await ui.click("提交回答");
    await ui.click("整组不答");
    assert.deepEqual(actions, [{ kind: "confirm" }, { kind: "cancel" }]);
  } finally {
    await ui.close();
  }
});

test("输入框：CLI 猜的下一句空着时灰着显示，Tab 填进来；有字就不显示", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    await ui.render(ui.h(ui.Composer, { onSend: async (t: string) => (sent.push(t), null), suggestion: "再运行一次看看输出" }));
    const box = ui.el.querySelector("textarea")!;
    assert.equal(box.placeholder, "再运行一次看看输出");
    assert.ok(ui.button("填入"));
    await key(ui, "Tab");
    assert.equal(box.value, "再运行一次看看输出");
    assert.ok(!Array.from(ui.el.querySelectorAll("button")).some((b) => b.textContent?.includes("填入")), "填进来后提示收起");
    // 空着按回车不替你发（终端里会直接发出这句猜的话）
    await typeInto(ui, "");
    await key(ui, "Enter");
    assert.deepEqual(sent, []);
    await typeInto(ui, "我自己写");
    assert.notEqual(box.placeholder, "再运行一次看看输出");
  } finally {
    await ui.close();
  }
});

test("输入框：点发送就清空，不等写进终端；发失败把原话放回去，已经接着打的字不覆盖（2026-10-25 用户：发送不够丝滑）", async () => {
  const ui = await mount();
  try {
    let finish: (err: string | null) => void = () => {};
    const sent: string[] = [];
    const onSend = (t: string) => {
      sent.push(t);
      return new Promise<string | null>((resolve) => (finish = resolve));
    };
    await ui.render(ui.h(ui.Composer, { onSend }));
    const box = ui.el.querySelector("textarea")!;
    await typeInto(ui, "第一句");
    await key(ui, "Enter");
    assert.deepEqual(sent, ["第一句"]);
    assert.equal(box.value, "", "写进终端之前就清空");
    await ui.act(async () => finish(null));
    assert.equal(box.value, "");

    // 发失败：框里还空着就放回原话，并显示错误
    await typeInto(ui, "第二句");
    await key(ui, "Enter");
    assert.equal(box.value, "");
    await ui.act(async () => finish("终端已重新启动，这句没有发出，请再发一次"));
    assert.equal(box.value, "第二句");
    assert.ok(ui.el.textContent?.includes("这句没有发出"));

    // 发失败时人已经接着打了字：不覆盖
    await key(ui, "Enter");
    await typeInto(ui, "新写的");
    await ui.act(async () => finish("发送失败：x"));
    assert.equal(box.value, "新写的");
  } finally {
    await ui.close();
  }
});

test("等你决定卡片：焦点在卡片所在的聊天区里按 Ctrl/⌘+Enter = 主按钮；输入框里写了字不抢，焦点在别处不响应", async () => {
  const ui = await mount();
  try {
    const hits: string[] = [];
    await ui.render(
      ui.h("div", { "data-chat-host": "t1" },
        ui.h(ui.Decision, {
          decision: {
            key: "trust",
            title: "启动前要你确认：是否信任这个目录",
            options: [
              { label: "信任此目录", primary: true, onClick: () => hits.push("trust") },
              { label: "不信任，退出", onClick: () => hits.push("exit") },
            ],
          },
          onOpenTerminal: () => {},
        }),
        ui.h("textarea", { "aria-label": "输入" }),
      ),
    );
    const press = (target: Element) =>
      ui.act(async () => {
        target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
      });
    const box = ui.el.querySelector("textarea")!;
    // 主按钮带键帽，次按钮在它左边
    const buttons = Array.from(ui.el.querySelectorAll("footer button")).map((b) => b.textContent);
    assert.deepEqual(buttons, ["不信任，退出", "信任此目录Ctrl ↵"]);
    // 焦点不在这个聊天区：不响应
    await press(document.body);
    assert.deepEqual(hits, []);
    box.focus();
    await press(box);
    assert.deepEqual(hits, ["trust"]);
    // 输入框里有字：那是要发的话，不抢
    box.value = "先问一句";
    await press(box);
    assert.deepEqual(hits, ["trust"]);
  } finally {
    await ui.close();
  }
});

test("等你决定卡片：选项多或很长（Claude 审批菜单）时摆成整行列表，高亮那项序号用风格 A 主题主色并标键帽", async () => {
  const ui = await mount();
  try {
    const hits: number[] = [];
    const labels = ["Yes", "Yes, and don't ask again for echo commands in this project", "No, and tell Claude what to do differently"];
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "menu",
          title: "Do you want to proceed?",
          options: labels.map((label, i) => ({ label, primary: i === 0, onClick: () => hits.push(i) })),
        },
        onOpenTerminal: () => {},
      }),
    );
    assert.equal(ui.el.querySelector("footer"), null, "列表时没有按钮底栏");
    const rows = Array.from(ui.el.querySelectorAll<HTMLButtonElement>('[role="listitem"]'));
    assert.deepEqual(rows.map((r) => r.textContent?.replace(/Ctrl ↵$/, "")), labels.map((l, i) => `${i + 1}${l}`));
    assert.match(rows[0].querySelector("span")!.className, /\bbg-cta\b/);
    assert.match(rows[0].querySelector("span")!.className, /\btext-cta-text\b/);
    await ui.act(async () => rows[2].click());
    assert.deepEqual(hits, [2]);
  } finally {
    await ui.close();
  }
});

test("Claude 方案确认卡：整篇方案、开工几项带权限说明、高亮项是主按钮、写意见 = 接着改方案", async () => {
  const ui = await mount();
  try {
    const picks: unknown[] = [];
    let terminal = 0;
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "plan:x",
          title: "方案写好了，按这个方案开工吗？",
          hint: "开工后这段对话接着按选的那一档走",
          options: [],
          plan: {
            text: "# 方案：写一个探针文件\n\n1. 新建 mesa_probe.txt",
            path: "virtual-spinning-toucan.md",
            go: [
              { label: "按方案开工 · 帮我批准", description: "普通操作直接做，有风险的才问你", primary: true, onClick: () => picks.push(0) },
              { label: "按方案开工 · 请求批准", description: "改文件、跑命令前都先问你", onClick: () => picks.push(1) },
            ],
            others: [],
            onRevise: (text: string) => picks.push(["revise", text]),
          },
        },
        onOpenTerminal: () => terminal++,
      }),
    );
    const text = ui.el.textContent ?? "";
    assert.match(text, /方案写好了，按这个方案开工吗？/);
    assert.match(text, /方案：写一个探针文件/, "方案原文画在卡上");
    assert.match(text, /方案文件：virtual-spinning-toucan\.md/);
    assert.doesNotMatch(text, /Yes, and use auto mode|shift\+tab|"plan"/, "不摆英文原文、不摊参数 JSON");
    // 主按钮在底栏（带 ⌘↵ / Ctrl ↵ 键帽），整行列表里也有它
    const footer = ui.el.querySelector("footer")!;
    assert.match(footer.textContent ?? "", /按方案开工 · 帮我批准/);
    await ui.act(async () => ui.button("改文件、跑命令前都先问你").click());
    await fillInput(ui, "接着改方案：写下要改哪里", "第二步先写测试");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="把意见交回去，它照着改方案"]')!.click());
    assert.equal(ui.el.querySelector<HTMLInputElement>('input[aria-label="接着改方案：写下要改哪里"]')!.value, "", "交了就清空");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="打开终端"]')!.click());
    assert.deepEqual(picks, [1, ["revise", "第二步先写测试"]]);
    assert.equal(terminal, 1);

    // 没有能打字的那一行（「Exit plan mode?」那种）：不出意见框，「先不开工」在底栏
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "plan:y",
          title: "它想结束计划模式，开始动手吗？",
          options: [],
          plan: {
            text: null,
            path: null,
            go: [{ label: "按方案开工 · 请求批准", primary: true, onClick: () => picks.push("go") }],
            others: [{ label: "先不开工", onClick: () => picks.push("stay") }],
            onRevise: null,
          },
        },
        onOpenTerminal: () => {},
      }),
    );
    assert.equal(ui.el.querySelector('input[aria-label="接着改方案：写下要改哪里"]'), null);
    assert.doesNotMatch(ui.el.textContent ?? "", /照终端里显示的抄下来/);
    await ui.click("先不开工");
    assert.deepEqual(picks.slice(2), ["stay"]);

    // 方案是从屏上读的（Kimi / Gemini / CodeBuddy 没有旁路给方案时）：照原样分行，注明只有屏上那一截
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "plan:z",
          title: "方案写好了，按这个方案开工吗？",
          options: [],
          plan: {
            text: "方案：写一个探针文件\n\n1. 新建 mesa_probe.txt",
            fromScreen: true,
            path: null,
            go: [{ label: "按方案开工", description: "权限回到这家 CLI 自己的设置", primary: true, onClick: () => {} }],
            others: [],
            onRevise: () => {},
          },
        },
        onOpenTerminal: () => {},
      }),
    );
    assert.match(ui.el.textContent ?? "", /照终端里显示的抄下来/);
    assert.match(ui.el.textContent ?? "", /权限回到这家 CLI 自己的设置/);
  } finally {
    await ui.close();
  }
});

test("终端在等你：终端原文、数字键 / 方向键 / 回车 / Esc 发给终端，网址做成按钮，要输入时给输入框", async () => {
  const ui = await mount();
  try {
    const keys: string[] = [];
    const links: string[] = [];
    let terminal = 0;
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "wait:x",
          title: "终端在等你：Select login method:",
          hint: "Mesa 认不出这一步，下面是终端原文",
          options: [],
          screen: {
            lines: ["Select login method:", "", "❯ 1. Claude account", "  2. Console account", "  3. 3rd-party platform"],
            live: true,
            numbered: 3,
            links: ["https://claude.com/cai/oauth/authorize?code=true"],
            typeIn: true,
            keys: true,
            esc: true,
            onKey: (k: string) => keys.push(k),
            onOpenLink: (u: string) => links.push(u),
          },
        },
        onOpenTerminal: () => terminal++,
      }),
    );
    const text = ui.el.textContent ?? "";
    assert.match(text, /终端原文 · 实时/);
    assert.match(ui.el.querySelector("pre")!.textContent!, /❯ 1\. Claude account\n  2\. Console account/, "原文照排");
    await ui.click("2");
    await ui.click("↓");
    await ui.click("回车");
    await ui.click("Esc");
    await ui.click("在浏览器打开 · claude.com");
    const input = ui.el.querySelector<HTMLInputElement>("form input")!;
    await ui.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "  abc123  ");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await ui.click("发给终端");
    assert.deepEqual(keys, ["digit:2", "down", "enter", "esc", "text:abc123"]);
    assert.deepEqual(links, ["https://claude.com/cai/oauth/authorize?code=true"]);
    await ui.click("打开终端");
    assert.equal(terminal, 1, "去终端只在卡上由人点");
  } finally {
    await ui.close();
  }
});

test("没能启动：定格的最后几行、不给按键，重新启动是主按钮", async () => {
  const ui = await mount();
  try {
    const hits: string[] = [];
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "launch-failed:127",
          title: "Codex 没能启动",
          detail: "它一启动就退出了（退出码 127）。终端里的最后几行：",
          options: [
            { label: "知道了", onClick: () => hits.push("dismiss") },
            { label: "重新启动", primary: true, onClick: () => hits.push("again") },
          ],
          screen: {
            lines: ["env: node: No such file or directory"],
            live: false,
            numbered: 0,
            links: [],
            typeIn: false,
            keys: false,
            esc: false,
            onKey: () => hits.push("key"),
            onOpenLink: () => {},
          },
        },
        onOpenTerminal: () => {},
      }),
    );
    const text = ui.el.textContent ?? "";
    assert.match(text, /终端原文env: node/);
    assert.doesNotMatch(text, /实时/);
    assert.equal(ui.el.querySelector("form"), null);
    assert.ok(!Array.from(ui.el.querySelectorAll("button")).some((b) => b.textContent === "↑"), "不给方向键");
    await ui.click("重新启动");
    await ui.click("知道了");
    assert.deepEqual(hits, ["again", "dismiss"]);
  } finally {
    await ui.close();
  }
});

test("异常直接展开原始输出，不把后续总结当成通过；重试只填草稿", async () => {
  const ui = await mount();
  try {
    const drafts: string[] = [];
    await ui.render(ui.h(ui.Conversation, { cwd: "/proj", onEditResend: (v: string) => drafts.push(v), messages: [
      {role: "user", timestamp: "1", usage: null, blocks: [{kind: "text", text: "检查", toolName: null}]},
      {role: "assistant", timestamp: "2", usage: null, blocks: [
        {kind: "tool_use", toolName: "Bash", text: '{"command":"npm test","workdir":"/proj"}'},
        {kind: "tool_result", toolName: null, text: "Exit code 1\nmissing fixture"},
        {kind: "text", toolName: null, text: "我已经完成。"},
      ]},
    ]}));
    await ui.click("1 步失败");
    assert.match(ui.el.querySelector('[data-scrolled="1"]')?.textContent ?? "", /missing fixture/);
    assert.doesNotMatch(ui.el.textContent ?? "", /验证通过|已恢复/);
    await ui.click("让它检查后重试");
    assert.equal(drafts.length, 1);
    assert.match(drafts[0], /npm test[\s\S]*missing fixture/);
    assert.match(ui.el.textContent ?? "", /1 步失败/);
  } finally { await ui.close(); }
});

test("引用追问只取当前回复选区，保留来源与范围，不自动发送", async () => {
  const ui = await mount();
  try {
    const quotes: any[] = [];
    await ui.render(ui.h(ui.Conversation, { messages: [{ id: "answer", role: "assistant", timestamp: null, usage: null, blocks: [{kind: "text", text: "前言。重点结论。后记。", toolName: null}] }], onQuote: (quote: unknown) => quotes.push(quote) }));
    const answer = ui.el.querySelector('[data-chat-answer]')!;
    const walker = document.createTreeWalker(answer, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode()!;
    const range = document.createRange(); range.setStart(text, 3); range.setEnd(text, 8);
    window.getSelection()!.addRange(range);
    await ui.click("引用追问");
    assert.equal(quotes[0].text, "重点结论。");
    assert.deepEqual(quotes[0].range, {start: 3, end: 8});
    assert.deepEqual(quotes[0].sourceKeys, ["assistant:id:answer"]);
  } finally { await ui.close(); }
});

test("引用条保持原草稿，发送异常恢复引用，移除引用不改正文；来源失效如实提示", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    const props = { onSend: async (text: string) => { sent.push(text); throw new Error("离线"); }, onLocateQuote: () => false };
    await ui.render(ui.h(ui.Composer, props));
    await typeInto(ui, "原草稿");
    await ui.render(ui.h(ui.Composer, { ...props, seedInsert: {text: "", paths: [], quote: {sourceKeys: ["a"], sourceText: "结论", text: "结论", range: {start: 0, end: 2}}} }));
    assert.equal(ui.el.querySelector("textarea")!.value, "原草稿");
    assert.ok(ui.el.querySelector('[aria-label="引用草稿"]'));
    await ui.click("定位原文");
    assert.match(ui.el.textContent ?? "", /来源暂不可定位/);
    await key(ui, "Enter");
    assert.equal(sent[0], "引用之前的回复：\n> 结论\n\n原草稿");
    assert.equal(ui.el.querySelector("textarea")!.value, "原草稿");
    assert.ok(ui.el.querySelector('[aria-label="引用草稿"]'));
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('[aria-label="移除引用"]')!.click());
    assert.equal(ui.el.querySelector("textarea")!.value, "原草稿");
    assert.equal(ui.el.querySelector('[aria-label="引用草稿"]'), null);
  } finally { await ui.close(); }
});

test("聊天搜索切换命中、分页后留在同一消息，说明范围；关闭和加载只触发对应动作", async () => {
  const ui = await mount();
  try {
    const msg = (id: string, text: string) => ({id, role: "assistant", timestamp: null, usage: null, blocks: [{kind: "text", text, toolName: null}]});
    const focuses: any[] = []; let loads = 0; let closes = 0;
    const props = { request: 1, hasOlder: true, loadingOlder: false, messages: [msg("a", "第一条 test"), msg("b", "第二条 test")], onFocus: (index: number, query: string) => focuses.push([index, query]), onLoadOlder: () => loads++, onClose: () => closes++ };
    await ui.render(ui.h(ui.ChatSearch, props));
    const input = ui.el.querySelector("input")!;
    await ui.act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "test");
      input.dispatchEvent(new window.Event("input", {bubbles: true}));
    });
    assert.deepEqual(focuses.at(-1), [0, "test"]);
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('[aria-label="下一条匹配"]')!.click());
    assert.deepEqual(focuses.at(-1), [1, "test"]);
    await ui.render(ui.h(ui.ChatSearch, {...props, messages: [msg("old", "更早的 test"), ...props.messages]}));
    assert.deepEqual(focuses.at(-1), [2, "test"]);
    assert.match(ui.el.textContent ?? "", /搜索已加载的 3 条消息/);
    await ui.click("加载更早消息继续查找"); assert.equal(loads, 1);
    await ui.act(async () => input.dispatchEvent(new window.KeyboardEvent("keydown", {key: "Escape", bubbles: true})));
    assert.equal(closes, 1);
  } finally { await ui.close(); }
});

test("长对话搜索重新定位已在虚拟窗口外的命中，旧高亮清除，流式更新不重复文字", async () => {
  const ui = await mount();
  try {
    const messages = Array.from({length: 70}, (_, i) => ({id: String(i), role: i % 2 ? "assistant" : "user", timestamp: null, usage: null, blocks: [{kind: "text", text: `消息${i}搜索词`, toolName: null}]}));
    await ui.render(ui.h(ui.Conversation, {messages}));
    await ui.render(ui.h(ui.Conversation, {messages, focusIndex: 1, focusKeywords: ["搜索词"]}));
    assert.match(ui.el.querySelector('[data-search-hit="1"]')?.textContent ?? "", /消息1搜索词/);
    assert.equal(ui.el.querySelectorAll("mark").length, 1);
    await ui.render(ui.h(ui.Conversation, {messages, focusIndex: 69, focusKeywords: ["搜索词"]}));
    assert.match(ui.el.querySelector('[data-search-hit="1"]')?.textContent ?? "", /消息69搜索词/);
    assert.equal(ui.el.querySelectorAll("mark").length, 1);
    const updated = messages.map((message, i) => i === 69 ? {...message, blocks: [{kind: "text", text: "消息69搜索词追加", toolName: null}]} : message);
    await ui.render(ui.h(ui.Conversation, {messages: updated, focusIndex: 69, focusKeywords: ["搜索词"]}));
    const text = ui.el.querySelector('[data-chat-answer]')?.textContent ?? "";
    assert.match(ui.el.querySelector('[data-search-hit="1"]')?.textContent ?? "", /消息69搜索词追加/);
    assert.doesNotMatch(text, /搜索词搜索词/);
  } finally { await ui.close(); }
});

test("发送键：默认 Enter 发送；改成 Ctrl/⌘+Enter 后单按 Enter 不发送，按钮说明跟着变", async () => {
  const ui = await mount();
  const before = ui.useAppStore.getState().settings;
  try {
    const sent: string[] = [];
    let immediate = 0;
    const view = (running: boolean) =>
      ui.h(ui.Composer, {
        running,
        onSend: async (t: string) => { sent.push(t); return null; },
        onImmediateSend: async () => { immediate++; return null; },
      });
    const press = (init: Record<string, unknown>) =>
      ui.act(async () => {
        ui.el.querySelector("textarea")!.dispatchEvent(
          new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
        );
      });
    const title = () => ui.el.querySelector(".ccode-send-block")!.getAttribute("title") ?? "";

    await ui.render(view(false));
    assert.match(title(), /^Enter 发送 · Shift\+Enter 换行$/);
    await typeInto(ui, "第一句");
    await press({});
    assert.equal(sent.length, 1);

    await ui.act(async () => ui.useAppStore.setState({ settings: { ...(before ?? {}), chatSendKey: "mod-enter" } }));
    assert.match(title(), /Enter 发送 · Enter 换行$/);
    await typeInto(ui, "第二句");
    await press({});
    assert.equal(sent.length, 1, "Enter 只换行");
    await press({ ctrlKey: true });
    assert.equal(sent.length, 2);

    await ui.render(view(true));
    await typeInto(ui, "第三句");
    await press({ ctrlKey: true });
    assert.equal(sent.length, 3, "生成中按发送键是排队");
    assert.equal(immediate, 0);
    await typeInto(ui, "第四句");
    await press({ ctrlKey: true, shiftKey: true });
    assert.equal(immediate, 1, "多按一个 Shift 才停下当前这轮");
  } finally {
    await ui.act(async () => ui.useAppStore.setState({ settings: before }));
    await ui.close();
  }
});

test("确认快捷键不抢空搜索框，也不把只有引用的草稿当作空输入批准", async () => {
  const ui = await mount();
  try {
    let approvals = 0;
    await ui.render(ui.h('div', {'data-chat-host': 'active'},
      ui.h(ui.Decision, {decision: {key: 'approval', title: '是否继续', options: [{label: '允许', primary: true, onClick: () => approvals++}]}, onOpenTerminal: () => {}}),
      ui.h('div', {role: 'search'}, ui.h('input', {'aria-label': '搜索'})),
      ui.h(ui.Composer, {onSend: async () => null, seedInsert: {text: '', paths: [], quote: {sourceKeys: ['a'], sourceText: '引用', text: '引用', range: {start: 0, end: 2}}}}),
    ));
    for (const element of [ui.el.querySelector('input')!, ui.el.querySelector('textarea')!]) {
      element.focus();
      await ui.act(async () => element.dispatchEvent(new window.KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})));
    }
    assert.equal(approvals, 0);
  } finally { await ui.close(); }
});

test("搜索同一轮的多条结果时定位各自输出，并展开截断之外的命中", async () => {
  const ui = await mount();
  try {
    const msg = (id: string, blocks: unknown[]) => ({id, role: 'assistant', timestamp: null, usage: null, blocks});
    const messages = [
      {id: 'q', role: 'user', timestamp: null, usage: null, blocks: [{kind: 'text', text: '检查', toolName: null}]},
      msg('call1', [{kind: 'tool_use', toolName: 'Bash', text: '{"command":"npm test"}', callId: '1'}]),
      msg('result1', [{kind: 'tool_result', toolName: null, text: '第一份 needle', callId: '1'}]),
      msg('call2', [{kind: 'tool_use', toolName: 'Bash', text: '{"command":"npm run build"}', callId: '2'}]),
      msg('result2', [{kind: 'tool_result', toolName: null, text: '普通行\n'.repeat(300)+'第二份 needle', callId: '2'}]),
      msg('answer', [{kind: 'text', text: '两份 needle 已记录', toolName: null}]),
    ];
    for (const [index, prefix] of [[2, '第一份'], [4, '第二份'], [5, '两份']] as const) {
      await ui.render(ui.h(ui.Conversation, {messages, focusIndex: index, focusKeywords: ['needle']}));
      const mark = ui.el.querySelector('mark');
      assert.ok(mark);
      assert.match(mark.parentElement?.textContent ?? '', new RegExp(prefix));
    }
  } finally { await ui.close(); }
});

test("生成中发送按钮的可访问名称与真实处理时机一致", async () => {
  const ui = await mount();
  try {
    const props = {running: true, onInterrupt: () => {}, onSend: async () => null};
    await ui.render(ui.h(ui.Composer, {...props, queueHint: {label: '下一步交给它', title: '下一步处理'}}));
    await typeInto(ui, '补充');
    assert.ok(ui.el.querySelector('button[aria-label="下一步交给它"]'));
    await ui.render(ui.h(ui.Composer, {...props, queueHint: {label: '发送', title: '由 AI 决定时机'}}));
    assert.ok(ui.el.querySelector('button[aria-label="发送"]'));
    assert.equal(ui.el.querySelector('button[aria-label="排队发送"]'), null);
  } finally { await ui.close(); }
});


test("不能持续回读权限的 CLI：运行中明确标为已选，启动前仍直接显示档位", async () => {
  const ui = await mount();
  const props = { agentLabel: "Codex", agentId: "codex", permission: "write_tree", mode: "ask",
    modes: ["ask", "full"], readonlySupported: true, note: null, editable: false };
  try {
    await ui.render(ui.h(ui.Badge, { ...props, live: { busy: true, onRestart: () => {} } }));
    assert.match(ui.el.textContent ?? "", /已选 · 请求批准/);
    assert.match(ui.el.querySelector("[title]")?.getAttribute("title") ?? "", /以终端显示为准/);
    await ui.render(ui.h(ui.Badge, props));
    assert.doesNotMatch(ui.el.textContent ?? "", /已选/);
    await ui.render(ui.h(ui.Badge, { ...props, agentId: "claude-code", live: { busy: true, onRestart: () => {} } }));
    assert.doesNotMatch(ui.el.textContent ?? "", /已选/);
  } finally { await ui.close(); }
});

test("Antigravity 运行中切思考档：官方空模型列表仍能读到 combo_surface，且未设初档时滑块首档（low）可直接选中", async () => {
  const ui = await mount();
  try {
    const prevInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (command: string, args?: unknown) => {
      if (command === "combo_surface") {
        return {
          showNativeEffort: false,
          effortLevels: ["low", "medium", "high", "xhigh"],
          launchEffort: null,
          thinking: true,
          mixedModelsNote: null,
          injectEffortAllowed: true,
        };
      }
      return prevInvoke(command, args);
    };
    const relaunched: unknown[] = [];
    await ui.render(
      ui.h(ui.Menu, {
        kind: "runtime",
        status: {
          ...status({ agentId: "agy", model: null, modelSeen: null, effortSeen: null, effortOverride: null }),
          profileId: "p-agy-official",
        },
        profileModels: [],
        modelSwitch: { kind: "direct", command: "/model {model}" },
        effort: null,
        submitCsiU: false,
        onTuiCommand: () => {},
        onRelaunch: (patch: unknown) => relaunched.push(patch),
      }),
    );
    await ui.click("模型 · 默认");
    assert.match(ui.el.textContent ?? "", /默认思考强度/);
    await slideEffort(ui, 0);
    assert.deepEqual(relaunched, [{ effort: "low" }]);
    await slideEffort(ui, 3);
    assert.deepEqual(relaunched, [{ effort: "low" }, { effort: "xhigh" }]);
  } finally {
    await ui.close();
  }
});

test("模型菜单左轨与配置微卡：已装 Agent 在左轨无冗余 title、未装带提示可展开、官方配置卡显示 CLI 登录", async () => {
  const ui = await mount();
  try {
    ui.useAppStore.setState({
      agents: [
        { id: "cursor", binaryPath: "/usr/local/bin/cursor-agent", version: "1.0.0", modelSwitch: null, effort: null, permissionModes: [], readonlySupported: false },
        { id: "agy", binaryPath: null, version: null, modelSwitch: null, effort: null, permissionModes: [], readonlySupported: false },
      ],
      profiles: [
        { id: "p-gem", name: "Gemini", agent: "agy", accountType: "api_key", models: ["gemini-4-carbon"], gatewayId: "g1" },
        { id: "p-off", name: "官方账号", agent: "agy", accountType: "official", models: [], gatewayId: null },
      ],
    });
    await ui.render(
      ui.h(ui.Menu, {
        kind: "launch",
        pick: {
          editable: true,
          resumeSessionId: null,
          agentId: "agy",
          profileId: "p-gem",
          model: "gemini-4-carbon",
          profiles: [
            { value: "p-gem", label: "Gemini" },
            { value: "p-off", label: "官方账号" },
          ],
          models: ["gemini-4-carbon"],
          effort: "",
          effortLevels: [],
          permission: "write_tree",
          permissionMode: null,
          permissionModes: [],
          readonlySupported: false,
          permissionNote: null,
          observedTier: null,
          autoNote: null,
          rememberPermission: false,
        },
        onAgent: () => {},
        onProfile: () => {},
        onModel: () => {},
        onEffort: () => {},
        onPermission: () => {},
      }),
    );
    await ui.click("gemini-4-carbon");
    const dialog = ui.el.querySelector('[role="dialog"]')!;
    assert.ok(dialog.className.includes("w-[28.25rem]"), "左轨双区采用宽屏舒适尺寸");
    const cursorBtn = dialog.querySelector<HTMLButtonElement>('button[data-rail-agent="cursor"]')!;
    assert.ok(cursorBtn, "左轨列出已安装的 Cursor");
    assert.equal(cursorBtn.getAttribute("title"), null, "已安装 Agent 不再弹冗余原生 title 遮挡");
    assert.ok(cursorBtn.querySelector('[data-agent-mark][aria-hidden="true"]'), "带装饰性 Agent 图标");
    const agyBtn = dialog.querySelector<HTMLButtonElement>('button[data-rail-agent="agy"]')!;
    assert.match(agyBtn.getAttribute("title") ?? "", /本机还没装/);
    assert.match(dialog.textContent ?? "", /CLI 登录/, "官方账号配置微卡显示 CLI 登录副标");
    // 展开底部「···」露出其余未安装 Agent
    const moreBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="展开其余 Agent"]')!;
    assert.ok(moreBtn, "未安装且无配置的 Agent 收在底部 ···");
    await ui.act(async () => moreBtn.click());
    assert.ok(dialog.querySelector('button[data-rail-agent="grok"]'), "展开后可见其余未安装 Agent");
  } finally {
    await ui.close();
  }
});

test("Codex 运行中按当前生效模型动态刷新思考档表，并支持切到 max", async () => {
  const ui = await mount();
  try {
    ui.useAppStore.setState({
      agents: [
        {
          id: "codex",
          binaryPath: "/usr/local/bin/codex",
          version: "0.170.0",
          modelSwitch: { kind: "picker", command: "/model" },
          effort: null,
          permissionModes: [],
          readonlySupported: true,
        },
      ],
    });
    const prevInvoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke = async (command: string, args?: unknown) => {
      if (command === "combo_surface") {
        const model = (args as { model?: string | null } | undefined)?.model ?? "";
        const effortLevels = model.includes("6.2-sol")
          ? ["low", "medium", "high", "xhigh", "max"]
          : ["low", "medium", "high", "xhigh"];
        return {
          showNativeEffort: false,
          effortLevels,
          launchEffort: null,
          thinking: true,
          mixedModelsNote: null,
          injectEffortAllowed: true,
        };
      }
      return prevInvoke(command, args);
    };
    const sent: string[] = [];
    await ui.render(
      ui.h(ui.Menu, {
        kind: "runtime",
        status: {
          ...status({ agentId: "codex", model: "gpt-5.5", modelSeen: "gpt-6.2-sol", effortSeen: "low" }),
          profileId: "p-codex",
        },
        profileModels: ["gpt-5.5", "gpt-6.2-sol"],
        modelSwitch: { kind: "picker", command: "/model" },
        effort: null,
        submitCsiU: false,
        onTuiCommand: (cmd: string) => sent.push(cmd),
      }),
    );
    await ui.click("gpt-6.2-sol · low");
    await slideEffort(ui, 4);
    assert.deepEqual(sent, ["/model --reasoning max"]);
  } finally {
    await ui.close();
  }
});

test("出图模式：胶囊挂在输入框「+」旁边、占位字换成描述画面；发出去前面加点名模型那一行，拦下时不发", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    const saids: string[] = [];
    const toggles: boolean[] = [];
    let blocked: string | null = null;
    const imageGen = (on: boolean) => ({
      on,
      model: "gpt-image-2.5",
      setOn: (v: boolean) => toggles.push(v),
      onEditImage: () => toggles.push(true),
      pill: ui.h("span", { "data-testid": "image-pill" }, "gpt-image-2.5"),
      issue: blocked ? ui.h("p", { "data-testid": "image-issue" }, blocked) : null,
      directive: (_text: string, edit: boolean) =>
        blocked
          ? { error: blocked }
          : { line: `使用 image-gen 技能${edit ? "改图" : "出图"}（出图模型 gpt-image-2.5，用 $MESA_IMAGE_TOOL 出图工具）：` },
      onSent: (said: string) => saids.push(said),
    });
    const props = { onSend: async (t: string) => (sent.push(t), null), cwd: "/proj" };

    // 没开：不挂胶囊，「+」里是「画图」
    await ui.render(ui.h(ui.Composer, { ...props, imageGen: imageGen(false) }));
    assert.equal(ui.el.querySelector('[data-testid="image-pill"]'), null);
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    await ui.click("画图");
    assert.deepEqual(toggles, [true], "「+ → 画图」打开出图模式");

    // 开着：胶囊在、占位字换成描述画面、「+」里换成「退出画图」
    await ui.render(ui.h(ui.Composer, { ...props, imageGen: imageGen(true) }));
    const pill = ui.el.querySelector('[data-testid="image-pill"]');
    assert.ok(pill, "出图胶囊挂进输入框");
    assert.ok(pill!.closest('[data-slot="add"]'), "在「+」那一格里，不在框上方另起一条");
    assert.ok(pill!.closest(".ccode-composer-box"), "在输入框里面");
    assert.match(ui.el.querySelector("textarea")!.placeholder, /描述想要的画面/);
    await typeInto(ui, "组会封面，一排试管");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.deepEqual(sent, ["使用 image-gen 技能出图（出图模型 gpt-image-2.5，用 $MESA_IMAGE_TOOL 出图工具）：\n组会封面，一排试管"]);
    assert.deepEqual(saids, ["组会封面，一排试管"], "发出去后把人写的那句交回去（没调用出图工具时放回输入框用）");

    // 拦下（没模型）：不发、字留在框里、说原因
    blocked = "还没选出图模型";
    await typeInto(ui, "再来一张");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.equal(sent.length, 1, "拦下不发");
    assert.equal(ui.el.querySelector("textarea")!.value, "再来一张");
    assert.match(ui.el.textContent ?? "", /还没选出图模型/);

    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="添加"]')!.click());
    await ui.click("退出画图");
    assert.deepEqual(toggles, [true, false]);
  } finally {
    await ui.close();
  }
});

test("模型菜单说明页：正常原生隐藏常驻图标、仅兼容模式或新版 CLI 显示 Info 图标（2026-12-01）", async () => {
  const ui = await mount();
  try {
    const props = {
      kind: "runtime",
      status: status({ agentId: "codex", model: "gpt-5.3" }),
      profileModels: ["gpt-5.3"],
      modelSwitch: { kind: "direct", command: "/model {model}" },
      effort: null,
      submitCsiU: false,
      onTuiCommand: () => {},
    };
    const openNotes = async () => {
      await ui.click("gpt-5.3");
      const hint = ui.el.querySelector<HTMLButtonElement>("[data-beta-hint]");
      assert.ok(hint);
      assert.ok(hint.querySelector("svg.lucide-info"), "说明图标统一使用 Info，不用烧瓶");
      assert.equal(hint.querySelector("svg.lucide-flask-conical"), null);
      await ui.act(async () => hint.click());
    };
    // 兼容模式：保留「聊天是测试版」，用中性 Info 图标（不再用烧瓶），不再展示每对话原生模式开关
    await ui.render(ui.h(ui.Menu, { ...props, native: { on: false, onToggle: () => {} } }));
    await openNotes();
    assert.match(ui.el.textContent ?? "", /聊天是测试版/);
    assert.doesNotMatch(ui.el.textContent ?? "", /通常能力|要回终端做的|从终端整理出来/);
    assert.match(ui.el.textContent ?? "", /以终端为准；.*要回终端。/);
    assert.equal(ui.el.querySelector('[role="switch"][aria-label="原生模式"]'), null);
    await ui.close();

    // 正常原生开启（未超核对版本）时：右上角不再常驻说明图标
    const ui2 = await mount();
    try {
      await ui2.render(
        ui2.h(ui2.Menu, {
          ...props,
          status: status({ agentId: "claude-code", model: "claude-sonnet-4-5" }),
          profileModels: ["claude-sonnet-4-5"],
          native: { on: true, onToggle: () => {} },
          onOpenTerminal: () => {},
        }),
      );
      await ui2.click("claude-sonnet-4-5");
      assert.equal(ui2.el.querySelector("[data-beta-hint]"), null, "正常原生聊天不显示右上角说明图标");
    } finally {
      await ui2.close();
    }

    // 原生模式 + 本机 CLI 新于核对版本时：显示带点 Info 图标，点开可见版本提醒与「改用终端模式打开」
    const ui3 = await mount();
    try {
      ui3.host.verifiedAdvanced = { "claude-code": "2.0.0" };
      ui3.useAppStore.setState({
        agents: [{ id: "claude-code", installed: true, version: "2.1.0" }],
      });
      await ui3.render(
        ui3.h(ui3.Menu, {
          ...props,
          status: status({ agentId: "claude-code", model: "claude-sonnet-4-5" }),
          profileModels: ["claude-sonnet-4-5"],
          native: { on: true, onToggle: () => {} },
          onOpenTerminal: () => {},
        }),
      );
      await ui3.click("claude-sonnet-4-5");
      const hint = ui3.el.querySelector<HTMLButtonElement>("[data-beta-hint]");
      assert.ok(hint, "本机 CLI 新于核对版本时显示说明图标");
      assert.ok(hint.querySelector("svg.lucide-info"), "统一用 Info 图标");
      await ui3.act(async () => hint.click());
      assert.match(ui3.el.textContent ?? "", /原生聊天/);
      assert.doesNotMatch(ui3.el.textContent ?? "", /测试版/);
      assert.match(ui3.el.textContent ?? "", /比 Mesa 核对过的 2\.0\.0 新/);
      assert.doesNotMatch(ui3.el.textContent ?? "", /运行日志/);
      assert.ok(Array.from(ui3.el.querySelectorAll("button")).some((b) => b.textContent?.trim() === "改用终端模式打开"));
      assert.doesNotMatch(ui3.el.textContent ?? "", /切到终端/);
      assert.equal(ui3.el.querySelector('[role="switch"]'), null);
    } finally {
      await ui3.close();
    }
  } catch (e) {
    await ui.close().catch(() => {});
    throw e;
  }
});

test("原生模式的纯协议运行时（Kimi）：换模型停下按会话接回，不往终端里打 /model（2026-11-26）", async () => {
  const ui = await mount();
  try {
    const sent: string[] = [];
    const relaunched: unknown[] = [];
    const props = {
      kind: "runtime",
      status: status({ agentId: "kimi", model: "glm-5.3", launchModel: "glm-5.3", nativeRuntime: true }),
      profileModels: ["glm-5.3", "glm-5.2"],
      modelSwitch: { kind: "direct", command: "/model {model}" },
      effort: null,
      submitCsiU: true,
      onTuiCommand: (cmd: string) => sent.push(cmd),
      onRelaunch: (patch: unknown) => relaunched.push(patch),
    };
    await ui.render(ui.h(ui.Menu, props));
    await ui.click("glm-5.3");
    await ui.click("glm-5.2");
    assert.deepEqual(relaunched, [{ model: "glm-5.2" }]);
    assert.deepEqual(sent, [], "没有终端界面可打命令");
    // 终端模式的 Kimi 照旧打命令
    await ui.render(ui.h(ui.Menu, { ...props, status: status({ agentId: "kimi", model: "glm-5.3", launchModel: "glm-5.3" }) }));
    await ui.click("glm-5.3");
    await ui.click("glm-5.2");
    assert.equal(sent.length, 1);
  } finally {
    await ui.close();
  }
});

test("原生模式原地热切模型与思考档：通道支持时走 onInlineSwitch 不重启，不在表内的模型回退重开", async () => {
  const ui = await mount();
  try {
    const inlineCalls: unknown[] = [];
    const relaunched: unknown[] = [];
    const channel = {
      tabId: "t1",
      agent: "qwen",
      kind: "acp",
      connection: "connected",
      sessionId: "s1",
      transcriptPath: null,
      sessionSeq: 0,
      sessionSource: null,
      turn: null,
      approval: null,
      liveText: null,
      notice: null,
      activity: null,
      thinking: null,
      nativeConfig: {
        model: "qwen3-coder-plus",
        models: ["qwen3-coder-plus", "qwen3-max"],
        canSetModel: true,
        effort: "medium",
        effortOptions: ["none", "low", "medium", "high"],
        canSetEffort: true,
      },
    };
    const props = {
      kind: "runtime",
      channel,
      status: status({ agentId: "qwen", model: "qwen3-coder-plus", launchModel: "qwen3-coder-plus", nativeRuntime: true }),
      profileModels: ["qwen3-coder-plus", "qwen3-max", "custom-gw-model"],
      modelSwitch: { kind: "direct", command: "/model {model}" },
      effort: null,
      submitCsiU: false,
      onTuiCommand: () => {
        throw new Error("原生模式不应向终端打命令");
      },
      onRelaunch: (patch: unknown) => relaunched.push(patch),
      onInlineSwitch: (patch: unknown) => {
        inlineCalls.push(patch);
      },
    };
    await ui.render(ui.h(ui.Menu, props));
    await ui.click("qwen3-coder-plus");
    // 在原生可选列表内：原地热切，不重开
    await ui.click("qwen3-max");
    assert.deepEqual(inlineCalls, [{ model: "qwen3-max" }]);
    assert.deepEqual(relaunched, []);

    // 不在原生可选列表内的自定义网关模型：平滑回退到重开接回
    await ui.click("qwen3-coder-plus");
    await ui.click("custom-gw-model");
    assert.deepEqual(relaunched, [{ model: "custom-gw-model" }]);
  } finally {
    await ui.close();
  }
});

test("审批卡（2026-11-29 参照成熟客户端）：风险写在命令上面；点了就锁住、底栏换成一行回执", async () => {
  const ui = await mount();
  try {
    const hits: string[] = [];
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "channel:r1",
          title: "Kimi 要运行一条命令",
          preview: { kind: "command", text: "rm -rf data/raw" },
          risk: ["会删除文件，删掉后不能撤销"],
          lockOnReply: true,
          options: [
            { label: "允许", primary: true, receipt: "已允许这一次，等它接着做", onClick: () => hits.push("allow") },
            { label: "拒绝", tone: "deny", receipt: "已拒绝，它会换个办法", onClick: () => hits.push("deny") },
          ],
        },
        onOpenTerminal: () => {},
      }),
    );
    const risk = ui.el.querySelector('[aria-label="风险提示"]');
    assert.ok(risk, "有风险提示");
    assert.match(risk!.textContent ?? "", /会删除文件，删掉后不能撤销/);
    // 风险在命令预览前面：先看到风险再看命令
    const html = ui.el.innerHTML;
    assert.ok(html.indexOf("风险提示") < html.indexOf("rm -rf data/raw"), "风险写在预览上面");
    await ui.click("允许");
    assert.deepEqual(hits, ["allow"]);
    const footer = ui.el.querySelector("footer")!;
    assert.match(footer.textContent ?? "", /已允许这一次，等它接着做/);
    assert.equal(footer.querySelectorAll("button").length, 0, "点过之后按钮收起，不能连点");
    assert.equal(ui.el.querySelector("section")!.getAttribute("aria-busy"), "true");
    // 通道收掉这一问、来了下一问（换 key）：新卡照常可点
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "channel:r2",
          title: "Kimi 要运行一条命令",
          lockOnReply: true,
          options: [{ label: "允许", primary: true, onClick: () => hits.push("allow2") }],
        },
        onOpenTerminal: () => {},
      }),
    );
    assert.equal(ui.el.querySelector('[aria-label="风险提示"]'), null, "没风险不出提示");
    await ui.click("允许");
    assert.deepEqual(hits, ["allow", "allow2"]);
    assert.match(ui.el.querySelector("footer")!.textContent ?? "", /已选「允许」/, "没给回执说法时照选项名写");
  } finally {
    await ui.close();
  }
});

test("提问卡：多题写明还剩几题没答、选项标序号且数字键可选；确认页点一题回去改，没答的标出来", async () => {
  const ui = await mount();
  try {
    const qs: NativeQuestion[] = [
      { question: "用哪种检验？", header: "检验", multiSelect: false, options: [{ label: "t 检验", description: "两组均值" }, { label: "Mann-Whitney", description: null }] },
      { question: "要不要做多重比较校正？", header: "校正", multiSelect: false, options: [{ label: "要", description: null }, { label: "不要", description: null }] },
    ];
    const actions: unknown[] = [];
    const st = initialNativeAsk(qs);
    await ui.render(
      ui.h(ui.Decision, {
        decision: { key: "ask", title: "Claude Code 在问你", options: [], ask: { form: nativeAskForm(qs, st), pending: false, onAction: (a: unknown) => actions.push(a) } },
        onOpenTerminal: () => {},
      }),
    );
    const text = ui.el.textContent ?? "";
    assert.match(text, /还有 2 题没答/);
    assert.match(text, /按序号选，也可以在下面的输入框里写答案/);
    const rows = Array.from(ui.el.querySelectorAll<HTMLButtonElement>('[role="listitem"]'));
    assert.deepEqual(rows.map((r) => r.querySelector("kbd")?.textContent), ["1", "2"], "每项行尾标序号");
    // 焦点在卡上时按 2 = 选第二项；焦点在「自己写」输入框里时数字是要写的字，不抢
    rows[0].focus();
    await ui.act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "2", bubbles: true }));
    });
    assert.deepEqual(actions, [{ kind: "pick", index: 1 }]);
    ui.el.querySelector<HTMLInputElement>('input[aria-label="自己写答案"]')!.focus();
    await ui.act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "1", bubbles: true }));
    });
    assert.equal(actions.length, 1, "输入框里打数字不当选项");

    // 确认页：答了第一题、第二题空着
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "ask",
          title: "Claude Code 在问你",
          options: [],
          ask: { form: nativeAskForm(qs, { current: 2, picks: [["t 检验"], []], free: [null, null] }), pending: false, onAction: (a: unknown) => actions.push(a) },
        },
        onOpenTerminal: () => {},
      }),
    );
    const review = ui.el.textContent ?? "";
    assert.match(review, /还有题没答，没答的会空着交上去/);
    assert.match(review, /没答 · 点这里去答/);
    assert.match(review, /点一题回去改/);
    await ui.click("要不要做多重比较校正？");
    assert.deepEqual(actions.at(-1), { kind: "tab", index: 1 }, "点那一题回去答");
    await ui.click("提交回答");
    assert.deepEqual(actions.at(-1), { kind: "confirm" });

    // Codex requestUserInput：纯选择题（allowFree=false）隐藏自由输入框；敏感题（secret=true）渲染 password 输入框且确认页掩码
    const codexQs: NativeQuestion[] = [
      {
        id: "lang",
        question: "目标语言？",
        header: "语言",
        multiSelect: false,
        allowFree: false,
        secret: false,
        options: [{ label: "Python", description: null }, { label: "TS", description: null }],
      },
      {
        id: "tok",
        question: "推送密钥",
        header: "密钥",
        multiSelect: false,
        allowFree: true,
        secret: true,
        options: [],
      },
    ];
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "codex-ask-0",
          title: "Codex 在问你",
          options: [],
          ask: { form: nativeAskForm(codexQs, initialNativeAsk(codexQs)), pending: false, onAction: () => {} },
        },
        onOpenTerminal: () => {},
      }),
    );
    assert.equal(ui.el.querySelector("input"), null, "纯选择题不应渲染自由输入框");
    assert.match(ui.el.textContent ?? "", /点选或按序号选择/);

    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "codex-ask-1",
          title: "Codex 在问你",
          options: [],
          ask: { form: nativeAskForm(codexQs, { current: 1, picks: [["Python"], []], free: [null, null] }), pending: false, onAction: () => {} },
        },
        onOpenTerminal: () => {},
      }),
    );
    const pwd = ui.el.querySelector<HTMLInputElement>('input[type="password"]');
    assert.ok(pwd, "敏感输入题应渲染 password 类型输入框");
    assert.match(ui.el.textContent ?? "", /请在上方掩码输入框中填写/);

    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "codex-ask-review",
          title: "Codex 在问你",
          options: [],
          ask: { form: nativeAskForm(codexQs, { current: 2, picks: [["Python"], []], free: [null, "my-secret-token"] }), pending: false, onAction: () => {} },
        },
        onOpenTerminal: () => {},
      }),
    );
    assert.ok(!(ui.el.textContent ?? "").includes("my-secret-token"), "确认页不得明文回显敏感内容");
    assert.match(ui.el.textContent ?? "", /••••••/);
  } finally {
    await ui.close();
  }
});

test("其余卡片（2026-11-29）：长说明先收起可展开；启动失败的重新启动点了就锁；跳转类按钮不锁；方案卡开工留回执", async () => {
  const ui = await mount();
  try {
    const hits: string[] = [];
    const long = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行：{"error":{"type":"rate_limit_error","message":"too many requests"}}`).join("\n");
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "conn",
          tone: "error",
          title: "「GLM」连接的额度用完了",
          detail: long,
          options: [
            { label: "去添加连接", primary: true, onClick: () => hits.push("profiles") },
            { label: "先不换", tone: "quiet", onClick: () => hits.push("dismiss") },
          ],
        },
        onOpenTerminal: () => {},
      }),
    );
    const clamp = ui.el.querySelector(".line-clamp-4");
    assert.ok(clamp, "长说明先收成 4 行");
    await ui.click("展开全部");
    assert.equal(ui.el.querySelector(".line-clamp-4"), null, "展开后不再截");
    assert.ok(ui.button("收起"));
    // 跳转类（没有回执）：点了不锁，回来还能点
    await ui.click("去添加连接");
    await ui.click("去添加连接");
    assert.deepEqual(hits, ["profiles", "profiles"]);

    // 启动失败卡（终端原文 + 重新启动）：重新启动点了就锁，换成回执
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "launch-failed",
          tone: "error",
          title: "Claude Code 没能启动",
          options: [{ label: "重新启动", primary: true, receipt: "已重新启动，等它起来", onClick: () => hits.push("relaunch") }],
          screen: { lines: ["Error: something"], live: false, numbered: 0, links: [], typeIn: false, keys: false, esc: false, onKey: () => {}, onOpenLink: () => {} },
        },
        onOpenTerminal: () => {},
      }),
    );
    await ui.click("重新启动");
    assert.match(ui.el.querySelector("footer")!.textContent ?? "", /已重新启动，等它起来/);
    assert.equal(Array.from(ui.el.querySelectorAll("footer button")).length, 0, "不能连点重新启动");
    assert.deepEqual(hits.slice(-1), ["relaunch"]);

    // 方案卡：开工项带回执 = 点了就锁，其余开工项停用、改方案那一行收起
    await ui.render(
      ui.h(ui.Decision, {
        decision: {
          key: "native-plan",
          title: "方案写好了，要按它开工吗？",
          options: [],
          plan: {
            text: "1. 写测试",
            path: null,
            go: [
              { label: "按方案开工（帮我批准）", primary: true, receipt: "已开工，日常操作自动放行", onClick: () => hits.push("go-auto") },
              { label: "按方案开工（每次问我）", receipt: "已开工，改文件、跑命令前会先问你", onClick: () => hits.push("go-ask") },
            ],
            others: [],
            onRevise: () => hits.push("revise"),
            reviseReceipt: "已把意见交回去，它在改方案",
          },
        },
        onOpenTerminal: () => {},
      }),
    );
    await ui.act(async () => (ui.el.querySelectorAll('[role="listitem"]')[0] as HTMLButtonElement).click());
    assert.match(ui.el.querySelector("footer")!.textContent ?? "", /已开工，日常操作自动放行/);
    assert.equal((ui.el.querySelectorAll('[role="listitem"]')[1] as HTMLButtonElement).disabled, true);
    assert.equal(ui.el.querySelector('input[aria-label="接着改方案：写下要改哪里"]'), null, "开工后不再给改方案");
    assert.deepEqual(hits.slice(-1), ["go-auto"]);
  } finally {
    await ui.close();
  }
});

test("输入框方案 A 精工微光与栖息互动宠物：点戳冒泡、连点 3 次专注光环彩蛋、悬停/展开菜单自动避让", async () => {
  const ui = await mount();
  try {
    await ui.act(async () =>
      ui.useAppStore.setState({
        settings: {
          ...(ui.useAppStore.getState().settings ?? {}),
          composerPet: true,
          buddyStyle: "cat",
        },
      }),
    );

    await ui.render(
      ui.h(ui.Composer, {
        onSend: async () => null,
        showPet: true,
        effortTone: "extra",
        petYielding: false,
      }),
    );

    const dock = ui.el.querySelector("[data-composer-aura-dock='1']");
    assert.equal(dock?.getAttribute("data-has-pet"), "1");
    assert.equal(dock?.getAttribute("data-effort-tone"), "extra");
    const box = ui.el.querySelector(".ccode-composer-box");
    assert.equal(box?.getAttribute("data-effort-tone"), "extra");
    assert.equal(box?.querySelector(".ccode-prism-beam-top"), null, "方案 A 精工微光改走干净 1px 整圈双色柔边，不叠加彩虹光带");

    const pet = ui.el.querySelector("[data-composer-pet='1']")!;
    assert.ok(pet, "挂载输入框栖息单宠");
    assert.equal(ui.el.querySelectorAll("[data-composer-pet='1']").length, 1, "只挂载一只栖息宠物");
    assert.equal(pet.getAttribute("data-pet-style"), "cat");
    assert.equal(pet.getAttribute("data-effort-tone"), "extra");
    assert.equal(pet.querySelector(".ccode-pet-halo"), null, "单宠保持纯像素锐利，不叠加发糊背光雾");
    assert.equal(pet.hasAttribute("data-yielding"), false);

    // 切到小桌机时，头顶晶体颜色跟随思考档位联动变色
    await ui.act(async () =>
      ui.useAppStore.setState({
        settings: {
          ...(ui.useAppStore.getState().settings ?? {}),
          composerPet: true,
          buddyStyle: "bot",
        },
      }),
    );
    const botSvg = ui.el.querySelector("[data-composer-pet='1'] svg.ccode-pixel-art");
    assert.ok(botSvg?.innerHTML.includes("#e879f9"), "极高档位下小桌机头顶晶体同步亮成星云紫红");

    // 切回黑猫并连续点戳 3 次触发极光共振彩蛋
    await ui.act(async () =>
      ui.useAppStore.setState({
        settings: {
          ...(ui.useAppStore.getState().settings ?? {}),
          composerPet: true,
          buddyStyle: "cat",
        },
      }),
    );
    const actor = ui.el.querySelector<HTMLElement>('[data-composer-pet="1"] [role="button"]')!;
    for (let i = 0; i < 3; i++) {
      await ui.act(async () => {
        actor.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 100 }));
        actor.dispatchEvent(new window.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 100 }));
      });
    }
    assert.equal(ui.el.querySelector("[data-composer-pet='1']")?.getAttribute("data-super-focus"), "1", "连点 3 次触发极光共振彩蛋");
    assert.ok(ui.el.querySelector("[data-composer-pet='1'] .ccode-pet-sparkle"), "三连击点亮星光标记");
    assert.equal(ui.el.querySelector("[data-pet-menu='1']"), null, "平时点戳与三连击保持简洁，不弹出气泡或菜单窗");
    assert.equal(ui.el.querySelector(".ccode-pet-bubble"), null, "已移除常态对话气泡窗");

    // 右键宠物呼出精简操作菜单：摆件一排直接选，选完自动收起；再次右键后按 Esc 可立即收起
    await ui.act(async () => {
      actor.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    const menu = ui.el.querySelector('[data-pet-menu="1"][role="menu"]')!;
    assert.ok(menu, "右键宠物呼出精简右键菜单");
    assert.deepEqual(
      [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent),
      ["换小桌机", "隐藏宠物"],
      "在右角时不出「回右角」",
    );
    const checked = () =>
      [...ui.el.querySelectorAll('[data-pet-menu="1"] [role="menuitemradio"]')]
        .filter((b) => b.getAttribute("aria-checked") === "true")
        .map((b) => b.getAttribute("data-pet-pick") ?? "auto");
    assert.equal(menu.querySelectorAll('[role="menuitemradio"]').length, 6, "自动 + 五件摆件");
    assert.deepEqual(checked(), ["auto"], "没选过时是自动");
    await ui.act(async () => menu.querySelector<HTMLButtonElement>('[data-pet-pick="star"]')!.click());
    assert.equal(ui.el.querySelector("[data-pet-prop]")?.getAttribute("data-pet-prop"), "star", "点哪件换哪件");
    assert.equal(ui.el.querySelector("[data-pet-menu='1']"), null, "选完自动关闭菜单");

    // 右键摆件也能打开同一个菜单，并标出刚选的那件；选「自动」回到按时段换
    await ui.act(async () => {
      ui.el
        .querySelector("[data-pet-prop]")!
        .dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    assert.deepEqual(checked(), ["star"]);
    await pickPetProp(ui, "auto");
    assert.equal(JSON.parse(localStorage.getItem("ccode.composerPet.desk")!).prop, null);

    await ui.act(async () => {
      actor.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    assert.ok(ui.el.querySelector("[data-pet-menu='1']"), "再次右键可重新打开菜单");
    await ui.act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(ui.el.querySelector("[data-pet-menu='1']"), null, "按 Esc 立即收起右键菜单");

    // 右下菜单展开时宠物淡退让位
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async () => null,
        showPet: true,
        effortTone: "extra",
        petYielding: true,
      }),
    );
    assert.equal(ui.el.querySelector("[data-composer-pet='1']")?.getAttribute("data-yielding"), "1");
  } finally {
    await ui.close();
  }
});

test("输入框栖息宠物与摆件拖拽互动：递小键盘打字交替敲键、递咖啡/绿植/台灯/星月各自生效", async () => {
  const ui = await mount();
  try {
    await ui.act(async () =>
      ui.useAppStore.setState({
        settings: {
          ...(ui.useAppStore.getState().settings ?? {}),
          composerPet: true,
          buddyStyle: "cat",
        },
      }),
    );
    await ui.render(
      ui.h(ui.Composer, {
        onSend: async () => null,
        showPet: true,
      }),
    );

    const actor = ui.el.querySelector<HTMLElement>('[data-composer-pet="1"] [role="button"]')!;
    // 给宠物主体设置稳定的包围盒，模拟真实窗口中「摆件在宠物右侧、向左拖到宠物身上」
    actor.getBoundingClientRect = () =>
      ({
        left: 100,
        right: 136,
        top: 200,
        bottom: 228,
        width: 36,
        height: 28,
        x: 100,
        y: 200,
        toJSON: () => ({}),
      }) as DOMRect;

    const deskProp = async (target: string) => {
      await pickPetProp(ui, target);
      const btn = ui.el.querySelector<HTMLButtonElement>("[data-pet-prop]")!;
      assert.equal(btn.getAttribute("data-pet-prop"), target);
      return btn;
    };

    const dragPropToPet = async (btn: HTMLButtonElement) => {
      await ui.act(async () => {
        btn.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 152, clientY: 214 }));
        btn.dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true, button: 0, clientX: 118, clientY: 214 }));
      });
      assert.ok(ui.el.querySelector("[data-pet-prop-ghost]"), "拖拽摆件时显示跟随像素影子");
      assert.equal(ui.el.querySelector("[data-composer-pet='1']")?.getAttribute("data-pet-pose"), "wave", "悬停宠物附近时挥爪迎接");
      await ui.act(async () => {
        btn.dispatchEvent(new window.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 118, clientY: 214 }));
      });
    };

    // 1. 切到机械小键盘并拖给黑猫：装备到身前，桌角清空不再另出摆件
    const kbdBtn = await deskProp("keyboard");
    await dragPropToPet(kbdBtn);
    const pet = () => ui.el.querySelector("[data-composer-pet='1']")!;
    assert.equal(pet().getAttribute("data-pet-keyboard"), "1");
    assert.ok(ui.el.querySelector("[data-pet-equipped='keyboard']"), "宠物身前出现已装备小键盘");
    assert.equal(ui.el.querySelector("[data-pet-prop]"), null, "把键盘拖给宠物后桌角不再出现另外的摆件");

    // 输入框连续敲字：宠物进入 typing 姿态，且左右键区随敲字交替亮起
    const textarea = ui.el.querySelector("textarea")!;
    const setNativeValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    const origNow = Date.now;
    let fakeNow = origNow() + 1000;
    Date.now = () => fakeNow;
    try {
      await ui.act(async () => {
        setNativeValue.call(textarea, "a");
        textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      assert.equal(pet().getAttribute("data-pet-pose"), "typing");
      const firstSide = pet().getAttribute("data-pet-tapping");
      assert.ok(firstSide === "left" || firstSide === "right");

      fakeNow += 60;
      await ui.act(async () => {
        setNativeValue.call(textarea, "ab");
        textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      const secondSide = pet().getAttribute("data-pet-tapping");
      assert.equal(secondSide, firstSide === "left" ? "right" : "left", "连续敲字时左右爪交替拍键");
    } finally {
      Date.now = origNow;
    }

    // 点已装备的小键盘可收回到桌角
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>("[data-pet-equipped='keyboard']")!.click());
    assert.equal(pet().getAttribute("data-pet-keyboard"), null);
    assert.equal(ui.el.querySelector("[data-pet-prop]")?.getAttribute("data-pet-prop"), "keyboard");

    // 2. 拖手冲咖啡、小绿植、暖色台灯与星月夜灯均触发对应互动
    await dragPropToPet(await deskProp("coffee"));
    assert.equal(pet().getAttribute("data-pet-coffee"), "1");

    await dragPropToPet(await deskProp("sprout"));
    assert.equal(pet().getAttribute("data-pet-bloomed"), "1");

    await dragPropToPet(await deskProp("lamp"));
    assert.equal(pet().getAttribute("data-pet-lamp"), "1");
    assert.ok(ui.el.querySelector("[data-pet-equipped='lamp']"));
    assert.equal(ui.el.querySelector("[data-pet-prop]"), null, "把台灯拖给宠物后桌角同样不再另出摆件");
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>("[data-pet-equipped='lamp']")!.click());
    assert.equal(ui.el.querySelector("[data-pet-prop]")?.getAttribute("data-pet-prop"), "lamp");

    await dragPropToPet(await deskProp("star"));
    assert.equal(pet().getAttribute("data-pet-pose"), "sleep", "递星月夜灯后立刻进入小憩");
  } finally {
    await ui.close();
  }
});

test("输入框宠物的三种操作：点摆件就递给它、双击不换形象、摆放记住且几个输入框同步、看用量时在右角不变淡", async () => {
  const ui = await mount();
  try {
    const patches: Record<string, unknown>[] = [];
    await ui.act(async () =>
      ui.useAppStore.setState({
        settings: { ...(ui.useAppStore.getState().settings ?? {}), composerPet: true, buddyStyle: "monolith" },
        updateSettings: async (patch: Record<string, unknown>) => void patches.push(patch),
      }),
    );
    const meter = { kind: "context", pct: 64, title: "上下文已用 64%", detail: "128K / 200K", tone: "normal" };
    const render = (meterPreview: unknown = null) =>
      ui.render(
        ui.h(
          "div",
          null,
          ui.h("div", { id: "a" }, ui.h(ui.Composer, { onSend: async () => null, showPet: true, meterPreview })),
          ui.h("div", { id: "b" }, ui.h(ui.Composer, { onSend: async () => null, showPet: true })),
        ),
      );
    await render();
    const a = ui.el.querySelector<HTMLElement>("#a")!;
    const b = ui.el.querySelector<HTMLElement>("#b")!;
    const pet = (root = a) => root.querySelector("[data-composer-pet='1']")!;
    const prop = (root = a) => root.querySelector<HTMLButtonElement>("[data-pet-prop]")!;
    const actor = () => a.querySelector<HTMLElement>('[data-composer-pet="1"] [role="button"]')!;
    const pointer = (type: string, clientX: number) =>
      ui.act(async () => void actor().dispatchEvent(new window.MouseEvent(type, { bubbles: true, button: 0, clientX })));
    const inA = { el: a, act: ui.act };

    // 点一下就递给它：即时互动的留在桌角，键盘 / 台灯装到身上、再点一下收回
    await pickPetProp(inA, "coffee");
    await ui.act(async () => prop().click());
    assert.equal(pet().getAttribute("data-pet-coffee"), "1", "点咖啡就喝");
    assert.equal(prop().getAttribute("data-pet-prop"), "coffee", "点摆件不再换成下一件");
    await pickPetProp(inA, "sprout");
    await ui.act(async () => prop().click());
    assert.equal(pet().getAttribute("data-pet-bloomed"), "1", "点绿植就开花");
    await pickPetProp(inA, "star");
    await ui.act(async () => prop().click());
    assert.equal(pet().getAttribute("data-pet-pose"), "sleep", "点星月就睡");
    await ui.act(async () => prop().click());
    assert.notEqual(pet().getAttribute("data-pet-pose"), "sleep", "再点一下叫醒");
    for (const target of ["lamp", "keyboard"]) {
      await pickPetProp(inA, target);
      await ui.act(async () => prop().click());
      assert.equal(prop(), null, `${target} 装到身上后桌角留空`);
      assert.ok(b.querySelector(`[data-pet-equipped='${target}']`), "另一个输入框里的宠物同步装上");
      if (target === "keyboard") break;
      await ui.act(async () => a.querySelector<HTMLButtonElement>(`[data-pet-equipped='${target}']`)!.click());
      assert.equal(prop().getAttribute("data-pet-prop"), target, "点一下收回桌角");
    }
    // 装着键盘时在菜单里挑别的：键盘收走、换上挑的那件
    await pickPetProp(inA, "coffee");
    assert.equal(a.querySelector("[data-pet-equipped]"), null);
    assert.equal(prop(b).getAttribute("data-pet-prop"), "coffee");

    // 双击不再换形象（会连带改掉桌宠和项目助手），也不会误触发光
    for (let i = 0; i < 2; i++) {
      await pointer("pointerdown", 300);
      await pointer("pointerup", 300);
    }
    await ui.act(async () => void actor().dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })));
    assert.deepEqual(patches, [], "双击不改设置");
    assert.equal(pet().getAttribute("data-super-focus"), null);

    // 看用量：在右角不变淡（刻度尺已留位）；被拖走后会挡住刻度尺，才让开
    await render(meter);
    assert.equal(pet().hasAttribute("data-yielding"), false);
    await render();
    await pointer("pointerdown", 300);
    await pointer("pointermove", 180);
    await pointer("pointerup", 180);
    assert.equal(JSON.parse(localStorage.getItem("ccode.composerPet.desk")!).offsetX, -120, "拖到哪记到哪");
    assert.match(b.querySelector<HTMLElement>(".ccode-pet-unit")!.style.transform, /-120px/, "另一个输入框同步");
    await render(meter);
    assert.equal(pet().getAttribute("data-yielding"), "1");
    assert.equal(pet(b).hasAttribute("data-yielding"), false, "只影响正在看用量的那个输入框");
    await render();

    // 卸掉重挂：位置和摆件还在；菜单里出现「回右角」，点了归位
    await ui.render(null);
    await render();
    const a2 = ui.el.querySelector<HTMLElement>("#a")!;
    const unit = () => a2.querySelector<HTMLElement>(".ccode-pet-unit")!.style.transform;
    assert.match(unit(), /-120px/);
    assert.equal(a2.querySelector("[data-pet-prop]")!.getAttribute("data-pet-prop"), "coffee");
    await ui.act(async () => {
      a2.querySelector('[data-composer-pet="1"] [role="button"]')!.dispatchEvent(
        new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
      );
    });
    const home = [...a2.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((x) => x.textContent === "回右角")!;
    await ui.act(async () => home.click());
    assert.match(unit(), /translate3d\(0px/);
  } finally {
    await ui.close();
  }
});

test("输入框栖息宠物创意互动：任务结果情绪反应、2–3 分钟自主溜达让位、高速连敲火星与深夜自动暖灯", async () => {
  const ui = await mount();
  const origNow = Date.now;
  const origGetHours = Date.prototype.getHours;
  const origRandom = Math.random;
  const origSetTimeout = window.setTimeout;
  const origClearTimeout = window.clearTimeout;
  let fakeNow = 80_000;
  let fakeHour = 14;
  let fakeRand = 0.85;
  let nextTimerId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();

  Date.now = () => fakeNow;
  Date.prototype.getHours = () => fakeHour;
  Math.random = () => fakeRand;
  window.setTimeout = ((cb: TimerHandler, delay = 0) => {
    const id = nextTimerId++;
    if (typeof cb === "function") {
      timers.set(id, { due: fakeNow + Math.max(0, Number(delay) || 0), fn: cb as () => void });
    }
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    if (typeof id === "number") timers.delete(id);
  }) as typeof window.clearTimeout;

  const advance = async (ms: number) => {
    const target = fakeNow + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, t] of timers.entries()) {
        if (t.due <= target && t.due < earliestDue) {
          earliestDue = t.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      fakeNow = entry.due;
      await ui.act(async () => {
        entry.fn();
      });
    }
    fakeNow = target;
  };

  try {
    await ui.act(async () =>
      ui.useAppStore.setState({
        settings: {
          ...(ui.useAppStore.getState().settings ?? {}),
          composerPet: true,
          buddyStyle: "cat",
        },
      }),
    );

    const renderComposer = (extra: Record<string, unknown> = {}) =>
      ui.render(
        ui.h(ui.Composer, {
          onSend: async () => null,
          showPet: true,
          ...extra,
        }),
      );

    await renderComposer();
    const pet = () => ui.el.querySelector("[data-composer-pet='1']")!;
    const textarea = () => ui.el.querySelector("textarea")!;
    const setNativeValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;

    // 1a. 发送瞬间抬头探头瞄一眼，随后恢复常态
    await ui.act(async () => {
      setNativeValue.call(textarea(), "帮我核对实验数据");
      textarea().dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await ui.act(async () => {
      textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(pet().getAttribute("data-pet-outcome-kind"), "peek", "发出消息瞬间进入抬头探望态");
    assert.equal(pet().getAttribute("data-pet-pose"), "wave");
    await advance(750);
    assert.equal(pet().getAttribute("data-pet-outcome-kind"), null, "探头短动效按时收起");

    // 1b. AI 运行完成（running: true -> false）轻蹦并亮出纯像素 ✓ 徽标，绝不弹文字气泡
    await renderComposer({ running: true });
    await renderComposer({ running: false });
    assert.equal(pet().getAttribute("data-pet-outcome-kind"), "done");
    assert.ok(ui.el.querySelector("[data-pet-outcome='done']"), "AI 收尾时闪一颗极小像素 ✓");
    assert.equal(ui.el.querySelector("[data-pet-menu='1']"), null, "不弹出窗口或气泡");
    await advance(1_400);
    assert.equal(ui.el.querySelector("[data-pet-outcome='done']"), null, "像素 ✓ 1.35 秒后自然消退");

    // 1c. 报错 / 限流：黑猫切 oops 飞机耳并闪琥珀 !
    await renderComposer({ running: false, petFailedKey: "quota:demo" });
    assert.equal(pet().getAttribute("data-pet-outcome-kind"), "oops");
    assert.equal(pet().getAttribute("data-pet-pose"), "oops");
    assert.ok(ui.el.querySelector("[data-pet-outcome='oops']"), "报错或限流时闪一颗极小像素 !");
    await advance(2_300);
    assert.equal(ui.el.querySelector("[data-pet-outcome='oops']"), null);

    // 3. 极低频自主溜达（2–3 分钟空闲后自己沿框顶走几步，退让或交互时立刻让位）
    await renderComposer({ running: false, petFailedKey: null });
    fakeRand = 0.85;
    await advance(171_500);
    assert.equal(pet().getAttribute("data-pet-roaming"), "stroll", "长时间空闲偶发沿框顶短距离溜达");
    assert.equal(pet().getAttribute("data-pet-pose"), "walkLeft");
    await renderComposer({ running: false, petFailedKey: null, petYielding: true });
    assert.equal(pet().getAttribute("data-pet-roaming"), null, "进入退让态时自主溜达立刻安静归位");

    // 4a. 深夜 02:00：安静闲置摆星月且 2 分钟后才睡，窗口切回前台（focus）立刻醒来招手；活跃跑任务自动切暖色台灯陪读
    fakeHour = 2;
    await renderComposer({ running: false, petYielding: false });
    assert.equal(ui.el.querySelector("[data-pet-prop]")?.getAttribute("data-pet-prop"), "star");
    assert.equal(ui.el.querySelector("[data-pet-prop]")?.getAttribute("data-late-night-lamp"), null);
    await advance(60_000);
    assert.notEqual(pet().getAttribute("data-pet-pose"), "sleep", "深夜 1 分钟未到 2 分钟不提前打盹");
    await advance(65_000);
    assert.equal(pet().getAttribute("data-pet-pose"), "sleep", "深夜空闲满 2 分钟蜷起打盹");
    await ui.act(async () => {
      window.dispatchEvent(new window.Event("focus"));
    });
    assert.equal(pet().getAttribute("data-pet-pose"), "wave", "用户重新打开 / 切回窗口瞬间立刻醒来招手");
    await advance(950);
    assert.notEqual(pet().getAttribute("data-pet-pose"), "sleep", "醒来后重算空闲计时不立刻再睡");
    await renderComposer({ running: true, petYielding: false });
    assert.equal(ui.el.querySelector("[data-pet-prop]")?.getAttribute("data-pet-prop"), "lamp", "深夜跑任务自动亮起暖色台灯");
    assert.equal(ui.el.querySelector("[data-pet-prop]")?.getAttribute("data-late-night-lamp"), "1");

    // 白天 14:00 需满 10 分钟长时间未工作才睡（3 分钟仍清醒，满 10 分钟打盹）
    fakeHour = 14;
    await renderComposer({ running: false, petYielding: false });
    await advance(3 * 60_000);
    assert.notEqual(pet().getAttribute("data-pet-pose"), "sleep", "白天闲置 3 分钟仍保持清醒");
    await advance(7 * 60_000 + 5_000);
    assert.equal(pet().getAttribute("data-pet-pose"), "sleep", "白天满 10 分钟长时间未工作才打盹");
    await ui.act(async () => {
      ui.useAppStore.setState({ terminalActiveTabId: "tab-reopened" });
    });
    assert.equal(pet().getAttribute("data-pet-pose"), "wave", "切换 / 打开会话时宠物立刻醒来");

    // 4b. 装备小键盘后高速连敲 6 下蹦出极细像素火星，停手后消退
    await renderComposer({ running: false, petYielding: false });
    const actor = ui.el.querySelector<HTMLElement>('[data-composer-pet="1"] [role="button"]')!;
    actor.getBoundingClientRect = () =>
      ({ left: 100, right: 136, top: 200, bottom: 228, width: 36, height: 28, x: 100, y: 200, toJSON: () => ({}) }) as DOMRect;
    await pickPetProp(ui, "keyboard");
    const kbdBtn = ui.el.querySelector<HTMLButtonElement>("[data-pet-prop='keyboard']")!;
    await ui.act(async () => {
      kbdBtn.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 152, clientY: 214 }));
      kbdBtn.dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true, button: 0, clientX: 118, clientY: 214 }));
      kbdBtn.dispatchEvent(new window.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 118, clientY: 214 }));
    });
    assert.equal(pet().getAttribute("data-pet-keyboard"), "1");

    let text = "";
    for (let i = 0; i < 6; i++) {
      text += "a";
      await advance(90);
      await ui.act(async () => {
        setNativeValue.call(textarea(), text);
        textarea().dispatchEvent(new window.Event("input", { bubbles: true }));
      });
    }
    assert.ok(ui.el.querySelector("[data-pet-key-spark='1']"), "高速连敲满 6 下从键盘蹦出像素火星");
    await advance(480);
    assert.equal(ui.el.querySelector("[data-pet-key-spark='1']"), null, "停手后火星迅速消退恢复安静");
  } finally {
    window.setTimeout = origSetTimeout;
    window.clearTimeout = origClearTimeout;
    Math.random = origRandom;
    Date.prototype.getHours = origGetHours;
    Date.now = origNow;
    await ui.close();
  }
});

test("新对话概览卡热力图：点击有记录方块展开当日对话，存在本地会话时直接进聊天页", async () => {
  const ui = await mount();
  try {
    await ui.act(async () =>
      ui.useAppStore.setState({
        sessions: [
          {
            agent: "claude",
            sessionId: "s-day-1",
            projectPath: "/proj/battery",
            title: "固态电解质界面综述",
            createdAt: "2026-12-05T08:00:00Z",
            updatedAt: "2026-12-05T09:00:00Z",
            filePath: "/tmp/s-day-1.jsonl",
            tokenUsage: null,
            cliVersion: null,
            pinned: false,
            alive: true,
          },
        ],
      }),
    );

    await ui.render(ui.h(ui.OverviewCard, {}));
    await waitMenuTick(ui);

    const activeCell = ui.el.querySelector<HTMLButtonElement>('button.ccode-ov-cell[data-day="2026-12-05"]');
    assert.ok(activeCell, "有记录的日期方块应为可点按钮");
    const emptyCell = ui.el.querySelector('span.ccode-ov-cell[data-day="2026-12-04"]');
    assert.ok(emptyCell, "无记录的日期方块保持安静不可点");

    await ui.act(async () => activeCell.click());
    await waitMenuTick(ui);

    const drawer = ui.el.querySelector('[data-ov-day-drawer="1"]');
    assert.ok(drawer, "点击有记录方块后行内展开当日对话抽屉");
    assert.equal(activeCell.getAttribute("data-selected"), "1");
    assert.match(drawer.textContent ?? "", /固态电解质界面综述/);
    assert.match(drawer.textContent ?? "", /误差棒图表检查/);
    assert.doesNotMatch(drawer.textContent ?? "", /内部标题/, "过滤 internal 后台记录");
    assert.ok(drawer.querySelector('[data-agent-mark="claude"]'), "当日对话行左侧显示 Claude 官方小图标");
    assert.ok(drawer.querySelector('[data-agent-mark="codex"]'), "当日对话行左侧显示 Codex 官方小图标");

    // 点击仍在本机的活对话：直接走 openConversation 进聊天页（terminal），不进对话管理页
    await ui.click("固态电解质界面综述");
    // 打开会话走异步链：按状态轮询（最多 2 秒），不靠固定 30ms，满载 CI 下也稳
    for (let i = 0; i < 100 && ui.useAppStore.getState().page !== "terminal"; i++) {
      await ui.act(async () => new Promise((r) => setTimeout(r, 20)));
    }
    assert.equal(ui.useAppStore.getState().page, "terminal");
    assert.equal(ui.useAppStore.getState().pendingTerminal?.resume?.sessionId, "s-day-1");

    // 点击已不在本机会话列表里的记录：优雅回落到对话管理页
    await ui.click("误差棒图表检查");
    await waitMenuTick(ui);
    assert.deepEqual(ui.useAppStore.getState().openSessionReq, { agent: "codex", sessionId: "s-day-2" });
    assert.equal(ui.useAppStore.getState().page, "sessions");

    // 点「在对话页看这天 →」写入 sessionScopeReq
    await ui.click("在对话页看这天 →");
    assert.deepEqual(ui.useAppStore.getState().sessionScopeReq, { kind: "day", value: "2026-12-05", label: "12月5日" });

    // 再点一次同一天方块收起抽屉
    await ui.act(async () => activeCell.click());
    assert.equal(ui.el.querySelector('[data-ov-day-drawer="1"]'), null);

    // 模拟再点「新会话」重新挂载概览卡：命中模块缓存，首帧无需等异步 IPC 就已有完整热力图
    await ui.render(ui.h("div", null));
    await ui.render(ui.h(ui.OverviewCard, {}));
    assert.ok(
      ui.el.querySelector('button.ccode-ov-cell[data-day="2026-12-05"]'),
      "二次打开新会话首帧即直接渲染完整热力图，不先塌陷再撑开",
    );
  } finally {
    await ui.close();
  }
});

test("新对话概览卡：无本地用量数据时默认收成单行轻提示，可一键展开或直达配额", async () => {
  const ui = await mount();
  try {
    ui.host.emptyOverview = true;
    await ui.render(ui.h(ui.OverviewCard, {}));
    await waitMenuTick(ui);

    const strip = ui.el.querySelector('[data-overview-empty-strip="1"]');
    assert.ok(strip, "0 会话且 0 用量时默认收成一行轻提示，不铺满全零卡片与空热力图");
    assert.equal(ui.el.querySelector(".ccode-ov-heatmap"), null, "默认收起态不画空 26 周热力图");
    assert.match(strip.textContent ?? "", /开始第一段对话后自动记录会话与活跃度/);

    // 点击「展开概览」后展开完整三标签视图，且「明细」按钮使用清晰对比度
    await ui.click("展开概览");
    assert.equal(ui.el.querySelector('[data-overview-empty-strip="1"]'), null);
    assert.ok(ui.el.querySelector('[role="tablist"]'), "展开后应显示三标签栏");
    const detailBtn = ui.button("明细");
    assert.ok(!detailBtn.className.includes("text-l4"), "可交互的「明细」按钮不应使用低对比度 text-l4");
  } finally {
    await ui.close();
  }
});

test("不可手动调思考强度的模型展示折射石英自动晶柱，可调档模型展示星簇星轨", async () => {
  const ui = await mount();
  try {
    await ui.render(
      ui.h(ui.Menu, {
        kind: "launch",
        pick: {
          editable: true,
          resumeSessionId: null,
          agentId: "claude",
          profileId: "p1",
          model: "claude-haiku-4-5",
          profiles: [{ value: "p1", label: "默认" }],
          models: ["claude-haiku-4-5"],
          effort: "",
          effortLevels: [],
          effortReason: "model_no_levels",
          permission: "write_tree",
          permissionMode: null,
          permissionModes: [],
          readonlySupported: true,
          permissionNote: null,
          observedTier: null,
          autoNote: null,
          rememberPermission: false,
        },
        onAgent: () => {},
        onProfile: () => {},
        onModel: () => {},
        onEffort: () => {},
        onPermission: () => {},
      }),
    );
    await ui.click("claude-haiku-4-5");
    await waitMenuTick(ui);
    assert.ok(ui.el.querySelector('[data-effort-auto="1"] .ccode-quartz-bar'), "无手动档位模型展示折射石英晶柱");
    assert.match(ui.el.textContent ?? "", /没有可选思考档位/);
  } finally {
    await ui.close();
  }
});

test("模型菜单方案 1 + 做法 A：收藏星标持久化、直打字母秒搜全库、对话中点左轨别家底舱翻转成跨家接力", async () => {
  const ui = await mount();
  try {
    ui.useAppStore.setState({
      agents: [
        { id: "claude-code", binaryPath: "/usr/local/bin/claude", version: "2.0.0", modelSwitch: null, effort: null, permissionModes: ["ask", "auto", "full"], readonlySupported: true },
        { id: "codex", binaryPath: "/usr/local/bin/codex", version: "0.170.0", modelSwitch: null, effort: null, permissionModes: ["ask", "auto", "full"], readonlySupported: true },
      ],
      profiles: [
        { id: "p-cc", agent: "claude-code", name: "官方 Pro", accountType: "official", models: ["claude-opus-4-6", "claude-sonnet-4-6"], gatewayId: null },
        { id: "p-cx", agent: "codex", name: "ChatGPT Plus", accountType: "official", models: ["gpt-5.4"], gatewayId: null },
      ],
    });
    const combos: unknown[] = [];
    await ui.render(
      ui.h(ui.Menu, {
        kind: "launch",
        pick: {
          editable: true,
          resumeSessionId: null,
          agentId: "claude-code",
          profileId: "p-cc",
          model: "claude-opus-4-6",
          profiles: [{ value: "p-cc", label: "官方 Pro" }],
          models: ["claude-opus-4-6", "claude-sonnet-4-6"],
          effort: "high",
          effortLevels: ["low", "medium", "high"],
          permission: "write_tree",
          permissionMode: null,
          permissionModes: ["ask", "auto", "full"],
          readonlySupported: true,
          permissionNote: null,
          observedTier: null,
          autoNote: null,
          rememberPermission: false,
        },
        onAgent: () => {},
        onProfile: () => {},
        onModel: () => {},
        onEffort: () => {},
        onPermission: () => {},
        onCombo: (c: unknown) => combos.push(c),
      }),
    );
    await ui.click("claude-opus-4-6");
    // 1. 收藏当前模型并在 ★ 抽屉里看见它
    const starBtn = ui.el.querySelector<HTMLButtonElement>('button[aria-label="收藏 claude-opus-4-6"]')!;
    assert.ok(starBtn, "模型行提供收藏星标");
    await ui.act(async () => starBtn.click());
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>("[data-quick-fav]")!.click());
    assert.match(ui.el.textContent ?? "", /已收藏搭配/);
    assert.match(ui.el.textContent ?? "", /claude-opus-4-6/);
    // 按 Esc 先收回速达抽屉（不关整个弹层）
    await ui.act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
    });
    assert.ok(ui.el.querySelector("[data-quick-search]"), "第一次 Esc 收回速达抽屉回到主屏");

    // 2. 做法 A 无感直打秒搜：直接敲字母 "g" 自动滑出搜索栏并跨家搜出 Codex 的 gpt-5.4
    await ui.act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "g" }));
    });
    const searchInput = ui.el.querySelector<HTMLInputElement>('input[aria-label="搜索模型、配置或 Agent"]')!;
    assert.ok(searchInput, "直接敲字母自动展开搜框");
    assert.equal(searchInput.value, "g");
    assert.match(ui.el.textContent ?? "", /gpt-5\.4/);
    await ui.click("gpt-5.4");
    assert.deepEqual(combos.at(-1), {
      agentId: "codex",
      profileId: "p-cx",
      model: "gpt-5.4",
      effort: "",
    });

    // 关闭开聊前弹层后，切到对话中态重新点开：左轨直接露出可接力的 Codex，点击后底舱翻转成跨家接力交接区
    await ui.act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
    });
    const pickedRelay: unknown[] = [];
    let relayLoaded = 0;
    await ui.render(
      ui.h(ui.Menu, {
        kind: "runtime",
        status: status({ agentId: "claude-code", profileId: "p-cc", model: "claude-opus-4-6", running: true, ptyId: "pty-1" }),
        profileModels: ["claude-opus-4-6"],
        modelSwitch: { kind: "direct", command: "/model {model}" },
        effort: { levels: ["low", "high"], command: "/effort {level}" },
        submitCsiU: false,
        onTuiCommand: () => {},
        relay: {
          state: {
            available: true,
            pick: null,
            blocked: null,
            options: [
              {
                agent: "codex",
                priorSession: "cx-prev",
                priorFile: null,
                deltaRounds: 2,
                roundsBy: "Claude Code 做了 2 轮",
                resumable: true,
                recommendNew: false,
                reason: null,
              },
            ],
          },
          onPick: (t: unknown) => pickedRelay.push(t),
          onLoad: () => relayLoaded++,
        },
      }),
    );
    await ui.click("claude-opus-4-6");
    assert.ok(relayLoaded >= 1, "打开运行态菜单自动加载接力状态");
    const codexRail = ui.el.querySelector<HTMLButtonElement>('button[data-rail-agent="codex"]')!;
    assert.ok(codexRail, "对话中左轨直接露出可接力的 Codex");
    await ui.act(async () => codexRail.click());
    assert.match(ui.el.textContent ?? "", /换到 Codex 接力/);
    assert.match(ui.el.textContent ?? "", /接回原来那段 · 补 2 轮/);
    await ui.click("下一句交给 Codex");
    assert.deepEqual(pickedRelay, [
      {
        agentId: "codex",
        profileId: "p-cx",
        model: "gpt-5.4",
        mode: "resume",
        resumeSession: "cx-prev",
      },
    ]);
  } finally {
    await ui.close();
  }
});

test("模型菜单左侧 Agent 图标支持右键置顶/恢复默认与 Alt+方向键自定义排序并持久化", async () => {
  const ui = await mount();
  try {
    ui.useAppStore.setState({
      agents: [
        { id: "claude-code", binaryPath: "/bin/claude", version: "2.0.0", modelSwitch: null, effort: null, permissionModes: [], readonlySupported: true },
        { id: "codex", binaryPath: "/bin/codex", version: "0.170.0", modelSwitch: null, effort: null, permissionModes: [], readonlySupported: true },
        { id: "gemini", binaryPath: "/bin/gemini", version: "1.0.0", modelSwitch: null, effort: null, permissionModes: [], readonlySupported: true },
      ],
      profiles: [
        { id: "p1", agent: "claude-code", name: "官方", accountType: "official", models: ["claude-opus-4-6"], gatewayId: null },
      ],
    });
    await ui.render(
      ui.h(ui.Menu, {
        kind: "launch",
        pick: {
          editable: true,
          resumeSessionId: null,
          agentId: "claude-code",
          profileId: "p1",
          model: "claude-opus-4-6",
          profiles: [{ value: "p1", label: "官方" }],
          models: ["claude-opus-4-6"],
          effort: "",
          effortLevels: [],
          permission: "write_tree",
          permissionMode: null,
          permissionModes: [],
          readonlySupported: true,
          permissionNote: null,
          observedTier: null,
          autoNote: null,
          rememberPermission: false,
        },
        onAgent: () => {},
        onProfile: () => {},
        onModel: () => {},
        onEffort: () => {},
        onPermission: () => {},
      }),
    );
    await ui.click("claude-opus-4-6");
    const railOrder = () =>
      Array.from(ui.el.querySelectorAll<HTMLButtonElement>("button[data-rail-agent]")).map((b) =>
        b.getAttribute("data-rail-agent"),
      );
    assert.deepEqual(railOrder(), ["claude-code", "codex", "gemini"]);

    // 右键 Gemini → 移到最前，且外层模型菜单保持打开
    const gemBtn = ui.el.querySelector<HTMLButtonElement>('button[data-rail-agent="gemini"]')!;
    await ui.act(async () => {
      gemBtn.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }));
    });
    await ui.click("移到最前");
    assert.deepEqual(railOrder(), ["gemini", "claude-code", "codex"]);
    assert.ok(window.localStorage.getItem("ccode.chatAgentOrder")?.includes("gemini"), "自定义顺序落盘持久化");

    // 键盘 Alt+ArrowDown 将 Gemini 下移一位
    const gemAfter = ui.el.querySelector<HTMLButtonElement>('button[data-rail-agent="gemini"]')!;
    await ui.act(async () => {
      gemAfter.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown", altKey: true }));
    });
    assert.deepEqual(railOrder(), ["claude-code", "gemini", "codex"]);

    // 指针上下拖拽排序：将 Codex 拖到首位（JSDOM 下模拟 3 个 34px 高的竖排槽位）
    const railBtns = Array.from(ui.el.querySelectorAll<HTMLButtonElement>("button[data-rail-agent]"));
    railBtns.forEach((btn, i) => {
      btn.getBoundingClientRect = () =>
        ({ left: 0, top: i * 35, width: 48, height: 34, right: 48, bottom: i * 35 + 34, x: 0, y: i * 35 }) as DOMRect;
    });
    const codexBtn = ui.el.querySelector<HTMLButtonElement>('button[data-rail-agent="codex"]')!;
    await ui.act(async () => {
      codexBtn.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 24, clientY: 85 }));
    });
    await ui.act(async () => {
      window.dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true, clientX: 24, clientY: 10 }));
    });
    await ui.act(async () => {
      window.dispatchEvent(new window.MouseEvent("pointerup", { bubbles: true, clientX: 24, clientY: 10 }));
    });
    await ui.act(async () => new Promise((r) => setTimeout(r, 180)));
    assert.deepEqual(railOrder(), ["codex", "claude-code", "gemini"], "指针拖拽松手后顺滑落位并更新顺序");

    // 右键恢复默认顺序
    await ui.act(async () => {
      ui.el
        .querySelector<HTMLButtonElement>('button[data-rail-agent="codex"]')!
        .dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }));
    });
    await ui.click("恢复默认顺序");
    assert.deepEqual(railOrder(), ["claude-code", "codex", "gemini"]);
    assert.equal(window.localStorage.getItem("ccode.chatAgentOrder"), null);
  } finally {
    await ui.close();
  }
});

test("标注第 1 期：出图胶囊开启时正文切上方全宽、区分标出来问 AI（不开出图）与出图改图、框选附带坐标、文件引用走顶部条", async () => {
  const ui = await mount();
  try {
    const win = ui.el.ownerDocument.defaultView!;
    Object.defineProperty(win.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
    Object.defineProperty(win.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 500 });
    const origSvgRect = win.SVGElement.prototype.getBoundingClientRect;
    win.SVGElement.prototype.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 800, height: 400, right: 800, bottom: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const origCreate = win.document.createElement.bind(win.document);
    // JSDOM 下伪造 canvas.toBlob、globalThis.Image 与 save_clipboard_image，验证带框发送时导出标注图并附带百分比坐标
    const origGlobalImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const baseInvoke = internals.invoke;
    internals.invoke = async (command, args) =>
      command === "save_clipboard_image" ? "/tmp/ccode/marked-1.png" : baseInvoke(command, args);
    class FakeImage {
      src = "";
      decode = async () => {};
    }
    Object.defineProperty(globalThis, "Image", { value: FakeImage, configurable: true, writable: true });
    win.document.createElement = ((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreate(tag, opts);
      if (tag === "canvas") {
        (el as unknown as { getContext: () => unknown }).getContext = () => ({
          save() {},
          restore() {},
          translate() {},
          drawImage() {},
          beginPath() {},
          moveTo() {},
          lineTo() {},
          closePath() {},
          arc() {},
          rect() {},
          fill() {},
          stroke() {},
          fillRect() {},
          fillText() {},
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 1,
          lineJoin: "",
          lineCap: "",
          font: "",
          textAlign: "",
          textBaseline: "",
        });
        (el as unknown as { toBlob: (cb: (b: Blob | null) => void) => void }).toBlob = (cb) =>
          cb(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));
      }
      return el;
    }) as typeof win.document.createElement;

    try {
      const sent: string[] = [];
      const toggles: boolean[] = [];
      const openedFiles: string[] = [];
      const makeImageGen = (on: boolean) => ({
        on,
        model: "gpt-image-2.6",
        setOn: (v: boolean) => toggles.push(v),
        onEditImage: () => toggles.push(true),
        pill: ui.h("span", { "data-testid": "image-pill" }, "gpt-image-2.6"),
        issue: null,
        directive: (_text: string, edit: boolean) => ({ line: `IMAGE_GEN_${edit ? "EDIT" : "NEW"}:` }),
        onSent: () => {},
      });

      // 1) 出图胶囊关闭时单排、开启时切 data-stacked="1" 让正文占上方全宽
      await ui.render(ui.h(ui.Composer, { onSend: async (t: string) => (sent.push(t), null), cwd: "/proj", imageGen: makeImageGen(false) }));
      assert.equal(ui.el.querySelector(".ccode-composer-row")?.getAttribute("data-stacked"), null);
      await ui.render(ui.h(ui.Composer, { onSend: async (t: string) => (sent.push(t), null), cwd: "/proj", imageGen: makeImageGen(true) }));
      assert.equal(ui.el.querySelector(".ccode-composer-row")?.getAttribute("data-stacked"), "1", "挂出图胶囊时切双排免得把正文挤偏");

      // 2) 「标出来问 AI」（annotate）：主动关闭已开的出图模式、默认选中意见框、不出移除背景/调整画幅、发送直带原图/标注图路径与坐标
      await ui.render(
        ui.h(ui.Composer, {
          onSend: async (t: string) => (sent.push(t), null),
          cwd: "/proj",
          imageGen: makeImageGen(true),
          seedInsert: { text: "", paths: [], annotate: "/proj/figures/cover.png" },
          onSeedConsumed: () => undefined,
        }),
      );
      assert.equal(toggles.at(-1), false, "进「标出来问 AI」时若出图模式开着要主动关掉");
      // 模拟父级把 imageGen.on 切回 false 后继续在标注台画框
      await ui.render(
        ui.h(ui.Composer, {
          onSend: async (t: string) => (sent.push(t), null),
          cwd: "/proj",
          imageGen: makeImageGen(false),
        }),
      );
      const stage = ui.el.querySelector('[role="region"][aria-label="看图与标注"]')!;
      assert.ok(stage, "标出来问 AI 直接展开标注台");
      assert.equal(stage.textContent?.includes("移除背景"), false, "发给 Agent 模式不出出图模型快捷词");
      const boxToolBtn = Array.from(stage.querySelectorAll("button")).find((b) => b.textContent?.includes("意见框"));
      assert.equal(boxToolBtn?.getAttribute("aria-pressed"), "true", "进入即默认选中意见框，免多点一次");
      const img = stage.querySelector("img")!;
      Object.defineProperty(img, "naturalWidth", { value: 1000 });
      Object.defineProperty(img, "naturalHeight", { value: 500 });
      await ui.act(async () => img.dispatchEvent(new win.Event("load")));
      const svg = stage.querySelector<SVGSVGElement>('svg[aria-label="标注"]')!;
      await ui.act(async () => {
        svg.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, clientX: 80, clientY: 100, button: 0 }));
      });
      await ui.act(async () => {
        svg.dispatchEvent(new win.MouseEvent("pointermove", { bubbles: true, clientX: 400, clientY: 300, button: 0 }));
      });
      await ui.act(async () => {
        svg.dispatchEvent(new win.MouseEvent("pointerup", { bubbles: true, clientX: 400, clientY: 300, button: 0 }));
      });
      assert.equal(ui.el.querySelector("textarea")!.value, "① ", "画完框直接接上 ①");
      await typeInto(ui, "① 把这里的坐标轴字号放大");
      await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
      assert.equal(sent.length, 1);
      assert.match(sent[0], /^① 把这里的坐标轴字号放大\n（标注位置：框1：横向 10%–50%、纵向 25%–75%）\n\/tmp\/ccode\/marked-1\.png$/);
      assert.doesNotMatch(sent[0], /IMAGE_GEN_|原图：|标注图：/, "发给 Agent 时不走 image-gen 也不加原图前缀");

      // 3) 「出图改图」（edit）：自动开启出图模式、默认选中意见框、保留「移除背景」、带框发出去附坐标 + 标注图/原图行
      await ui.render(
        ui.h(ui.Composer, {
          onSend: async (t: string) => (sent.push(t), null),
          cwd: "/proj",
          imageGen: makeImageGen(false),
          seedInsert: { text: "", paths: [], edit: "/proj/figures/cover.png" },
          onSeedConsumed: () => undefined,
        }),
      );
      assert.equal(toggles.at(-1), true, "进「出图改图」自动打开出图模式");
      await ui.render(
        ui.h(ui.Composer, {
          onSend: async (t: string) => (sent.push(t), null),
          cwd: "/proj",
          imageGen: makeImageGen(true),
        }),
      );
      const editStage = ui.el.querySelector('[role="region"][aria-label="看图与标注"]')!;
      assert.ok(editStage.textContent?.includes("移除背景"), "出图改图保留快捷词");
      const editBoxBtn = Array.from(editStage.querySelectorAll("button")).find((b) => b.textContent?.includes("意见框"));
      assert.equal(editBoxBtn?.getAttribute("aria-pressed"), "true", "出图改图同样默认选中意见框");
      const editImg = editStage.querySelector("img")!;
      Object.defineProperty(editImg, "naturalWidth", { value: 1000 });
      Object.defineProperty(editImg, "naturalHeight", { value: 500 });
      await ui.act(async () => editImg.dispatchEvent(new win.Event("load")));
      const editSvg = editStage.querySelector<SVGSVGElement>('svg[aria-label="标注"]')!;
      await ui.act(async () => {
        editSvg.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, clientX: 160, clientY: 100, button: 0 }));
      });
      await ui.act(async () => {
        editSvg.dispatchEvent(new win.MouseEvent("pointermove", { bubbles: true, clientX: 480, clientY: 300, button: 0 }));
      });
      await ui.act(async () => {
        editSvg.dispatchEvent(new win.MouseEvent("pointerup", { bubbles: true, clientX: 480, clientY: 300, button: 0 }));
      });
      await typeInto(ui, "① 把背景换成浅灰");
      await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
      assert.equal(
        sent[1],
        "IMAGE_GEN_EDIT:\n① 把背景换成浅灰\n（标注位置：框1：横向 20%–60%、纵向 25%–75%）\n标注图：/tmp/ccode/marked-1.png\n原图：/proj/figures/cover.png",
      );

      // 4) 文件划选引用：挂进顶部引用条，不污染打字框，点「查看文件」可跳回，发送按「引自《…》」格式发出
      await ui.render(
        ui.h(ui.Composer, {
          onSend: async (t: string) => (sent.push(t), null),
          cwd: "/proj",
          onOpenQuoteFile: (p: string) => openedFiles.push(p),
          seedInsert: {
            text: "",
            paths: [],
            quote: {
              sourceKeys: [],
              sourceText: "4.10 审查报告与处理意见",
              text: "4.10 审查报告与处理意见",
              range: null,
              sourceLabel: "user-guide.md",
              filePath: "/proj/docs/user-guide.md",
            },
          },
          onSeedConsumed: () => undefined,
        }),
      );
      assert.equal(ui.el.querySelector("textarea")!.value, "", "文件引用不再灌进打字框");
      const quoteCard = ui.el.querySelector('[aria-label="引用草稿"]');
      assert.ok(quoteCard);
      assert.match(quoteCard!.textContent ?? "", /引自 user-guide\.md/);
      await ui.click("查看文件");
      assert.deepEqual(openedFiles, ["/proj/docs/user-guide.md"]);
      await typeInto(ui, "帮我把这一节改简短");
      await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
      assert.equal(sent[2], "> 引自《user-guide.md》：\n> 4.10 审查报告与处理意见\n\n帮我把这一节改简短");
    } finally {
      internals.invoke = baseInvoke;
      win.SVGElement.prototype.getBoundingClientRect = origSvgRect;
      win.document.createElement = origCreate;
      if (origGlobalImage) Object.defineProperty(globalThis, "Image", origGlobalImage);
      else delete (globalThis as Record<string, unknown>).Image;
    }
  } finally {
    await ui.close();
  }
});

test("标注第 2 期：输入框上方统一「N 条批注」折叠条支持展开编辑、定位、删单条、结构化发送与失败回滚", async () => {
  const ui = await mount();
  const scope = "tab-ann-ui";
  const store = (ui as unknown as { useChatAnnotationsStore: typeof import("../src/chat-annotations").useChatAnnotationsStore }).useChatAnnotationsStore;
  const makeAnn = (ui as unknown as { makeTextAnnotation: typeof import("../src/chat-annotations").makeTextAnnotation }).makeTextAnnotation;
  store.getState().clear(scope);
  try {
    const sent: string[] = [];
    const located: Array<[string, number | null | undefined]> = [];
    let shouldFail = false;
    const renderComposer = () =>
      ui.render(
        ui.h(ui.Composer, {
          onSend: async (t: string) => {
            if (shouldFail) return "网络断了";
            sent.push(t);
            return null;
          },
          cwd: "/proj",
          draftKey: "tab:ann-ui",
          annotationScope: scope,
          onOpenQuoteFile: (p: string, line?: number | null) => located.push([p, line]),
        }),
      );

    await renderComposer();
    assert.equal(ui.el.querySelector('[aria-label="待发批注"]'), null, "无批注时不占高度");

    await ui.act(async () => {
      store.getState().add(
        scope,
        makeAnn({
          excerpt: "4.10 审查报告",
          comment: "原意见",
          fileName: "user-guide.md",
          filePath: "/proj/docs/user-guide.md",
        }),
      );
      store.getState().add(
        scope,
        makeAnn({
          excerpt: "const x = 1;",
          comment: "改名",
          fileName: "app.ts",
          filePath: "/proj/src/app.ts",
          line: 20,
          endLine: 22,
        }),
      );
    });

    const tray = ui.el.querySelector('[aria-label="待发批注"]')!;
    assert.ok(tray, "有批注时浮出紧凑折叠条");
    assert.match(tray.textContent ?? "", /2 条批注/);
    assert.match(tray.textContent ?? "", /app\.ts:20-22/);

    // 展开批注列表：定位第 2 条、原地修改第 1 条意见、删除第 2 条
    await ui.click("2 条批注");
    const locateBtns = Array.from(tray.querySelectorAll<HTMLButtonElement>("button")).filter((b) => b.textContent === "定位");
    assert.equal(locateBtns.length, 2);
    await ui.act(async () => locateBtns[1].click());
    assert.deepEqual(located, [["/proj/src/app.ts", 20]]);

    await ui.act(async () => tray.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条批注"]')!.click());
    const editInput = tray.querySelector<HTMLInputElement>("input")!;
    assert.equal(editInput.value, "原意见");
    await ui.act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(editInput, "改成三句总结");
      editInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await ui.act(async () => {
      editInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.match(tray.textContent ?? "", /改成三句总结/);

    await ui.act(async () => tray.querySelector<HTMLButtonElement>('button[aria-label="删除第 2 条批注"]')!.click());
    assert.match(tray.textContent ?? "", /1 条批注/);

    // 发送失败时回滚保留批注
    shouldFail = true;
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.equal(sent.length, 0);
    assert.equal(store.getState().byScope[scope]?.length, 1, "发失败时批注完整回滚");

    // 正常发出（即使打字框为空也能直接发）
    shouldFail = false;
    await ui.act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0],
      "请按以下 1 条批注处理：\n\n1. 《user-guide.md》\n   > 4.10 审查报告\n   批注：改成三句总结",
    );
    assert.equal(ui.el.querySelector('[aria-label="待发批注"]'), null, "发完自动清空批注条");
  } finally {
    store.getState().clear(scope);
    await ui.close();
  }
});
