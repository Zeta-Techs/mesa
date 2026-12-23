/**
 * R2 T08b 模型提议逐条采用、改动历史与连续 CAS 撤销、执行中版本与下轮草稿双标签 UI 验收测试
 * （对应 docs/design-research-main-chat.md §06.B、§09 T08、§11 A19）：
 * - A19：提议文件含 2 条额外边界 → 采用 1 条、忽略 1 条 → TASK.md 只含被采用的那条且模型原提议 JSON 一字节不变 →
 *   撤销一次 → TASK.md 回到采用前，改动历史同时含「采用提议」与「撤销」两条记录且可见提议理由 →
 *   模拟步骤已开工（活跃工作区根下存在 `TASK.md`）→ 改下轮草稿并保存 → 工作区 `TASK.md` 哈希不变，
 *   右栏「执行中的版本」与「下轮草稿」两个标签各显示各的内容。
 * - 模型直接改写磁盘 TASK.md（含主对话回合结束自动刷新）：右栏自动补记 `external` 历史、仅轻微高亮最近一次变化行，
 *   支持连续多次点击「撤销」逐步回退；损坏的提议 JSON 明确报出具体哪条、哪里坏，不静默吞掉。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { samePath } from "../src/path-utils.ts";
import type {
  ResolveTaskProposalResultDto,
  TaskDraftHistoryDto,
  TaskDraftHistoryEntryDto,
  TaskProposalDto,
  UndoTaskDraftResultDto,
} from "../src/task-draft-ops.ts";
import type {
  ProjectStepDto,
  TaskDraftDto,
  WorkspaceDto,
} from "../src/types.ts";
import {
  createF1ReviewFixture,
  sha256File,
  sha256Text,
} from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t08bInvoke === "function") {
      const res = await globalThis.__t08bInvoke(cmd, args);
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
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { default as RightPaneTaskDraftSection } from "./src/components/RightPaneTaskDraftSection";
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
      name: "t08b-test-boundaries",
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
            export const confirmDialog = async () => true;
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
    __t08bInvoke: invokeImpl,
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
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};

  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }

  const mod = { exports: {} as Record<string, any> };
  new Function("exports", "require", "module", "__filename", "__dirname", bundleSource)(
    mod.exports,
    nodeReq,
    mod,
    join(process.cwd(), "t08b-ui-bundle.cjs"),
    process.cwd(),
  );

  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);
  const act: (fn: () => Promise<void> | void) => Promise<void> = mod.exports.act;
  const flush = async (rounds = 4) => {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  };

  return {
    w,
    doc: w.document,
    host,
    root,
    act,
    flush,
    createElement: mod.exports.createElement,
    useAppStore: mod.exports.useAppStore,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    RightPaneTaskDraftSection: mod.exports.RightPaneTaskDraftSection,
    cleanup: async () => {
      await act(async () => root.unmount());
      for (const [k, desc] of saved.reverse()) {
        if (desc) Object.defineProperty(g, k, desc);
        else delete g[k];
      }
      dom.window.close();
    },
  };
}

function setNativeInputValue(
  win: JSDOM["window"],
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const proto =
    el instanceof win.HTMLTextAreaElement
      ? win.HTMLTextAreaElement.prototype
      : el instanceof win.HTMLSelectElement
        ? win.HTMLSelectElement.prototype
        : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new win.Event("input", { bubbles: true }));
  el.dispatchEvent(new win.Event("change", { bubbles: true }));
}

interface StoredHistoryIndex {
  nextSeq: number;
  entries: TaskDraftHistoryEntryDto[];
}

interface StoredProposalState {
  status: "pending" | "adopted" | "ignored" | "withdrawn";
  updatedAt: string;
  removedOffset?: number;
}

/** 与后端 `src-tauri/src/task_drafts.rs` 完全同语义的临时目录真实磁盘状态机桩 */
function createDiskTaskDraftsBackendStub(
  getProjectRoot: () => string,
  getSteps: () => readonly ProjectStepDto[],
  getWorkspaces: () => readonly WorkspaceDto[],
) {
  const isWindows = process.platform === "win32";
  let clockSeq = 1;
  const nextIso = () => `2026-12-16T03:${String(clockSeq++).padStart(2, "0")}:00Z`;

  function resolveSlugAndRel(stepName: string): { slug: string; relPath: string } {
    const step = getSteps().find((s) => s.name === stepName);
    if (!step) throw new Error(`步骤不存在: ${stepName}`);
    const slug =
      (step.workspaceName?.trim() || step.name.trim())
        .replace(/[^\p{L}\p{N}_-]+/gu, "-")
        .replace(/^-+|-+$/g, "") || "draft";
    return { slug, relPath: `.ccode/drafts/${slug}.md` };
  }

  function readIndex(slug: string): StoredHistoryIndex {
    const idxPath = join(getProjectRoot(), ".ccode", "local", "task-history", slug, "index.json");
    if (!existsSync(idxPath)) return { nextSeq: 1, entries: [] };
    return JSON.parse(readFileSync(idxPath, "utf8")) as StoredHistoryIndex;
  }

  function writeIndex(slug: string, idx: StoredHistoryIndex) {
    const idxPath = join(getProjectRoot(), ".ccode", "local", "task-history", slug, "index.json");
    mkdirSync(dirname(idxPath), { recursive: true });
    writeFileSync(idxPath, JSON.stringify(idx, null, 2), "utf8");
  }

  function snapFile(slug: string, id: string): string {
    return join(getProjectRoot(), ".ccode", "local", "task-history", slug, "snapshots", `${id}.md`);
  }

  function appendSnapshot(
    slug: string,
    idx: StoredHistoryIndex,
    content: string,
    source: string,
    proposalId?: string | null,
    proposalReason?: string | null,
    restoredFromSeq?: number | null,
  ) {
    const seq = idx.nextSeq++;
    const id = String(seq).padStart(6, "0");
    const sp = snapFile(slug, id);
    mkdirSync(dirname(sp), { recursive: true });
    writeFileSync(sp, content, "utf8");
    idx.entries.push({
      id,
      seq,
      createdAt: nextIso(),
      source,
      revision: sha256Text(content),
      proposalId: proposalId ?? null,
      proposalReason: proposalReason ?? null,
      restoredFromSeq: restoredFromSeq ?? null,
    });
    if (idx.entries.length > 50) {
      idx.entries.splice(0, idx.entries.length - 50);
    }
    writeIndex(slug, idx);
  }

  function ensureBaseline(slug: string, idx: StoredHistoryIndex, curText: string | null) {
    if (curText === null) return;
    const curRev = sha256Text(curText);
    const lastRev = idx.entries.at(-1)?.revision ?? null;
    if (idx.entries.length === 0) {
      appendSnapshot(slug, idx, curText, "seed");
    } else if (lastRev !== curRev) {
      appendSnapshot(slug, idx, curText, "external");
    }
  }

  function readStates(slug: string): Record<string, StoredProposalState> {
    const stPath = join(getProjectRoot(), ".ccode", "local", "task-proposals", `${slug}.state.json`);
    if (!existsSync(stPath)) return {};
    return JSON.parse(readFileSync(stPath, "utf8")) as Record<string, StoredProposalState>;
  }

  function writeStates(slug: string, states: Record<string, StoredProposalState>) {
    const stPath = join(getProjectRoot(), ".ccode", "local", "task-proposals", `${slug}.state.json`);
    mkdirSync(dirname(stPath), { recursive: true });
    writeFileSync(stPath, JSON.stringify(states, null, 2), "utf8");
  }

  function parseProposals(slug: string): Array<Omit<TaskProposalDto, "status" | "updatedAt">> {
    const rel = `.ccode/local/task-proposals/${slug}.json`;
    const p = join(getProjectRoot(), ...rel.split("/"));
    if (!existsSync(p)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(p, "utf8"));
    } catch (err) {
      throw new Error(`提议文件 ${rel} JSON 格式错误：${String(err)}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`提议文件 ${rel} 顶层必须是 JSON 数组`);
    }
    return parsed.map((raw, i) => {
      const idx1 = i + 1;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`第 ${idx1} 条提议格式错误：必须是 JSON 对象`);
      }
      const obj = raw as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) throw new Error(`第 ${idx1} 条提议缺少必填字段 \`id\``);
      const section =
        typeof obj.section === "string" ? obj.section.trim().replace(/^##\s*/, "") : "";
      if (!section) throw new Error(`第 ${idx1} 条提议（id=${id}）缺少必填字段 \`section\``);
      const op = typeof obj.op === "string" ? obj.op.trim() : "";
      if (op !== "add" && op !== "replace" && op !== "remove") {
        throw new Error(`第 ${idx1} 条提议（id=${id}）的 \`op\` 无效`);
      }
      const before = typeof obj.before === "string" ? obj.before : null;
      const after = typeof obj.after === "string" ? obj.after : null;
      if ((op === "replace" || op === "remove") && (!before || !before.trim())) {
        throw new Error(`第 ${idx1} 条提议（id=${id}，op=${op}）缺少非空的 \`before\` 字段`);
      }
      if ((op === "add" || op === "replace") && (!after || !after.trim())) {
        throw new Error(`第 ${idx1} 条提议（id=${id}，op=${op}）缺少非空的 \`after\` 字段`);
      }
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
      if (!reason) throw new Error(`第 ${idx1} 条提议（id=${id}）缺少必填字段 \`reason\``);
      const createdAt = typeof obj.createdAt === "string" ? obj.createdAt.trim() : "";
      if (!createdAt) throw new Error(`第 ${idx1} 条提议（id=${id}）缺少必填字段 \`createdAt\``);
      return { id, section, op, before, after, reason, createdAt };
    });
  }

  function buildHistoryDto(
    slug: string,
    idx: StoredHistoryIndex,
    currentRevision: string | null,
  ): TaskDraftHistoryDto {
    const latest = idx.entries.at(-1);
    const anchor = latest ? (latest.restoredFromSeq ?? latest.seq) : 0;
    const canUndo = Boolean(latest && idx.entries.some((e) => e.seq < anchor));
    const prevEntry = idx.entries.length >= 2 ? idx.entries[idx.entries.length - 2]! : null;
    const previousText =
      prevEntry && existsSync(snapFile(slug, prevEntry.id))
        ? readFileSync(snapFile(slug, prevEntry.id), "utf8")
        : null;
    return {
      entries: [...idx.entries].reverse(),
      canUndo,
      currentRevision,
      previousText,
    };
  }

  function readTaskDraft(args: Record<string, unknown>): TaskDraftDto {
    const { relPath } = resolveSlugAndRel(String(args.stepName ?? ""));
    const abs = join(getProjectRoot(), ...relPath.split("/"));
    if (!existsSync(abs)) return { relPath, text: null, revision: null };
    const text = readFileSync(abs, "utf8");
    return { relPath, text, revision: sha256Text(text) };
  }

  function writeTaskDraft(args: Record<string, unknown>): TaskDraftDto {
    if (!("expectedRevision" in args)) {
      throw new Error("缺少 expectedRevision 参数");
    }
    const stepName = String(args.stepName ?? "");
    const content = String(args.content ?? "").replace(/\r\n/g, "\n");
    const expected = (args.expectedRevision as string | null) ?? null;
    const source = typeof args.source === "string" && args.source ? args.source : "manual";
    const { slug, relPath } = resolveSlugAndRel(stepName);
    const abs = join(getProjectRoot(), ...relPath.split("/"));
    const curText = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    const curRev = curText !== null ? sha256Text(curText) : null;
    if (curRev !== expected) {
      throw new Error(
        "任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。请先保留本次编辑，再重新打开对比。",
      );
    }
    const idx = readIndex(slug);
    ensureBaseline(slug, idx, curText);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
    const nextRev = sha256Text(content);
    if ((idx.entries.at(-1)?.revision ?? null) !== nextRev) {
      appendSnapshot(slug, idx, content, source);
    }
    return { relPath, text: content, revision: nextRev };
  }

  function taskDraftHistory(args: Record<string, unknown>): TaskDraftHistoryDto {
    const { slug, relPath } = resolveSlugAndRel(String(args.stepName ?? ""));
    const abs = join(getProjectRoot(), ...relPath.split("/"));
    const curText = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    const curRev = curText !== null ? sha256Text(curText) : null;
    const idx = readIndex(slug);
    if (curText !== null && (idx.entries.at(-1)?.revision ?? null) !== curRev) {
      appendSnapshot(slug, idx, curText, idx.entries.length === 0 ? "seed" : "external");
    }
    return buildHistoryDto(slug, idx, curRev);
  }

  function readTaskProposals(args: Record<string, unknown>): TaskProposalDto[] {
    const { slug } = resolveSlugAndRel(String(args.stepName ?? ""));
    const list = parseProposals(slug);
    const states = readStates(slug);
    return list.map((p) => ({
      ...p,
      status: states[p.id]?.status ?? "pending",
      updatedAt: states[p.id]?.updatedAt ?? null,
    }));
  }

  function applyOp(
    markdown: string,
    prop: Omit<TaskProposalDto, "status" | "updatedAt">,
  ): { next: string; removedOffset?: number } {
    const lines = markdown.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const heading = `## ${prop.section}`;
    const start = lines.findIndex((l) => l.trim() === heading);
    let end = lines.length;
    if (start >= 0) {
      for (let i = start + 1; i < lines.length; i += 1) {
        if (lines[i]!.startsWith("## ")) {
          end = i;
          break;
        }
      }
    }
    if (prop.op === "add") {
      const afterLines = (prop.after ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
      if (start >= 0) {
        let at = end;
        while (at > start + 1 && lines[at - 1]!.trim() === "") at -= 1;
        lines.splice(at, 0, ...afterLines);
      } else {
        lines.push("", heading, ...afterLines);
      }
      return { next: `${lines.join("\n")}\n` };
    }
    if (start < 0) throw new Error("原文已变，无法自动套用");
    const beforeLine = (prop.before ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
    const hits: number[] = [];
    for (let i = start + 1; i < end; i += 1) {
      if (lines[i] === beforeLine) hits.push(i);
    }
    if (hits.length !== 1) throw new Error("原文已变，无法自动套用");
    const hit = hits[0]!;
    if (prop.op === "replace") {
      const afterLines = (prop.after ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
      lines.splice(hit, 1, ...afterLines);
      return { next: `${lines.join("\n")}\n` };
    }
    lines.splice(hit, 1);
    return { next: `${lines.join("\n")}\n`, removedOffset: hit - (start + 1) };
  }

  function withdrawOp(
    markdown: string,
    prop: Omit<TaskProposalDto, "status" | "updatedAt">,
    removedOffset?: number,
  ): string {
    const lines = markdown.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const heading = `## ${prop.section}`;
    const start = lines.findIndex((l) => l.trim() === heading);
    if (start < 0) throw new Error("小节已变，请使用「改动历史」里的撤销");
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (lines[i]!.startsWith("## ")) {
        end = i;
        break;
      }
    }
    if (prop.op === "add") {
      const afterLine = (prop.after ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
      let hit = -1;
      for (let i = start + 1; i < end; i += 1) {
        if (lines[i] === afterLine) hit = i;
      }
      if (hit < 0) throw new Error("已采用的内容在任务书中已被修改，请使用「改动历史」里的撤销");
      lines.splice(hit, 1);
      return `${lines.join("\n")}\n`;
    }
    if (prop.op === "replace") {
      const afterLine = (prop.after ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
      const beforeLine = (prop.before ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
      const hits: number[] = [];
      for (let i = start + 1; i < end; i += 1) {
        if (lines[i] === afterLine) hits.push(i);
      }
      if (hits.length !== 1) {
        throw new Error("已采用的内容在任务书中已被修改，请使用「改动历史」里的撤销");
      }
      lines.splice(hits[0]!, 1, beforeLine);
      return `${lines.join("\n")}\n`;
    }
    const beforeLine = (prop.before ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
    let bodyEnd = end;
    while (bodyEnd > start + 1 && lines[bodyEnd - 1]!.trim() === "") bodyEnd -= 1;
    const bodyLen = Math.max(0, bodyEnd - (start + 1));
    const at = start + 1 + Math.min(removedOffset ?? bodyLen, bodyLen);
    lines.splice(at, 0, beforeLine);
    return `${lines.join("\n")}\n`;
  }

  function resolveTaskProposal(args: Record<string, unknown>): ResolveTaskProposalResultDto {
    const stepName = String(args.stepName ?? "");
    const proposalId = String(args.proposalId ?? "");
    const action = String(args.action ?? "");
    const expected = (args.expectedRevision as string | null) ?? null;
    const { slug, relPath } = resolveSlugAndRel(stepName);
    const list = parseProposals(slug);
    const prop = list.find((p) => p.id === proposalId);
    if (!prop) throw new Error(`未找到提议 ${proposalId}`);
    const states = readStates(slug);
    const abs = join(getProjectRoot(), ...relPath.split("/"));
    const curText = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    const curRev = curText !== null ? sha256Text(curText) : null;

    if (action === "ignore") {
      states[proposalId] = { status: "ignored", updatedAt: nextIso() };
      writeStates(slug, states);
      const idx = readIndex(slug);
      return {
        draft: { relPath, text: curText, revision: curRev },
        proposals: list.map((p) => ({
          ...p,
          status: states[p.id]?.status ?? "pending",
          updatedAt: states[p.id]?.updatedAt ?? null,
        })),
        history: buildHistoryDto(slug, idx, curRev),
      };
    }

    if (curRev !== expected) {
      throw new Error("任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。");
    }
    if (curText === null) {
      throw new Error("原文已变，无法自动套用（草稿尚未生成）");
    }

    let nextMarkdown: string;
    let nextStatus: StoredProposalState["status"];
    let removedOffset: number | undefined;
    if (action === "adopt") {
      const applied = applyOp(curText, prop);
      nextMarkdown = applied.next;
      removedOffset = applied.removedOffset;
      nextStatus = "adopted";
    } else if (action === "withdraw") {
      if (states[proposalId]?.status !== "adopted") {
        throw new Error("只有已采用的提议才能撤回");
      }
      nextMarkdown = withdrawOp(curText, prop, states[proposalId]?.removedOffset);
      nextStatus = "withdrawn";
    } else {
      throw new Error(`未知动作: ${action}`);
    }

    const idx = readIndex(slug);
    ensureBaseline(slug, idx, curText);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, nextMarkdown, "utf8");
    appendSnapshot(
      slug,
      idx,
      nextMarkdown,
      action === "adopt" ? "adopt" : "withdraw",
      prop.id,
      prop.reason,
    );
    states[proposalId] = {
      status: nextStatus,
      updatedAt: nextIso(),
      removedOffset,
    };
    writeStates(slug, states);
    const nextRev = sha256Text(nextMarkdown);
    return {
      draft: { relPath, text: nextMarkdown, revision: nextRev },
      proposals: list.map((p) => ({
        ...p,
        status: states[p.id]?.status ?? "pending",
        updatedAt: states[p.id]?.updatedAt ?? null,
      })),
      history: buildHistoryDto(slug, idx, nextRev),
    };
  }

  function undoTaskDraft(args: Record<string, unknown>): UndoTaskDraftResultDto {
    const stepName = String(args.stepName ?? "");
    const expected = (args.expectedRevision as string | null) ?? null;
    const { slug, relPath } = resolveSlugAndRel(stepName);
    const abs = join(getProjectRoot(), ...relPath.split("/"));
    const curText = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    const curRev = curText !== null ? sha256Text(curText) : null;
    if (curRev !== expected) {
      throw new Error("任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。");
    }
    const idx = readIndex(slug);
    ensureBaseline(slug, idx, curText);
    const latest = idx.entries.at(-1);
    if (!latest) throw new Error("当前没有可撤销的历史快照");
    const anchor = latest.restoredFromSeq ?? latest.seq;
    const undone = idx.entries.find((e) => e.seq === anchor);
    const target = [...idx.entries].reverse().find((e) => e.seq < anchor);
    if (!target) throw new Error("已回到最早一份快照");
    const restoredText = readFileSync(snapFile(slug, target.id), "utf8");
    writeFileSync(abs, restoredText, "utf8");

    if (undone?.proposalId && (undone.source === "adopt" || undone.source === "withdraw")) {
      const states = readStates(slug);
      states[undone.proposalId] = {
        status: undone.source === "adopt" ? "pending" : "adopted",
        updatedAt: nextIso(),
        removedOffset: states[undone.proposalId]?.removedOffset,
      };
      writeStates(slug, states);
    }

    appendSnapshot(
      slug,
      idx,
      restoredText,
      "undo",
      undone?.proposalId ?? null,
      undone?.proposalReason ?? null,
      target.restoredFromSeq ?? target.seq,
    );
    const nextRev = sha256Text(restoredText);
    return {
      draft: { relPath, text: restoredText, revision: nextRev },
      history: buildHistoryDto(slug, idx, nextRev),
    };
  }

  function readWorkspaceTaskMd(args: Record<string, unknown>): string | null {
    const wtPath = String(args.worktreePath ?? "").trim();
    const hit = getWorkspaces().find((w) => samePath(w.worktreePath, wtPath, isWindows));
    if (!hit) {
      throw new Error("目标目录不在已登记的工作树列表中，拒绝读取工作树外路径");
    }
    const taskMdAbs = join(wtPath, "TASK.md");
    if (!existsSync(taskMdAbs)) return null;
    return readFileSync(taskMdAbs, "utf8");
  }

  return {
    readTaskDraft,
    writeTaskDraft,
    taskDraftHistory,
    readTaskProposals,
    resolveTaskProposal,
    undoTaskDraft,
    readWorkspaceTaskMd,
  };
}

test("【T08b · A19】2 条模型额外边界采用 1 条忽略 1 条 → 撤销一次回到采用前且历史含采用/撤销与提议理由 → 步骤开工后改下轮草稿绝不动工作区 TASK.md，双标签各自独立显示", async () => {
  const f1 = createF1ReviewFixture();
  const extraWorkspaces: WorkspaceDto[] = [];
  const backend = createDiskTaskDraftsBackendStub(
    () => f1.projectRoot,
    () => f1.steps,
    () => [...f1.workspaces, ...extraWorkspaces],
  );
  const stub = f1.createTauriInvokeStub({
    onInvoke: (cmd, args) => {
      if (cmd === "list_workspaces") {
        return [...f1.workspaces, ...extraWorkspaces].map((w) => structuredClone(w));
      }
      if (cmd === "read_task_draft") return backend.readTaskDraft(args);
      if (cmd === "write_task_draft") return backend.writeTaskDraft(args);
      if (cmd === "task_draft_history") return backend.taskDraftHistory(args);
      if (cmd === "read_task_proposals") return backend.readTaskProposals(args);
      if (cmd === "resolve_task_proposal") return backend.resolveTaskProposal(args);
      if (cmd === "undo_task_draft") return backend.undoTaskDraft(args);
      if (cmd === "read_workspace_task_md") return backend.readWorkspaceTaskMd(args);
      if (cmd === "read_artifacts_manifest" || cmd === "research_upstream_acceptances") return [];
      if (cmd === "project_memory_for_ai") return { lines: [] };
      if (cmd === "research_profile_context") return "";
      return undefined;
    },
  });

  const ui = mountUiHarness(stub.invoke);
  const outlineStep = f1.steps[2]!; // 第一个未开工步骤「综述大纲」（workspaceName = "outline"）
  const outlineDraftPath = join(f1.projectRoot, ".ccode", "drafts", "outline.md");
  const proposalsJsonPath = join(
    f1.projectRoot,
    ".ccode",
    "local",
    "task-proposals",
    "outline.json",
  );
  const proposalsStatePath = join(
    f1.projectRoot,
    ".ccode",
    "local",
    "task-proposals",
    "outline.state.json",
  );

  try {
    // 1. 准备初始草稿 v0（经 write_task_draft 播种，记入 seed 快照）与模型写的 2 条额外边界提议
    const v0Draft = [
      "# 综述大纲",
      "",
      "## 课题主题",
      "碱性电解水非贵金属催化剂工业电流密度长期稳定性综述",
      "",
      "## 已定方向",
      "- 主轴组织：按失活机理与工况测试证据对照推进",
      "",
      "## 本步补充要求",
      "- 保留原位表征与真实电解槽对照表",
      "",
      "## 预期产物",
      "- outline.md",
      "",
    ].join("\n");
    backend.writeTaskDraft({
      projectRoot: f1.projectRoot,
      stepName: outlineStep.name,
      content: v0Draft,
      expectedRevision: null,
      source: "seed",
    });
    const v0Hash = sha256File(outlineDraftPath);

    const proposalsPayload = [
      {
        id: "p-boundary-adopt",
        section: "本步补充要求",
        op: "add",
        after: "- 额外边界 A：纯 DFT 计算且无 >=100 h 实验验证的机理推演不单独单列小节",
        reason: "防止计算外推结论稀释工业级长时运行实证主线",
        createdAt: "2026-12-16T02:30:00Z",
      },
      {
        id: "p-boundary-ignore",
        section: "本步补充要求",
        op: "add",
        after: "- 额外边界 B：排除全部三电极体系半电池测试文献",
        reason: "尝试只保留全电池膜电极组装数据",
        createdAt: "2026-12-16T02:31:00Z",
      },
    ];
    mkdirSync(dirname(proposalsJsonPath), { recursive: true });
    writeFileSync(proposalsJsonPath, JSON.stringify(proposalsPayload, null, 2), "utf8");
    const proposalsJsonHashBefore = sha256File(proposalsJsonPath);

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f1.projectRoot,
          activeCwd: f1.projectRoot,
          active: true,
        }),
      );
    });
    await ui.flush(6);

    const taskbookSec = ui.host.querySelector("[data-right-pane-taskbook='1']") as HTMLElement;
    assert.ok(taskbookSec, "右栏应挂载任务书区块");
    assert.equal(
      taskbookSec.querySelector("[data-taskbook-tabs='1']"),
      null,
      "步骤尚未开工时不应显示执行中/下轮草稿双标签",
    );

    const proposalsBox = taskbookSec.querySelector("[data-taskbook-proposals='1']") as HTMLElement;
    assert.ok(proposalsBox, "存在提议文件时应显示「提议修改」区块");
    assert.match(proposalsBox.textContent ?? "", /待处理 2 \/ 共 2 条/);
    assert.match(proposalsBox.textContent ?? "", /防止计算外推结论稀释工业级长时运行实证主线/);
    assert.match(proposalsBox.textContent ?? "", /原文/);
    assert.match(proposalsBox.textContent ?? "", /建议/);

    // 2. 采用第 1 条（p-boundary-adopt）、忽略第 2 条（p-boundary-ignore）
    const cardAdopt = proposalsBox.querySelector(
      "[data-proposal-id='p-boundary-adopt']",
    ) as HTMLElement;
    const adoptBtn = cardAdopt.querySelector("[data-proposal-action='adopt']") as HTMLButtonElement;
    await ui.act(async () => adoptBtn.click());
    await ui.flush(4);

    const cardIgnore = taskbookSec.querySelector(
      "[data-proposal-id='p-boundary-ignore']",
    ) as HTMLElement;
    const ignoreBtn = cardIgnore.querySelector(
      "[data-proposal-action='ignore']",
    ) as HTMLButtonElement;
    await ui.act(async () => ignoreBtn.click());
    await ui.flush(4);

    // 验证磁盘 TASK.md 只含被采用的那条，不含被忽略的那条，且模型原提议 JSON 文件一字节未改
    const textAfterDecisions = readFileSync(outlineDraftPath, "utf8");
    assert.match(
      textAfterDecisions,
      /额外边界 A：纯 DFT 计算且无 >=100 h 实验验证的机理推演不单独单列小节/,
    );
    assert.doesNotMatch(textAfterDecisions, /额外边界 B：排除全部三电极体系半电池测试文献/);
    assert.equal(
      sha256File(proposalsJsonPath),
      proposalsJsonHashBefore,
      "采用与忽略提议不得改动模型写的 .json 文件",
    );
    assert.equal(existsSync(proposalsStatePath), true, "状态应旁路保存在 .state.json 中");

    // 阅读版轻微高亮最近一次变化行（采用的那条新增边界）
    const changedLinesAfterAdopt = [
      ...taskbookSec.querySelectorAll("[data-taskbook-changed-line='added']"),
    ].map((el) => el.textContent ?? "");
    assert.ok(
      changedLinesAfterAdopt.some((line) => line.includes("额外边界 A：纯 DFT 计算")),
      "采用提议后阅读区应轻微高亮本次新增边界行",
    );

    // 3. 撤销一次：TASK.md 回到采用前（哈希与 v0 一致），历史同时包含「采用提议」和「撤销」且能看到提议理由
    const undoBtn = taskbookSec.querySelector("[data-taskbook-undo='1']") as HTMLButtonElement;
    assert.ok(undoBtn, "采用提议后应可一键撤销");
    await ui.act(async () => undoBtn.click());
    await ui.flush(4);

    assert.equal(
      sha256File(outlineDraftPath),
      v0Hash,
      "撤销一次后磁盘 TASK.md 必须精确回到采用前的内容",
    );
    assert.doesNotMatch(readFileSync(outlineDraftPath, "utf8"), /额外边界 A/);

    const historyToggle = taskbookSec.querySelector(
      "[data-taskbook-history-toggle='1']",
    ) as HTMLButtonElement;
    await ui.act(async () => historyToggle.click());
    await ui.flush(2);

    const historyList = taskbookSec.querySelector(
      "[data-taskbook-history-list='1']",
    ) as HTMLElement;
    assert.ok(historyList, "点击改动历史应展开历史记录列表");
    const sourcesInDom = [
      ...historyList.querySelectorAll("[data-history-source]"),
    ].map((el) => el.getAttribute("data-history-source"));
    assert.ok(sourcesInDom.includes("adopt"), "历史记录必须包含采用提议条目");
    assert.ok(sourcesInDom.includes("undo"), "历史记录必须包含撤销条目");
    assert.match(
      historyList.textContent ?? "",
      /防止计算外推结论稀释工业级长时运行实证主线/,
      "改动历史中必须能看到该次提议的理由",
    );

    // 4. 模拟「综述大纲」步骤已正式开工：存在活跃工作区且工作区根下有冻结的本轮 TASK.md
    const outlineWtDir = join(f1.baseDir, "worktrees", "outline");
    mkdirSync(outlineWtDir, { recursive: true });
    const outlineWsTaskPath = join(outlineWtDir, "TASK.md");
    const frozenExecutingTaskMd = [
      "# 综述大纲",
      "",
      "## 课题主题",
      "【本轮执行定稿】碱性电解水非贵金属催化剂四章骨架（已冻结开工）",
      "",
      "## 已定方向",
      "- 本轮执行章节：第一章工况定义 → 第二章失活机制 → 第三章原位证据 → 第四章寿命评估协议",
      "",
    ].join("\n");
    writeFileSync(outlineWsTaskPath, frozenExecutingTaskMd, "utf8");
    const wsTaskHashBefore = sha256File(outlineWsTaskPath);

    const outlineActiveWs: WorkspaceDto = {
      id: "ws-f1-outline-active",
      repoPath: f1.projectRoot,
      repoName: "alkaline-her-review",
      name: "outline",
      branch: "ccode/outline",
      worktreePath: outlineWtDir,
      baseBranch: "main",
      portBase: 18200,
      status: "active",
      createdAt: "2026-12-16T03:10:00Z",
      archivedAt: null,
      mergedAt: null,
      projectId: f1.project.id,
    };
    extraWorkspaces.push(outlineActiveWs);

    // 重新挂载右栏（保持焦点步骤在刚开工的「综述大纲」上检查双标签）
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneTaskDraftSection, {
          projectRoot: f1.projectRoot,
          cfg: f1.configRead.config,
          workspaces: [...f1.workspaces, ...extraWorkspaces],
          active: true,
        }),
      );
    });
    await ui.flush(5);

    const startedSec = ui.host.querySelector("[data-right-pane-taskbook='1']") as HTMLElement;
    const stepSelect = startedSec.querySelector("[aria-label='选择任务书步骤']") as HTMLButtonElement;
    if (stepSelect.textContent?.trim() !== outlineStep.name) {
      await ui.act(async () => stepSelect.click());
      const option = [...ui.w.document.querySelectorAll("[role='option']")].find(
        (el) => el.textContent?.trim() === outlineStep.name,
      ) as HTMLButtonElement;
      await ui.act(async () => option.click());
      await ui.flush(5);
    }

    const tabBar = startedSec.querySelector("[data-taskbook-tabs='1']") as HTMLElement | null;
    assert.ok(tabBar, "活跃工作区根下存在 TASK.md 时必须展示「执行中的版本 / 下轮草稿」两个标签");
    const executingTabBtn = tabBar!.querySelector(
      "[data-taskbook-tab='executing']",
    ) as HTMLButtonElement;
    const draftTabBtn = tabBar!.querySelector("[data-taskbook-tab='draft']") as HTMLButtonElement;
    assert.equal((executingTabBtn.textContent ?? "").trim(), "执行中的版本");
    assert.equal((draftTabBtn.textContent ?? "").trim(), "下轮草稿");

    // 「执行中的版本」只读展示工作区 TASK.md，且无编辑按钮
    if (executingTabBtn.getAttribute("aria-selected") !== "true") {
      await ui.act(async () => executingTabBtn.click());
      await ui.flush(2);
    }
    assert.ok(startedSec.querySelector("[data-taskbook-executing-view='1']"));
    assert.match(startedSec.textContent ?? "", /【本轮执行定稿】碱性电解水非贵金属催化剂四章骨架/);
    assert.equal(
      [...startedSec.querySelectorAll("button")].some(
        (b) => (b.textContent ?? "").trim() === "编辑",
      ),
      false,
      "「执行中的版本」标签必须只读，不提供编辑按钮",
    );

    // 5. 切到「下轮草稿」修改并保存：工作区 TASK.md 哈希一字节不变，两个标签各自显示各自版本
    await ui.act(async () => draftTabBtn.click());
    await ui.flush(2);

    const editDraftBtn = [...startedSec.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "编辑",
    )!;
    await ui.act(async () => editDraftBtn.click());
    await ui.flush(4);

    const editorBox = startedSec.querySelector("[data-taskbook-editor='1']") as HTMLElement;
    const textarea = editorBox.querySelector("textarea") as HTMLTextAreaElement;
    const nextRoundDraft = v0Draft.replace(
      "- 主轴组织：按失活机理与工况测试证据对照推进",
      "- 主轴组织：【下轮草稿修订】新增第五章碱性膜电极放大衰减对比",
    );
    await ui.act(async () => {
      setNativeInputValue(ui.w, textarea, nextRoundDraft);
    });

    const saveBtn = [...editorBox.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "保存",
    )!;
    await ui.act(async () => saveBtn.click());
    await ui.flush(4);

    assert.equal(
      sha256File(outlineWsTaskPath),
      wsTaskHashBefore,
      "修改并保存下轮草稿绝不能触碰活跃工作区根下的 TASK.md",
    );
    assert.equal(
      stub.calls.filter((c) => c.cmd === "write_workspace_task_md").length,
      0,
      "保存下轮草稿期间 write_workspace_task_md 调用次数必须为 0",
    );

    // 「下轮草稿」标签显示新草稿，「执行中的版本」标签仍显示本轮定稿
    assert.match(
      startedSec.textContent ?? "",
      /【下轮草稿修订】新增第五章碱性膜电极放大衰减对比/,
    );
    assert.doesNotMatch(startedSec.textContent ?? "", /【本轮执行定稿】/);

    await ui.act(async () => executingTabBtn.click());
    await ui.flush(2);
    assert.match(startedSec.textContent ?? "", /【本轮执行定稿】碱性电解水非贵金属催化剂四章骨架/);
    assert.doesNotMatch(
      startedSec.textContent ?? "",
      /【下轮草稿修订】新增第五章碱性膜电极放大衰减对比/,
    );
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T08b · 外部直接改写与连续撤销/损坏提议报错】模型直接改写 TASK.md 自动补记 external、只高亮最近一次变化、支持连续撤销，提议 JSON 损坏明确报错", async () => {
  const f1 = createF1ReviewFixture();
  const backend = createDiskTaskDraftsBackendStub(
    () => f1.projectRoot,
    () => f1.steps,
    () => f1.workspaces,
  );
  const stub = f1.createTauriInvokeStub({
    onInvoke: (cmd, args) => {
      if (cmd === "read_task_draft") return backend.readTaskDraft(args);
      if (cmd === "write_task_draft") return backend.writeTaskDraft(args);
      if (cmd === "task_draft_history") return backend.taskDraftHistory(args);
      if (cmd === "read_task_proposals") return backend.readTaskProposals(args);
      if (cmd === "resolve_task_proposal") return backend.resolveTaskProposal(args);
      if (cmd === "undo_task_draft") return backend.undoTaskDraft(args);
      if (cmd === "read_workspace_task_md") return backend.readWorkspaceTaskMd(args);
      return undefined;
    },
  });

  const ui = mountUiHarness(stub.invoke);
  const outlineStep = f1.steps[2]!;
  const outlineDraftPath = join(f1.projectRoot, ".ccode", "drafts", "outline.md");
  const proposalsJsonPath = join(
    f1.projectRoot,
    ".ccode",
    "local",
    "task-proposals",
    "outline.json",
  );

  try {
    const v0 = [
      "# 综述大纲",
      "",
      "## 已定方向",
      "- 初始主线：聚焦碱性析氢催化剂",
      "",
    ].join("\n");
    backend.writeTaskDraft({
      projectRoot: f1.projectRoot,
      stepName: outlineStep.name,
      content: v0,
      expectedRevision: null,
      source: "seed",
    });

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneTaskDraftSection, {
          projectRoot: f1.projectRoot,
          cfg: f1.configRead.config,
          workspaces: f1.workspaces,
          active: true,
        }),
      );
    });
    await ui.flush(5);

    const sec = ui.host.querySelector("[data-right-pane-taskbook='1']") as HTMLElement;
    assert.equal(sec.querySelector("[data-taskbook-recent-change='1']"), null);

    // 1. 模型第 1 次在讨论中直接把用户结论写进 TASK.md（不经 write_task_draft），并模拟主对话回合结束自动刷新
    const v1External = [
      "# 综述大纲",
      "",
      "## 已定方向",
      "- 初始主线：聚焦碱性析氢催化剂",
      "- 用户明确结论 1：电流密度门槛 >=500 mA/cm2",
      "",
    ].join("\n");
    await ui.act(async () => {
      ui.useAppStore.setState({
        terminalRunInputs: [
          {
            tabId: "tab-main",
            cwd: f1.projectRoot,
            reuseKey: f1.mainRun.reuseKey,
            running: true,
            shell: false,
            attention: "working",
          },
        ],
      });
    });
    writeFileSync(outlineDraftPath, v1External, "utf8");
    await ui.act(async () => {
      ui.useAppStore.setState({
        terminalRunInputs: [
          {
            tabId: "tab-main",
            cwd: f1.projectRoot,
            reuseKey: f1.mainRun.reuseKey,
            running: true,
            shell: false,
            attention: null,
          },
        ],
      });
    });
    await ui.flush(5);

    // 出现 external 历史且变化行高亮
    const histToggle = sec.querySelector("[data-taskbook-history-toggle='1']") as HTMLButtonElement;
    await ui.act(async () => histToggle.click());
    await ui.flush(2);

    const histList = sec.querySelector("[data-taskbook-history-list='1']") as HTMLElement;
    assert.ok(
      histList.querySelector("[data-history-source='external']"),
      "模型直接改写 TASK.md 后历史应自动补记 external 记录",
    );
    const highlighted1 = [
      ...sec.querySelectorAll("[data-taskbook-changed-line='added']"),
    ].map((n) => n.textContent ?? "");
    assert.deepEqual(highlighted1, ["- 用户明确结论 1：电流密度门槛 >=500 mA/cm2"]);

    // 2. 模型第 2 次直接改写 TASK.md + 同时写入一份格式损坏的提议 JSON：验证「只高亮最近一次」与损坏提议报错不静默吞掉
    const v2External = [
      "# 综述大纲",
      "",
      "## 已定方向",
      "- 初始主线：聚焦碱性析氢催化剂",
      "- 用户明确结论 1：电流密度门槛 >=500 mA/cm2",
      "- 用户明确结论 2：连续测试时长 >=200 h",
      "",
    ].join("\n");
    writeFileSync(outlineDraftPath, v2External, "utf8");
    mkdirSync(dirname(proposalsJsonPath), { recursive: true });
    writeFileSync(
      proposalsJsonPath,
      JSON.stringify([
        {
          id: "p-broken",
          section: "已定方向",
          op: "replace",
          after: "- 漏写了 before 字段",
          reason: "测试损坏诊断",
          createdAt: "2026-12-16T03:20:00Z",
        },
      ]),
      "utf8",
    );

    const refreshBtn = sec.querySelector("button[aria-label='刷新任务书']") as HTMLButtonElement;
    await ui.act(async () => refreshBtn.click());
    await ui.flush(4);

    const highlighted2 = [
      ...sec.querySelectorAll("[data-taskbook-changed-line='added']"),
    ].map((n) => n.textContent ?? "");
    assert.deepEqual(
      highlighted2,
      ["- 用户明确结论 2：连续测试时长 >=200 h"],
      "只允许轻微高亮最近一次快照差异，旧一次改写不再重复高亮",
    );

    const propErrorBox = sec.querySelector(
      "[data-taskbook-proposals-error='1']",
    ) as HTMLElement | null;
    assert.ok(propErrorBox, "提议 JSON 格式有误时必须显式展示错误提示，不能静默吞掉");
    assert.match(propErrorBox!.textContent ?? "", /第 1 条提议.*p-broken.*before/);

    // 3. 连续点击两次「撤销」：v2 → v1 → v0
    const undoBtn1 = sec.querySelector("[data-taskbook-undo='1']") as HTMLButtonElement;
    await ui.act(async () => undoBtn1.click());
    await ui.flush(4);
    assert.equal(readFileSync(outlineDraftPath, "utf8"), v1External);

    const undoBtn2 = sec.querySelector("[data-taskbook-undo='1']") as HTMLButtonElement;
    assert.ok(undoBtn2, "第一次撤销后仍可继续点击撤销回到更早快照");
    await ui.act(async () => undoBtn2.click());
    await ui.flush(4);
    assert.equal(readFileSync(outlineDraftPath, "utf8"), v0);
    assert.equal(
      sec.querySelector("[data-taskbook-undo='1']"),
      null,
      "回到最早快照后不应再显示可撤销按钮",
    );
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});
