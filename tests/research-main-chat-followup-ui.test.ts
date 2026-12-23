/**
 * R3 T11 主对话自动跟进与回执 UI 及纯逻辑验收测试
 * （对应 docs/design-research-main-chat.md §07、§09 T11、§11 F3/F4，验收 A24、A25）：
 * - 纯函数单测：事件幂等派生、断线凭据对账、`〔Mesa 状态〕` 抬头拼拆与 `userSaid` 剥离、斜杠命令与非科研主对话门控；
 * - A24：后台任务从「运行」→「提问（help 条目）」→「完成」演进，同一 help 事件与同一完成事件各重复推送 2 次：
 *   运行期 0 张阶段回执（仅更新任务块头部），提问与完成每类回执只出现 1 张、T03 顶栏与右栏清单同步刷新；
 *   跟进全程 0 次 Agent 启动、0 次 CLI 写入、0 次模型调用、主对话 `.jsonl` 会话文件哈希零变化；
 *   模拟时钟校验活跃任务 15 秒有限复核启停（任务结束后立即停表，收起/隐藏不轮询）；
 *   用户随后发第一句话时附带 `main_chat_state_delta` 返回的脱敏 `〔Mesa 状态〕` 段，再发第二句话不再重复附带，且时间线内渲染为默认折叠标记而非人话；
 *   非科研项目主对话、普通子会话与随手聊一律不附带状态增量；
 * - A25：断线重启后分别模拟「有停止凭据」与「无退出凭据且进程已不在」：
 *   前者显示「已停止」及明确依据，后者显示「状态未知 · 可核对」；点击「核对」仅调用只读查询命令，
 *   全程开标签、建工作区、重开会话均为 0 次。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  MESA_STATE_HEAD,
  composeMesaStatePrompt,
  splitMesaStatePrompt,
  stripMesaStatePrompt,
  userSaid,
} from "../src/chat-relay.ts";
import {
  FOLLOWUP_ACTIVE_RECHECK_MS,
  FOLLOWUP_EVENT_DEBOUNCE_MS,
  buildReceiptIdempotencyKey,
  deriveMainChatFollowupEvents,
  reconcileDisconnectedTaskState,
  shouldAttachMesaStateDelta,
  type MainChatReceiptDto,
  type MainChatReceiptInputDto,
  type MainChatReceiptListDto,
  type MainChatStateDeltaDto,
} from "../src/main-chat-followup.ts";
import { samePath } from "../src/path-utils.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import type {
  ChatMessageDto,
  HelpRequestDto,
  ProjectConfigDto,
  ProjectDto,
  ProjectStepDto,
  RunDto,
  SessionMetaDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "../src/types.ts";
import { sha256File } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t11Invoke === "function") {
      const res = await globalThis.__t11Invoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/u";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "git_status") return { isRepo: true, files: [] };
    if (/exist|list|files|refs|paths|search|inspect|discover|acceptances|preflight|updates/i.test(cmd)) return [];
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
      export { default as ResearchChecklistButton } from "./src/components/ResearchChecklistButton";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { triggerMainChatFollowupCheck } from "./src/components/MainChatReceiptCards";
      export {
        upsertInlineTaskBlock,
        deriveInlineTaskStatus,
      } from "./src/task-revisit";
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
      name: "t11-test-boundaries",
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

interface FakeIntervalRecord {
  id: number;
  ms: number;
  cb: () => void;
  cleared: boolean;
}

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

  // 拦截 FOLLOWUP_ACTIVE_RECHECK_MS 周期定时器以便模拟时钟断言（零墙钟依赖）
  const intervals: FakeIntervalRecord[] = [];
  let nextFakeIntervalId = 90_000;
  const origSetInterval = w.setInterval.bind(w);
  const origClearInterval = w.clearInterval.bind(w);
  w.setInterval = (((handler: TimerHandler, timeout?: number, ...rest: unknown[]) => {
    if (timeout === FOLLOWUP_ACTIVE_RECHECK_MS && typeof handler === "function") {
      const id = nextFakeIntervalId++;
      intervals.push({ id, ms: timeout, cb: handler as () => void, cleared: false });
      return id;
    }
    return origSetInterval(handler, timeout, ...rest);
  }) as unknown) as typeof w.setInterval;
  w.clearInterval = ((id?: number) => {
    const hit = intervals.find((it) => it.id === id);
    if (hit) {
      hit.cleared = true;
      return;
    }
    origClearInterval(id);
  }) as typeof w.clearInterval;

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
    InputEvent: w.InputEvent,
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
    __t11Invoke: invokeImpl,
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
    join(process.cwd(), "t11-followup-ui.bundle.cjs"),
    process.cwd(),
  );

  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);
  const act = mod.exports.act as (fn: () => void | Promise<void>) => Promise<void>;

  const flush = async (ticks = 5) => {
    for (let i = 0; i < ticks; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  };

  return {
    w,
    doc: w.document,
    body: w.document.body,
    host,
    root,
    act,
    flush,
    intervals,
    activeFollowupIntervals: () => intervals.filter((it) => !it.cleared),
    fireActiveFollowupIntervals: async () => {
      const live = intervals.filter((it) => !it.cleared);
      for (const it of live) {
        await act(async () => {
          it.cb();
        });
      }
      await flush();
    },
    createElement: mod.exports.createElement,
    useAppStore: mod.exports.useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    ResearchChecklistButton: mod.exports.ResearchChecklistButton,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    triggerMainChatFollowupCheck: mod.exports.triggerMainChatFollowupCheck as (
      projectRoot: string,
    ) => Promise<void>,
    upsertInlineTaskBlock: mod.exports.upsertInlineTaskBlock,
    deriveInlineTaskStatus: mod.exports.deriveInlineTaskStatus,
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

function setReactTextareaValue(w: JSDOM["window"], el: HTMLTextAreaElement, nextValue: string) {
  const setter = Object.getOwnPropertyDescriptor(
    w.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setter?.call(el, nextValue);
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
}

function findButton(root: ParentNode, textOrMatch: string | RegExp): HTMLButtonElement | null {
  const btns = Array.from(root.querySelectorAll("button")) as HTMLButtonElement[];
  return (
    btns.find((b) => {
      const t = (b.textContent ?? "").trim();
      return typeof textOrMatch === "string" ? t === textOrMatch : textOrMatch.test(t);
    }) ?? null
  );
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

function makeTextMsg(role: "user" | "assistant", text: string, id: string): ChatMessageDto {
  return {
    id,
    role,
    timestamp: "2026-12-16T04:00:00Z",
    blocks: [{ kind: "text", text }],
  };
}

function defaultRuntimeCapabilities() {
  return {
    interactiveInput: true,
    structuredMessages: true,
    headless: true,
    Stoppable: true,
    stoppable: true,
    resumable: true,
    worktreeIsolated: true,
  } as unknown as RunDto["capabilities"];
}

/** 与后端 `src-tauri/src/main_chat_receipts.rs` 完全同语义的临时目录真实磁盘回执台账桩 */
function createDiskReceiptLedgerStub(projectRoot: string) {
  const ledgerPath = join(projectRoot, ".ccode", "local", "main-chat-receipts.json");

  interface StoredLedger {
    nextSeq: number;
    entries: MainChatReceiptDto[];
    seenKeys: string[];
  }

  function redactTokenLike(s: string): string {
    return s
      .replace(/sk-[A-Za-z0-9_-]{12,}/g, (m) => `[已隐藏密钥 ···${m.slice(-4)}]`)
      .replace(/ghp_[A-Za-z0-9]{12,}/g, (m) => `[已隐藏密钥 ···${m.slice(-4)}]`);
  }

  function readLedger(): StoredLedger {
    if (!existsSync(ledgerPath)) {
      return { nextSeq: 1, entries: [], seenKeys: [] };
    }
    return JSON.parse(readFileSync(ledgerPath, "utf8")) as StoredLedger;
  }

  function writeLedger(data: StoredLedger): void {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, JSON.stringify(data, null, 2), "utf8");
  }

  return {
    ledgerPath,
    record(items: MainChatReceiptInputDto[]): MainChatReceiptDto[] {
      if (items.length === 0) return [];
      const ledger = readLedger();
      const known = new Set([...ledger.entries.map((e) => e.idempotencyKey), ...ledger.seenKeys]);
      const added: MainChatReceiptDto[] = [];
      for (const raw of items) {
        const idem = raw.idempotencyKey.trim();
        if (!idem || known.has(idem)) continue;
        known.add(idem);
        ledger.seenKeys.push(idem);
        const entry: MainChatReceiptDto = {
          seq: ledger.nextSeq++,
          idempotencyKey: idem,
          kind: raw.kind,
          taskLabel: redactTokenLike(raw.taskLabel.trim()),
          workspaceName: raw.workspaceName ?? null,
          worktreePath: raw.worktreePath ?? null,
          runId: raw.runId ?? null,
          sourceKind: raw.sourceKind,
          sourceRef: raw.sourceRef ?? null,
          title: redactTokenLike(raw.title.trim()),
          summary: redactTokenLike((raw.summary ?? "").trim()),
          occurredAt: raw.occurredAt || "2026-12-16T04:05:00Z",
          notifiedAt: null,
        };
        ledger.entries.push(entry);
        added.push(structuredClone(entry));
      }
      if (added.length > 0) {
        if (ledger.entries.length > 200) {
          ledger.entries.splice(0, ledger.entries.length - 200);
        }
        writeLedger(ledger);
      }
      return added;
    },
    list(afterSeq?: number | null, limit?: number | null): MainChatReceiptListDto {
      const ledger = readLedger();
      const cap = Math.max(1, Math.min(200, limit ?? 50));
      const base =
        afterSeq != null
          ? ledger.entries.filter((e) => e.seq > afterSeq)
          : ledger.entries.slice(Math.max(0, ledger.entries.length - cap));
      const entries = base.slice(0, cap);
      return {
        entries: structuredClone(entries),
        latestSeq: ledger.entries.at(-1)?.seq ?? 0,
        unnotifiedCount: ledger.entries.filter((e) => !e.notifiedAt).length,
        hasMore: base.length > cap,
      };
    },
    delta(untilSeq?: number | null): MainChatStateDeltaDto {
      const ledger = readLedger();
      const selected = ledger.entries.filter(
        (e) => !e.notifiedAt && (untilSeq == null || e.seq <= untilSeq),
      );
      if (selected.length === 0) {
        return {
          text: "",
          count: 0,
          throughSeq: ledger.entries.at(-1)?.seq ?? 0,
          notifiedSeqs: [],
        };
      }
      const tagOf = (e: MainChatReceiptDto) => {
        if (e.kind === "awaiting_answer") return "等你回答";
        if (e.kind === "review_ready") return "待审阅";
        if (e.kind === "completed") return "完成";
        if (e.kind === "conflict") return "有冲突";
        if (e.kind === "unknown_status") return "状态未知";
        return e.title.includes("已停止") ? "已停止" : "失败";
      };
      const lines = [
        `${MESA_STATE_HEAD}自上一条消息以来，项目有以下本地进展（按 ---- 下方用户本轮指示回应，无需逐条复述）：`,
        ...selected.map((e) =>
          redactTokenLike(
            `- [${tagOf(e)}] ${e.title}${e.summary ? `（${e.summary}）` : ""}`,
          ),
        ),
      ];
      const notifiedSeqs: number[] = [];
      let throughSeq = 0;
      for (const e of selected) {
        e.notifiedAt = "2026-12-16T04:15:00Z";
        notifiedSeqs.push(e.seq);
        if (e.seq > throughSeq) throughSeq = e.seq;
      }
      writeLedger(ledger);
      return {
        text: lines.join("\n"),
        count: notifiedSeqs.length,
        throughSeq,
        notifiedSeqs,
      };
    },
  };
}

/** 禁止在单纯跟进或「核对」期间触发的任何启动 Agent / 发消息给 CLI / 调模型 / 建工作区命令黑名单 */
const FORBIDDEN_MODEL_OR_SPAWN_CMDS = new Set([
  "pty_spawn",
  "pty_write",
  "chat_channel_start",
  "chat_channel_send",
  "chat_channel_prompt",
  "direct_llm_chat",
  "direct_agent_run",
  "run_create",
  "run_start_headless",
  "create_workspace",
  "mail_send",
  "project_assistant_ask",
  "relay_prepare",
  "build_handoff_brief",
]);

function createT11Sandbox(opts: {
  dirLabel: string;
  workMode?: "research" | "coding";
  steps?: ProjectStepDto[];
  workspaces?: WorkspaceDto[];
  runs?: RunDto[];
  sessions?: SessionMetaDto[];
  helpRequests?: HelpRequestDto[];
  healthByWsId?: Record<string, WorkspaceHealthDto>;
  ptyAliveByRunId?: Record<string, boolean>;
  sessionTailByFile?: Record<string, string>;
}) {
  const baseDir = mkdtempSync(join(tmpdir(), `mesa-rmc-t11-${opts.dirLabel}-`));
  const projectRoot = join(baseDir, "碱性电解水综述");
  mkdirSync(join(projectRoot, ".ccode"), { recursive: true });
  mkdirSync(join(projectRoot, "papers"), { recursive: true });

  const mainSessionFile = join(baseDir, "sess-t11-main.jsonl");
  writeFileSync(
    mainSessionFile,
    '{"type":"session","id":"sess-t11-main","note":"主对话原始会话文件只读保护"}\n',
    "utf8",
  );
  const initialMainSessionHash = sha256File(mainSessionFile);

  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const steps = structuredClone(opts.steps ?? [reviewTpl.steps[0]!, reviewTpl.steps[1]!]);

  const project: ProjectDto = {
    id: "00000000-0000-4000-8000-000000001111",
    path: projectRoot,
    name: "碱性电解水综述",
    createdAt: "2026-12-16T00:00:00Z",
    lastOpenedAt: "2026-12-16T00:00:00Z",
    workMode: opts.workMode ?? "research",
    defaultAgent: "claude-code",
    defaultProfiles: { "claude-code": "p-claude" },
  };

  const config: ProjectConfigDto = {
    topic: "碱性电解水非贵金属催化剂长期稳定性",
    settings: ["综述深度：标准检索档", "写作语言：英文"],
    artifactDir: "artifacts",
    resources: [],
    steps,
    pipelineOptOut: false,
    litSource: "search",
    workMode: opts.workMode ?? "research",
  };

  const workspaces: WorkspaceDto[] = structuredClone(opts.workspaces ?? []);
  const runs: RunDto[] = structuredClone(opts.runs ?? []);
  const sessions: SessionMetaDto[] = structuredClone(opts.sessions ?? []);
  const helpRequests: HelpRequestDto[] = structuredClone(opts.helpRequests ?? []);
  const healthByWsId: Record<string, WorkspaceHealthDto> = structuredClone(
    opts.healthByWsId ?? {},
  );
  const ptyAliveByRunId: Record<string, boolean> = { ...(opts.ptyAliveByRunId ?? {}) };
  const sessionTailByFile: Record<string, string> = { ...(opts.sessionTailByFile ?? {}) };

  const receiptLedger = createDiskReceiptLedgerStub(projectRoot);
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args: structuredClone(args) });
    if (cmd === "home_dir") return join(baseDir, "home");
    if (cmd === "list_projects") return [structuredClone(project)];
    if (cmd === "read_project_config") {
      return { config: structuredClone(config), warnings: [], version: "v-t11" };
    }
    if (cmd === "list_workspaces") return structuredClone(workspaces);
    if (cmd === "workspace_health") {
      const id = String(args.id ?? "");
      return structuredClone(
        healthByWsId[id] ?? {
          uncommitted: false,
          ahead: 0,
          behind: 0,
          conflict: false,
          conflictFiles: [],
          mainOffBase: false,
          mainDirty: false,
          staleBase: false,
          readyToMerge: false,
        },
      );
    }
    if (cmd === "run_list") return structuredClone(runs);
    if (cmd === "list_sessions") return structuredClone(sessions);
    if (cmd === "find_session") {
      const ag = String(args.agent ?? "");
      const sid = String(args.sessionId ?? "");
      return (
        structuredClone(
          sessions.find((s) => s.agent === ag && s.sessionId === sid) ?? null,
        )
      );
    }
    if (cmd === "list_help_requests") return structuredClone(helpRequests);
    if (cmd === "pty_id_for_run") {
      const runId = String(args.runId ?? "");
      return ptyAliveByRunId[runId] ? { ptyId: `pty-${runId}` } : null;
    }
    if (cmd === "session_tail_state") {
      const fp = String(args.filePath ?? "");
      return sessionTailByFile[fp] ?? "done";
    }
    if (cmd === "read_workspace_task_md") {
      const wt = String(args.worktreePath ?? "");
      const taskMdPath = join(wt, "TASK.md");
      if (existsSync(taskMdPath)) {
        return { exists: true, text: readFileSync(taskMdPath, "utf8") };
      }
      return { exists: false, text: null };
    }
    if (cmd === "read_research_ledger") {
      const p = String(args.path ?? "");
      if (!existsSync(p)) throw new Error("文件不存在: " + p);
      const text = readFileSync(p, "utf8");
      return { text, truncated: false, revision: "rev-1", readOnlyReason: null };
    }
    if (cmd === "to_fetch_progress_readonly" || cmd === "to_fetch_progress") {
      const items = Array.isArray(args.items) ? args.items : [];
      return items.map(() => null);
    }
    if (cmd === "record_main_chat_receipts") {
      const items = (args.items ?? []) as MainChatReceiptInputDto[];
      return receiptLedger.record(items);
    }
    if (cmd === "list_main_chat_receipts") {
      return receiptLedger.list(
        (args.afterSeq as number | null | undefined) ?? null,
        (args.limit as number | null | undefined) ?? 200,
      );
    }
    if (cmd === "main_chat_state_delta") {
      return receiptLedger.delta((args.untilSeq as number | null | undefined) ?? null);
    }
    return undefined;
  };

  return {
    baseDir,
    projectRoot,
    mainSessionFile,
    initialMainSessionHash,
    project,
    config,
    steps,
    workspaces,
    runs,
    sessions,
    helpRequests,
    healthByWsId,
    ptyAliveByRunId,
    sessionTailByFile,
    receiptLedger,
    calls,
    invoke,
    cleanup: () => {
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

test("【T11 单测 1】〔Mesa 状态〕抬头拼拆、userSaid 剥离、门控与刷新节奏常量校验", () => {
  assert.equal(FOLLOWUP_EVENT_DEBOUNCE_MS, 250);
  assert.equal(FOLLOWUP_ACTIVE_RECHECK_MS, 15_000);

  // 非科研主对话、空发言与斜杠命令一律不附带状态增量
  assert.equal(
    shouldAttachMesaStateDelta({ isResearchMainChat: false, text: "继续写大纲" }),
    false,
  );
  assert.equal(
    shouldAttachMesaStateDelta({ isResearchMainChat: true, text: "   " }),
    false,
  );
  assert.equal(
    shouldAttachMesaStateDelta({ isResearchMainChat: true, text: "/compact" }),
    false,
  );
  assert.equal(
    shouldAttachMesaStateDelta({ isResearchMainChat: true, text: "请按最新检索结果整理争议点" }),
    true,
  );

  // 拼接后再拆分严格往返，且 userSaid（大纲/历史召回/引用）不把状态段当人话
  const deltaText =
    "〔Mesa 状态〕自上一条消息以来，项目有以下本地进展：\n" +
    "- [等你回答] 「文献检索」有人工问题等你回答（是否排除短期测试？）\n" +
    "- [待审阅] 「文献检索」执行完成 · 待审阅";
  const composed = composeMesaStatePrompt(deltaText, "请先帮我看看待确认的边界");
  const parsed = splitMesaStatePrompt(composed);
  assert.ok(parsed);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.said, "请先帮我看看待确认的边界");
  assert.equal(stripMesaStatePrompt(composed), "请先帮我看看待确认的边界");
  assert.equal(userSaid(composed), "请先帮我看看待确认的边界");

  // 叠加项目启动包 + 状态增量 + 出图指令时同样精确剥出人话
  const stacked =
    "你正在项目「碱性电解水综述」中工作。\n工作方式：科研\n----\n" +
    composed;
  assert.equal(userSaid(stacked), "请先帮我看看待确认的边界");
});

test("【T11 单测 2】事件派生与断线凭据对账纯逻辑：幂等键唯一、冲突/待审阅/已停止/状态未知边界清晰", () => {
  const projectRoot = "C:\\Research\\AlkalineHER";
  const wtSearch = "C:\\Worktrees\\lit-search";
  const wsSearch: WorkspaceDto = {
    id: "ws-1",
    repoPath: projectRoot,
    repoName: "AlkalineHER",
    name: "lit-search",
    branch: "mesa/lit-search",
    worktreePath: wtSearch,
    baseBranch: "main",
    portBase: 18100,
    status: "active",
    createdAt: "2026-12-16T01:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  };

  const baseRun: RunDto = {
    id: "run-s1",
    projectRoot,
    taskKind: "pipeline_step",
    taskRef: "lit-search",
    isolationPath: wtSearch,
    runtime: "local_cli",
    agent: "claude-code",
    profileId: "p-claude",
    permission: "write_tree",
    reuseKey: `ws:${wtSearch}`,
    sessionId: "sess-s1",
    internal: false,
    sentinel: false,
    createdAt: "2026-12-16T01:05:00Z",
    closedAt: null,
    status: "running",
    exitCode: null,
    closeReason: null,
    taskId: "",
    customRuntimeId: null,
    capabilities: defaultRuntimeCapabilities(),
  };

  // 1) 运行中：hasActiveTask = true，不产生任何阶段结束回执
  const runningRes = deriveMainChatFollowupEvents({
    projectRoot,
    steps: [{ name: "文献检索与筛选", workspaceName: "lit-search" }],
    workspaces: [wsSearch],
    healthByWsId: {},
    runs: [baseRun],
    liveInputs: [
      {
        tabId: "tab-s1",
        title: "文献检索",
        agentId: "claude-code",
        model: "claude-sonnet-4-5",
        cwd: wtSearch,
        running: true,
        shell: false,
        attention: "working",
        reuseKey: `ws:${wtSearch}`,
        runId: "run-s1",
      },
    ],
    sessions: [],
    helpRequests: [],
    isWindows: true,
  });
  assert.equal(runningRes.hasActiveTask, true);
  assert.equal(runningRes.events.length, 0);

  // 2) 冲突：产生 1 张 conflict 回执，幂等键含排序后的冲突文件名
  const conflictRes = deriveMainChatFollowupEvents({
    projectRoot,
    steps: [{ name: "文献检索与筛选", workspaceName: "lit-search" }],
    workspaces: [wsSearch],
    healthByWsId: {
      "ws-1": {
        conflict: true,
        conflictFiles: ["papers/to-fetch.md", "papers/included.json"],
        staleBase: false,
        readyToMerge: false,
        ahead: 1,
        uncommitted: false,
      },
    },
    runs: [{ ...baseRun, status: "completed", closedAt: "2026-12-16T02:00:00Z", exitCode: 0 }],
    liveInputs: [],
    sessions: [],
    helpRequests: [],
    isWindows: true,
  });
  assert.equal(conflictRes.hasActiveTask, false);
  assert.equal(conflictRes.events.length, 1);
  assert.equal(conflictRes.events[0]!.kind, "conflict");
  assert.equal(
    conflictRes.events[0]!.idempotencyKey,
    buildReceiptIdempotencyKey({
      projectRoot: "c:/research/alkalineher",
      taskKey: "ws:lit-search",
      kind: "conflict",
      sourceVersion: "papers/included.json,papers/to-fetch.md",
      isWindows: true,
    }),
  );

  // 3) 断线对账：有明确停止凭据 vs 上次崩溃无退出码凭据
  const recStopped = reconcileDisconnectedTaskState({
    latestRun: {
      ...baseRun,
      status: "stopped",
      closedAt: "2026-12-16T02:10:00Z",
      exitCode: 130,
      closeReason: "用户手动停止",
    },
  });
  assert.ok(recStopped);
  assert.equal(recStopped.outcome, "stopped");
  assert.match(recStopped.basis, /用户手动停止.*退出码 130/);

  const recCrashUnknown = reconcileDisconnectedTaskState({
    latestRun: {
      ...baseRun,
      status: "failed",
      closedAt: "2026-12-16T02:15:00Z",
      exitCode: null,
      closeReason: "应用上次异常退出，Run 未能正常收尾",
    },
  });
  assert.ok(recCrashUnknown);
  assert.equal(recCrashUnknown.outcome, "unknown");
});

test("【T11 · A24】后台任务运行→提问→完成：重复事件各只生 1 张回执、清单同步、全程 0 模型调用、发言附带一次脱敏状态增量且折叠展示", async () => {
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const searchStep = structuredClone(reviewTpl.steps[0]!);
  const wtSearchDir = join(tmpdir(), `mesa-t11-wt-a24-${Date.now()}`);
  mkdirSync(join(wtSearchDir, "papers"), { recursive: true });
  writeFileSync(join(wtSearchDir, "TASK.md"), "# 文献检索与筛选\n", "utf8");

  const wsSearch: WorkspaceDto = {
    id: "ws-a24-search",
    repoPath: "", // 稍后回填 projectRoot
    repoName: "碱性电解水综述",
    name: searchStep.workspaceName,
    branch: "mesa/lit-search",
    worktreePath: wtSearchDir,
    baseBranch: "main",
    portBase: 18110,
    status: "active",
    createdAt: "2026-12-16T03:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  };

  const sb = createT11Sandbox({
    dirLabel: "a24",
    steps: [searchStep],
  });
  wsSearch.repoPath = sb.projectRoot;
  sb.workspaces.push(structuredClone(wsSearch));

  const mainReuseKey = projectMainReuseKey(sb.projectRoot, process.platform === "win32");
  const taskRun: RunDto = {
    id: "run-a24-search",
    projectRoot: sb.projectRoot,
    taskKind: "pipeline_step",
    taskRef: searchStep.workspaceName,
    isolationPath: wtSearchDir,
    runtime: "local_cli",
    agent: "claude-code",
    profileId: "p-claude",
    permission: "write_tree",
    reuseKey: `ws:${wtSearchDir}`,
    sessionId: "sess-a24-search",
    internal: false,
    sentinel: false,
    createdAt: "2026-12-16T03:05:00Z",
    closedAt: null,
    status: "running",
    exitCode: null,
    closeReason: null,
    taskId: "",
    customRuntimeId: null,
    capabilities: defaultRuntimeCapabilities(),
  };
  sb.runs.push(structuredClone(taskRun));

  const ui = mountUiHarness(sb.invoke);
  const sentToMainModel: string[] = [];
  let chatMessages: ChatMessageDto[] = [
    makeTextMsg("user", "我们先启动碱性析氢催化剂文献检索", "m-init-1"),
    makeTextMsg("assistant", "好的，检索任务已在独立工作区运行。", "m-init-2"),
  ];

  const renderWorkbench = async () => {
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          "div",
          null,
          ui.createElement(ui.ResearchChecklistButton, {
            cwd: sb.projectRoot,
            active: true,
            onOpen: () => {},
          }),
          ui.createElement(
            "div",
            { style: { height: "640px", display: "flex" } },
            ui.createElement(
              ui.ChatSurface,
              makeChatSurfaceProps({
                cwd: sb.projectRoot,
                tabId: "tab-main-a24",
                reuseKey: mainReuseKey,
                running: true,
                messages: chatMessages,
                onSend: async (outgoingText: string) => {
                  sentToMainModel.push(outgoingText);
                  chatMessages = [
                    ...chatMessages,
                    makeTextMsg("user", outgoingText, `m-u-${sentToMainModel.length}`),
                  ];
                  return null;
                },
              }),
            ),
          ),
        ),
      );
    });
  };

  try {
    // --- 阶段 1：后台任务正在「运行」 ---
    ui.useAppStore.setState({
      projectsVersion: 1,
      terminalRunInputs: [
        {
          tabId: "tab-main-a24",
          title: "主对话",
          agentId: "claude-code",
          model: "claude-sonnet-4-5",
          cwd: sb.projectRoot,
          running: true,
          shell: false,
          attention: null,
          reuseKey: mainReuseKey,
        },
        {
          tabId: "tab-ws-a24",
          title: "文献检索",
          agentId: "claude-code",
          model: "claude-sonnet-4-5",
          cwd: wtSearchDir,
          running: true,
          shell: false,
          attention: "working",
          reuseKey: `ws:${wtSearchDir}`,
          runId: taskRun.id,
        },
      ],
    });
    ui.upsertInlineTaskBlock({
      projectRoot: sb.projectRoot,
      stepName: searchStep.name,
      workspaceName: searchStep.workspaceName,
      worktreePath: wtSearchDir,
      reuseKey: `ws:${wtSearchDir}`,
      agentId: "claude-code",
      model: "claude-sonnet-4-5",
      expanded: false,
    });

    await renderWorkbench();
    await ui.flush(6);

    assert.equal(
      ui.body.querySelectorAll("[data-mesa-receipt-card]").length,
      0,
      "纯运行进度期不新增回执卡，只更新任务块头部",
    );
    const inlineStatusEl = ui.body.querySelector("[data-inline-task-status]");
    assert.ok(inlineStatusEl);
    assert.equal(inlineStatusEl.textContent?.trim(), "进行中");
    assert.ok(
      ui.activeFollowupIntervals().length > 0,
      "存在活跃任务时应挂载 15 秒有限复核定时器",
    );

    // 用模拟时钟触发一次 15 秒复核：仍无重复或多余回执
    await ui.fireActiveFollowupIntervals();
    assert.equal(ui.body.querySelectorAll("[data-mesa-receipt-card]").length, 0);

    // --- 阶段 2：后台任务「提问（help 条目）」，且重复推送 2 次 ---
    // 故意在问题说明里夹带一个形如密钥的串，验证后续增量发给模型前必被脱敏
    const helpPayload: HelpRequestDto = {
      root: wtSearchDir,
      workspaceId: wsSearch.id,
      workspaceName: wsSearch.name,
      repoName: "碱性电解水综述",
      repoPath: sb.projectRoot,
      items: [
        {
          id: "help-item-stability-duration",
          question:
            "有 4 篇工业电流密度论文未报告测试时长（临时检索凭据 sk-proj-SecretTokenForRedactionTest998877），是否纳入待定？",
          detail: [],
          recommend: "A",
          options: [
            { key: "A", label: "先归入待定交人工判断", effect: "保留证据" },
            { key: "B", label: "直接排除", effect: "可能漏掉早期工作" },
          ],
          fallback: null,
          category: "范围",
          refs: "papers/screening.md",
          answer: null,
          sent: null,
        },
      ],
    };
    sb.helpRequests.splice(0, sb.helpRequests.length, structuredClone(helpPayload));

    // 第 1 次推送 help 事件
    await ui.act(async () => {
      await ui.triggerMainChatFollowupCheck(sb.projectRoot);
    });
    await ui.flush(4);
    // 第 2 次重复推送完全相同的 help 事件
    await ui.act(async () => {
      await ui.triggerMainChatFollowupCheck(sb.projectRoot);
    });
    await ui.flush(4);

    let cards = Array.from(ui.body.querySelectorAll("[data-mesa-receipt-card]")) as HTMLElement[];
    assert.equal(cards.length, 1, "同一 help 事件重复推送 2 次只应出现 1 张回执卡");
    assert.equal(cards[0]!.getAttribute("data-receipt-kind"), "awaiting_answer");
    assert.match(cards[0]!.textContent ?? "", /等你回答/);
    assert.ok(findButton(cards[0]!, "去回答"), "提问回执应提供「去回答」动作");

    // 点「去回答」应原地写入 helpViewReq，不跳走页面
    await ui.act(async () => findButton(cards[0]!, "去回答")!.click());
    assert.ok(samePath(ui.useAppStore.getState().helpViewReq ?? "", wtSearchDir, true));

    // --- 阶段 3：后台任务「完成」（写完检索台账并进入可审阅完成态），同样重复推送 2 次 ---
    writeFileSync(
      join(wtSearchDir, "papers", "included.json"),
      JSON.stringify(
        [
          { id: "p1", title: "Paper 1", decision: "included" },
          { id: "p2", title: "Paper 2", decision: "pending" },
          { id: "p3", title: "Paper 3", decision: "pending" },
        ],
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(wtSearchDir, "papers", "to-fetch.md"),
      "# 待获取全文（1 篇）\n\n1. [ ] Paper 1 — https://doi.org/10.1000/test-1\n",
      "utf8",
    );
    sb.runs[0] = {
      ...taskRun,
      status: "completed",
      closedAt: "2026-12-16T04:10:00Z",
      exitCode: 0,
      closeReason: "exited",
    };
    sb.healthByWsId[wsSearch.id] = {
      uncommitted: false,
      ahead: 1,
      behind: 0,
      conflict: false,
      conflictFiles: [],
      mainOffBase: false,
      mainDirty: false,
      staleBase: false,
      readyToMerge: true,
    };
    ui.useAppStore.setState({
      terminalRunInputs: [
        {
          tabId: "tab-main-a24",
          title: "主对话",
          agentId: "claude-code",
          model: "claude-sonnet-4-5",
          cwd: sb.projectRoot,
          running: true,
          shell: false,
          attention: null,
          reuseKey: mainReuseKey,
        },
      ],
    });

    // 第 1 次推送完成事件
    await ui.act(async () => {
      await ui.triggerMainChatFollowupCheck(sb.projectRoot);
    });
    await ui.flush(5);
    // 第 2 次重复推送同一完成事件
    await ui.act(async () => {
      await ui.triggerMainChatFollowupCheck(sb.projectRoot);
    });
    await ui.flush(5);

    cards = Array.from(ui.body.querySelectorAll("[data-mesa-receipt-card]")) as HTMLElement[];
    assert.equal(cards.length, 2, "提问 + 完成各重复推送 2 次后，总共只能有 2 张唯一回执卡");
    assert.equal(cards[1]!.getAttribute("data-receipt-kind"), "review_ready");
    assert.match(cards[1]!.textContent ?? "", /执行完成.*待审阅/);
    assert.ok(findButton(cards[1]!, "去审阅"), "完成待审回执应提供「去审阅」动作");

    // 活跃任务已归零：15 秒复核定时器必须立即全部清除停止
    assert.equal(
      ui.activeFollowupIntervals().length,
      0,
      "没有活跃任务后 15 秒后台复核定时器必须立即停表",
    );

    // T03 顶栏「清单 n」必须同步刷新出 2 组文献事项（待确认 2 篇 + 缺全文 1 篇；待审报告计在「待处理」里）
    const checklistBtn = findButton(ui.body, /清单\s*2/);
    assert.ok(checklistBtn, "完成回执到达后 T03 顶栏清单计数必须同步刷新为「清单 2」");

    // 断言全程单纯跟进中：Agent 启动、CLI 写入、模型调用、新建工作区全部为 0 次，且主对话 .jsonl 一字节未改
    const forbiddenDuringFollowup = sb.calls.filter((c) =>
      FORBIDDEN_MODEL_OR_SPAWN_CMDS.has(c.cmd),
    );
    assert.deepEqual(
      forbiddenDuringFollowup,
      [],
      "单纯跟进过程中严禁任何启动 Agent、写入 CLI 或调用模型的命令",
    );
    assert.equal(sentToMainModel.length, 0);
    assert.equal(
      sha256File(sb.mainSessionFile),
      sb.initialMainSessionHash,
      "回执严禁写入任何 CLI 会话文件",
    );
    assert.equal(
      ui.body.querySelectorAll("[data-chat-answer]").length,
      1,
      "回执不得混入消息流伪装成模型回答气泡",
    );

    // --- 阶段 4：用户在主对话发下一句话 → 附带脱敏的「〔Mesa 状态〕」段且只附一次，时间线折叠为小标记 ---
    const textarea = ui.body.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(textarea);
    await ui.act(async () => {
      setReactTextareaValue(ui.w, textarea, "那 4 篇未报告测试时长的先纳入待定，接下来我先看哪份？");
    });
    await ui.act(async () => {
      textarea.dispatchEvent(
        new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await ui.flush(5);

    assert.equal(sentToMainModel.length, 1, "主对话应发出第 1 条消息");
    const firstPayload = sentToMainModel[0]!;
    assert.ok(
      firstPayload.startsWith(MESA_STATE_HEAD),
      "发出的首条消息应前置 main_chat_state_delta 生成的〔Mesa 状态〕抬头",
    );
    assert.equal(
      firstPayload.includes("sk-proj-SecretTokenForRedactionTest998877"),
      false,
      "附带的状态增量必须由后端完成密钥脱敏",
    );
    assert.match(firstPayload, /\[已隐藏密钥 ···8877\]/);
    assert.match(
      firstPayload,
      /\n----\n那 4 篇未报告测试时长的先纳入待定，接下来我先看哪份？$/,
    );

    // 把新消息喂回 ChatSurface 渲染时间线：抬头必须折叠成一个小标记，不当人话直接摊在气泡里
    await renderWorkbench();
    await ui.flush(4);

    const foldedMarker = ui.body.querySelector("[data-mesa-state-marker='1']") as HTMLElement | null;
    assert.ok(foldedMarker, "主对话时间线应渲染〔Mesa 状态〕折叠标记");
    assert.match(foldedMarker!.textContent ?? "", /〔Mesa 状态〕已附 2 条进展/);
    assert.equal(
      ui.body.querySelector("[data-mesa-state-detail='1']"),
      null,
      "〔Mesa 状态〕默认必须处于折叠态，不当作用户原话展开渲染",
    );

    // 点击折叠标记可按需展开查看详情，再点收起
    const toggleMarkerBtn = foldedMarker!.querySelector(
      "[data-mesa-state-toggle='1']",
    ) as HTMLButtonElement;
    await ui.act(async () => toggleMarkerBtn.click());
    assert.ok(ui.body.querySelector("[data-mesa-state-detail='1']"));
    await ui.act(async () => toggleMarkerBtn.click());
    assert.equal(ui.body.querySelector("[data-mesa-state-detail='1']"), null);

    // 用户紧接着再发第二句话（期间无新回执）：已告知的回执不得重复附带
    await ui.act(async () => {
      setReactTextareaValue(ui.w, textarea, "顺便总结一下纳入标准");
    });
    await ui.act(async () => {
      textarea.dispatchEvent(
        new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await ui.flush(5);

    assert.equal(sentToMainModel.length, 2);
    assert.equal(
      sentToMainModel[1],
      "顺便总结一下纳入标准",
      "已附带告知过的回执在后续发言中绝不重复附带",
    );
  } finally {
    await ui.cleanup();
    sb.cleanup();
    rmSync(wtSearchDir, { recursive: true, force: true });
  }
});

test("【T11 边界】非科研项目主对话、普通子会话与随手聊发言一律不调用 main_chat_state_delta、不附带状态段", async () => {
  const sbCoding = createT11Sandbox({
    dirLabel: "non-research",
    workMode: "coding",
  });
  const ui = mountUiHarness(sbCoding.invoke);
  const sent: string[] = [];

  try {
    const cases: Array<{ label: string; cwd: string | null; reuseKey: string | null }> = [
      {
        label: "编程项目主对话",
        cwd: sbCoding.projectRoot,
        reuseKey: projectMainReuseKey(sbCoding.projectRoot, process.platform === "win32"),
      },
      {
        label: "科研项目内普通子会话（无 project-main 复用键）",
        cwd: sbCoding.projectRoot,
        reuseKey: null,
      },
      {
        label: "随手聊",
        cwd: null,
        reuseKey: null,
      },
    ];

    for (const c of cases) {
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(
            ui.ChatSurface,
            makeChatSurfaceProps({
              cwd: c.cwd,
              tabId: `tab-${c.label}`,
              reuseKey: c.reuseKey,
              running: true,
              onSend: async (t: string) => {
                sent.push(t);
                return null;
              },
            }),
          ),
        );
      });
      await ui.flush(3);
      const ta = ui.body.querySelector("textarea") as HTMLTextAreaElement;
      await ui.act(async () => {
        setReactTextareaValue(ui.w, ta, `测试消息：${c.label}`);
      });
      await ui.act(async () => {
        ta.dispatchEvent(
          new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
      await ui.flush(3);
    }

    assert.deepEqual(sent, [
      "测试消息：编程项目主对话",
      "测试消息：科研项目内普通子会话（无 project-main 复用键）",
      "测试消息：随手聊",
    ]);
    assert.equal(
      sbCoding.calls.filter((c) => c.cmd === "main_chat_state_delta").length,
      0,
      "非科研项目主对话、普通子会话与随手聊均不得请求 main_chat_state_delta",
    );
  } finally {
    await ui.cleanup();
    sbCoding.cleanup();
  }
});

test("【T11 · A25】断线重启对账：有停止凭据显示「已停止」与依据，无凭据显示「状态未知 · 可核对」；点「核对」仅调只读命令且零重开零建步", async () => {
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const searchStep = structuredClone(reviewTpl.steps[0]!);
  const notesStep = structuredClone(reviewTpl.steps[1]!);

  const wtStopped = mkdtempSync(join(tmpdir(), "mesa-t11-wt-stopped-"));
  const wtUnknown = mkdtempSync(join(tmpdir(), "mesa-t11-wt-unknown-"));
  writeFileSync(join(wtStopped, "TASK.md"), "# 文献检索\n", "utf8");
  writeFileSync(join(wtUnknown, "TASK.md"), "# 文献精读\n", "utf8");

  const sessUnknownFile = join(wtUnknown, "sess-unknown.jsonl");
  writeFileSync(sessUnknownFile, '{"type":"session"}\n', "utf8");

  const sb = createT11Sandbox({
    dirLabel: "a25",
    steps: [searchStep, notesStep],
  });

  const wsStopped: WorkspaceDto = {
    id: "ws-a25-stopped",
    repoPath: sb.projectRoot,
    repoName: "碱性电解水综述",
    name: searchStep.workspaceName,
    branch: "mesa/lit-search",
    worktreePath: wtStopped,
    baseBranch: "main",
    portBase: 18210,
    status: "active",
    createdAt: "2026-12-16T01:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  };
  const wsUnknown: WorkspaceDto = {
    id: "ws-a25-unknown",
    repoPath: sb.projectRoot,
    repoName: "碱性电解水综述",
    name: notesStep.workspaceName,
    branch: "mesa/lit-notes",
    worktreePath: wtUnknown,
    baseBranch: "main",
    portBase: 18220,
    status: "active",
    createdAt: "2026-12-16T02:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  };
  sb.workspaces.push(wsStopped, wsUnknown);

  // 情况 1：有明确停止凭据（status="stopped"，closeReason + exitCode）
  const runStopped: RunDto = {
    id: "run-a25-stopped",
    projectRoot: sb.projectRoot,
    taskKind: "pipeline_step",
    taskRef: searchStep.workspaceName,
    isolationPath: wtStopped,
    runtime: "local_cli",
    agent: "claude-code",
    profileId: "p-claude",
    permission: "write_tree",
    reuseKey: `ws:${wtStopped}`,
    sessionId: "sess-stopped",
    internal: false,
    sentinel: false,
    createdAt: "2026-12-16T01:10:00Z",
    closedAt: "2026-12-16T01:45:00Z",
    status: "stopped",
    exitCode: 130,
    closeReason: "用户手动中断终端执行",
    taskId: "",
    customRuntimeId: null,
    capabilities: defaultRuntimeCapabilities(),
  };

  // 情况 2：断线重启无任何退出凭据且进程已不在（status 仍挂着 running，closedAt=null，pty_id_for_run 返回 null）
  const runUnknown: RunDto = {
    id: "run-a25-unknown",
    projectRoot: sb.projectRoot,
    taskKind: "pipeline_step",
    taskRef: notesStep.workspaceName,
    isolationPath: wtUnknown,
    runtime: "local_cli",
    agent: "claude-code",
    profileId: "p-claude",
    permission: "write_tree",
    reuseKey: `ws:${wtUnknown}`,
    sessionId: "sess-unknown",
    internal: false,
    sentinel: false,
    createdAt: "2026-12-16T02:10:00Z",
    closedAt: null,
    status: "running",
    exitCode: null,
    closeReason: null,
    taskId: "",
    customRuntimeId: null,
    capabilities: defaultRuntimeCapabilities(),
  };
  sb.runs.push(runStopped, runUnknown);
  sb.ptyAliveByRunId[runUnknown.id] = false;
  sb.sessions.push({
    agent: "claude-code",
    sessionId: "sess-unknown",
    projectPath: sb.projectRoot,
    title: "文献精读",
    createdAt: "2026-12-16T02:10:00Z",
    updatedAt: "2026-12-16T02:30:00Z",
    filePath: sessUnknownFile,
    tokenUsage: null,
    cliVersion: "1.0.0",
    pinned: false,
    archived: false,
    customTitle: null,
    tags: [],
    alive: true,
    chainCount: 1,
    workspace: notesStep.workspaceName,
    stepName: notesStep.name,
    summary: null,
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
    profileId: "p-claude",
  });
  sb.sessionTailByFile[sessUnknownFile] = "done";
  sb.healthByWsId[wsUnknown.id] = {
    uncommitted: true,
    ahead: 0,
    behind: 0,
    conflict: false,
    conflictFiles: [],
    mainOffBase: false,
    mainDirty: false,
    staleBase: false,
    readyToMerge: false,
  };

  const mainReuseKey = projectMainReuseKey(sb.projectRoot, process.platform === "win32");
  const ui = mountUiHarness(sb.invoke);

  try {
    ui.useAppStore.setState({
      projectsVersion: 1,
      pendingTerminal: null,
      terminalRunInputs: [
        {
          tabId: "tab-main-a25",
          title: "主对话",
          agentId: "claude-code",
          model: "claude-sonnet-4-5",
          cwd: sb.projectRoot,
          running: true,
          shell: false,
          attention: null,
          reuseKey: mainReuseKey,
        },
      ],
    });

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          "div",
          { style: { height: "640px", display: "flex" } },
          ui.createElement(
            ui.ChatSurface,
            makeChatSurfaceProps({
              cwd: sb.projectRoot,
              tabId: "tab-main-a25",
              reuseKey: mainReuseKey,
              running: true,
            }),
          ),
        ),
      );
    });
    await ui.flush(6);

    const cards = Array.from(ui.body.querySelectorAll("[data-mesa-receipt-card]")) as HTMLElement[];
    assert.equal(cards.length, 2, "断线重启对账后应分别为两项中断任务呈现回执卡");

    // 校验情况 1：有停止凭据 → 显示「已停止」和明确依据
    const stoppedCard = cards.find((c) => c.getAttribute("data-receipt-kind") === "failed");
    assert.ok(stoppedCard, "有停止凭据的任务应渲染已停止回执");
    assert.equal(
      stoppedCard!.querySelector("[data-receipt-badge='1']")?.textContent?.trim(),
      "已停止",
    );
    assert.match(stoppedCard!.textContent ?? "", /依据：用户手动中断终端执行.*退出码 130/);

    // 校验情况 2：无凭据且无存活进程 → 显示「状态未知 · 可核对」并提供「核对」按钮
    const unknownCard = cards.find(
      (c) => c.getAttribute("data-receipt-kind") === "unknown_status",
    );
    assert.ok(unknownCard, "无退出凭据且进程已消失的任务必须显示为 unknown_status，绝不冒充成功");
    assert.equal(
      unknownCard!.querySelector("[data-receipt-badge='1']")?.textContent?.trim(),
      "状态未知 · 可核对",
    );
    const unknownText = unknownCard!.textContent ?? "";
    assert.equal(
      unknownText.split("状态未知 · 可核对").length - 1,
      1,
      "状态未知胶囊与标题不应重复拼接两次「状态未知 · 可核对」",
    );
    assert.ok(!unknownText.includes("Run 未能正常收尾"), "回执摘要不直接暴露内部术语 Run");
    const verifyBtn = unknownCard!.querySelector(
      "[data-receipt-verify-btn='1']",
    ) as HTMLButtonElement | null;
    assert.ok(verifyBtn, "状态未知卡必须提供「核对」按钮");

    // 记录点击「核对」前后的命令序列：必须只包含只读查询命令！
    const callsBeforeVerify = sb.calls.length;
    await ui.act(async () => {
      verifyBtn!.click();
    });
    await ui.flush(5);

    const verifyCmds = sb.calls.slice(callsBeforeVerify).map((c) => c.cmd);
    assert.ok(verifyCmds.includes("workspace_health"), "核对应重读工作区健康度");
    assert.ok(verifyCmds.includes("run_list"), "核对应重读运行记录");
    assert.ok(verifyCmds.includes("session_tail_state"), "核对应重读会话尾部状态");

    const allowedReadOnlyVerifyCmds = new Set([
      "list_workspaces",
      "workspace_health",
      "run_list",
      "list_sessions",
      "find_session",
      "session_tail_state",
      "list_help_requests",
      "pty_id_for_run",
      "read_project_config",
      "read_workspace_task_md",
      "list_main_chat_receipts",
      "read_research_ledger",
      "to_fetch_progress_readonly",
      "list_projects",
    ]);
    for (const cmd of verifyCmds) {
      assert.ok(
        allowedReadOnlyVerifyCmds.has(cmd),
        `点「核对」只能调用读取类命令，发现越界命令: ${cmd}`,
      );
    }

    const verifyResultEl = unknownCard!.querySelector("[data-receipt-verify-result='1']");
    assert.ok(verifyResultEl, "核对完成后应在卡片上展示实测核对依据");
    assert.match(
      verifyResultEl!.textContent ?? "",
      /已核对.*未检测到存活运行进程.*工作区有未提交文件改动.*会话尾部状态：done/,
    );

    // 全程断言：开标签（pendingTerminal）、建工作区（create_workspace）、重开会话或模型调用均为 0 次
    assert.equal(ui.useAppStore.getState().pendingTerminal, null, "开标签次数必须为 0");
    assert.deepEqual(
      sb.calls.filter((c) => FORBIDDEN_MODEL_OR_SPAWN_CMDS.has(c.cmd)),
      [],
      "断线对账与点「核对」全程建工作区、重开会话、调模型必须全部为 0 次",
    );
  } finally {
    await ui.cleanup();
    sb.cleanup();
    rmSync(wtStopped, { recursive: true, force: true });
    rmSync(wtUnknown, { recursive: true, force: true });
  }
});
