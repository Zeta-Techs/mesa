/** 「去审阅」打开正确对象（4.7）：右栏没挂载、停在别的模块、清单没读完都要到 B；找不到不退回第一步；保存中不换对象 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__signoffInvoke === "function") {
      const res = await globalThis.__signoffInvoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/u";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "git_status") return { isRepo: true, branch: "ws/lit-search", ahead: 1, behind: 0, files: [] };
    if (cmd === "workspace_unmerged_files") return { merging: false, files: [], staleBase: false };
    if (cmd === "check_citation_health") return { bibFound: true, totalRefs: 1, resolved: 1, missing: [] };
    if (cmd === "research_checks_read") return { items: [], files: [], skipped: 0 };
    if (cmd === "workspace_settings") return { run: [], runMode: "nonconcurrent" };
    if (cmd === "workspace_doctor") return { findings: [], fixed: [] };
    if (cmd === "path_context") return { kind: "other" };
    if (cmd === "file_viewer_is_open") return false;
    if (/exist|list|files|refs|paths|search|inspect|discover|acceptances|preflight|updates|permits/i.test(cmd)) return [];
    return null;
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
  export async function confirm() { return true; }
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

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { default as Signoff } from "./src/components/RightPaneResearchSignoff";
      export { default as FollowupPanel } from "./src/components/FollowupChainStatusPanel";
      export { useSignoffRequest } from "./src/components/useSignoffRequest";
      export { requestResearchSignoff, resolveSignoffStep, takeResearchSignoffRequest } from "./src/research-signoff-request";
      export { subscribeRightPaneModuleRequest } from "./src/right-pane";
      export { subscribeToasts } from "./src/toast";
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  logLevel: "silent",
  plugins: [{
    name: "signoff-stubs",
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, () => ({ path: "tauri", namespace: "stub" }));
      b.onResolve({ filter: /^(monaco-editor|pdfjs-dist.*)$/ }, () => ({ path: "empty", namespace: "stub" }));
      b.onResolve({ filter: /\/(MdToc|MermaidDiagrams)$/ }, () => ({ path: "empty", namespace: "stub" }));
      b.onResolve({ filter: /\?(worker|url|raw)$/ }, () => ({ path: "empty", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => a.path === "tauri"
        ? { loader: "js", contents: TAURI_STUB }
        : { loader: "js", contents: "module.exports = { __esModule: true, default: {} };" });
    },
  }],
});

const ROOT = "/p";
const step = (name: string, workspaceName: string) => ({ name, workspaceName, prompt: "", skills: [], inputs: [], expectedArtifacts: [], run: [] });
const ws = (name: string) => ({ id: `ws-${name}`, name, repoPath: ROOT, worktreePath: `/wt/${name}`, branch: `mesa/${name}`, baseBranch: "main", status: "active", mergedAt: null, createdAt: "2026-12-21T00:00:00Z" });

async function setup(opts?: { holdConfig?: Promise<void>; config?: { steps: unknown[]; settings: string[] } }) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    __signoffInvoke: async (cmd: string) => {
      if (cmd === "read_project_config") {
        await opts?.holdConfig;
        return { config: { settings: [], artifactDir: "artifacts", resources: [], workMode: "research", steps: [step("检索", "search"), step("精读", "notes"), step("初稿", "draft")], ...opts?.config }, warnings: [] };
      }
      if (cmd === "list_workspaces") return opts?.config ? [] : [ws("search"), ws("notes"), ws("draft")];
      if (cmd === "git_commit") return { committed: false, message: "没有可提交的改动", hash: null };
      if (cmd === "workspace_health") return { uncommitted: 1, worktreeHead: null };
      return undefined;
    },
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const ui = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = ui.createRoot(host);
  const flush = async () => { for (let i = 0; i < 6; i++) await ui.act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const mount = async () => {
    await ui.act(async () => { root.render(ui.createElement(ui.Signoff, { projectRoot: ROOT, activeCwd: ROOT, active: true })); });
    await flush();
  };
  const request = async (target: Record<string, unknown>) => {
    await ui.act(async () => { ui.requestResearchSignoff({ projectRoot: ROOT, ...target }); });
    await flush();
  };
  const lockedText = () => /签字对象：(\S+)/.exec(host.textContent ?? "")?.[1] ?? null;
  const close = async () => {
    await ui.act(async () => root.unmount());
    dom.window.close();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
  return { ui, host, root, flush, mount, request, lockedText, close };
}

test("上次停在 A，点 B 的去审阅只打开 B，并展开右栏科研模块", async () => {
  const t = await setup();
  try {
    const modules: string[] = [];
    t.ui.subscribeRightPaneModuleRequest((id: string) => modules.push(id));
    await t.mount();
    await t.request({ stepName: "检索" });
    assert.ok(t.lockedText()?.startsWith("检索"), t.host.textContent ?? "");
    await t.request({ worktreePath: "/wt/draft" });
    assert.ok(t.lockedText()?.startsWith("初稿"), t.host.textContent ?? "");
    // 打开就自动核验；有没提交的改动时不报错，给一个「提交并核验」
    const pendingCommit = t.host.querySelector('[data-signoff-uncommitted="1"]');
    assert.match(pendingCommit?.textContent ?? "", /还有改动没提交/);
    assert.doesNotMatch(t.host.textContent ?? "", /核验失败/);
    await t.ui.act(async () => pendingCommit!.querySelector("button")!.click());
    await t.flush();
    assert.match(t.host.textContent ?? "", /核验失败：没有可提交的改动/, "提交不成时写明原因，不带 Error: 前缀");
    await t.request({ workspaceName: "notes" });
    assert.ok(t.lockedText()?.startsWith("精读"));
    assert.deepEqual([...new Set(modules)], ["research"]);
  } finally { await t.close(); }
});

test("右栏还没挂载、清单还没读完时先点，读完后到达 B", async () => {
  let release!: () => void;
  const t = await setup({ holdConfig: new Promise<void>((r) => { release = r; }) });
  try {
    await t.request({ stepName: "初稿" });
    await t.mount();
    assert.ok(!t.lockedText()?.startsWith("检索"), "没读完前不能先锁第一步");
    await t.ui.act(async () => release());
    await t.flush();
    assert.ok(t.lockedText()?.startsWith("初稿"), t.host.textContent ?? "");
  } finally { await t.close(); }
});

test("找不到 B：提示重新选择，不退回第一步；选了才锁定", async () => {
  const t = await setup();
  try {
    await t.request({ stepName: "已改名的步骤", worktreePath: "/wt/gone" });
    await t.mount();
    assert.equal(t.lockedText(), null);
    const notice = t.host.querySelector('[data-signoff-target-missing="1"]')!;
    assert.ok(notice?.textContent?.includes("已改名的步骤") && notice.textContent.includes("重新选择"));
    const pick = [...notice.querySelectorAll("button")].find((b) => b.textContent === "精读")!;
    await t.ui.act(async () => (pick as HTMLButtonElement).click());
    await t.flush();
    assert.ok(t.lockedText()?.startsWith("精读"));
  } finally { await t.close(); }
});

test("正在保存时不切换对象，给一句提示", async () => {
  const t = await setup();
  try {
    const calls: string[] = [];
    const Probe = () => {
      t.ui.useSignoffRequest({
        projectRoot: ROOT, loadTick: 1, steps: [step("初稿", "draft")], workspaces: [], busy: true, lockedStepName: "检索",
        reload: () => calls.push("reload"), showSignoff: () => {}, relockToStep: () => calls.push("relock"), clearLock: () => calls.push("clear"),
      });
      return null;
    };
    const toasts: string[] = [];
    t.ui.subscribeToasts((n: { message: string }) => toasts.push(n.message));
    await t.ui.act(async () => { t.root.render(t.ui.createElement(Probe)); });
    await t.request({ stepName: "初稿" });
    assert.deepEqual(calls, []);
    assert.ok(toasts.some((m) => m.includes("正在保存") && m.includes("初稿")), toasts.join());
  } finally { await t.close(); }
});

test("别的项目的请求不会被取走；认步骤先看工作区路径", async () => {
  const t = await setup();
  try {
    t.ui.requestResearchSignoff({ projectRoot: "/other", stepName: "检索" });
    assert.equal(t.ui.takeResearchSignoffRequest(ROOT, false), null);
    assert.equal(t.ui.takeResearchSignoffRequest("/other", false)?.stepName, "检索");
    assert.equal(t.ui.takeResearchSignoffRequest("/other", false), null);
    const target = { projectRoot: ROOT, stepName: "检索", worktreePath: "/wt/draft" };
    assert.equal(t.ui.resolveSignoffStep(target, [step("检索", "search"), step("初稿", "draft")], [ws("draft")], false)?.name, "初稿");
  } finally { await t.close(); }
});

test("手上已有材料、从中间做起：步骤清单里前面几步标「手上已有」，不写成没开始", async () => {
  const names = [["文献检索与筛选", "lit-search"], ["文献精读与笔记", "lit-notes"], ["综述大纲", "outline"], ["综述初稿", "draft"]] as const;
  const t = await setup({ config: {
    steps: names.map(([name, workspaceName]) => step(name, workspaceName)),
    settings: ["英文综述从哪步做起：「综述大纲」。手上已有文献笔记（放在 notes/）"],
  } });
  try {
    await t.mount();
    const tab = [...t.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("任务与清单"))!;
    await t.ui.act(async () => { tab.click(); });
    await t.flush();
    const rows = [...t.host.querySelectorAll("[data-testid='research-step-list'] li")].map((li) => li.textContent ?? "");
    assert.deepEqual(rows.map((row) => /(手上已有|未开始)$/.exec(row)?.[1]), ["手上已有", "手上已有", "未开始", "未开始"]);
  } finally { await t.close(); }
});
