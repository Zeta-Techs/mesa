/** 科研主对话 UI 用例共用夹具：把真实 ChatSurface 打包进 jsdom，后端命令按用例给的实现应答；含空白项目 F0。 */
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { pathKey } from "../src/path-utils.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import type { AppendStepsResultDto, ProjectConfigDto, ProjectConfigReadDto, ProjectDto, ProjectStepDto } from "../src/types.ts";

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
      export { default as ResearchProgressButton } from "./src/components/ResearchProgressButton";
      export { default as ProjectOverviewPane } from "./src/components/ProjectOverviewPane";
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

export function mountUiHarness(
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
    ResearchProgressButton: mod.exports.ResearchProgressButton,
    ProjectOverviewPane: mod.exports.ProjectOverviewPane,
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

export function createF0BlankProjectsFixture(opts?: { initialTopic?: string }) {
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

export function setNativeInputValue(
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

export function makeChatSurfaceProps(overrides: Record<string, unknown>) {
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
