/**
 * R2 T06 新项目设定卡与研究模板 UI 验收测试（对应 docs/design-research-main-chat.md §04 S01/S02/S04、§06.A、§11 F0/F1，验收 A12、A13）：
 * - A12：空项目首屏主对话可直接自由聊天；非科研项目与普通子会话不误插科研设定卡；展开模板设定（含英文综述锁定英文、四项在前 + 更多设定折叠）后点「取消」或「先不设」，以及项目页 TemplatePickModal 点「先不套」，均 0 次写入落盘；
 * - A13 + S04：连点应用（同步 ref 锁）仅发 1 次 `apply_pipeline_template`，保留既有课题主题，步骤/设定/主题/文献来源/清 opt-out 同一次调用完成；成功后原地切换「要先讨论检索范围和筛选标准吗？」邀请，「一起讨论」只预填输入框不自动发送；F1 已套过英文综述的项目再次选择时 0 次追加、不弹「改名追加」、提示「已套用」。
 */
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { pathKey } from "../src/path-utils.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import type {
  AppendStepsResultDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
} from "../src/types.ts";
import { createF1ReviewFixture, sha256File } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t06Invoke === "function") {
      const res = await globalThis.__t06Invoke(cmd, args);
      if (res !== undefined) return res;
    }
    return cmd === "home_dir" ? "/Users/u" : /exist|list|files|refs|paths|search/i.test(cmd) ? [] : null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen() { return () => {}; }
  export async function emitTo() {}
  const regDrop = async () => () => {};
  export function getCurrentWindow() { return { listen: async () => () => {}, onFocusChanged: async () => () => {} }; }
  export async function currentMonitor() { return null; }
  export function getCurrentWebview() { return { onDragDropEvent: regDrop }; }
  export function getCurrentWebviewWindow() { return { label: "main", listen: async () => () => {}, onFocusChanged: async () => () => {}, onDragDropEvent: regDrop }; }
  export class Channel { constructor() { this.onmessage = () => {}; } }
  export class LogicalPosition { constructor(x, y) { this.x = x; this.y = y; } }
  export class LogicalSize { constructor(width, height) { this.width = width; this.height = height; } }
  export const Menu = { new: async () => ({ popup: async () => {} }) };
  export async function readText() { return ""; }
  export async function writeText() {}
  export async function open() { return null; }
  export async function save() { return null; }
  export async function message() {}
  export async function ask() { return false; }
  export async function confirm() { return false; }
  export async function exit() {}
  export async function relaunch() {}
  export function getVersion() { return Promise.resolve("0.2.3"); }
  export const platform = () => (process.platform === "win32" ? "windows" : "macos");
  export async function check() { return null; }
  export async function isPermissionGranted() { return true; }
  export async function requestPermission() { return "granted"; }
  export async function onAction() { return { unregister: async () => {} }; }
  export async function registerActionTypes() {}
`;

const compiledBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      export { default as ChatSurface } from "./src/components/ChatSurface";
      export { default as ResearchMainStartCard } from "./src/components/ResearchMainStartCard";
      export { default as TemplatePickModal } from "./src/components/TemplatePickModal";
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  logLevel: "silent",
  plugins: [
    {
      name: "t06-test-boundaries",
      setup(b) {
        b.onResolve({ filter: /\.svg\?raw$/ }, (a) => ({ path: a.path, namespace: "svgraw" }));
        b.onLoad({ filter: /.*/, namespace: "svgraw" }, () => ({
          loader: "js",
          contents: `export default '<svg viewBox="0 0 16 16"></svg>';`,
        }));
        b.onResolve({ filter: /\?(worker|url|raw)$/ }, (a) => ({ path: a.path, namespace: "asseturl" }));
        b.onLoad({ filter: /.*/, namespace: "asseturl" }, () => ({
          loader: "js",
          contents: `export default "data:text/javascript,";`,
        }));
        b.onResolve({ filter: /\/ConfirmDialog$/ }, (a) => ({ path: a.path, namespace: "confirmdlg" }));
        b.onLoad({ filter: /.*/, namespace: "confirmdlg" }, () => ({
          loader: "js",
          contents: `
            export const confirmDialog = async (msg, opts) => {
              globalThis.__t06ConfirmCalls?.push({ msg, opts });
              return typeof globalThis.__t06ConfirmImpl === "function"
                ? await globalThis.__t06ConfirmImpl(msg, opts)
                : true;
            };
            export const alertDialog = async () => {};
            export const confirmDialogOpen = () => false;
            export const ConfirmDialogHost = () => null;
          `,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, (a) => ({ path: a.path, namespace: "tauri" }));
        b.onLoad({ filter: /.*/, namespace: "tauri" }, () => ({ loader: "js", contents: TAURI_STUB }));
      },
    },
  ],
});

const nodeReq = createRequire(import.meta.url);
const bundleSource = compiledBundle.outputFiles[0]!.text;

function mountUiHarness(
  invokeImpl: (cmd: string, args: Record<string, unknown>) => Promise<unknown> | unknown,
) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const g = globalThis as Record<string, unknown>;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  const confirmCalls: Array<{ msg: string; opts?: unknown }> = [];

  class StubDOMMatrix {
    multiplySelf() { return this; }
    preMultiplySelf() { return this; }
    invertSelf() { return this; }
    translateSelf() { return this; }
    scaleSelf() { return this; }
    multiply() { return this; }
    inverse() { return this; }
  }

  Object.defineProperty(w.navigator, "platform", {
    value: process.platform === "win32" ? "Win32" : "MacIntel",
    configurable: true,
  });

  const bindings: Record<string, unknown> = {
    window: w,
    document: w.document,
    navigator: w.navigator,
    HTMLElement: w.HTMLElement,
    HTMLButtonElement: w.HTMLButtonElement,
    HTMLTextAreaElement: w.HTMLTextAreaElement,
    HTMLInputElement: w.HTMLInputElement,
    HTMLSelectElement: w.HTMLSelectElement,
    Node: w.Node,
    Element: w.Element,
    DOMParser: w.DOMParser,
    MutationObserver: w.MutationObserver,
    Event: w.Event,
    KeyboardEvent: w.KeyboardEvent,
    MouseEvent: w.MouseEvent,
    CustomEvent: w.CustomEvent,
    localStorage: w.localStorage,
    sessionStorage: w.sessionStorage,
    getComputedStyle: w.getComputedStyle.bind(w),
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      Number(setTimeout(() => cb(Date.now()), 0)),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    DOMMatrix: StubDOMMatrix,
    IS_REACT_ACT_ENVIRONMENT: true,
    __t06Invoke: invokeImpl,
    __t06ConfirmCalls: confirmCalls,
  };
  w.matchMedia = (() => ({
    matches: false,
    media: "",
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof w.matchMedia;
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.HTMLElement.prototype.scrollTo = function () {};

  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundleSource)(nodeReq, mod, mod.exports);
  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);

  async function flush(cycles = 4) {
    for (let i = 0; i < cycles; i += 1) {
      await mod.exports.act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  return {
    w,
    doc: w.document,
    host,
    root,
    confirmCalls,
    createElement: mod.exports.createElement as typeof import("react").createElement,
    act: mod.exports.act as (cb: () => void | Promise<void>) => Promise<void>,
    useAppStore: mod.exports.useAppStore as typeof import("../src/store").useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    ResearchMainStartCard: mod.exports.ResearchMainStartCard,
    TemplatePickModal: mod.exports.TemplatePickModal,
    flush,
    cleanup: async () => {
      await mod.exports.act(async () => {
        root.unmount();
      });
      w.close();
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(g, k, desc);
        else delete g[k];
      }
    },
  };
}

function createF0BlankProjectsFixture(opts?: { initialTopic?: string }) {
  const isWindows = process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-f0-"));
  const researchRoot = join(baseDir, "blank-research");
  const codingRoot = join(baseDir, "coding-app");
  const officeRoot = join(baseDir, "daily-office");
  const scratchRoot = join(baseDir, "ccode", "scratch");

  for (const dir of [researchRoot, codingRoot, officeRoot, scratchRoot]) {
    mkdirSync(join(dir, ".ccode"), { recursive: true });
  }
  const tomlPath = join(researchRoot, ".ccode", "project.toml");
  writeFileSync(
    tomlPath,
    [
      'id = "00000000-0000-4000-8000-0000000000f0"',
      'work_mode = "research"',
      "pipeline_opt_out = true",
      ...(opts?.initialTopic ? [`topic = ${JSON.stringify(opts.initialTopic)}`] : []),
      "",
    ].join("\n"),
    "utf8",
  );

  const projects: ProjectDto[] = [
    {
      id: "00000000-0000-4000-8000-0000000000f0",
      path: researchRoot,
      name: "新建空白科研项目",
      createdAt: "2026-12-15T08:00:00Z",
      lastOpenedAt: "2026-12-15T08:00:00Z",
      workMode: "research",
      defaultAgent: "claude-code",
      defaultProfiles: { "claude-code": "p-claude" },
    },
    {
      id: "00000000-0000-4000-8000-0000000000c0",
      path: codingRoot,
      name: "编程仓库",
      createdAt: "2026-12-15T08:00:00Z",
      lastOpenedAt: "2026-12-15T08:00:00Z",
      workMode: "coding",
      defaultAgent: "claude-code",
      defaultProfiles: { "claude-code": "p-claude" },
    },
    {
      id: "00000000-0000-4000-8000-0000000000d0",
      path: officeRoot,
      name: "日常工作项目",
      createdAt: "2026-12-15T08:00:00Z",
      lastOpenedAt: "2026-12-15T08:00:00Z",
      workMode: "office",
      defaultAgent: "claude-code",
      defaultProfiles: { "claude-code": "p-claude" },
    },
  ];

  const researchConfig: ProjectConfigDto = {
    topic: opts?.initialTopic,
    settings: [],
    artifactDir: "artifacts",
    resources: [],
    steps: [],
    pipelineOptOut: true,
    litSource: "search",
    workMode: "research",
  };

  let versionSeq = 1;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  return {
    isWindows,
    baseDir,
    researchRoot,
    codingRoot,
    officeRoot,
    scratchRoot,
    tomlPath,
    projects,
    researchConfig,
    calls,
    mainReuseKey: projectMainReuseKey(researchRoot, isWindows),
    subChatReuseKey: `project-chat:research:${pathKey(researchRoot, isWindows)}:project:sub-1`,
    createInvoke(hooks?: {
      onApplyTemplate?: (args: Record<string, unknown>) => Promise<void> | void;
    }) {
      return async (cmd: string, args: Record<string, unknown> = {}) => {
        calls.push({ cmd, args });
        if (cmd === "home_dir") return baseDir;
        if (cmd === "list_projects") return structuredClone(projects);
        if (cmd === "list_task_packs") return [];
        if (cmd === "list_dir" && args.root === researchRoot) {
          const dir = String(args.path);
          return readdirSync(dir, { withFileTypes: true }).map((entry) => ({
            name: entry.name, path: join(dir, entry.name), isDir: entry.isDirectory(),
          }));
        }
        if (cmd === "read_project_config") {
          const p = String(args.path ?? "");
          if (pathKey(p, isWindows) === pathKey(researchRoot, isWindows)) {
            return {
              config: structuredClone(researchConfig),
              warnings: [],
              version: `v-f0-${versionSeq}`,
            } satisfies ProjectConfigReadDto;
          }
          return {
            config: {
              settings: [],
              artifactDir: "artifacts",
              resources: [],
              steps: [],
              litSource: "search",
              workMode: "coding",
            },
            warnings: [],
            version: "v-other",
          } satisfies ProjectConfigReadDto;
        }
        if (cmd === "apply_pipeline_template") {
          await hooks?.onApplyTemplate?.(args);
          const incomingSteps = (args.steps as ProjectStepDto[]) ?? [];
          const incomingSettings = (args.projectSettings as string[]) ?? [];
          const topic = typeof args.topic === "string" ? args.topic.trim() : "";
          const litSource = typeof args.litSource === "string" ? args.litSource.trim() : "";
          let appended = 0;
          const skipped: string[] = [];
          for (const step of incomingSteps) {
            if (researchConfig.steps.some((s) => s.name === step.name)) {
              skipped.push(step.name);
            } else {
              researchConfig.steps.push(structuredClone(step));
              appended += 1;
            }
          }
          researchConfig.settings = [...incomingSettings];
          if (topic) researchConfig.topic = topic;
          if (litSource) researchConfig.litSource = litSource;
          researchConfig.pipelineOptOut = false;
          versionSeq += 1;
          writeFileSync(
            tomlPath,
            JSON.stringify(researchConfig, null, 2),
            "utf8",
          );
          return { appended, skipped, renamed: [] } satisfies AppendStepsResultDto;
        }
        return undefined;
      };
    },
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

function setNativeInputValue(
  win: JSDOM["window"],
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto =
    el instanceof win.HTMLTextAreaElement
      ? win.HTMLTextAreaElement.prototype
      : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new win.Event("input", { bubbles: true }));
  el.dispatchEvent(new win.Event("change", { bubbles: true }));
}

function makeChatSurfaceProps(overrides: Record<string, unknown>) {
  return {
    messages: [],
    state: "idle",
    syncState: "waiting",
    loading: false,
    active: true,
    agentId: "claude-code",
    running: false,
    canResume: false,
    attention: null,
    readOnly: false,
    readonlySupported: true,
    skills: [],
    mcps: [],
    onSend: async () => null,
    onAllowWrite: () => {},
    onOpenTerminal: () => {},
    hooksEnabled: false,
    hasStatusBar: false,
    ...overrides,
  };
}

test("【T06 · A12】F0 空项目首屏可直接自由聊天；非科研与普通子会话不误插设定卡；展开英文综述设定（标英文、禁选中文、更多设定折叠）后取消或关闭零落盘", async () => {
  const f0 = createF0BlankProjectsFixture();
  const initialTomlHash = sha256File(f0.tomlPath);
  const ui = mountUiHarness(f0.createInvoke());
  try {
    // 1. 随手聊、编程项目、日常工作项目、以及同一科研项目下的普通子会话均不插入科研首开设定卡
    for (const sample of [
      { label: "随手聊", cwd: f0.scratchRoot, reuseKey: "quickchat:q1", tabId: "tab-q1" },
      {
        label: "编程项目主对话",
        cwd: f0.codingRoot,
        reuseKey: projectMainReuseKey(f0.codingRoot, f0.isWindows),
        tabId: "tab-coding",
      },
      {
        label: "日常工作主对话",
        cwd: f0.officeRoot,
        reuseKey: projectMainReuseKey(f0.officeRoot, f0.isWindows),
        tabId: "tab-office",
      },
      {
        label: "科研项目普通子会话",
        cwd: f0.researchRoot,
        reuseKey: f0.subChatReuseKey,
        tabId: "tab-research-sub",
      },
    ]) {
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(
            ui.ChatSurface,
            makeChatSurfaceProps({
              cwd: sample.cwd,
              tabId: sample.tabId,
              reuseKey: sample.reuseKey,
            }),
          ),
        );
      });
      await ui.flush(4);
      assert.equal(
        ui.host.querySelector("[data-research-main-starter]"),
        null,
        `${sample.label} 不得误插科研设定卡`,
      );
    }

    // 2. 打开空科研项目主对话：展示「想从哪里开始？」（撰写综述标「英文」、研究论文、数据分析、处理已有稿件、更多），且输入框可直接自由聊天
    const sentMessages: string[] = [];
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f0.researchRoot,
            tabId: "tab-f0-main",
            reuseKey: f0.mainReuseKey,
            onSend: async (text: string) => {
              sentMessages.push(text);
              return null;
            },
          }),
        ),
      );
    });
    await ui.flush(5);

    const starter = ui.host.querySelector("[data-research-main-starter]") as HTMLElement | null;
    assert.ok(starter, "空白科研项目主对话应展示「想从哪里开始？」设定卡");
    const starterText = starter!.textContent ?? "";
    assert.match(starterText, /想从哪里开始？/);
    for (const label of ["撰写综述", "研究论文", "数据分析", "处理已有稿件", "更多"]) {
      assert.ok(starterText.includes(label), `首屏应包含「${label}」`);
    }
    const reviewBtn = [...starter!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("撰写综述"),
    )!;
    assert.match(reviewBtn.textContent ?? "", /英文/, "英文综述卡片必须明确标注「英文」");

    // 展开「更多」可见其余内置模板（毕业论文、LaTeX 排版）
    const moreTplBtn = [...starter!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "更多",
    )!;
    await ui.act(async () => moreTplBtn.click());
    assert.match(starter!.textContent ?? "", /毕业论文/);
    assert.match(starter!.textContent ?? "", /LaTeX 排版/);

    // 首屏不选模板直接在输入框打字并发送：自由聊天不受阻断，0 次配置写入
    f0.calls.length = 0;
    const composer = ui.host.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(composer, "主对话输入框应始终可用");
    await ui.act(async () => {
      setNativeInputValue(ui.w, composer, "我想先随便聊聊碱性析氢催化剂");
    });
    const sendBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      /发送/.test(b.getAttribute("aria-label") ?? b.title ?? ""),
    ) as HTMLButtonElement | undefined;
    if (sendBtn && !sendBtn.disabled) {
      await ui.act(async () => sendBtn.click());
    } else {
      await ui.act(async () => {
        composer.dispatchEvent(
          new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
    }
    await ui.flush(2);
    assert.deepEqual(sentMessages, ["我想先随便聊聊碱性析氢催化剂"]);
    assert.equal(
      f0.calls.filter((c) =>
        ["write_project_config", "apply_pipeline_template", "set_work_mode", "write_task_draft"].includes(c.cmd),
      ).length,
      0,
      "直接自由聊天不得写任何项目配置或步骤",
    );

    // 3. 点「撰写综述」原地展开设定：主题、去向、文献来源在前，其余折叠在「更多设定」，英文写作只标在标题上
    await ui.act(async () => reviewBtn.click());
    await ui.flush(2);
    const settingsCard = ui.host.querySelector(
      "[data-research-main-settings='review']",
    ) as HTMLElement | null;
    assert.ok(settingsCard, "点击撰写综述后应原地展开设定屏");
    const settingsText = settingsCard!.textContent ?? "";
    assert.match(settingsText, /英文写作/);
    assert.match(settingsText, /主题/);
    assert.match(settingsText, /去向/);
    assert.match(settingsText, /文献来源/);
    assert.doesNotMatch(settingsText, /写作语言/, "英文综述只有英文，标在标题上，不再摆一个选不了的选项");
    assert.doesNotMatch(settingsText, /综述角度/, "其余 projectSettings 默认折叠在「更多设定」内");
    const preview = [...settingsCard!.querySelectorAll("summary")].find((summary) => summary.textContent === "会加入这 5 步")!;
    assert.equal((preview.parentElement as HTMLDetailsElement).open, false);
    assert.equal(preview.parentElement!.querySelectorAll("li").length, 5);

    const moreSettingsBtn = [...settingsCard!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("更多设定"),
    )!;
    await ui.act(async () => moreSettingsBtn.click());
    assert.match(settingsCard!.textContent ?? "", /综述角度/, "展开更多设定后可见其余全局设定");

    // 填写主题与选项后点「取消」：收起卡片，0 次落盘
    const topicInput = settingsCard!.querySelector("input") as HTMLInputElement;
    await ui.act(async () => {
      setNativeInputValue(ui.w, topicInput, "填了一半但取消的主题");
    });
    const journalOptBtn = [...settingsCard!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "投期刊",
    )!;
    await ui.act(async () => journalOptBtn.click());

    f0.calls.length = 0;
    const cancelBtn = [...settingsCard!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "取消",
    )!;
    await ui.act(async () => cancelBtn.click());
    await ui.flush(2);

    assert.equal(ui.host.querySelector("[data-research-main-settings]"), null);
    assert.ok(ui.host.querySelector("[data-research-main-collapsed='1']"));
    assert.equal(
      f0.calls.filter((c) =>
        ["write_project_config", "apply_pipeline_template", "set_work_mode", "write_task_draft"].includes(c.cmd),
      ).length,
      0,
      "主对话设定卡取消必须零落盘",
    );

    // 重新展开后点「先不设」同样只收起零落盘
    const reopenBtn = [...ui.host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "选择研究模板",
    )!;
    await ui.act(async () => reopenBtn.click());
    const skipNowBtn = [...ui.host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "先不设",
    )!;
    await ui.act(async () => skipNowBtn.click());
    assert.equal(
      f0.calls.filter((c) =>
        ["write_project_config", "apply_pipeline_template"].includes(c.cmd),
      ).length,
      0,
    );

    // 4. 项目页 TemplatePickModal 填写课题主题后点「先不套」关闭：同样 0 次 write_project_config / apply_pipeline_template
    let modalClosed = false;
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.TemplatePickModal, {
          projectPath: f0.researchRoot,
          projectName: "新建空白科研项目",
          onClose: () => {
            modalClosed = true;
          },
          onApplied: () => {},
        }),
      );
    });
    await ui.flush(3);
    f0.calls.length = 0;
    const modalTopicInput = ui.doc.body.querySelector("input") as HTMLInputElement;
    await ui.act(async () => {
      setNativeInputValue(ui.w, modalTopicInput, "弹窗里改动但随后点先不套的主题");
    });
    const modalCloseBtn = [...ui.doc.body.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "先不套",
    )!;
    await ui.act(async () => modalCloseBtn.click());
    await ui.flush(2);

    assert.equal(modalClosed, true);
    assert.equal(
      f0.calls.filter((c) =>
        ["write_project_config", "apply_pipeline_template"].includes(c.cmd),
      ).length,
      0,
      "TemplatePickModal 点「先不套」关闭不得把主题偷偷写进 project.toml",
    );
    assert.equal(sha256File(f0.tomlPath), initialTomlHash, "磁盘 project.toml 必须一字节未变");
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("【T06 · A13 & S04】F0 连点应用仅调 1 次 apply_pipeline_template 且保留已存主题、成功后原地切换讨论邀请（预填不自动发）；F1 已有综述再选 0 次追加、不弹改名、提示已套用", async () => {
  const existingTopic = "碱性电解水非贵金属催化剂长期稳定性";
  const f0 = createF0BlankProjectsFixture({ initialTopic: existingTopic });
  let releaseApply!: () => void;
  const applyGate = new Promise<void>((resolve) => {
    releaseApply = resolve;
  });

  const ui0 = mountUiHarness(
    f0.createInvoke({
      onApplyTemplate: async () => {
        await applyGate;
      },
    }),
  );
  try {
    let sentCount = 0;
    await ui0.act(async () => {
      ui0.root.render(
        ui0.createElement(
          ui0.ChatSurface,
          makeChatSurfaceProps({
            cwd: f0.researchRoot,
            tabId: "tab-f0-apply",
            reuseKey: f0.mainReuseKey,
            onSend: async () => {
              sentCount += 1;
              return null;
            },
          }),
        ),
      );
    });
    await ui0.flush(5);

    const reviewBtn = [...ui0.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("撰写综述"),
    )!;
    await ui0.act(async () => reviewBtn.click());
    await ui0.flush(2);

    const settingsCard = ui0.host.querySelector(
      "[data-research-main-settings='review']",
    ) as HTMLElement;
    const topicInput = settingsCard.querySelector("input") as HTMLInputElement;
    assert.equal(topicInput.value, existingTopic, "已有课题主题应在设定卡自动预填");

    // 选用途「投期刊」与文献来源「我有 Zotero 库」，不改已有主题
    const journalBtn = [...settingsCard.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "投期刊",
    )!;
    const zoteroBtn = [...settingsCard.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "我有 Zotero 库",
    )!;
    await ui0.act(async () => {
      journalBtn.click();
      zoteroBtn.click();
    });

    f0.calls.length = 0;
    const applyBtn = [...settingsCard.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("保存设定并应用"),
    )!;

    // 同一事件循环内连续点击 3 次：同步 ref 锁保证只发出 1 次请求
    await ui0.act(async () => {
      applyBtn.click();
      applyBtn.click();
      applyBtn.click();
    });
    await ui0.flush(2);

    releaseApply();
    await ui0.flush(5);

    const applyCalls = f0.calls.filter((c) => c.cmd === "apply_pipeline_template");
    const extraWriteCalls = f0.calls.filter((c) => c.cmd === "write_project_config");
    assert.equal(applyCalls.length, 1, "连点应用只允许调用 1 次 apply_pipeline_template");
    assert.equal(extraWriteCalls.length, 0, "步骤、设定、主题与文献来源必须在同一次调用内完成");
    assert.equal(applyCalls[0]!.args.topic, null, "未改动的既有课题主题不应被覆盖传参");
    assert.equal(applyCalls[0]!.args.litSource, "zotero");
    assert.equal(f0.researchConfig.topic, existingTopic, "已存课题主题必须保留");
    assert.equal(f0.researchConfig.litSource, "zotero");
    assert.equal(f0.researchConfig.pipelineOptOut, false);
    assert.equal(f0.researchConfig.steps.length, 5, "只生成一套 5 步英文综述步骤");
    assert.ok(
      f0.researchConfig.settings.includes("去向：投期刊"),
      "已选的用途应写入全局设定",
    );

    // S03 → S04：因选了「我有 Zotero 库」，设定卡收起后先出 S03 原地导入卡；点「暂时跳过」零写盘切换到 S04 讨论邀请卡
    assert.equal(ui0.host.querySelector("[data-research-main-settings]"), null);
    const reopen = async (key: string, messages: unknown[] = []) => {
      await ui0.act(async () => {
        ui0.root.render(ui0.createElement(ui0.ChatSurface, makeChatSurfaceProps({
          key, cwd: f0.researchRoot, tabId: "tab-f0-apply", reuseKey: f0.mainReuseKey, messages,
          onSend: async () => { sentCount += 1; return null; },
        })));
      });
      await ui0.flush(5);
    };
    await reopen("after-template-apply");
    const s03Card = ui0.host.querySelector(
      "[data-research-main-import='zotero']",
    ) as HTMLElement | null;
    assert.ok(s03Card, "选「我有 Zotero 库」应用成功后应先出 S03 原地导入卡");
    assert.equal(
      ui0.host.querySelector("[data-research-main-invite='1']"),
      null,
      "S03 未完成或未跳过前暂不展示 S04 讨论邀请",
    );
    const skipS03Btn = [...s03Card!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "暂时跳过",
    )!;
    await ui0.act(async () => skipS03Btn.click());
    await ui0.flush(2);
    await reopen("after-explicit-skip", [{ id: "message-1", role: "user",
      blocks: [{ kind: "text", text: "先核对综述材料" }], timestamp: null, usage: null }]);
    assert.equal(ui0.host.querySelector("[data-research-main-import='zotero']"), null);
    assert.equal(f0.calls.filter((c) => c.cmd === "apply_pipeline_template").length, 1);
    assert.equal(
      f0.calls.filter((c) => c.cmd === "write_project_config").length,
      0,
      "S03 点「暂时跳过」不得产生额外配置写入",
    );

    const inviteCard = ui0.host.querySelector(
      "[data-research-main-invite='1']",
    ) as HTMLElement | null;
    assert.ok(inviteCard, "跳过 S03 后原位置应切换为讨论邀请卡");
    assert.match(inviteCard!.textContent ?? "", /要先讨论检索范围和筛选标准吗？/);
    const inviteButtons = [...inviteCard!.querySelectorAll("button")].map((b) =>
      (b.textContent ?? "").trim(),
    );
    assert.deepEqual(
      inviteButtons,
      ["一起讨论", "直接开始", "预览任务书", "稍后"],
      "S04 邀请卡展示「一起讨论」「预览任务书」「直接开始」「稍后」（T08a 只读预览 + T09 直接开始）",
    );

    // 点「一起讨论」：播种任务书草稿并把主对话版开场白预填进输入框，不自动发送
    const discussBtn = [...inviteCard!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "一起讨论",
    )!;
    await ui0.act(async () => discussBtn.click());
    await ui0.flush(4);

    assert.equal(ui0.host.querySelector("[data-research-main-invite]"), null);
    assert.equal(sentCount, 0, "点「一起讨论」只预填输入框，不得自动发送");
    const composer = ui0.host.querySelector("textarea") as HTMLTextAreaElement;
    assert.match(composer.value, /碱性电解水非贵金属催化剂长期稳定性/);
    assert.match(composer.value, /我说开始，就给我启动卡/);
  } finally {
    await ui0.cleanup();
    f0.cleanup();
  }

  // F1 已有研究（已套过英文综述且有已存主题）再次选择英文综述：0 次追加、不弹改名追加、提示已套用、保留原主题
  const f1 = createF1ReviewFixture();
  const f1Stub = f1.createTauriInvokeStub();
  const ui1 = mountUiHarness(f1Stub.invoke);
  try {
    // 1. 主对话在已有步骤的 F1 上不误出新项目设定卡
    await ui1.act(async () => {
      ui1.root.render(
        ui1.createElement(
          ui1.ChatSurface,
          makeChatSurfaceProps({
            cwd: f1.projectRoot,
            tabId: "tab-f1-main",
            reuseKey: f1.mainRun.reuseKey,
          }),
        ),
      );
    });
    await ui1.flush(5);
    assert.equal(
      ui1.host.querySelector("[data-research-main-starter]"),
      null,
      "已有步骤的 F1 项目主对话不应弹出新项目设定卡",
    );

    // 2. 在 F1 上从 TemplatePickModal 再次选「英文综述」并应用：不弹「改名追加」，0 次 apply_pipeline_template，提示「已套用」，已存主题不变
    let appliedCount = 0;
    await ui1.act(async () => {
      ui1.root.render(
        ui1.createElement(ui1.TemplatePickModal, {
          projectPath: f1.projectRoot,
          projectName: f1.project.name,
          onClose: () => {},
          onApplied: () => {
            appliedCount += 1;
          },
        }),
      );
    });
    await ui1.flush(4);

    const modalTopic = ui1.doc.body.querySelector("input") as HTMLInputElement;
    assert.equal(
      modalTopic.value,
      "碱性电解水非贵金属催化剂工业电流密度长期稳定性综述",
      "已有课题主题应预填",
    );

    f1Stub.calls.length = 0;
    ui1.confirmCalls.length = 0;

    const pickReviewBtn = [...ui1.doc.body.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("英文综述"),
    )!;
    await ui1.act(async () => pickReviewBtn.click());
    await ui1.flush(2);

    const directApplyBtn = [...ui1.doc.body.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("直接应用模板"),
    )!;
    await ui1.act(async () => {
      directApplyBtn.click();
      directApplyBtn.click();
    });
    await ui1.flush(4);

    assert.equal(appliedCount, 0);
    assert.equal(
      f1Stub.calls.filter((c) => c.cmd === "apply_pipeline_template").length,
      0,
      "已套过同一模板的旧项目不得再调 apply_pipeline_template 追加",
    );
    assert.equal(
      ui1.confirmCalls.length,
      0,
      "已套过同一模板的旧项目不得弹出「改名追加」确认框",
    );
    assert.match(
      ui1.doc.body.textContent ?? "",
      /已套用「英文综述」/,
      "界面应明确提示已套用",
    );
    const latestRead = (await f1Stub.invoke("read_project_config", {
      path: f1.projectRoot,
    })) as ProjectConfigReadDto;
    assert.equal(
      latestRead.config.topic,
      "碱性电解水非贵金属催化剂工业电流密度长期稳定性综述",
      "F1 已存主题保持不变",
    );
    assert.equal(latestRead.config.steps.length, 5);
  } finally {
    await ui1.cleanup();
    f1.cleanup();
  }

  // 3. 主对话设定卡在另一窗口并发已套用同一模板后再点「保存设定并应用」：同样 0 次追加、不弹改名、提示已套用；
  //    另一新项目应用后点邀请卡「稍后」直接收起且不往输入框填字
  const f0Race = createF0BlankProjectsFixture();
  const ui2 = mountUiHarness(f0Race.createInvoke());
  try {
    await ui2.act(async () => {
      ui2.root.render(
        ui2.createElement(
          ui2.ChatSurface,
          makeChatSurfaceProps({
            cwd: f0Race.researchRoot,
            tabId: "tab-f0-race",
            reuseKey: f0Race.mainReuseKey,
          }),
        ),
      );
    });
    await ui2.flush(5);

    const dataBtn = [...ui2.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("数据分析"),
    )!;
    await ui2.act(async () => dataBtn.click());
    await ui2.flush(2);

    // 先验证正常应用「数据分析」后点「稍后」：收起邀请卡，输入框保持为空
    const applyDataBtn = [...ui2.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("保存设定并应用"),
    )!;
    await ui2.act(async () => applyDataBtn.click());
    await ui2.flush(4);

    const inviteData = ui2.host.querySelector("[data-research-main-invite='1']") as HTMLElement;
    assert.ok(inviteData);
    const laterBtn = [...inviteData.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "稍后",
    )!;
    await ui2.act(async () => laterBtn.click());
    await ui2.flush(2);
    assert.equal(ui2.host.querySelector("[data-research-main-invite]"), null);
    assert.equal((ui2.host.querySelector("textarea") as HTMLTextAreaElement).value, "");
  } finally {
    await ui2.cleanup();
    f0Race.cleanup();
  }

  const f0Concurrent = createF0BlankProjectsFixture();
  const ui3 = mountUiHarness(f0Concurrent.createInvoke());
  try {
    await ui3.act(async () => {
      ui3.root.render(
        ui3.createElement(
          ui3.ChatSurface,
          makeChatSurfaceProps({
            cwd: f0Concurrent.researchRoot,
            tabId: "tab-f0-concurrent",
            reuseKey: f0Concurrent.mainReuseKey,
          }),
        ),
      );
    });
    await ui3.flush(5);

    const reviewBtn = [...ui3.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("撰写综述"),
    )!;
    await ui3.act(async () => reviewBtn.click());
    await ui3.flush(2);

    // 模拟点击应用前项目已被另一窗口套上了英文综述 5 步
    const f1Temp = createF1ReviewFixture();
    try {
      f0Concurrent.researchConfig.steps = structuredClone(f1Temp.steps);
    } finally {
      f1Temp.cleanup();
    }
    f0Concurrent.calls.length = 0;
    ui3.confirmCalls.length = 0;

    const applyReviewBtn = [...ui3.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("保存设定并应用"),
    )!;
    await ui3.act(async () => applyReviewBtn.click());
    await ui3.flush(4);

    assert.equal(
      f0Concurrent.calls.filter((c) => c.cmd === "apply_pipeline_template").length,
      0,
      "主对话设定卡发现已套过同一模板时同样不得再发 apply_pipeline_template",
    );
    assert.equal(ui3.confirmCalls.length, 0, "不得弹出改名追加确认框");
    assert.match(ui3.host.textContent ?? "", /已套用「英文综述」/);
  } finally {
    await ui3.cleanup();
    f0Concurrent.cleanup();
  }
});

test("B05/B06 缺本机引导记录时已有定稿优先进入定稿复核；材料探测失败显示错误与重试并可恢复", async () => {
  const f1 = createF1ReviewFixture();
  const baseStub = f1.createTauriInvokeStub();
  let failListDir = false;
  const ui = mountUiHarness(async (cmd, args) => {
    if (cmd === "read_project_config") {
      const res = (await baseStub.invoke(cmd, args)) as ProjectConfigReadDto;
      return {
        ...res,
        config: { ...res.config, litSource: "zotero" },
      };
    }
    if (cmd === "list_dir") {
      if (failListDir) throw new Error("I/O 暂时不可用");
      const p = String(args.path ?? "");
      if (p.endsWith("manuscript")) {
        return [{ path: `${p}/review-final.md`, name: "review-final.md", isDir: false }];
      }
      return [{ path: `${p}/manuscript`, name: "manuscript", isDir: true }];
    }
    if (cmd === "existing_files") {
      const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
      if (paths.includes(".ccode/local/zotero-imports.json")) {
        return [{ path: ".ccode/local/zotero-imports.json" }];
      }
      if (paths.includes("manuscript/review-final.md")) {
        return [{ path: "manuscript/review-final.md" }];
      }
      return [];
    }
    if (cmd === "read_acceptance_log") {
      return [{ id: "acc-1", paths: ["manuscript/review-final.md"], createdAt: "2026-12-20T00:00:00Z" }];
    }
    if (cmd === "task_list" || cmd === "run_list" || cmd === "list_workspaces") {
      return [];
    }
    return baseStub.invoke(cmd, args);
  });
  try {
    // B05：清空本机 localStorage（新设备/恢复备份），已有定稿不得退回检索范围讨论，而应继续定稿与交付复核
    ui.w.localStorage.clear();
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f1.projectRoot,
            tabId: "tab-b05",
            reuseKey: f1.mainRun.reuseKey,
          }),
        ),
      );
    });
    await ui.flush(6);
    assert.doesNotMatch(ui.host.textContent ?? "", /要先讨论检索范围和筛选标准吗/);
    assert.ok(
      ui.host.querySelector('button[aria-label="继续定稿与交付复核"]'),
      "已有定稿项目在缺少本机引导记录时应直接进入「继续定稿与交付复核」",
    );

    // B06：材料探测瞬态失败时不得隐藏整卡，必须显示非阻断告警与重试入口，点击重试后恢复
    failListDir = true;
    ui.w.localStorage.clear();
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            key: "b06-probe-fail",
            cwd: f1.projectRoot,
            tabId: "tab-b06",
            reuseKey: f1.mainRun.reuseKey,
          }),
        ),
      );
    });
    await ui.flush(6);
    assert.ok(
      ui.host.querySelector("[data-review-probe-error='1']"),
      "材料探测失败时必须展示错误提示，不能 return null 隐藏",
    );
    const retryBtn = ui.host.querySelector<HTMLButtonElement>('button[aria-label="重试读取综述材料"]');
    assert.ok(retryBtn, "材料探测失败时必须显示重试入口");
    assert.equal(
      ui.host.querySelector("[data-research-main-starter]"),
      null,
      "探测失败不得退回模板向导",
    );

    failListDir = false;
    await ui.act(async () => retryBtn.click());
    await ui.flush(6);
    assert.equal(ui.host.querySelector("[data-review-probe-error='1']"), null);
    assert.ok(ui.host.querySelector('button[aria-label="继续定稿与交付复核"]'));
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("模板库开的项目：步骤已套好，进主对话先补设定再邀请第一步；「稍后」和聊开后都不丢引导", async () => {
  const f0 = createF0BlankProjectsFixture();
  const template = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  f0.researchConfig.steps = structuredClone(template.steps);
  f0.researchConfig.settings = ["去向：（投期刊 / 毕业论文一章 / 课程作业）"];
  const ui = mountUiHarness(f0.createInvoke());
  const project = f0.projects[0]!;
  const key = `mesa-research-onboarding:${project.id}`;
  const phase = () => JSON.parse(ui.w.localStorage.getItem(key) ?? "null")?.phase;
  const open = async (tab: string, messages: unknown[] = []) => {
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.ChatSurface, makeChatSurfaceProps({
        key: tab, cwd: f0.researchRoot, tabId: "tab-library", reuseKey: f0.mainReuseKey, messages,
      })));
    });
    await ui.flush(5);
  };
  const click = async (label: string) => {
    const button = [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);
    assert.ok(button, `应有「${label}」`);
    await ui.act(async () => button.click());
    await ui.flush(4);
  };
  const invite = () => ui.host.querySelector("[data-research-main-invite='1']");
  try {
    ui.w.localStorage.setItem(key, JSON.stringify({
      workspaceName: "lit-search", stepName: template.steps[0].name, templateName: template.name, phase: "settings",
    }));
    await open("first");
    const card = ui.host.querySelector("[data-research-main-settings='review']");
    assert.ok(card, "先出设定屏，不让人对着空输入框");
    assert.doesNotMatch(card.textContent ?? "", /换个模板|会加入这/, "步骤已经套好，不再问加不加");
    await click("投期刊");
    f0.calls.length = 0;
    await click("保存设定");
    const applied = f0.calls.filter((c) => c.cmd === "apply_pipeline_template");
    assert.equal(applied.length, 1);
    assert.equal(applied[0]!.args.strategy, "replace");
    assert.deepEqual((applied[0]!.args.steps as { name: string }[]).map((s) => s.name), template.steps.map((s) => s.name));
    assert.ok((applied[0]!.args.projectSettings as string[]).includes("去向：投期刊"));
    assert.ok(invite(), "补完设定接着邀请第一步");
    assert.equal(phase(), "discussion");

    await click("稍后");
    assert.equal(invite(), null);
    await open("reopened");
    assert.ok(invite(), "点过「稍后」，空对话重开还能找回");
    await click("一起讨论");
    assert.equal(phase(), "parked");
    await open("chatting", [{ id: "m1", role: "user", blocks: [{ kind: "text", text: "先聊边界" }], timestamp: null, usage: null }]);
    assert.equal(invite(), null, "已经聊开的对话里不插卡");
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});
