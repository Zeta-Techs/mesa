import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { compile } from "@tailwindcss/node";
import { JSDOM } from "jsdom";

const appCss = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Settings} from './src/pages/SettingsPage';`,
    resolveDir: process.cwd(), loader: "tsx",
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  // 设置页「应用图标」预览图：内联成 data URL，打包不依赖 Vite 资源管线
  loader: { ".png": "dataurl", ".svg": "text" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [{ name: "settings-host", setup(b) {
    const stubs: Record<string, string> = {
      "../store": `export const useAppStore = select => select(window.__settingsUiHost.store);
        useAppStore.getState = () => window.__settingsUiHost.store;
        useAppStore.setState = value => Object.assign(window.__settingsUiHost.store, value);
        export const applyTheme = (...args) => window.__settingsUiHost.themeChanges.push(args);`,
      "../toast": "export const toast = (...args) => window.__settingsUiHost.toasts.push(args);",
      "../components/ConfirmDialog": "export const confirmDialog = async () => false; export const alertDialog = async () => {};",
      "@tauri-apps/api/event": "export const listen = async () => () => {};",
      "@tauri-apps/plugin-process": "export const relaunch = async () => { throw new Error('不应触发重启'); }; export const exit = async () => { throw new Error('不应触发退出'); };",
    };
    b.onResolve({ filter: /App\.css\?raw$/ }, () => ({ path: "app-css", namespace: "settings-css" }));
    b.onLoad({ filter: /.*/, namespace: "settings-css" }, () => ({ contents: `export default ${JSON.stringify(appCss)};`, loader: "js" }));
    // AgentIcon 的厂商图标以 ?raw 内联，测试里桩成空 svg 字符串
    b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: "svg-raw" }));
    b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({ contents: `export default "<svg></svg>";`, loader: "js" }));
    b.onResolve({ filter: /.*/ }, (args) => args.path in stubs ? { path: args.path, namespace: "settings-stub" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "settings-stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
  } }],
});

const sections = [
  "外观",
  "聊天",
  "桌宠与形象",
  "终端",
  "通用",
  "快捷键",
  "AI 与 Agent",
  "手机与协作",
  "研究档案",
  "用量与预算",
  "网络",
  "诊断",
  "数据与存储",
  "更新与关于",
];

async function renderSettings(
  options: {
    request?: string;
    update?: boolean;
    visible?: boolean;
    storageError?: boolean;
    mode?: "page" | "modal";
    onClose?: () => void;
    onOpenFeedback?: () => void;
    initialDailySpendGuardUsd?: number;
    readPricingImpl?: () => Promise<string>;
    writePricingImpl?: (text: string) => Promise<void>;
  } = {},
) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const scrolled: string[] = [];
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
    value(this: HTMLElement) { scrolled.push(this.id); },
  });
  const legacy = JSON.stringify({ appearance: true, network: true, storage: false, diag: false });
  dom.window.localStorage.setItem("ccode.settings.sections", legacy);
  const calls: Array<{ command: string; args: any }> = [];
  const patches: Record<string, unknown>[] = [];
  const data = {
    storageError: options.storageError ?? false, saveError: false, settingsLoads: 0, profilesLoads: 0,
    loginStart: { enabled: false, unavailable: null as string | null },
    themes: [] as unknown[], themeChanges: [] as unknown[], toasts: [] as unknown[],
    store: {
      settings: {
        theme: "midnight",
        terminalFontSize: 14,
        terminalFontFamily: "JetBrains Mono",
        scrollback: 10000,
        rateUsdCny: 7,
        outboundProxy: "",
        outboundNoProxy: "",
        ...(options.initialDailySpendGuardUsd !== undefined
          ? { dailySpendGuardUsd: options.initialDailySpendGuardUsd }
          : {}),
      },
      profiles: [{ id: "codex-a", name: "Official", agent: "codex", models: ["gpt-6-astra"] }],
      appUpdate: options.update ? { version: "1.1.0", currentVersion: "1.0.0", body: "测试更新说明", downloadAndInstall: async () => { throw new Error("不应下载"); } } : null,
      appUpdateStatus: "none", appUpdateError: null, depCheck: null,
      loadSettings: async () => { data.settingsLoads++; },
      loadAll: async () => { data.profilesLoads++; },
      updateSettings: async (patch: Record<string, unknown>) => {
        if (data.saveError) throw new Error("保存被拒绝");
        patches.push(patch);
        data.store.settings = { ...data.store.settings, ...patch };
      },
      checkAppUpdate: async () => {}, refreshDepCheck: async () => {},
      settingsSectionReq: options.request ?? null as string | null,
      setSettingsSectionReq: (value: string | null) => { data.store.settingsSectionReq = value; },
    },
  };
  Object.assign(dom.window, {
    __settingsUiHost: data,
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: unknown) => {
        calls.push({ command, args });
        if (command === "font_status") return [];
        if (command === "login_start_status") return data.loginStart;
        if (command === "login_start_set") {
          if (data.saveError) throw new Error("系统没有保存这项设置");
          return (data.loginStart = { enabled: (args as { enabled: boolean }).enabled, unavailable: null });
        }
        if (command === "read_pricing_file") {
          return options.readPricingImpl ? await options.readPricingImpl() : "";
        }
        if (command === "write_pricing_file") {
          const text = (args as { text: string })?.text ?? "";
          if (options.writePricingImpl) await options.writePricingImpl(text);
          return;
        }
        if (command === "usage_unpriced_models" || command === "usage_pricing_preview") return [];
        if (command === "hooks_attention_support") return [];
        if (command === "get_app_log") return [{ ts: "2026-09-11T00:00:00Z", level: "info", target: "test", message: "只读诊断" }];
        if (command === "active_background_runs" || command === "list_custom_runtimes") return [];
        if (command === "app_storage_usage") {
          if (data.storageError) throw new Error("不可读");
          return [{ label: "缓存", path: "/data/cache", bytes: 2048, exists: true }];
        }
        if (command === "plugin:app|version") return "1.0.0";
        if (command === "plugin:opener|reveal_item_in_dir") return;
        if (command === "plugin:opener|open_url") return;
        if (command === "inst_session_status") {
          return {
            prefixConfigured: false,
            prefixHost: "",
            loginUrlSaved: false,
            sessionPresent: false,
            updatedAt: null,
            cookieCount: 0,
            domains: [],
          };
        }
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
  const { createElement: h, act, createRoot, Settings } = compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const render = async (visible = options.visible ?? true) =>
    act(async () =>
      root.render(
        h(Settings, {
          visible,
          mode: options.mode,
          onClose: options.onClose,
          onOpenFeedback: options.onOpenFeedback,
        }),
      ),
    );
  await render();
  const nav = () => host.querySelector('nav[aria-label="设置分区"]')!;
  const content = () => host.querySelector<HTMLElement>("#settings-content")!;
  function button(label: string, parent: ParentNode = host): HTMLButtonElement {
    const result = Array.from(parent.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
    assert.ok(result, `缺少按钮：${label}`);
    return result;
  }
  const select = async (label: string) => act(async () => {
    const result = Array.from(nav().querySelectorAll("button")).find((b) => b.textContent?.startsWith(label));
    assert.ok(result, `缺少分区：${label}`);
    result.click();
  });
  return {
    dom, host, data, calls, patches, nav, content, button, select, render, act, scrolled, legacy,
    click: async (label: string, parent?: ParentNode) => act(async () => button(label, parent).click()),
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

test("设置导航：三组十四项始终可见，无高级总折叠或描边胶囊", async () => {
  const view = await renderSettings();
  try {
    assert.deepEqual(Array.from(view.nav().querySelectorAll("button")).map((b) => b.textContent), sections);
    assert.deepEqual(Array.from(view.nav().querySelectorAll("p")).map((p) => p.textContent), ["常用", "AI 与协作", "系统"]);
    assert.ok(!view.nav().textContent!.includes("高级设置"));
    assert.equal(view.nav().querySelector("[aria-expanded]"), null);
    for (const button of view.nav().querySelectorAll("button")) {
      assert.ok(!button.classList.contains("border"));
      assert.ok(!button.classList.contains("rounded-full"));
      assert.equal(button.getAttribute("aria-controls"), "settings-content");
    }
    assert.equal(view.nav().querySelector('[aria-current="page"]')!.textContent, "外观");
    assert.equal(view.content().querySelectorAll("section").length, 1);
    assert.equal(view.content().querySelector("h2")!.textContent, "外观");
    assert.equal(view.content().querySelector("h2 button"), null, "内容标题不再伪装折叠按钮");
    assert.deepEqual(view.calls.map((call) => call.command), ["font_status"], "旧折叠记忆不触发后台存储或日志读取");
    assert.equal(view.dom.window.localStorage.getItem("ccode.settings.sections"), view.legacy, "不破坏用户原有存储项");
    assert.equal(view.patches.length, 0);
  } finally { await view.close(); }
});

test("十四个分区可直接切换，只显示选中内容，并按需读取诊断与存储", async () => {
  const view = await renderSettings();
  try {
    for (const label of sections) {
      await view.select(label);
      assert.equal(view.content().querySelectorAll(":scope > section").length, 1);
      assert.equal(view.content().querySelector("h2")!.textContent, label);
      const selected = view.nav().querySelector('[aria-current="page"]')!;
      assert.equal(view.nav().querySelectorAll('[aria-current="page"]').length, 1);
      assert.equal(view.content().getAttribute("aria-labelledby"), selected.id);
    }
    assert.ok(view.calls.some((call) => call.command === "read_pricing_file"));
    assert.ok(view.calls.some((call) => call.command === "get_app_log"));
    assert.equal(view.calls.filter((call) => call.command === "app_storage_usage").length, 1);
    await view.select("数据与存储");
    assert.equal(view.calls.filter((call) => call.command === "app_storage_usage").length, 1, "已读取存储结果不重复扫描");
    await view.click("定位", view.content());
    assert.ok(view.calls.some((call) => call.command === "plugin:opener|reveal_item_in_dir"));
    assert.equal(view.patches.length, 0, "切换导航与读取内容不写设置");
    assert.ok(view.scrolled.length >= sections.length - 1, "切换分区回到内容顶部");
  } finally { await view.close(); }
});

test("外部跳转优先于更新自动打开，旧 update 深链自动落到更新与关于", async () => {
  for (const request of [undefined, "diag", "network", "update", "pet"]) {
    const view = await renderSettings({ request, update: true });
    try {
      const expected =
        request === "diag"
          ? "诊断"
          : request === "network"
            ? "网络"
            : request === "pet"
              ? "桌宠与形象"
              : "更新与关于";
      assert.ok(view.nav().querySelector('[aria-current="page"]')!.textContent!.startsWith(expected));
      assert.match(view.nav().textContent!, /更新与关于可更新/);
      assert.equal(view.data.store.settingsSectionReq, null);
      await view.select("更新与关于");
      assert.match(view.content().textContent!, /测试更新说明/);
      view.button("下载并安装", view.content());
      assert.equal(view.patches.length, 0);
    } finally { await view.close(); }
  }
  const unknown = await renderSettings({ request: "does-not-exist" });
  try {
    assert.equal(unknown.nav().querySelector('[aria-current="page"]')!.textContent, "外观");
    assert.equal(unknown.data.store.settingsSectionReq, null);
  } finally { await unknown.close(); }
});

test("隐藏页面不消费跳转请求，回到设置后仍直接打开目标分区", async () => {
  const view = await renderSettings({ request: "storage", visible: false });
  try {
    assert.equal(view.calls.length, 0);
    assert.equal(view.data.store.settingsSectionReq, "storage");
    await view.render(true);
    assert.equal(view.nav().querySelector('[aria-current="page"]')!.textContent, "数据与存储");
    assert.match(view.content().textContent!, /缓存/);
    assert.equal(view.data.store.settingsSectionReq, null);
  } finally { await view.close(); }
});

test("外观：跟随系统开着时深浅两排各选一套；导入配色存成色卡，乱粘报错不动设置", async () => {
  const view = await renderSettings();
  try {
    await view.select("外观");
    const pressed = () =>
      Array.from(view.content().querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"][title]')).map((b) => b.title);
    assert.deepEqual(pressed(), ["切换到沉浸黑"], "没跟随时只有一个选中框");

    await view.click("主题跟随系统深浅");
    assert.deepEqual(view.patches.at(-1), {
      themeFollowSystem: true, themeDark: "midnight", themeLight: "midnight-light",
    });
    await view.render();
    assert.equal(pressed().length, 2, "跟随时深、浅各一个选中框");

    // jsdom 没有 matchMedia，按系统浅色算：点深色一排只记下来，眼前换成浅色那套
    const dark = Array.from(view.content().querySelectorAll<HTMLButtonElement>("button")).find((b) => b.title.startsWith("系统深色时用琥珀"))!;
    assert.ok(dark, "跟随时色卡说明写清哪一边用");
    await view.act(async () => dark.click());
    assert.equal(view.patches.at(-1)!.themeDark, "ayu");
    assert.equal(view.patches.at(-1)!.themeLight, "midnight-light");
    await view.render();

    const paste = async (text: string) => {
      const input = view.content().querySelector<HTMLInputElement>('input[aria-label="粘贴配色文字"]')!;
      await view.act(async () => {
        Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, text);
        input.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
      });
      await view.click("导入");
    };
    await view.click("导入配色");
    const before = view.patches.length;
    await paste("随便一句话");
    assert.equal(view.patches.length, before);
    assert.match(view.host.querySelector('[role="alert"]')!.textContent!, /没认出配色/);
    await paste('mesa-theme:{"name":"青瓷","rail":"#1f2937","canvas":"#111827","accent":"#38bdf8"}');
    const saved = view.patches.at(-1) as { customThemes: Array<{ id: string; name: string }>; themeDark: string };
    assert.equal(saved.customThemes[0].name, "青瓷");
    assert.equal(saved.themeDark, `card:${saved.customThemes[0].id}`, "跟随开着时导入的深色配色记成深色那边用的");
  } finally {
    await view.close();
  }
});

test("设置保存与错误反馈保持原逻辑；网络输入仍按 Enter 提交", async () => {
  const view = await renderSettings();
  try {
    await view.select("网络");
    const proxy = view.content().querySelector<HTMLInputElement>('input[placeholder="http://127.0.0.1:7890"]')!;
    assert.ok(proxy);
    await view.act(async () => {
      Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, "value")!.set!.call(proxy, " http://localhost:7890 ");
      proxy.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(view.patches.length, 0);
    await view.act(async () => proxy.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    assert.deepEqual(view.patches, [{ outboundProxy: "http://localhost:7890" }]);
    view.data.saveError = true;
    await view.act(async () => proxy.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    assert.match(view.host.querySelector('[role="alert"]')!.textContent!, /保存被拒绝/);
    assert.equal(view.patches.length, 1);

    assert.match(view.content().textContent!, /学校图书馆/);
    // 学校图书馆使用自绘 MenuSelect 选访问方式；默认校园网，不出校外访问链接框
    const access = view.content().querySelector<HTMLButtonElement>('button[aria-label="怎么访问学校订阅的全文"]')!;
    assert.ok(access);
    assert.match(access.textContent ?? "", /校园网或学校 VPN/);
    assert.equal(view.content().querySelector('input[aria-label="校外访问链接"]'), null);
    for (const label of ["登录学校账号", "登录好了", "内嵌窗登录", "我已登录，保存会话"]) {
      assert.equal(
        Array.from(view.content().querySelectorAll("button")).some((b) => b.textContent?.trim() === label),
        false,
        label,
      );
    }
    view.data.saveError = false;
    await view.act(async () => access.click());
    const proxyOpt = Array.from(view.dom.window.document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find((b) => b.textContent?.trim() === "学校的校外访问链接");
    assert.ok(proxyOpt, "学校图书馆下拉里应有「学校的校外访问链接」选项");
    await view.act(async () => proxyOpt.click());
    assert.deepEqual(view.patches.at(-1), { institutionalAccess: "proxy" });

    // 不走代理的地址：多行文本框，失焦自动规整为标准英文逗号串并整理成每行一条
    const noProxy = view.content().querySelector<HTMLTextAreaElement>('textarea[aria-label="不走代理的地址"]')!;
    assert.ok(noProxy, "网络分区应使用多行文本框展示不走代理的地址");
    await view.act(async () => {
      Object.getOwnPropertyDescriptor(view.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(
        noProxy,
        "localhost\n127.0.0.1，example.com\nlocalhost\n",
      );
      noProxy.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    });
    await view.act(async () => {
      noProxy.dispatchEvent(new view.dom.window.FocusEvent("focusout", { bubbles: true }));
    });
    assert.deepEqual(view.patches.at(-1), { outboundNoProxy: "localhost,127.0.0.1,example.com" });
    assert.equal(noProxy.value, "localhost\n127.0.0.1\nexample.com");

    // 用量与预算：清空汇率失焦时自动回填原值，绝不静默保存为 0
    await view.select("用量与预算");
    const rateInput = view.content().querySelector<HTMLInputElement>('input[aria-label="汇率（USD→CNY）"]')!;
    assert.ok(rateInput);
    const patchCountBefore = view.patches.length;
    await view.act(async () => {
      Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, "value")!.set!.call(rateInput, "");
      rateInput.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    });
    await view.act(async () => {
      rateInput.dispatchEvent(new view.dom.window.FocusEvent("focusout", { bubbles: true }));
    });
    assert.equal(view.patches.length, patchCountBefore, "清空汇率不应提交 rateUsdCny=0");
    assert.equal(rateInput.value, "7", "清空汇率失焦应回填已存汇率");
  } finally { await view.close(); }
  const storage = await renderSettings({ request: "storage", storageError: true });
  try {
    assert.match(storage.content().textContent!, /存储占用统计失败/);
    assert.equal(storage.nav().querySelectorAll("button").length, 14);
  } finally { await storage.close(); }
});

test("会话自动命名开关在 AI 与 Agent 分区：默认开，点一下 patch autoTitleSessions=false", async () => {
  const view = await renderSettings();
  try {
    await view.select("AI 与 Agent");
    const toggle = view.content().querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="会话自动命名"]',
    )!;
    assert.ok(toggle, "AI 与 Agent 分区缺少「会话自动命名」开关");
    // store 夹具没写 autoTitleSessions：断言的就是「缺省 = 默认开」这条路径
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    await view.act(async () => toggle.click());
    assert.deepEqual(view.patches, [{ autoTitleSessions: false }]);
  } finally { await view.close(); }
});

const switchOf = (view: { content: () => HTMLElement }, label: string) =>
  view.content().querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`)!;

test("登录时启动：状态从系统现查，拨动写回系统而不是 Mesa 设置；写失败时开关不动，开发版不能拨", async () => {
  const view = await renderSettings();
  try {
    await view.select("通用");
    assert.equal(switchOf(view, "登录时启动").getAttribute("aria-checked"), "false");
    view.data.saveError = true;
    await view.click("登录时启动");
    assert.equal(switchOf(view, "登录时启动").getAttribute("aria-checked"), "false", "没写成就不显示为开");
    view.data.saveError = false;
    await view.click("登录时启动");
    assert.equal(switchOf(view, "登录时启动").getAttribute("aria-checked"), "true");
    assert.deepEqual(view.patches, []);

    view.data.loginStart = { enabled: false, unavailable: "开发版不登记登录启动，请在正式版里开" };
    await view.select("聊天");
    await view.select("通用");
    assert.equal(switchOf(view, "登录时启动").disabled, true);
    assert.match(view.content().textContent ?? "", /开发版不登记登录启动/);
  } finally { await view.close(); }
});

test("一轮做完时提醒、保持唤醒：缺省不提醒、保持；关掉总开关后不再列出电池那一项", async () => {
  const view = await renderSettings();
  try {
    await view.select("通用");
    await view.click("离开窗口时");
    assert.equal(switchOf(view, "运行时保持唤醒").getAttribute("aria-checked"), "true");
    await view.click("用电池时也保持唤醒");
    await view.click("运行时保持唤醒");
    assert.deepEqual(view.patches, [
      { turnDoneNotify: "unfocused" },
      { keepAwakeOnBattery: false },
      { keepAwake: false },
    ]);
    await view.render();
    assert.equal(switchOf(view, "用电池时也保持唤醒"), null);
  } finally { await view.close(); }
});

test("听写词典失焦才保存；自动收尾与提交信息风格写进本机那一份，和菜单里是同一项", async () => {
  const view = await renderSettings();
  try {
    const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string) =>
      view.act(async () => {
        const proto = el.tagName === "INPUT" ? view.dom.window.HTMLInputElement : view.dom.window.HTMLTextAreaElement;
        Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, text);
        el.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
      });
    await view.select("通用");
    const dict = view.content().querySelector<HTMLTextAreaElement>('textarea[aria-label="听写词典"]')!;
    await view.act(async () => dict.focus());
    await type(dict, "PyTorch\n类器官 = 类七关");
    assert.match(view.content().textContent ?? "", /共 2 个词/);
    assert.deepEqual(view.patches, [], "输入途中不保存");
    await view.act(async () => dict.blur());
    assert.deepEqual(view.patches, [{ dictationTerms: "PyTorch\n类器官 = 类七关" }]);

    await view.click("14 天");
    assert.equal(view.dom.window.localStorage.getItem("ccode.sidebar.autoSettleDays"), "14");
    await view.select("AI 与 Agent");
    const style = view.content().querySelector<HTMLInputElement>('input[aria-label="提交信息风格"]')!;
    await type(style, "全英文");
    assert.equal(view.dom.window.localStorage.getItem("ccode.commitStyle"), "全英文");
    assert.equal(style.value, "全英文");
    assert.equal(view.patches.length, 1, "本机偏好不写进设置文件");
  } finally { await view.close(); }
});

test("听写词典写到一半按 Esc 关掉设置：没有失焦也会存下来", async () => {
  const view = await renderSettings();
  let open = true;
  try {
    await view.select("通用");
    const dict = view.content().querySelector<HTMLTextAreaElement>('textarea[aria-label="听写词典"]')!;
    await view.act(async () => {
      Object.getOwnPropertyDescriptor(view.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(dict, "CRISPR");
      dict.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual(view.patches, []);
    await view.close();
    open = false;
    assert.deepEqual(view.patches, [{ dictationTerms: "CRISPR" }]);
  } finally { if (open) await view.close(); }
});

test("更新与关于页身份卡 GitHub 链接：打开仓库", async () => {
  const view = await renderSettings();
  try {
    await view.select("更新与关于");
    assert.equal(view.content().querySelector(".ccode-repo-star-stage"), null);
    const button = view.button("GitHub", view.content());
    assert.ok(button.querySelector("svg"), "按钮上要有 GitHub 图标");
    await view.click("GitHub", view.content());
    const open = view.calls.find((call) => call.command === "plugin:opener|open_url");
    assert.equal(open?.args?.url, "https://github.com/Zeta-Techs/mesa");
  } finally { await view.close(); }
});

test("侧栏与内容行按实际容器宽度响应，不靠整窗宽度挤压内容", async () => {
  const compiled = await compile(appCss, { base: fileURLToPath(new URL("../src/", import.meta.url)), onDependency() {} });
  const css = compiled.build([
    "@container", "@container/settings", "@min-[48rem]:grid-cols-[11rem_minmax(0,1fr)]",
    "@min-[48rem]:sticky", "@min-[48rem]:flex-col",
    "@min-[40rem]/settings:grid-cols-[minmax(12rem,20rem)_minmax(0,1fr)]",
  ]);
  assert.match(css, /@container \(width >= 48rem\)/);
  assert.match(css, /grid-template-columns: 11rem minmax\(0,1fr\)/);
  assert.match(css, /@container settings \(width >= 40rem\)/);
  assert.match(css, /grid-template-columns: minmax\(12rem,20rem\) minmax\(0,1fr\)/);
  assert.match(css, /container-type: inline-size/);
  assert.match(css, /position: sticky/);
});

test("悬浮设置大窗模式（mode=modal）：左搜索分区精简无底栏冗余，右标题头与关闭钮且不重复画标题", async () => {
  let closed = 0;
  let feedbackOpened = 0;
  const view = await renderSettings({
    mode: "modal",
    onClose: () => {
      closed++;
    },
    onOpenFeedback: () => {
      feedbackOpened++;
    },
  });
  try {
    const header = view.host.querySelector("header")!;
    assert.ok(header, "modal 模式右栏顶部应有分区头");
    assert.match(header.textContent ?? "", /外观/);
    assert.match(header.textContent ?? "", /主题配色、窗口透明度/);
    // Section 内不再重复画第二份 h2
    assert.equal(view.content().querySelectorAll("section > header > h2").length, 0);
    // 左侧导航栏底部已移除冗余的发送反馈与版本信息（统一留在「更新与关于」分区）
    const asideText = view.host.querySelector("aside")?.textContent ?? "";
    assert.doesNotMatch(asideText, /发送反馈/);
    assert.doesNotMatch(asideText, /v1\.0\.0/);

    await view.select("网络");
    assert.match(view.host.querySelector("header")?.textContent ?? "", /网络/);
    assert.match(view.host.querySelector("header")?.textContent ?? "", /出网代理/);

    await view.select("更新与关于");
    assert.match(view.content().textContent ?? "", /v1\.0\.0/);
    await view.click("打开反馈表单");
    assert.equal(feedbackOpened, 1);

    await view.click("关闭设置");
    assert.equal(closed, 1);
  } finally {
    await view.close();
  }
});

test("【R02 · V02A/V02B · M04】每日花费安全上限：10 → -1 / 0.001 / 空值失焦均保留 10，回车再失焦仅保存一次，显式关开关才解除限额", async () => {
  const view = await renderSettings({ request: "stats", initialDailySpendGuardUsd: 10 });
  try {
    const input = view.content().querySelector<HTMLInputElement>(
      'input[aria-label="每日花费安全上限（美元）"]',
    )!;
    const toggle = view.content().querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="启用每日花费安全上限"]',
    )!;
    assert.ok(input);
    assert.ok(toggle);
    assert.equal(input.value, "10");
    assert.equal(toggle.getAttribute("aria-checked"), "true");

    const setInputValue = async (val: string) => {
      await view.act(async () => {
        Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, "value")!.set!.call(
          input,
          val,
        );
        input.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
      });
    };

    for (const bad of ["-1", "0.001", ""]) {
      await setInputValue(bad);
      await view.act(async () => {
        input.dispatchEvent(new view.dom.window.FocusEvent("focusout", { bubbles: true }));
      });
      assert.equal(view.patches.length, 0, `输入 ${JSON.stringify(bad)} 不得提交 0 解除上限`);
      assert.equal(input.value, "10", `输入 ${JSON.stringify(bad)} 失焦后应回填 10`);
      assert.equal(view.data.store.settings.dailySpendGuardUsd, 10);
      assert.match(view.content().querySelector('[role="status"]')?.textContent ?? "", /保留原上限 \$10/);
    }

    // 输入有效金额 25.5：先按 Enter 再触发 focusout，只允许保存 1 次
    await setInputValue("25.5");
    await view.act(async () => {
      input.dispatchEvent(
        new view.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await view.act(async () => {
      input.dispatchEvent(new view.dom.window.FocusEvent("focusout", { bubbles: true }));
    });
    assert.deepEqual(view.patches, [{ dailySpendGuardUsd: 25.5 }], "回车再失焦只能提交一次");

    // 关闭再重新打开设置，数值与启用状态一致保留
    await view.render(false);
    await view.render(true);
    const reopenedInput = view.content().querySelector<HTMLInputElement>(
      'input[aria-label="每日花费安全上限（美元）"]',
    )!;
    assert.equal(reopenedInput.value, "25.5");

    // 只有明确点击开关关闭才提交 0 取消限额
    const reopenedToggle = view.content().querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="启用每日花费安全上限"]',
    )!;
    await view.act(async () => reopenedToggle.click());
    assert.deepEqual(view.patches.at(-1), { dailySpendGuardUsd: 0 });
    assert.equal(reopenedInput.value, "");
  } finally {
    await view.close();
  }
});

test("【R02 · V02A/V02B · M18】自定义定价：慢读晚到、双次切页、保存期间继续编辑、保存失败与重开设置均保护当前草稿", async () => {
  let resolveInitialRead!: (text: string) => void;
  let readCalls = 0;
  let resolveFirstWrite!: () => void;
  let failNextWrite = false;
  const writtenTexts: string[] = [];

  const view = await renderSettings({
    request: "stats",
    readPricingImpl: () => {
      readCalls += 1;
      if (readCalls === 1) {
        return new Promise<string>((resolve) => {
          resolveInitialRead = resolve;
        });
      }
      return Promise.resolve(writtenTexts.at(-1) ?? JSON.stringify({ "old-model": [1, 2] }));
    },
    writePricingImpl: async (text) => {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error("磁盘只读");
      }
      writtenTexts.push(text);
      if (writtenTexts.length === 1) {
        await new Promise<void>((resolve) => {
          resolveFirstWrite = resolve;
        });
      }
    },
  });

  try {
    // 1. 读请求尚未返回前，用户先点「＋ 添加模型」开始编辑
    await view.click("＋ 添加模型", view.content());
    const setField = async (label: string, val: string) => {
      const el = view.content().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      assert.ok(el, `缺少输入框 ${label}`);
      await view.act(async () => {
        Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, "value")!.set!.call(
          el,
          val,
        );
        el.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
      });
    };
    await setField("模型前缀", "kimi-k3");
    await setField("输入价", "3");
    await setField("输出价", "12");

    // 慢读此时才返回旧数据：绝不能覆盖用户当前草稿
    await view.act(async () => {
      resolveInitialRead(JSON.stringify({ "stale-disk": [99, 99] }));
    });
    assert.equal(
      view.content().querySelector<HTMLInputElement>('input[aria-label="模型前缀"]')!.value,
      "kimi-k3",
      "慢读晚到不得覆盖已编辑草稿",
    );

    // 2. 双次切页 + 关闭再重开设置：未保存草稿仍在，不触发覆盖读
    await view.select("网络");
    await view.select("用量与预算");
    await view.render(false);
    await view.render(true);
    assert.equal(
      view.content().querySelector<HTMLInputElement>('input[aria-label="输出价"]')!.value,
      "12",
      "切分区与关开设置后未保存草稿保持不变",
    );

    // 3. 点击保存，保存飞行期间继续把输出价从 12 改为 15
    await view.click("保存", view.content());
    await setField("输出价", "15");
    await view.act(async () => {
      resolveFirstWrite();
    });
    assert.ok(
      view.content().querySelector('[data-pricing-state="dirty"]'),
      "保存期间发生的新编辑必须继续标为未保存草稿",
    );
    assert.equal(
      view.content().querySelector<HTMLInputElement>('input[aria-label="输出价"]')!.value,
      "15",
    );

    // 4. 模拟下一次保存失败：保留草稿 15，同时可用「恢复已保存」对照/退回上次已保存的 12
    failNextWrite = true;
    await view.click("保存", view.content());
    assert.equal(
      view.content().querySelector<HTMLInputElement>('input[aria-label="输出价"]')!.value,
      "15",
      "保存失败不得丢失当前草稿",
    );

    // 5. 再次点击保存成功：落盘最终以最后确认值 15 为准，且 dirty 清除
    await view.click("保存", view.content());
    assert.deepEqual(JSON.parse(writtenTexts.at(-1)!), { "kimi-k3": [3, 15] });
    assert.equal(view.content().querySelector('[data-pricing-state="dirty"]'), null);
  } finally {
    await view.close();
  }
});
