/**
 * R3 T10 同一时间线就地执行与回访 UI 及纯逻辑验收测试
 * （对应 docs/design-research-main-chat.md §05、§07、§09 T10、§11 F1/F3，验收 A22、A23）：
 * - 纯函数单测：S07「在这里做 / 新对话执行」推荐规则、输入框收件人状态机（草稿隔离键、sticky、任务结束/项目切换/权限变化三重重新确认）、四态回访判定与任务块真实状态派生；
 * - A22：主对话分别选「在这里做」与「新对话执行」均调用 `create_workspace` 并以 `background: true` 开标签、主对话保持当前活动标签且 CLI 会话文件零改写；
 *   前者渲染就地任务块（只读 `get_session_conversation_page` / `get_session_conversation_rest` + `session_file_sig` 门控 + `ConversationView` 渲染、收起零正文刷新），后者渲染顶部状态卡；
 *   点「补充要求」后草稿按收件人严格隔离互不串稿，发送走 `sendToWorkspace` 仅 1 次、主对话 CLI 收到 0 次，发完自动回到主对话并恢复主对话原草稿；状态变化时转为「需重新确认」并保留文字；
 * - A23：在任务块与 T03 右栏清单「正在进行」中桩出活跃 / 已关闭可恢复 / 已归档 / 不可恢复四种状态分别点「继续」：
 *   活跃态 0 次新开标签只展开现有任务块；可恢复态走接回原会话；已归档与不可恢复态先展示原因依据，用户点「带交接单另开」确认后才调 `relay_prepare` / `build_handoff_brief` 开交接新会话，且并发重验绝不起第二写者。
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
  INITIAL_COMPOSER_RECIPIENT_STATE,
  activateTaskRecipient,
  clearTaskRecipient,
  composerDraftKeyForRecipient,
  confirmRecipientCurrentEnv,
  deriveRecipientTaskEnded,
  evaluateRecipientValidity,
  formatComposerPermissionSig,
  resolveComposerSendDecision,
  setTaskRecipientSticky,
} from "../src/composer-recipient.ts";
import { samePath } from "../src/path-utils.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import type { PendingTerminal } from "../src/store.ts";
import type {
  AppendStepsResultDto,
  ChatMessageDto,
  ConversationPageDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  RunDto,
  SessionMetaDto,
  TaskDraftDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "../src/types.ts";
import { sha256File, sha256Text } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t10Invoke === "function") {
      const res = await globalThis.__t10Invoke(cmd, args);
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
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export {
        evaluateStepRecoveryProbe,
        deriveS07KickoffOptions,
      } from "./src/use-step-kickoff";
      export {
        decideTaskRevisit,
        deriveInlineTaskStatus,
        recommendStepExecutionPlacement,
        upsertInlineTaskBlock,
        setInlineTaskBlockExpanded,
        getInlineTaskBlocks,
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
      name: "t10-test-boundaries",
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
    __t10Invoke: invokeImpl,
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
    join(process.cwd(), "t10-ui-bundle.cjs"),
    process.cwd(),
  );

  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);
  const act: (fn: () => Promise<void> | void) => Promise<void> = mod.exports.act;
  const flush = async (rounds = 6) => {
    for (let i = 0; i < rounds; i += 1) {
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
    createElement: mod.exports.createElement,
    useAppStore: mod.exports.useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    evaluateStepRecoveryProbe: mod.exports.evaluateStepRecoveryProbe,
    deriveS07KickoffOptions: mod.exports.deriveS07KickoffOptions,
    decideTaskRevisit: mod.exports.decideTaskRevisit,
    deriveInlineTaskStatus: mod.exports.deriveInlineTaskStatus,
    recommendStepExecutionPlacement: mod.exports.recommendStepExecutionPlacement,
    upsertInlineTaskBlock: mod.exports.upsertInlineTaskBlock,
    setInlineTaskBlockExpanded: mod.exports.setInlineTaskBlockExpanded,
    getInlineTaskBlocks: mod.exports.getInlineTaskBlocks,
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
    timestamp: "2026-12-16T02:00:00Z",
    blocks: [{ kind: "text", text }],
  };
}

interface T10SandboxOptions {
  dirLabel?: string;
  initialSteps?: ProjectStepDto[];
  initialWorkspaces?: WorkspaceDto[];
  initialSessions?: SessionMetaDto[];
  initialRuns?: RunDto[];
}

function createT10Sandbox(opts: T10SandboxOptions = {}) {
  const isWindows = process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-t10-"));
  const projectRoot = join(baseDir, opts.dirLabel ?? "碱性电解水 综述 T10");
  const worktreesDir = join(baseDir, "worktrees 隔离区");
  mkdirSync(join(projectRoot, ".ccode"), { recursive: true });
  mkdirSync(join(projectRoot, "papers"), { recursive: true });
  mkdirSync(worktreesDir, { recursive: true });

  const mainSessionFile = join(baseDir, "sess-t10-main.jsonl");
  writeFileSync(
    mainSessionFile,
    '{"type":"session","id":"sess-t10-main","topic":"主对话原始记录不可篡改"}\n',
    "utf8",
  );
  const initialMainSessionHash = sha256File(mainSessionFile);

  const project: ProjectDto = {
    id: "00000000-0000-4000-8000-000000001010",
    path: projectRoot,
    name: "碱性电解水综述",
    createdAt: "2026-12-16T00:00:00Z",
    lastOpenedAt: "2026-12-16T00:00:00Z",
    workMode: "research",
    defaultAgent: "claude-code",
    defaultProfiles: { "claude-code": "p-claude" },
  };

  const config: ProjectConfigDto = {
    topic: "碱性电解水非贵金属催化剂工业电流密度长期稳定性",
    settings: ["综述深度：标准检索档", "写作语言：英文"],
    artifactDir: "artifacts",
    resources: [],
    steps: structuredClone(opts.initialSteps ?? []),
    pipelineOptOut: (opts.initialSteps?.length ?? 0) === 0,
    litSource: "search",
    workMode: "research",
  };

  const workspaces: WorkspaceDto[] = structuredClone(opts.initialWorkspaces ?? []);
  const sessions: SessionMetaDto[] = structuredClone(opts.initialSessions ?? []);
  const runs: RunDto[] = structuredClone(opts.initialRuns ?? []);
  const healthByWsId: Record<string, WorkspaceHealthDto> = {};
  const sessionConversations = new Map<
    string,
    { sig: [number, number]; page: ConversationPageDto; rest?: ConversationPageDto }
  >();

  let versionSeq = 1;
  let wsSeq = 1;
  let mailSeq = 1;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let onBeforeRelayPrepare: (() => void) | null = null;

  function resolveDraftAbs(stepName: string): { relPath: string; abs: string } {
    const step = config.steps.find((s) => s.name === stepName);
    const slug = (step?.workspaceName?.trim() || stepName.trim() || "draft")
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, "");
    const relPath = `.ccode/drafts/${slug || "draft"}.md`;
    return { relPath, abs: join(projectRoot, ...relPath.split("/")) };
  }

  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args: structuredClone(args) });
    if (cmd === "home_dir") return join(baseDir, "home");
    if (cmd === "list_projects") return [structuredClone(project)];
    if (cmd === "list_workspaces") return structuredClone(workspaces);
    if (cmd === "list_sessions") return structuredClone(sessions);
    if (cmd === "run_list") return structuredClone(runs);
    if (cmd === "find_session") {
      const ag = String(args.agent ?? "");
      const sid = String(args.sessionId ?? "");
      return structuredClone(
        sessions.find((s) => s.agent === ag && s.sessionId === sid) ?? null,
      );
    }
    if (cmd === "session_file_sig") {
      const fp = String(args.filePath ?? "");
      const entry = sessionConversations.get(fp);
      return entry ? [...entry.sig] : null;
    }
    if (cmd === "get_session_conversation_page") {
      const fp = String(args.filePath ?? "");
      const entry = sessionConversations.get(fp);
      return structuredClone(entry?.page ?? { messages: [], cursor: null });
    }
    if (cmd === "get_session_conversation_rest") {
      const fp = String(args.filePath ?? "");
      const entry = sessionConversations.get(fp);
      return structuredClone(entry?.rest ?? { messages: [], cursor: null });
    }
    if (cmd === "mail_send") {
      return `mail-t10-${mailSeq++}`;
    }
    if (cmd === "restore_workspace") {
      const id = String(args.id ?? "");
      const hit = workspaces.find((w) => w.id === id);
      if (hit) {
        hit.status = "active";
        hit.archivedAt = null;
      }
      return null;
    }
    if (cmd === "relay_prepare") {
      onBeforeRelayPrepare?.();
      const src = (args.source as { agent?: string; sessionId?: string; cwd?: string }) ?? {};
      const briefRel = ".ccode/handoff-1-t10a.md";
      if (src.cwd) {
        mkdirSync(join(src.cwd, ".ccode"), { recursive: true });
        writeFileSync(join(src.cwd, ".ccode", "handoff-1-t10a.md"), "# 交接简报\n已完成初筛\n", "utf8");
      }
      return {
        kind: "full",
        briefPath: src.cwd ? join(src.cwd, ".ccode", "handoff-1-t10a.md") : briefRel,
        briefName: "handoff-1-t10a.md",
        framing: `〔Mesa 接力〕之前由 Claude Code（会话 ${src.sessionId ?? "old"}）处理，交接简报在 ${briefRel}`,
        resumeSessionId: null,
        resumeProvider: null,
        summary: "交接简报：共 2 轮",
      };
    }
    if (cmd === "build_handoff_brief") {
      const cwd = String(args.cwd ?? projectRoot);
      mkdirSync(join(cwd, ".ccode"), { recursive: true });
      const filePath = join(cwd, ".ccode", "handoff-fallback-t10.md");
      writeFileSync(filePath, "# 现场交接简报\n原会话不可恢复，已保留工作树快照\n", "utf8");
      return {
        filePath,
        summary: "0 条用户原话 · 1 个改动文件（已脱敏）",
      };
    }
    if (cmd === "list_skills" || cmd === "list_task_packs") return [];
    if (
      cmd === "research_upstream_acceptances" ||
      cmd === "read_artifacts_manifest" ||
      cmd === "inspect_step_inputs" ||
      cmd === "discover_resources" ||
      cmd === "list_legacy_briefs" ||
      cmd === "list_human_task_states" ||
      cmd === "list_reading_list_entries" ||
      cmd === "read_task_proposals" ||
      cmd === "owner_inbox_list" ||
      cmd === "research_tool_preflight"
    ) {
      return [];
    }
    if (cmd === "task_draft_history") {
      return { entries: [], canUndo: false, currentRevision: null, previousText: null };
    }
    if (cmd === "project_memory_for_ai") return { lines: [] };
    if (cmd === "research_profile_context") return "";
    if (cmd === "git_status") return { isRepo: true, files: [] };
    if (cmd === "ensure_git_repo") return { initialized: true, gitignoreWritten: true };
    if (cmd === "commit_project_bootstrap") return { committed: false };
    if (cmd === "freeze_reading_list_intake") return true;
    if (cmd === "upsert_project_run_scripts") return null;
    if (cmd === "workspace_env_for") return [["MESA_PORT_BASE", "18200"]];
    if (cmd === "cli_default_permission") return { tier: "auto" };
    if (cmd === "combo_surface") return {};
    if (cmd === "get_project_default_presets") return {};
    if (cmd === "get_project_agent_binding") return null;
    if (cmd === "last_step_run_cost") return null;
    if (cmd === "to_fetch_progress_readonly" || cmd === "to_fetch_progress") {
      const items = (args.items as unknown[] | undefined) ?? [];
      return items.map(() => null);
    }
    if (cmd === "read_research_ledger" || cmd === "read_file_preview") {
      const abs = String(args.path ?? "");
      if (!existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
      const text = readFileSync(abs, "utf8");
      return { text, truncated: false, revision: sha256Text(text), readOnlyReason: null };
    }
    if (cmd === "workspace_health") {
      const id = String(args.id ?? "");
      return (
        healthByWsId[id] ?? {
          uncommitted: false,
          conflict: false,
          staleBase: false,
          readyToMerge: false,
          ahead: 0,
          behind: 0,
          conflictFiles: [],
          mainDirty: false,
          mainOffBase: false,
          worktreeHead: "b".repeat(40),
        }
      );
    }
    if (cmd === "workspace_drift") {
      return { healthy: true, canResolveMerge: false, issues: [] };
    }
    if (cmd === "read_project_config") {
      const p = String(args.path ?? "");
      if (samePath(p, projectRoot, isWindows)) {
        return {
          config: structuredClone(config),
          warnings: [],
          version: `v-t10-${versionSeq}`,
        } satisfies ProjectConfigReadDto;
      }
    }
    if (cmd === "apply_pipeline_template") {
      const incomingSteps = (args.steps as ProjectStepDto[]) ?? [];
      const incomingSettings = (args.projectSettings as string[]) ?? [];
      const topic = typeof args.topic === "string" ? args.topic.trim() : "";
      const litSource = typeof args.litSource === "string" ? args.litSource.trim() : "";
      config.steps = structuredClone(incomingSteps);
      config.settings = [...incomingSettings];
      if (topic) config.topic = topic;
      if (litSource) config.litSource = litSource;
      config.pipelineOptOut = false;
      versionSeq += 1;
      return { appended: incomingSteps.length, skipped: [], renamed: [] } satisfies AppendStepsResultDto;
    }
    if (cmd === "read_task_draft") {
      const stepName = String(args.stepName ?? "");
      const { relPath, abs } = resolveDraftAbs(stepName);
      if (!existsSync(abs)) return { relPath, text: null, revision: null } satisfies TaskDraftDto;
      const text = readFileSync(abs, "utf8");
      return { relPath, text, revision: sha256Text(text) } satisfies TaskDraftDto;
    }
    if (cmd === "write_task_draft") {
      const stepName = String(args.stepName ?? "");
      const content = String(args.content ?? "").replace(/\r\n/g, "\n");
      const { relPath, abs } = resolveDraftAbs(stepName);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
      return { relPath, text: content, revision: sha256Text(content) } satisfies TaskDraftDto;
    }
    if (cmd === "create_workspace") {
      const name = String(args.name ?? "");
      const repoPath = String(args.repoPath ?? projectRoot);
      const worktreePath = join(worktreesDir, `${name}-${wsSeq}`);
      mkdirSync(worktreePath, { recursive: true });
      const created: WorkspaceDto = {
        id: `ws-t10-${wsSeq++}`,
        repoPath,
        repoName: project.name,
        name,
        branch: `ccode/${name}`,
        worktreePath,
        baseBranch: "main",
        portBase: 18200 + wsSeq * 10,
        status: "active",
        createdAt: "2026-12-16T01:00:00Z",
        archivedAt: null,
        mergedAt: null,
        staleUpstream: null,
        setupResult: null,
        projectId: project.id,
      };
      workspaces.push(created);
      return structuredClone(created);
    }
    if (cmd === "write_workspace_task_md") {
      const wt = String(args.worktreePath ?? "");
      const content = String(args.content ?? "").replace(/\r\n/g, "\n");
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, "TASK.md"), content, "utf8");
      return null;
    }
    if (cmd === "read_workspace_task_md") {
      const wt = String(args.worktreePath ?? "");
      const target = join(wt, "TASK.md");
      if (!existsSync(target)) return null;
      return readFileSync(target, "utf8");
    }
    return undefined;
  };

  return {
    isWindows,
    baseDir,
    projectRoot,
    worktreesDir,
    mainSessionFile,
    initialMainSessionHash,
    project,
    config,
    workspaces,
    sessions,
    runs,
    healthByWsId,
    sessionConversations,
    calls,
    mainReuseKey: projectMainReuseKey(projectRoot, isWindows),
    setOnBeforeRelayPrepare: (fn: (() => void) | null) => {
      onBeforeRelayPrepare = fn;
    },
    invoke,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

function seedUsableStore(
  useAppStore: any,
  mainTab: { tabId: string; cwd: string; reuseKey: string },
  extraRuns: Record<string, unknown>[] = [],
) {
  useAppStore.setState({
    page: "terminal",
    profiles: [
      {
        id: "p-claude",
        name: "Claude 主力网关",
        agent: "claude-code",
        models: ["claude-sonnet-4-5"],
        accountType: "api",
      },
    ],
    agents: [
      {
        id: "claude-code",
        binaryPath: "/usr/local/bin/claude",
        permissionModes: ["ask", "auto", "full"],
      },
    ],
    settings: {
      hiddenProfiles: [],
      openSurface: "chat",
    },
    pendingTerminal: null,
    focusTabReq: null,
    closeTabReq: null,
    terminalActiveTabId: mainTab.tabId,
    terminalRunInputs: [
      {
        tabId: mainTab.tabId,
        cwd: mainTab.cwd,
        reuseKey: mainTab.reuseKey,
        running: false,
        shell: false,
        attention: null,
      },
      ...extraRuns,
    ],
  });
}

test("【T10 单测 1】S07 推荐纯函数：批量检索/精读文献、长计算、独立评审推荐「新对话执行」，其余推荐「在这里做」", async () => {
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const paperTpl = PIPELINE_TEMPLATES.find((t) => t.id === "research-paper")!;

  const searchStep = reviewTpl.steps[0]!;
  const notesStep = reviewTpl.steps[1]!;
  const outlineStep = reviewTpl.steps[2]!;
  const expStep = paperTpl.steps.find((s) => s.workspaceName === "exp-run")!;
  const blindReviewStep = {
    name: "独立评审与盲审校验",
    workspaceName: "blind-review",
    skills: [],
    expectedArtifacts: ["review-report.md"],
  };
  const customCleanStep = {
    name: "清洗实验原始表格",
    workspaceName: "data-clean",
    skills: ["data-clean"],
    expectedArtifacts: ["cleaning-report.md"],
  };

  const ui = mountUiHarness(() => undefined);
  try {
    assert.equal(ui.recommendStepExecutionPlacement(searchStep).recommended, "new_chat");
    assert.equal(ui.recommendStepExecutionPlacement(notesStep).recommended, "new_chat");
    assert.equal(ui.recommendStepExecutionPlacement(expStep).recommended, "new_chat");
    assert.equal(ui.recommendStepExecutionPlacement(blindReviewStep).recommended, "new_chat");

    const outlineRec = ui.recommendStepExecutionPlacement(outlineStep);
    assert.equal(outlineRec.recommended, "inline_here");
    assert.match(outlineRec.inlineDescription, /独立工作区运行.*结果回到这里/);

    const cleanRec = ui.recommendStepExecutionPlacement(customCleanStep);
    assert.equal(cleanRec.recommended, "inline_here");

    // 验证 deriveS07KickoffOptions 对两种推荐都能同时给出两个选项且仅推荐项标 recommended
    const emptyProbe = ui.evaluateStepRecoveryProbe({
      projectPath: "C:\\Proj\\Demo",
      step: outlineStep,
      workspaces: [],
      workspaceTaskMd: null,
      sessions: [],
      isWindows: true,
    });
    const outlineOpts = ui.deriveS07KickoffOptions(outlineStep, emptyProbe);
    assert.deepEqual(
      outlineOpts.map((o: { id: string }) => o.id),
      ["inline_here", "new_chat", "later"],
    );
    assert.equal(outlineOpts[0].recommended, true);
    assert.equal(outlineOpts[1].recommended, false);

    const searchOpts = ui.deriveS07KickoffOptions(searchStep, emptyProbe);
    assert.deepEqual(
      searchOpts.map((o: { id: string }) => o.id),
      ["new_chat", "inline_here", "later"],
    );
    assert.equal(searchOpts[0].recommended, true);
    assert.equal(searchOpts[1].recommended, false);
  } finally {
    await ui.cleanup();
  }
});

test("【T10 单测 2】收件人路由状态机：草稿隔离键、sticky 保持与单发回主对话、三类重新确认条件", () => {
  const permAsk = formatComposerPermissionSig({ permTier: "ask", readOnly: false });
  const permFull = formatComposerPermissionSig({ permTier: "full", readOnly: false });

  // 1. 默认主对话
  assert.equal(INITIAL_COMPOSER_RECIPIENT_STATE.kind, "main");
  assert.equal(
    composerDraftKeyForRecipient("session:main-1", INITIAL_COMPOSER_RECIPIENT_STATE, true),
    "session:main-1",
  );

  // 2. 激活任务收件人：草稿键隔离（Windows 大小写折叠一致）
  const activeState = activateTaskRecipient(
    INITIAL_COMPOSER_RECIPIENT_STATE,
    {
      projectRoot: "C:\\Research\\ReviewA\\",
      stepName: "文献检索与筛选",
      workspaceName: "lit-search",
      worktreePath: "C:\\wt\\lit-search",
      capturedPermission: permAsk,
      capturedTaskActive: true,
    },
    { isWindows: true },
  );
  const taskDraftKey1 = composerDraftKeyForRecipient("session:main-1", activeState, true);
  assert.notEqual(taskDraftKey1, "session:main-1");
  assert.equal(
    taskDraftKey1,
    composerDraftKeyForRecipient(
      "tab:other",
      activateTaskRecipient(
        INITIAL_COMPOSER_RECIPIENT_STATE,
        {
          ...activeState.target!,
          projectRoot: "c:/research/reviewa",
        },
        { isWindows: true },
      ),
      true,
    ),
  );

  // 3. 正常发送：单次发完自动回到主对话；勾了 sticky 则保持任务收件人
  const normalEnv = {
    currentProjectRoot: "c:/research/reviewa",
    currentPermission: permAsk,
    taskEnded: deriveRecipientTaskEnded({
      target: activeState.target!,
      currentlyActive: true,
    }),
  };
  const sendOnce = resolveComposerSendDecision(activeState, normalEnv, true);
  assert.equal(sendOnce.route, "task");
  assert.equal(sendOnce.nextStateAfterSend.kind, "main");

  const stickyState = setTaskRecipientSticky(activeState, true);
  const sendSticky = resolveComposerSendDecision(stickyState, normalEnv, true);
  assert.equal(sendSticky.route, "task");
  assert.equal(sendSticky.nextStateAfterSend.kind, "task");
  assert.equal(sendSticky.nextStateAfterSend.sticky, true);

  // 4. 三种变化（任务已结束、项目已切换、权限已变化）触发需重新确认并阻断静默发送
  const endedEnv = {
    currentProjectRoot: "C:\\Research\\ReviewA",
    currentPermission: permAsk,
    taskEnded: deriveRecipientTaskEnded({
      target: activeState.target!,
      currentlyActive: false,
    }),
  };
  const vEnded = evaluateRecipientValidity(activeState, endedEnv, true);
  assert.equal(vEnded.needsReconfirm, true);
  assert.deepEqual(vEnded.reasons, ["task_ended"]);
  const blockedEnded = resolveComposerSendDecision(activeState, endedEnv, true);
  assert.equal(blockedEnded.route, "block_reconfirm");

  const switchedProjEnv = {
    currentProjectRoot: "C:\\Research\\ProjectB",
    currentPermission: permAsk,
    taskEnded: false,
  };
  const vProj = evaluateRecipientValidity(activeState, switchedProjEnv, true);
  assert.equal(vProj.needsReconfirm, true);
  assert.deepEqual(vProj.reasons, ["project_switched"]);

  const permChangedEnv = {
    currentProjectRoot: "C:\\Research\\ReviewA",
    currentPermission: permFull,
    taskEnded: false,
  };
  const vPerm = evaluateRecipientValidity(activeState, permChangedEnv, true);
  assert.equal(vPerm.needsReconfirm, true);
  assert.deepEqual(vPerm.reasons, ["permission_changed"]);

  // 5. 用户显式确认当前变化后放行；若确认后环境再次变化（如任务随后也结束了），必须再次重确认
  const confirmedPermState = confirmRecipientCurrentEnv(activeState, permChangedEnv, true);
  assert.equal(
    evaluateRecipientValidity(confirmedPermState, permChangedEnv, true).needsReconfirm,
    false,
  );
  assert.equal(resolveComposerSendDecision(confirmedPermState, permChangedEnv, true).route, "task");

  const permAndEndedEnv = { ...permChangedEnv, taskEnded: true };
  assert.equal(
    evaluateRecipientValidity(confirmedPermState, permAndEndedEnv, true).needsReconfirm,
    true,
    "新出现的变化条件必须再次要求用户确认",
  );

  assert.equal(clearTaskRecipient().kind, "main");
});

test("【T10 单测 3】四态回访判定与任务块状态派生：严格遵循活跃 → 可恢复 → 已归档 → 不可恢复优先级且不编百分比", async () => {
  const ui = mountUiHarness(() => undefined);
  const { decideTaskRevisit, deriveInlineTaskStatus } = ui;
  try {
  const projectRoot = "C:\\Research\\ProjA";
  const worktreePath = "C:\\wt\\lit-search";
  const wsActive: WorkspaceDto = {
    id: "ws-a1",
    repoPath: projectRoot,
    repoName: "ProjA",
    name: "lit-search",
    branch: "ccode/lit-search",
    worktreePath,
    baseBranch: "main",
    portBase: 18200,
    status: "active",
    createdAt: "2026-12-15T10:00:00",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  };

  const baseSess: SessionMetaDto = {
    agent: "claude-code",
    sessionId: "sess-a1",
    projectPath: "c:/research/proja/",
    title: "文献检索",
    createdAt: "2026-12-15T14:00:00",
    updatedAt: "2026-12-15T22:10:00",
    filePath: "C:\\sessions\\sess-a1.jsonl",
    tokenUsage: null,
    cliVersion: null,
    pinned: false,
    archived: false,
    customTitle: null,
    tags: [],
    alive: true,
    chainCount: 1,
    workspace: "lit-search",
    stepName: "文献检索与筛选",
    summary: null,
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
    profileId: "p-claude",
  };

  // ① 同一执行仍活跃（即使底下还有归档会话，也绝不起第二写者）
  const dActive = decideTaskRevisit({
    projectRoot,
    stepName: "文献检索与筛选",
    workspaceName: "lit-search",
    workspace: wsActive,
    terminalRunInputs: [
      {
        tabId: "tab-ws-1",
        title: "文献检索",
        agentId: "claude-code",
        model: "claude-sonnet-4-5",
        cwd: worktreePath,
        running: true,
        shell: false,
        attention: "working",
        reuseKey: `ws:${worktreePath}`,
      },
    ],
    runs: [],
    sessions: [{ ...baseSess, archived: true }],
    isWindows: true,
  });
  assert.equal(dActive.kind, "active");
  assert.equal(dActive.action, "focus_or_expand");
  assert.equal(dActive.requiresConfirm, false);

  // ② 已关闭但能恢复
  const dResumable = decideTaskRevisit({
    projectRoot,
    stepName: "文献检索与筛选",
    workspaceName: "lit-search",
    workspace: wsActive,
    terminalRunInputs: [],
    runs: [],
    sessions: [baseSess],
    targetAgentId: "claude-code",
    isWindows: true,
  });
  assert.equal(dResumable.kind, "resumable");
  assert.equal(dResumable.sessionId, "sess-a1");
  assert.match(dResumable.basis, /12 月 15 日 22:10/);

  // ③ 原会话已归档
  const dArchived = decideTaskRevisit({
    projectRoot,
    stepName: "文献检索与筛选",
    workspaceName: "lit-search",
    workspace: wsActive,
    terminalRunInputs: [],
    runs: [],
    sessions: [{ ...baseSess, archived: true }],
    isWindows: true,
  });
  assert.equal(dArchived.kind, "archived");
  assert.equal(dArchived.requiresConfirm, true);
  assert.match(dArchived.basis, /原会话 12 月 15 日 22:10 已归档/);

  // ④ 会话文件不可恢复（alive === false）
  const dUnrecoverable = decideTaskRevisit({
    projectRoot,
    stepName: "文献检索与筛选",
    workspaceName: "lit-search",
    workspace: wsActive,
    terminalRunInputs: [],
    runs: [],
    sessions: [{ ...baseSess, alive: false }],
    isWindows: true,
  });
  assert.equal(dUnrecoverable.kind, "unrecoverable");
  assert.equal(dUnrecoverable.requiresConfirm, true);
  assert.match(dUnrecoverable.basis, /不可恢复/);

  // 任务块状态派生：严禁出现任何虚构百分比
  const stRunning = deriveInlineTaskStatus({
    worktreePath,
    liveInputs: [
      {
        tabId: "tab-ws-1",
        title: "检索",
        agentId: "claude-code",
        model: "claude-sonnet-4-5",
        cwd: worktreePath,
        running: true,
        shell: false,
        attention: "working",
      },
    ],
    isWindows: true,
  });
  assert.equal(stRunning.kind, "running");
  assert.equal(stRunning.label, "进行中");
  assert.doesNotMatch(stRunning.label, /%/);

  const stReview = deriveInlineTaskStatus({
    worktreePath,
    liveInputs: [],
    workspace: wsActive,
    health: { readyToMerge: true, conflict: false },
    isWindows: true,
  });
  assert.equal(stReview.kind, "review");
  assert.equal(stReview.label, "待审阅");
  } finally {
    await ui.cleanup();
  }
});

test("【T10 · A22】同一时间线就地执行与新对话执行分流、只读会话限频展示、补充要求单次投递与草稿隔离", async () => {
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const searchStep = structuredClone(reviewTpl.steps[0]!);

  // --- 场景 A：主对话选「在这里做」 → 建工作区 + background:true + 时间线内出现任务块 + 补充要求与草稿隔离 ---
  const sbInline = createT10Sandbox({ initialSteps: [searchStep] });
  const ui1 = mountUiHarness(sbInline.invoke);
  let mainChatSendCount = 0;
  try {
    seedUsableStore(ui1.useAppStore, {
      tabId: "tab-main-inline",
      cwd: sbInline.projectRoot,
      reuseKey: sbInline.mainReuseKey,
    });

    const renderBoth = (
      extraChatProps: { cwd?: string; permMode?: "ask" | "auto" | "full" } = {},
    ) =>
      ui1.createElement(
        "div",
        null,
        ui1.createElement(
          ui1.ChatSurface,
          makeChatSurfaceProps({
            cwd: extraChatProps.cwd ?? sbInline.projectRoot,
            tabId: "tab-main-inline",
            reuseKey: sbInline.mainReuseKey,
            sessionId: "sess-t10-main",
            launchPick: {
              editable: false,
              agentId: "claude-code",
              profileId: "p-claude",
              model: "claude-sonnet-4-5",
              models: ["claude-sonnet-4-5"],
              effort: "",
              effortLevels: [],
              permission: "write_tree",
              permissionMode: extraChatProps.permMode ?? "ask",
              permissionModes: ["ask", "auto", "full"],
              readonlySupported: true,
              rememberPermission: false,
            },
            onSend: async () => {
              mainChatSendCount += 1;
              return null;
            },
          }),
        ),
        ui1.createElement(ui1.RightPaneResearchSignoff, {
          projectRoot: sbInline.projectRoot,
          activeCwd: sbInline.projectRoot,
          active: true,
        }),
      );

    await ui1.act(async () => {
      ui1.root.render(renderBoth());
    });
    await ui1.flush();

    // 从右栏点「开工」弹出 S07，选「在这里做」
    const kickoffBtn = findButton(ui1.body, "开工");
    assert.ok(kickoffBtn, "右栏任务书应提供「开工」按钮");
    await ui1.act(async () => kickoffBtn.click());
    await ui1.flush();

    const inlineOptBtn = ui1.body.querySelector(
      "[data-s07-option='inline_here']",
    ) as HTMLButtonElement | null;
    assert.ok(inlineOptBtn, "S07 必须展示「在这里做」选项");
    await ui1.act(async () => inlineOptBtn.click());
    await ui1.flush();

    const confirmBtn = findButton(ui1.body, "确认开始");
    assert.ok(confirmBtn, "选「在这里做」后同样进入 KickoffConfirmDialog 核对门槛");
    await ui1.act(async () => confirmBtn.click());
    await ui1.flush(10);

    assert.equal(
      sbInline.calls.filter((c) => c.cmd === "create_workspace").length,
      1,
      "「在这里做」必须调用 1 次 create_workspace 创建隔离工作区",
    );
    const pendingInline = ui1.useAppStore.getState().pendingTerminal as PendingTerminal | null;
    assert.ok(pendingInline, "应派发工作区真实执行标签请求");
    assert.equal(pendingInline.background, true, "必须带 background: true 不抢走主对话焦点");
    assert.equal(
      ui1.useAppStore.getState().terminalActiveTabId,
      "tab-main-inline",
      "主对话仍是当前活动标签",
    );

    // 出现内联任务块，不出现顶部新对话状态卡
    const taskBlock = ui1.body.querySelector(
      `[data-inline-task-block="${searchStep.name}"]`,
    ) as HTMLElement | null;
    assert.ok(taskBlock, "主对话时间线内必须出现就地任务块");
    assert.equal(
      ui1.body.querySelector("[data-mesa-kickoff-status-card='1']"),
      null,
      "选「在这里做」时不重复渲染顶部新对话状态卡",
    );

    const createdWs = sbInline.workspaces[0]!;
    assert.ok(
      (taskBlock.textContent ?? "").includes(createdWs.worktreePath),
      "任务块头部显示真实隔离工作区路径",
    );

    // 模拟真实任务会话已启动并写入 5 条消息（默认展示最近 4 条，点展开全部拉取 rest）
    const taskSessionFile = join(sbInline.baseDir, "sess-lit-search.jsonl");
    writeFileSync(taskSessionFile, "{}\n", "utf8");
    sbInline.sessions.push({
      agent: "claude-code",
      sessionId: "sess-task-1",
      projectPath: sbInline.projectRoot,
      title: searchStep.name,
      createdAt: "2026-12-16T01:01:00Z",
      updatedAt: "2026-12-16T01:02:00Z",
      filePath: taskSessionFile,
      tokenUsage: null,
      cliVersion: null,
      pinned: false,
      archived: false,
      customTitle: null,
      tags: [],
      alive: true,
      chainCount: 1,
      workspace: createdWs.name,
      stepName: searchStep.name,
      summary: null,
      live: true,
      source: "cli",
      internal: false,
      handoffFromAgent: null,
      handoffFromSession: null,
      taskId: null,
      taskName: null,
      profileId: "p-claude",
    });
    sbInline.sessionConversations.set(taskSessionFile, {
      sig: [512, 1001],
      page: {
        messages: [
          makeTextMsg("user", "第 2 轮指令", "m2"),
          makeTextMsg("assistant", "已完成 OpenAlex 检索初筛", "m3"),
          makeTextMsg("user", "第 3 轮补充工业电流密度", "m4"),
          makeTextMsg("assistant", "去重保留 312 篇候选文献", "m5"),
        ],
        cursor: 120,
      },
      rest: {
        messages: [makeTextMsg("user", "最早的第 1 轮开工指令原文", "m1")],
        cursor: null,
      },
    });

    await ui1.act(async () => {
      ui1.useAppStore.setState({
        pendingTerminal: null,
        terminalRunInputs: [
          ...ui1.useAppStore.getState().terminalRunInputs,
          {
            tabId: "tab-task-1",
            title: searchStep.name,
            agentId: "claude-code",
            model: "claude-sonnet-4-5",
            cwd: createdWs.worktreePath,
            running: true,
            shell: false,
            attention: "working",
            reuseKey: `ws:${createdWs.worktreePath}`,
            runId: "run-task-1",
            sessionId: "sess-task-1",
          },
        ],
      });
    });
    await ui1.flush(10);

    assert.ok(
      (taskBlock.textContent ?? "").includes("去重保留 312 篇候选文献"),
      "任务块应通过 get_session_conversation_page + ConversationView 展示真实会话记录",
    );
    assert.equal(
      (taskBlock.textContent ?? "").includes("最早的第 1 轮开工指令原文"),
      false,
      "默认只展示最近 4 条消息",
    );

    const expandAllBtn = taskBlock.querySelector(
      "[data-inline-task-expand-all='1']",
    ) as HTMLButtonElement | null;
    assert.ok(expandAllBtn, "存在更早记录时提供「展开全部」按钮");
    await ui1.act(async () => expandAllBtn.click());
    await ui1.flush(6);
    assert.ok(
      (taskBlock.textContent ?? "").includes("最早的第 1 轮开工指令原文"),
      "点击展开全部后经 get_session_conversation_rest 拼齐全部前序消息",
    );

    // 收起任务块后：修改会话签名不应触发任何新的 get_session_conversation_page
    const toggleBtn = taskBlock.querySelector(
      `[data-inline-task-toggle="${searchStep.name}"]`,
    ) as HTMLButtonElement;
    await ui1.act(async () => toggleBtn.click());
    await ui1.flush(4);
    assert.equal(
      taskBlock.querySelector("[data-inline-task-body='1']"),
      null,
      "收起后正文区卸载",
    );
    const pageCallsBeforeCollapsedBump = sbInline.calls.filter(
      (c) => c.cmd === "get_session_conversation_page",
    ).length;
    sbInline.sessionConversations.get(taskSessionFile)!.sig = [1024, 2002];
    await ui1.act(async () => {
      ui1.useAppStore.setState({
        terminalRunInputs: ui1.useAppStore
          .getState()
          .terminalRunInputs.map((r: any) =>
            r.tabId === "tab-task-1" ? { ...r, attention: "done" } : r,
          ),
      });
    });
    await ui1.flush(6);
    assert.equal(
      sbInline.calls.filter((c) => c.cmd === "get_session_conversation_page").length,
      pageCallsBeforeCollapsedBump,
      "任务块收起时绝不刷新会话正文",
    );

    // --- 草稿隔离 & 补充要求单次发送 ---
    const textarea = ui1.body.querySelector(
      ".ccode-chat-composer textarea",
    ) as HTMLTextAreaElement;
    assert.ok(textarea, "主对话输入框始终可用");

    // 1) 在主对话输入半句话草稿
    await ui1.act(async () => {
      setReactTextareaValue(ui1.w, textarea, "主对话还没写完的半句话");
    });
    await ui1.flush(4);
    assert.equal(textarea.value, "主对话还没写完的半句话");

    // 2) 点任务块「补充要求」：出现「发给 · 文献检索与筛选」，输入框切到任务专属空草稿
    const supplementBtn = taskBlock.querySelector(
      `[data-inline-task-supplement="${searchStep.name}"]`,
    ) as HTMLButtonElement;
    await ui1.act(async () => supplementBtn.click());
    await ui1.flush(6);

    const recipientBar = ui1.body.querySelector(
      "[data-composer-recipient-bar='1']",
    ) as HTMLElement | null;
    assert.ok(recipientBar, "输入框上方出现收件人标记条");
    assert.match(recipientBar.textContent ?? "", /发给 · 文献检索与筛选/);
    assert.equal(textarea.value, "", "切到任务收件人后输入框为空，不带入主对话草稿");

    // 3) 在任务收件人下打字，不发送，点 × 切回主对话 → 主对话草稿完好；再点补充要求 → 任务草稿完好
    await ui1.act(async () => {
      setReactTextareaValue(ui1.w, textarea, "给检索任务暂存的要求草稿");
    });
    await ui1.flush(4);

    const clearRecipientBtn = ui1.body.querySelector(
      "[data-recipient-clear='1']",
    ) as HTMLButtonElement;
    await ui1.act(async () => clearRecipientBtn.click());
    await ui1.flush(6);
    assert.equal(
      ui1.body.querySelector("[data-composer-recipient-bar='1']"),
      null,
      "移除标记后回到默认主对话",
    );
    assert.equal(
      textarea.value,
      "主对话还没写完的半句话",
      "切回主对话后原草稿完整恢复",
    );

    await ui1.act(async () => supplementBtn.click());
    await ui1.flush(6);
    assert.equal(
      textarea.value,
      "给检索任务暂存的要求草稿",
      "再切回任务收件人后任务草稿完整恢复",
    );

    // 4) 发送一句话：sendToWorkspace（活跃态走 mail_send）只调 1 次，主对话 onSend 0 次；发完自动回主对话并还原主对话草稿
    await ui1.act(async () => {
      setReactTextareaValue(ui1.w, textarea, "只纳入报告了至少 100 小时稳定性测试的文献");
    });
    await ui1.flush(4);

    const sendBtn = ui1.body.querySelector(".ccode-send-block") as HTMLButtonElement;
    assert.ok(sendBtn, "应有发送按钮");
    await ui1.act(async () => sendBtn.click());
    await ui1.flush(8);

    const mailCalls = sbInline.calls.filter((c) => c.cmd === "mail_send");
    assert.equal(mailCalls.length, 1, "sendToWorkspace 只能向目标任务投递 1 次");
    assert.equal(mailCalls[0]!.args.toRun, "run-task-1");
    assert.match(String(mailCalls[0]!.args.text ?? ""), /至少 100 小时稳定性测试/);
    assert.equal(mainChatSendCount, 0, "主对话 CLI 必须收到 0 次");
    assert.equal(
      ui1.body.querySelector("[data-composer-recipient-bar='1']"),
      null,
      "未勾持续聊天时发完自动回到主对话",
    );
    assert.equal(
      textarea.value,
      "主对话还没写完的半句话",
      "发完任务消息自动回到主对话后，主对话原草稿仍在",
    );

    // 4.b) 勾选「持续和这个任务聊」后发送：发完保持任务收件人不切回主对话；且权限变化/项目切换时立即标为「需重新确认」并保留文字
    await ui1.act(async () => supplementBtn.click());
    await ui1.flush(6);
    const stickyCheckbox = ui1.body.querySelector(
      "[data-recipient-sticky='1']",
    ) as HTMLInputElement;
    assert.ok(stickyCheckbox, "收件人条应提供「持续和这个任务聊」勾选项");
    await ui1.act(async () => stickyCheckbox.click());
    await ui1.flush(2);
    await ui1.act(async () => {
      setReactTextareaValue(ui1.w, textarea, "勾选持续聊天后的第二句要求");
    });
    await ui1.flush(4);
    await ui1.act(async () => sendBtn.click());
    await ui1.flush(8);
    assert.equal(sbInline.calls.filter((c) => c.cmd === "mail_send").length, 2);
    assert.ok(
      ui1.body.querySelector("[data-composer-recipient-bar='1']"),
      "勾选「持续和这个任务聊」后发完仍保持任务收件人",
    );

    // 模拟权限变化与项目切换：文字保留，标记变为需重新确认
    await ui1.act(async () => {
      setReactTextareaValue(ui1.w, textarea, "权限与项目切换期间保留的文字");
    });
    await ui1.flush(4);
    await ui1.act(async () => {
      ui1.root.render(renderBoth({ permMode: "full", cwd: join(sbInline.baseDir, "另一个项目B") }));
    });
    await ui1.flush(6);
    const multiReasonBadge = ui1.body.querySelector(
      "[data-recipient-reconfirm-badge='1']",
    ) as HTMLElement | null;
    assert.ok(multiReasonBadge, "权限变化与项目切换后必须显示需重新确认");
    assert.match(multiReasonBadge.textContent ?? "", /项目已切换/);
    assert.match(multiReasonBadge.textContent ?? "", /权限已变化/);
    assert.equal(textarea.value, "权限与项目切换期间保留的文字");

    // 切回原项目与原权限，并取消勾选 sticky 后测试任务结束重确认
    await ui1.act(async () => {
      ui1.root.render(renderBoth());
    });
    await ui1.flush(6);
    await ui1.act(async () =>
      (ui1.body.querySelector("[data-recipient-clear='1']") as HTMLButtonElement).click(),
    );
    await ui1.flush(4);

    // 5) 重新确认保护：点补充要求输入文字后任务突然结束 → 保留文字、标记变「需重新确认」，未确认前禁止发送
    const currentSupplementBtn = ui1.body.querySelector(
      `[data-inline-task-supplement="${searchStep.name}"]`,
    ) as HTMLButtonElement;
    assert.ok(currentSupplementBtn, "切回原项目后任务块补充要求按钮正常挂载");
    await ui1.act(async () => currentSupplementBtn.click());
    await ui1.flush(6);
    await ui1.act(async () => {
      setReactTextareaValue(ui1.w, textarea, "任务刚结束时输入的一句追问");
    });
    await ui1.flush(4);

    // 模拟任务运行结束
    sbInline.runs.push({
      id: "run-task-1",
      projectRoot: sbInline.projectRoot,
      taskKind: "pipeline_step",
      taskRef: createdWs.name,
      isolationPath: createdWs.worktreePath,
      runtime: "local_cli",
      agent: "claude-code",
      profileId: "p-claude",
      permission: "write_tree",
      reuseKey: `ws:${createdWs.worktreePath}`,
      sessionId: "sess-task-1",
      internal: false,
      sentinel: false,
      createdAt: "2026-12-16T01:00:00Z",
      closedAt: "2026-12-16T01:10:00Z",
      status: "completed",
      exitCode: 0,
      closeReason: "exited",
      taskId: "",
      customRuntimeId: null,
      capabilities: {
        canResume: true,
        canFork: true,
        canReadonly: true,
        canHeadless: false,
        tierNote: "",
      },
    });
    await ui1.act(async () => {
      ui1.useAppStore.setState({
        terminalRunInputs: ui1.useAppStore
          .getState()
          .terminalRunInputs.filter((r: any) => r.tabId !== "tab-task-1"),
      });
    });
    await ui1.flush(8);

    const reconfirmBadge = ui1.body.querySelector(
      "[data-recipient-reconfirm-badge='1']",
    ) as HTMLElement | null;
    assert.ok(reconfirmBadge, "任务结束后收件人标记必须变为「需重新确认」");
    assert.match(reconfirmBadge.textContent ?? "", /任务已结束/);
    assert.equal(textarea.value, "任务刚结束时输入的一句追问", "任务结束时输入框文字保留");

    // 未点确认直接点发送：被拦下，0 次新 mail_send、0 次 pendingTerminal、0 次主对话 onSend，文字保留
    await ui1.act(async () => sendBtn.click());
    await ui1.flush(6);
    assert.equal(sbInline.calls.filter((c) => c.cmd === "mail_send").length, 2);
    assert.equal(ui1.useAppStore.getState().pendingTerminal, null);
    assert.equal(mainChatSendCount, 0);
    assert.equal(textarea.value, "任务刚结束时输入的一句追问");

    // 点击「确认继续发送」后再点发送 → 放行，通过 sendToWorkspace 后台接回会话发送 1 次
    const reconfirmBtn = ui1.body.querySelector(
      "[data-recipient-reconfirm-btn='1']",
    ) as HTMLButtonElement;
    assert.ok(reconfirmBtn, "应有「确认继续发送」按钮");
    await ui1.act(async () => reconfirmBtn.click());
    await ui1.flush(4);
    await ui1.act(async () => sendBtn.click());
    await ui1.flush(8);

    const resumedPending = ui1.useAppStore.getState().pendingTerminal as PendingTerminal | null;
    assert.ok(resumedPending, "确认后通过 sendToWorkspace 接回任务会话发送 1 次");
    assert.equal(resumedPending.background, true);
    assert.match(resumedPending.initialPrompt ?? "", /任务刚结束时输入的一句追问/);
    assert.equal(mainChatSendCount, 0);
    assert.equal(
      sha256File(sbInline.mainSessionFile),
      sbInline.initialMainSessionHash,
      "全程主对话 CLI 会话文件零改写",
    );
  } finally {
    await ui1.cleanup();
    sbInline.cleanup();
  }

  // --- 场景 B：主对话选「新对话执行」 → 同样建工作区 + background:true + 出现状态卡而非任务块 ---
  const sbNewChat = createT10Sandbox({ initialSteps: [searchStep] });
  const ui2 = mountUiHarness(sbNewChat.invoke);
  try {
    seedUsableStore(ui2.useAppStore, {
      tabId: "tab-main-newchat",
      cwd: sbNewChat.projectRoot,
      reuseKey: sbNewChat.mainReuseKey,
    });

    await ui2.act(async () => {
      ui2.root.render(
        ui2.createElement(
          "div",
          null,
          ui2.createElement(
            ui2.ChatSurface,
            makeChatSurfaceProps({
              cwd: sbNewChat.projectRoot,
              tabId: "tab-main-newchat",
              reuseKey: sbNewChat.mainReuseKey,
            }),
          ),
          ui2.createElement(ui2.RightPaneResearchSignoff, {
            projectRoot: sbNewChat.projectRoot,
            activeCwd: sbNewChat.projectRoot,
            active: true,
          }),
        ),
      );
    });
    await ui2.flush();

    await ui2.act(async () => findButton(ui2.body, "开工")!.click());
    await ui2.flush();
    await ui2.act(async () =>
      (ui2.body.querySelector("[data-s07-option='new_chat']") as HTMLButtonElement).click(),
    );
    await ui2.flush();
    await ui2.act(async () => findButton(ui2.body, "确认开始")!.click());
    await ui2.flush(10);

    assert.equal(sbNewChat.calls.filter((c) => c.cmd === "create_workspace").length, 1);
    const pendingNew = ui2.useAppStore.getState().pendingTerminal as PendingTerminal | null;
    assert.ok(pendingNew);
    assert.equal(pendingNew.background, true);
    assert.equal(ui2.useAppStore.getState().terminalActiveTabId, "tab-main-newchat");
    assert.ok(
      ui2.body.querySelector("[data-mesa-kickoff-status-card='1']"),
      "选「新对话执行」时出现顶部状态卡",
    );
    assert.equal(
      ui2.body.querySelector("[data-inline-task-blocks-host='1']"),
      null,
      "选「新对话执行」时不出现内联任务块",
    );
  } finally {
    await ui2.cleanup();
    sbNewChat.cleanup();
  }
});

test("【T10 · A23】四态回访与继续（活跃 / 已关闭可恢复 / 已归档 / 不可恢复）：任务块与 T03 清单「正在进行」严格防第二写者", async () => {
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const searchStep = structuredClone(reviewTpl.steps[0]!);

  const sb = createT10Sandbox({ initialSteps: [searchStep] });
  const worktreePath = join(sb.worktreesDir, "lit-search");
  mkdirSync(worktreePath, { recursive: true });
  writeFileSync(join(worktreePath, "TASK.md"), "# 检索任务书\n", "utf8");

  const ws: WorkspaceDto = {
    id: "ws-a23-1",
    repoPath: sb.projectRoot,
    repoName: sb.project.name,
    name: searchStep.workspaceName,
    branch: `ccode/${searchStep.workspaceName}`,
    worktreePath,
    baseBranch: "main",
    portBase: 18300,
    status: "active",
    createdAt: "2026-12-15T20:00:00",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
    projectId: sb.project.id,
  };
  sb.workspaces.push(ws);

  const sessFile = join(sb.baseDir, "sess-a23.jsonl");
  writeFileSync(sessFile, "{}\n", "utf8");
  const sessionRecord: SessionMetaDto = {
    agent: "claude-code",
    sessionId: "sess-a23-orig",
    projectPath: sb.projectRoot,
    title: searchStep.name,
    createdAt: "2026-12-15T20:00:00",
    updatedAt: "2026-12-15T22:10:00",
    filePath: sessFile,
    tokenUsage: null,
    cliVersion: null,
    pinned: false,
    archived: false,
    customTitle: null,
    tags: [],
    alive: true,
    chainCount: 1,
    workspace: ws.name,
    stepName: searchStep.name,
    summary: null,
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
    profileId: "p-claude",
  };
  sb.sessions.push(sessionRecord);

  const ui = mountUiHarness(sb.invoke);
  try {
    // 预先挂一个收起态的任务块
    const createdBlock = ui.upsertInlineTaskBlock({
      projectRoot: sb.projectRoot,
      stepName: searchStep.name,
      workspaceName: ws.name,
      worktreePath,
      reuseKey: `ws:${worktreePath}`,
      agentId: "claude-code",
      model: "claude-sonnet-4-5",
      expanded: false,
    });

    // --- 状态 1：活跃（active） → 点清单「正在进行」的「继续」：0 次新开标签，只把收起的任务块展开 ---
    seedUsableStore(
      ui.useAppStore,
      {
        tabId: "tab-main-a23",
        cwd: sb.projectRoot,
        reuseKey: sb.mainReuseKey,
      },
      [
        {
          tabId: "tab-live-ws",
          title: searchStep.name,
          agentId: "claude-code",
          model: "claude-sonnet-4-5",
          cwd: worktreePath,
          running: true,
          shell: false,
          attention: "working",
          reuseKey: `ws:${worktreePath}`,
          runId: "run-live-1",
          sessionId: "sess-a23-orig",
        },
      ],
    );

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          "div",
          null,
          ui.createElement(
            ui.ChatSurface,
            makeChatSurfaceProps({
              cwd: sb.projectRoot,
              tabId: "tab-main-a23",
              reuseKey: sb.mainReuseKey,
            }),
          ),
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: sb.projectRoot,
            activeCwd: sb.projectRoot,
            active: true,
          }),
        ),
      );
    });
    await ui.flush(8);

    assert.equal(
      ui.body.querySelector("[data-inline-task-body='1']"),
      null,
      "初始任务块处于收起态",
    );
    const checklistContinueBtn = ui.body.querySelector(
      `[data-checklist-continue="${searchStep.name}"]`,
    ) as HTMLButtonElement | null;
    assert.ok(checklistContinueBtn, "T03 清单「正在进行」必须展示该步骤与「继续」按钮");

    await ui.act(async () => checklistContinueBtn.click());
    await ui.flush(6);

    assert.equal(
      ui.useAppStore.getState().pendingTerminal,
      null,
      "活跃状态下点继续绝不产生新的开标签请求（不起第二写者）",
    );
    assert.ok(
      ui.body.querySelector("[data-inline-task-body='1']"),
      "活跃状态下点继续应直接展开现有任务块",
    );

    // --- 状态 2：已关闭但可恢复（resumable） → 点任务块「继续」走接回原会话 ---
    await ui.act(async () => {
      ui.useAppStore.setState({
        pendingTerminal: null,
        terminalRunInputs: ui.useAppStore
          .getState()
          .terminalRunInputs.filter((r: any) => r.tabId !== "tab-live-ws"),
      });
    });
    await ui.flush(4);

    const blockContinueBtn = ui.body.querySelector(
      `[data-inline-task-continue="${searchStep.name}"]`,
    ) as HTMLButtonElement;
    await ui.act(async () => blockContinueBtn.click());
    await ui.flush(8);

    const pendingResume = ui.useAppStore.getState().pendingTerminal as PendingTerminal | null;
    assert.ok(pendingResume, "可恢复状态点继续应派发接回请求");
    assert.equal(pendingResume.background, true);
    assert.deepEqual(pendingResume.resume, {
      agentId: "claude-code",
      sessionId: "sess-a23-orig",
    });

    // --- 状态 3：原会话已归档（archived） → 先出说明（0 开标签），确认后调 relay_prepare 带交接单另开 ---
    sb.sessions[0]!.archived = true;
    await ui.act(async () => {
      ui.useAppStore.setState({ pendingTerminal: null });
    });

    await ui.act(async () => checklistContinueBtn.click());
    await ui.flush(6);

    assert.equal(
      ui.useAppStore.getState().pendingTerminal,
      null,
      "已归档态首次点继续只能展示原因说明，确认前不得开标签",
    );
    const checklistHandoffBox = ui.body.querySelector(
      "[data-checklist-handoff-confirm='1']",
    ) as HTMLElement | null;
    assert.ok(checklistHandoffBox, "清单条目下方必须显示归档原因与交接确认");
    assert.match(checklistHandoffBox.textContent ?? "", /原会话 12 月 15 日 22:10 已归档/);

    const checklistConfirmHandoffBtn = checklistHandoffBox.querySelector(
      "[data-checklist-handoff-submit='1']",
    ) as HTMLButtonElement;
    await ui.act(async () => checklistConfirmHandoffBtn.click());
    await ui.flush(8);

    assert.equal(
      sb.calls.filter((c) => c.cmd === "relay_prepare").length,
      1,
      "确认后复用 relay_prepare 生成交接简报",
    );
    const pendingArchivedHandoff = ui.useAppStore.getState()
      .pendingTerminal as PendingTerminal | null;
    assert.ok(pendingArchivedHandoff, "确认后才派发带交接单的新会话请求");
    assert.equal(pendingArchivedHandoff.background, true);
    assert.equal(pendingArchivedHandoff.resume, undefined, "另开交接会话不 resume 归档原会话");
    assert.match(pendingArchivedHandoff.initialPrompt ?? "", /〔Mesa 接力〕/);

    // --- 状态 4：会话文件不可恢复（unrecoverable） + 确认瞬间并发重验防双写 ---
    sb.sessions[0]!.archived = false;
    sb.sessions[0]!.alive = false;
    await ui.act(async () => {
      ui.useAppStore.setState({ pendingTerminal: null });
    });

    await ui.act(async () => blockContinueBtn.click());
    await ui.flush(6);

    assert.equal(
      ui.useAppStore.getState().pendingTerminal,
      null,
      "不可恢复态确认前不得开标签",
    );
    const blockHandoffBox = ui.body.querySelector(
      "[data-revisit-handoff-confirm='1']",
    ) as HTMLElement | null;
    assert.ok(blockHandoffBox, "任务块内应显示不可恢复说明与带交接单另开按钮");
    assert.match(blockHandoffBox.textContent ?? "", /不可恢复/);

    const blockConfirmHandoffBtn = blockHandoffBox.querySelector(
      "[data-revisit-handoff-submit='1']",
    ) as HTMLButtonElement;
    await ui.act(async () => blockConfirmHandoffBtn.click());
    await ui.flush(8);

    assert.equal(
      sb.calls.filter((c) => c.cmd === "build_handoff_brief").length,
      1,
      "源文件失效不可恢复时走 build_handoff_brief 生成现场脱敏交接单",
    );
    const pendingUnrecoverableHandoff = ui.useAppStore.getState()
      .pendingTerminal as PendingTerminal | null;
    assert.ok(pendingUnrecoverableHandoff);
    assert.equal(pendingUnrecoverableHandoff.background, true);
    assert.equal(pendingUnrecoverableHandoff.resume, undefined);
    assert.match(pendingUnrecoverableHandoff.initialPrompt ?? "", /handoff-fallback-t10\.md/);

    // 额外验证：若弹窗待确认期间另一个入口已拉起了活跃写者，点「带交接单另开」确认时重验命中 active，0 次新开标签！
    await ui.act(async () => {
      ui.setInlineTaskBlockExpanded(sb.projectRoot, createdBlock!.id, false);
      ui.useAppStore.setState({ pendingTerminal: null });
    });
    await ui.act(async () => blockContinueBtn.click());
    await ui.flush(6);
    const secondConfirmBtn = ui.body.querySelector(
      "[data-revisit-handoff-submit='1']",
    ) as HTMLButtonElement;
    assert.ok(secondConfirmBtn);

    await ui.act(async () => {
      ui.useAppStore.setState({
        terminalRunInputs: [
          ...ui.useAppStore.getState().terminalRunInputs,
          {
            tabId: "tab-concurrent-writer",
            title: searchStep.name,
            agentId: "claude-code",
            model: "claude-sonnet-4-5",
            cwd: worktreePath,
            running: true,
            shell: false,
            attention: "working",
            reuseKey: `ws:${worktreePath}`,
          },
        ],
      });
    });
    await ui.act(async () => secondConfirmBtn.click());
    await ui.flush(6);

    assert.equal(
      ui.useAppStore.getState().pendingTerminal,
      null,
      "确认瞬间已有活跃写者时，必须拦截新开标签，绝不同时存在两个写者",
    );
    assert.equal(
      ui.getInlineTaskBlocks(sb.projectRoot)[0]?.expanded,
      true,
      "改为直接展开现有任务块",
    );
  } finally {
    await ui.cleanup();
    sb.cleanup();
  }
});
