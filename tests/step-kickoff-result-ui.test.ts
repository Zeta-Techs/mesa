/** 新开对话按钮与回执一致（4.8）：只有真的打开了开工确认才写回执、才消耗邀请；有对话在写时不给「新开」并说明原因 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { deriveRevisitChoiceCopy, findOriginalConversation } from "../src/main-chat-subsessions.ts";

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
      export { default as ActionCards } from "./src/components/MainChatActionCards";
      export { default as InviteCard } from "./src/components/MainChatAdoptionInviteCard";
      export { useStepKickoff } from "./src/use-step-kickoff";
      export { useAppStore } from "./src/store";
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
const WT = "/wt/notes";
const step = (name: string, workspaceName: string) => ({ name, workspaceName, prompt: "", skills: [], inputs: [], expectedArtifacts: [], run: [] });
const notesWs = { id: "ws-notes", name: "notes", repoPath: ROOT, worktreePath: WT, branch: "mesa/notes", baseBranch: "main", status: "active", mergedAt: null, createdAt: "2026-12-21T00:00:00Z" };
const liveSession = { agent: "claude", sessionId: "s1", workspace: "notes", projectPath: ROOT, archived: false, internal: false, live: true, alive: true, updatedAt: "2026-12-21T00:00:00Z" };
const revisitCard = (over: Record<string, unknown> = {}) => ({
  cardId: "mca-rev-1", rawKind: "revisit", kind: "revisit", kindLabel: "回访", projectRef: ROOT, targetRef: null, targetStepIndex: 2,
  targetStepName: "精读", targetWorkspaceName: "notes", sourceRevision: null, currentRevision: null, title: "回到精读", proposedChanges: "补读两篇",
  scopeSummary: "精读", requiresConfirmation: true, validationStatus: "valid", rejectionGuidance: null, round: 1, idempotencyKey: "k-rev-1",
  executionState: "pending", executedResult: null, createdAt: "2026-12-21T00:00:00Z", ...over,
});
const invite = {
  inviteId: "检索::v1", versionId: "abc1234", versionNumber: 1, savedAt: "2026-12-21T00:00:00Z", savedStepName: "检索", savedWorkspaceName: "search",
  nextStepName: "精读", nextWorkspaceName: "notes", facts: { kind: "generic", abstractOnlyTitles: [], artifactFacts: [] }, handledAction: null,
};

interface Backend { steps?: unknown[]; workspaces?: unknown[]; sessions?: unknown[]; failConfig?: boolean; failSessions?: boolean; cards?: unknown[]; invite?: Record<string, unknown> | null }

async function setup(backend: Backend) {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    __signoffInvoke: async (cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "list_projects") return [{ name: "P", path: ROOT, workMode: "research" }];
      if (cmd === "read_project_config") {
        if (backend.failConfig) throw new Error("磁盘读不出来");
        return { config: { settings: [], artifactDir: "artifacts", resources: [], workMode: "research", steps: backend.steps ?? [step("检索", "search"), step("精读", "notes")] }, warnings: [] };
      }
      if (cmd === "list_workspaces") return backend.workspaces ?? [];
      if (cmd === "read_workspace_task_md") return "# 任务书";
      if (cmd === "list_sessions") { if (backend.failSessions) throw new Error("会话列表读不出来"); return backend.sessions ?? []; }
      if (cmd === "list_main_chat_action_cards") return backend.cards ?? [];
      if (cmd === "prepare_main_chat_action_execution") return { status: "ready", card: backend.cards?.[0] };
      if (cmd === "record_main_chat_action_outcome") return { ...(backend.cards?.[0] as object), executionState: "executed", executedResult: args.resultSummary };
      if (cmd === "get_active_adoption_invite") return backend.invite ?? null;
      if (cmd === "resolve_adoption_invite") { backend.invite = null; return null; }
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
  const flush = async () => { for (let i = 0; i < 8; i++) await ui.act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const render = async (Comp: unknown, props: Record<string, unknown> = { cwd: ROOT, reuseKey: `project-main:${ROOT}`, active: true }) => {
    await ui.act(async () => { root.render(ui.createElement(Comp, props)); });
    await flush();
  };
  const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
  const click = async (el: HTMLElement | null) => {
    assert.ok(el, host.textContent ?? "");
    await ui.act(async () => el.click());
    await flush();
  };
  const count = (cmd: string) => calls.filter((c) => c.cmd === cmd).length;
  const close = async () => {
    await ui.act(async () => root.unmount());
    dom.window.close();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
  return { ui, host, render, q, click, count, flush, close };
}

test("openS07Choice 如实返回：打开了、步骤找不到、读取失败、会话列表读不出来", async () => {
  const backend: Backend = { workspaces: [notesWs] };
  const t = await setup(backend);
  try {
    let ctrl: any;
    await t.render(() => { ctrl = t.ui.useStepKickoff({ projectPath: ROOT }); return null; }, {});
    const open = async (target?: unknown) => { let r: any; await t.ui.act(async () => { r = await ctrl.openS07Choice(target); }); await t.flush(); return r; };
    const missing = await open({ stepName: "已改名" });
    assert.equal(missing?.ok, false);
    assert.match(missing.error, /已改名/);
    assert.equal(ctrl.s07State, null, "找不到步骤不能代选第一步");
    assert.equal((await open({ stepIndex: 9 }))?.ok, false);
    assert.equal((await open({ stepName: "精读" }))?.ok, true);
    assert.equal(ctrl.s07State?.step.name, "精读");
    await t.ui.act(async () => ctrl.closeS07());
    backend.failSessions = true;
    assert.equal((await open({ stepName: "精读" }))?.ok, false, "不知道有没有对话在写时不能给新开");
    backend.failConfig = true;
    assert.match((await open({ stepName: "精读" }))?.error ?? "", /读不出来/);
    assert.equal(ctrl.s07State, null);
  } finally { await t.close(); }
});

test("这一步有对话在写：不给「新开」，说明原因；没有时照常给", async () => {
  const backend: Backend = { workspaces: [notesWs], sessions: [liveSession], cards: [revisitCard()] };
  const t = await setup(backend);
  try {
    await t.render(t.ui.ActionCards);
    assert.ok(t.q('[data-revisit-choice="continue"]'), t.host.textContent ?? "");
    assert.equal(t.q('[data-revisit-choice="fresh"]'), null);
    assert.match(t.host.textContent ?? "", /正在进行/);
  } finally { await t.close(); }
  const t2 = await setup({ workspaces: [notesWs], cards: [revisitCard()] });
  try {
    await t2.render(t2.ui.ActionCards);
    await t2.click(t2.q('[data-revisit-choice="fresh"]'));
    assert.ok(t2.q('[data-s07-option="new_chat"]'), "按钮说新开，下一层就要有新开");
    assert.equal(t2.count("record_main_chat_action_outcome"), 1);
  } finally { await t2.close(); }
});

test("点「新开」之后才发现有对话在写或读取失败：说明原因，不写回执", async () => {
  for (const change of [{ sessions: [liveSession] }, { failConfig: true }]) {
    const backend: Backend = { workspaces: [notesWs], cards: [revisitCard()] };
    const t = await setup(backend);
    try {
      await t.render(t.ui.ActionCards);
      Object.assign(backend, change);
      await t.click(t.q('[data-revisit-choice="fresh"]'));
      assert.equal(t.count("record_main_chat_action_outcome"), 0);
      assert.equal(t.q('[data-s07-kickoff-choice="1"]'), null);
      assert.match(t.host.textContent ?? "", /正在进行|读不出来/);
      assert.ok(t.q('[data-testid="mesa-action-card-mca-rev-1"]'), "卡片还在，可以再点");
    } finally { await t.close(); }
  }
});

test("采纳邀请：读取失败、步骤改名、点「返回」都不消耗邀请，可以再点", async () => {
  for (const backend of [{ failConfig: true }, { steps: [step("检索", "search"), step("精读新名", "notes2")] }] as Backend[]) {
    backend.invite = { ...invite };
    const t = await setup(backend);
    try {
      await t.render(t.ui.InviteCard);
      await t.click(t.q('[data-adoption-action="kickoff"]'));
      assert.equal(t.count("resolve_adoption_invite"), 0);
      assert.ok(t.q('[data-adoption-action="kickoff"]'), "邀请还在");
      assert.match(t.host.textContent ?? "", /读不出来|没有找到/);
    } finally { await t.close(); }
  }
  const t = await setup({ invite: { ...invite } });
  try {
    await t.render(t.ui.InviteCard);
    await t.click(t.q('[data-adoption-action="kickoff"]'));
    assert.ok(t.q('[data-s07-kickoff-choice="1"]'));
    await t.click([...t.host.querySelectorAll('[data-s07-kickoff-choice="1"] button')].find((b) => /返回/.test(b.textContent ?? "")) as HTMLElement);
    assert.equal(t.count("resolve_adoption_invite"), 0);
    await t.click(t.q('[data-adoption-action="kickoff"]'));
    assert.ok(t.q('[data-s07-kickoff-choice="1"]'), "点返回以后还能再点开");
  } finally { await t.close(); }
});

test("原对话按步骤对应的工作区路径认，不看目录名里有没有这几个字", () => {
  const tab = (cwd: string, title = "x") => ({ tabId: cwd, cwd, title, running: true, shell: false, preview: false }) as never;
  const input = { projectRoot: ROOT, card: { targetStepName: "精读", targetWorkspaceName: null, targetStepIndex: null }, steps: [step("精读", "notes")] as never, workspaces: [notesWs] as never, isWindows: false };
  assert.equal(findOriginalConversation({ ...input, tabs: [tab("/wt/notes-old"), tab("/elsewhere", "精读")] }).tab, null);
  assert.equal(findOriginalConversation({ ...input, tabs: [tab("/wt/notes-old"), tab("/wt/notes/sub")] }).tab?.cwd, "/wt/notes/sub");
  const live = deriveRevisitChoiceCopy({ kind: "propose_rework", targetStepName: "精读", targetWorkspaceName: "notes" }, true, true);
  assert.deepEqual([live.recommended, live.freshLabel], ["continue", null]);
});
