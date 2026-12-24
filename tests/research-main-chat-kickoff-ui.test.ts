/**
 * R2 T09 从主聊天发起正式开工 UI 与纯逻辑验收测试
 * （对应 docs/design-research-main-chat.md §04 S04/S07、§05、§07、§09 T09、§11 F1/F3，验收 A20、A21）：
 * - use-step-kickoff 单测：防重键与同 tick 在途合并、恢复/接回判定、S07 可用选项纯函数、按步骤类型的推荐理由；
 * - A20：从主对话 S04「直接开始」分别模拟关键决定缺失（硬拦）、上游材料未保存、研究工具不可用三种情况 →
 *   均不调用 `create_workspace`、不派发终端标签并显示对应阻断说明；换成「继续原任务」、右栏「开工」、项目页「开始」同样被同一套门槛拦下；
 * - A21：同一 tick 内连点两次确认 → `create_workspace` 只调 1 次；`write_workspace_task_md` 失败时不产生任何标签请求、报错带工作区路径并提供「打开工作区目录」与「重试补写」；
 *   再点开工出现「在原工作区补写任务书并继续」，确认后 `create_workspace` 总调用数仍为 1，`write_workspace_task_md` 第二次成功后才产生带 `background: true` 的标签请求；
 *   开工后主对话仍是当前标签、CLI 会话文件零改写、主对话时间线上方出现 Mesa 状态卡、T03 清单同步刷新，点「进入对话」切到新标签。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { pathKey, samePath } from "../src/path-utils.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import type { PendingTerminal } from "../src/store.ts";
import type {
  AppendStepsResultDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  SessionMetaDto,
  TaskDraftDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "../src/types.ts";
import { sha256File, sha256Text } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t09Invoke === "function") {
      const res = await globalThis.__t09Invoke(cmd, args);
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
      export { createElement, act, useEffect, useState } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      export { default as ChatSurface } from "./src/components/ChatSurface";
      export { default as ResearchChecklistButton } from "./src/components/ResearchChecklistButton";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { default as RightPaneTaskDraftSection } from "./src/components/RightPaneTaskDraftSection";
      export { default as ProjectGroup } from "./src/components/ProjectGroup";
      export {
        stepKickoffKey,
        coalesceStepKickoff,
        getInFlightStepKickoff,
        recommendNewChatReason,
        evaluateStepRecoveryProbe,
        deriveS07KickoffOptions,
      } from "./src/use-step-kickoff";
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
      name: "t09-test-boundaries",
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
              globalThis.__t09ConfirmCalls?.push({ msg, opts });
              return true;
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
    __t09Invoke: invokeImpl,
    __t09ConfirmCalls: confirmCalls,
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
    join(process.cwd(), "t09-ui-bundle.cjs"),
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
    confirmCalls,
    createElement: mod.exports.createElement,
    useEffect: mod.exports.useEffect,
    useState: mod.exports.useState,
    useAppStore: mod.exports.useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    ResearchChecklistButton: mod.exports.ResearchChecklistButton,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    RightPaneTaskDraftSection: mod.exports.RightPaneTaskDraftSection,
    ProjectGroup: mod.exports.ProjectGroup,
    stepKickoffKey: mod.exports.stepKickoffKey,
    coalesceStepKickoff: mod.exports.coalesceStepKickoff,
    getInFlightStepKickoff: mod.exports.getInFlightStepKickoff,
    recommendNewChatReason: mod.exports.recommendNewChatReason,
    evaluateStepRecoveryProbe: mod.exports.evaluateStepRecoveryProbe,
    deriveS07KickoffOptions: mod.exports.deriveS07KickoffOptions,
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

function findButton(root: ParentNode, textOrMatch: string | RegExp): HTMLButtonElement | null {
  const btns = Array.from(root.querySelectorAll("button")) as HTMLButtonElement[];
  return (
    btns.find((b) => {
      const t = (b.textContent ?? "").trim();
      return typeof textOrMatch === "string" ? t === textOrMatch : textOrMatch.test(t);
    }) ?? null
  );
}

interface KickoffSandboxOptions {
  dirLabel?: string;
  initialSteps?: ProjectStepDto[];
  initialWorkspaces?: WorkspaceDto[];
  initialSessions?: SessionMetaDto[];
  healthByWsId?: Record<string, WorkspaceHealthDto>;
  preflightChecks?: { name: string; detail: string; blocking: boolean }[];
}

function createKickoffSandbox(opts: KickoffSandboxOptions = {}) {
  const isWindows = process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-t09-"));
  const projectRoot = join(baseDir, opts.dirLabel ?? "碱性电解水 综述 T09");
  const worktreesDir = join(baseDir, "worktrees 隔离区");
  mkdirSync(join(projectRoot, ".ccode"), { recursive: true });
  mkdirSync(join(projectRoot, "papers"), { recursive: true });
  mkdirSync(worktreesDir, { recursive: true });

  const mainSessionFile = join(baseDir, "sess-t09-main.jsonl");
  writeFileSync(
    mainSessionFile,
    '{"type":"session","id":"sess-t09-main","topic":"主对话原始记录"}\n',
    "utf8",
  );
  const initialMainSessionHash = sha256File(mainSessionFile);

  const project: ProjectDto = {
    id: "00000000-0000-4000-8000-000000000909",
    path: projectRoot,
    name: "碱性电解水综述",
    createdAt: "2026-12-15T08:00:00Z",
    lastOpenedAt: "2026-12-15T08:00:00Z",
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
  const healthByWsId: Record<string, WorkspaceHealthDto> = { ...(opts.healthByWsId ?? {}) };
  let preflightChecks = [...(opts.preflightChecks ?? [])];
  let failWriteWorkspaceTaskMd = false;
  let versionSeq = 1;
  let wsSeq = 1;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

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
    if (cmd === "list_skills" || cmd === "list_task_packs" || cmd === "run_list") return [];
    if (
      cmd === "research_upstream_acceptances" ||
      cmd === "read_artifacts_manifest" ||
      cmd === "inspect_step_inputs" ||
      cmd === "discover_resources" ||
      cmd === "list_legacy_briefs" ||
      cmd === "list_human_task_states" ||
      cmd === "list_reading_list_entries" ||
      cmd === "read_task_proposals"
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
    if (cmd === "workspace_env_for") return [["MESA_PORT_BASE", "18100"]];
    if (cmd === "cli_default_permission") return { tier: "auto" };
    if (cmd === "combo_surface") return {};
    if (cmd === "get_project_default_presets") return {};
    if (cmd === "last_step_run_cost") return null;
    if (cmd === "reveal_in_folder") return null;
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
    if (cmd === "research_tool_preflight") {
      return structuredClone(preflightChecks);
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
          worktreeHead: "a".repeat(40),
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
          version: `v-t09-${versionSeq}`,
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
      const dup = workspaces.find(
        (w) => samePath(w.repoPath, repoPath, isWindows) && w.name === name && w.status === "active",
      );
      if (dup) {
        throw new Error(`worktree 路径已存在: ${dup.worktreePath}`);
      }
      const worktreePath = join(worktreesDir, name);
      mkdirSync(worktreePath, { recursive: true });
      const created: WorkspaceDto = {
        id: `ws-t09-${wsSeq++}`,
        repoPath,
        repoName: project.name,
        name,
        branch: `ccode/${name}`,
        worktreePath,
        baseBranch: "main",
        portBase: 18100 + wsSeq * 10,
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
      if (failWriteWorkspaceTaskMd) {
        throw new Error("模拟磁盘空间不足，TASK.md 写入被拒");
      }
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
    healthByWsId,
    calls,
    mainReuseKey: projectMainReuseKey(projectRoot, isWindows),
    setFailWriteWorkspaceTaskMd: (v: boolean) => {
      failWriteWorkspaceTaskMd = v;
    },
    setPreflightChecks: (checks: { name: string; detail: string; blocking: boolean }[]) => {
      preflightChecks = [...checks];
    },
    invoke,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

function seedUsableStore(useAppStore: any, mainTab: { tabId: string; cwd: string; reuseKey: string }) {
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
    ],
  });
}

test("【T09 单测】use-step-kickoff：防重键与同 tick 在途合并、恢复/接回判定、S07 可用选项、步骤推荐理由", async () => {
  const ui = mountUiHarness(() => undefined);
  try {
    const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
    const searchStep = reviewTpl.steps[0]!;
    const notesStep = reviewTpl.steps[1]!;
    const outlineStep = reviewTpl.steps[2]!;
    const writingStep = reviewTpl.steps[3]!;

    // 1. 防重键规范化（Windows 大小写与正反斜杠合并，不同项目/不同步骤隔离）
    assert.equal(
      ui.stepKickoffKey("C:\\Research\\My Proj\\", searchStep, true),
      ui.stepKickoffKey("c:/research/my proj", searchStep, true),
    );
    assert.notEqual(
      ui.stepKickoffKey("C:\\Research\\ProjA", searchStep, true),
      ui.stepKickoffKey("C:\\Research\\ProjB", searchStep, true),
    );
    assert.notEqual(
      ui.stepKickoffKey("/research/proj", searchStep, false),
      ui.stepKickoffKey("/research/proj", notesStep, false),
    );

    // 2. 同 tick 并发在途合并：同一项目同一步骤只执行 1 次 runner，不同步骤互不阻塞
    let runCount = 0;
    let releaseRunner!: () => void;
    const gatePromise = new Promise<void>((r) => {
      releaseRunner = r;
    });
    const p1 = ui.coalesceStepKickoff(
      "C:\\Proj\\Alpha",
      searchStep,
      async () => {
        runCount += 1;
        await gatePromise;
        return { ok: true, mode: "start", worktreePath: "C:\\wt\\lit-search" };
      },
      true,
    );
    const p2 = ui.coalesceStepKickoff(
      "c:/proj/alpha/",
      searchStep,
      async () => {
        runCount += 1;
        return { ok: true, mode: "start", worktreePath: "SHOULD_NOT_RUN" };
      },
      true,
    );
    assert.equal(p1, p2, "同项目同步骤在途期间必须返回同一个 Promise");
    assert.equal(ui.getInFlightStepKickoff("c:/proj/alpha", searchStep, true), p1);

    let notesCount = 0;
    const pOtherStep = await ui.coalesceStepKickoff(
      "C:\\Proj\\Alpha",
      notesStep,
      async () => {
        notesCount += 1;
        return { ok: true, mode: "start", worktreePath: "C:\\wt\\lit-notes" };
      },
      true,
    );
    assert.equal(notesCount, 1, "同项目不同步骤不应被阻塞");
    assert.equal(pOtherStep.worktreePath, "C:\\wt\\lit-notes");

    releaseRunner();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(runCount, 1, "同 tick 并发调用 runner 只能跑 1 次");
    assert.equal(r1.worktreePath, "C:\\wt\\lit-search");
    assert.equal(r2.worktreePath, "C:\\wt\\lit-search");
    assert.equal(ui.getInFlightStepKickoff("C:\\Proj\\Alpha", searchStep, true), null, "完成后自动释放在途锁");

    // 3. 按步骤类型的推荐理由（检索、精读、写作各一句，互不相同）
    const rSearch = ui.recommendNewChatReason(searchStep);
    const rNotes = ui.recommendNewChatReason(notesStep);
    const rOutline = ui.recommendNewChatReason(outlineStep);
    const rWriting = ui.recommendNewChatReason(writingStep);
    assert.equal(rSearch, "检索会产生较多中间记录，建议单独开一段对话");
    assert.match(rNotes, /精读.*建议单独开一段对话/);
    assert.match(rWriting, /撰写.*建议单独开一段对话/);
    assert.equal(rOutline, rWriting);
    assert.notEqual(rSearch, rNotes);
    assert.notEqual(rNotes, rWriting);

    // 4. 恢复判定与 S07 可用选项（T10 起同时提供「新对话执行」与「在这里做」，按步骤类型标推荐）
    const wsActive: WorkspaceDto = {
      id: "ws-1",
      repoPath: "C:\\Proj\\Alpha",
      repoName: "Alpha",
      name: "lit-search",
      branch: "ccode/lit-search",
      worktreePath: "C:\\wt\\lit-search",
      baseBranch: "main",
      portBase: 18100,
      status: "active",
      createdAt: "2026-12-16T00:00:00Z",
      archivedAt: null,
      mergedAt: null,
      staleUpstream: null,
      setupResult: null,
    };

    const probeFresh = ui.evaluateStepRecoveryProbe({
      projectPath: "c:/proj/alpha",
      step: searchStep,
      workspaces: [],
      workspaceTaskMd: null,
      sessions: [],
      isWindows: true,
    });
    const optsFresh = ui.deriveS07KickoffOptions(searchStep, probeFresh);
    assert.deepEqual(
      optsFresh.map((o: { id: string }) => o.id),
      ["new_chat", "inline_here", "later"],
    );
    assert.equal(optsFresh[0].recommended, true);
    assert.equal(optsFresh[0].description, "检索会产生较多中间记录，建议单独开一段对话");
    assert.equal(optsFresh[1].label, "在这里做");
    assert.equal(optsFresh[1].recommended, false);

    const probeMissingTaskMd = ui.evaluateStepRecoveryProbe({
      projectPath: "c:/proj/alpha",
      step: searchStep,
      workspaces: [wsActive],
      workspaceTaskMd: "   ",
      sessions: [],
      isWindows: true,
    });
    assert.equal(probeMissingTaskMd.activeWorkspace?.id, "ws-1");
    assert.equal(probeMissingTaskMd.hasWorkspaceTaskMd, false);
    const optsRepair = ui.deriveS07KickoffOptions(searchStep, probeMissingTaskMd);
    assert.deepEqual(
      optsRepair.map((o: { id: string }) => o.id),
      ["repair_task_md", "later"],
    );
    assert.equal(optsRepair[0].label, "在原工作区补写任务书并继续");
    assert.equal(optsRepair[0].worktreePath, "C:\\wt\\lit-search");

    const baseSess: SessionMetaDto = {
      agent: "claude-code",
      sessionId: "sess-ws-1",
      projectPath: "c:/proj/alpha/",
      title: "文献检索",
      createdAt: "2026-12-16T00:01:00Z",
      updatedAt: "2026-12-16T00:05:00Z",
      filePath: "C:\\sess.jsonl",
      tokenUsage: null,
      cliVersion: null,
      pinned: false,
      archived: false,
      customTitle: null,
      tags: [],
      alive: false,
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
    };

    const probeResumable = ui.evaluateStepRecoveryProbe({
      projectPath: "C:\\Proj\\Alpha",
      step: searchStep,
      workspaces: [wsActive],
      workspaceTaskMd: "# 任务书\n正文",
      sessions: [baseSess],
      isWindows: true,
    });
    assert.equal(probeResumable.resumableSession?.sessionId, "sess-ws-1");
    const optsResumable = ui.deriveS07KickoffOptions(searchStep, probeResumable);
    assert.deepEqual(
      optsResumable.map((o: { id: string }) => o.id),
      ["new_chat", "inline_here", "resume_task", "later"],
    );

    const probeLive = ui.evaluateStepRecoveryProbe({
      projectPath: "C:\\Proj\\Alpha",
      step: searchStep,
      workspaces: [wsActive],
      workspaceTaskMd: "# 任务书\n正文",
      sessions: [{ ...baseSess, live: true }],
      isWindows: true,
    });
    assert.equal(probeLive.liveSession?.sessionId, "sess-ws-1");
    const optsLive = ui.deriveS07KickoffOptions(searchStep, probeLive);
    assert.deepEqual(
      optsLive.map((o: { id: string }) => o.id),
      ["resume_task", "later"],
      "已有活跃写者时禁止再提供新对话双写选项",
    );
  } finally {
    await ui.cleanup();
  }
});

test("【T09 · A20】门槛不能绕：主对话 S04「直接开始」（含「新对话执行」与「继续原任务」）、右栏「开工」与项目页「开始」在关键决定缺失、上游未保存、研究工具不可用时均阻断且 0 次 create_workspace", async () => {
  const paperTpl = PIPELINE_TEMPLATES.find((t) => t.id === "research-paper")!;
  const expRunStep = structuredClone(
    paperTpl.steps.find((s) => s.workspaceName === "exp-run")!,
  );
  // 构造一个首步就需要硬暂停决策的步骤，从空项目套模板后在 S04 直接点「直接开始」
  const sbDecision = createKickoffSandbox();
  const ui1 = mountUiHarness(sbDecision.invoke);
  try {
    seedUsableStore(ui1.useAppStore, {
      tabId: "tab-main",
      cwd: sbDecision.projectRoot,
      reuseKey: sbDecision.mainReuseKey,
    });
    const h = ui1.createElement;
    await ui1.act(async () => {
      ui1.root.render(
        h(
          ui1.ChatSurface,
          makeChatSurfaceProps({
            cwd: sbDecision.projectRoot,
            tabId: "tab-main",
            reuseKey: sbDecision.mainReuseKey,
          }),
        ),
      );
    });
    await ui1.flush();

    // S01 → S02：选「研究论文」模板并把硬暂停步骤放到第 1 步用于 S04「直接开始」硬拦验证
    const pickPaper = findButton(ui1.body, /研究论文/);
    assert.ok(pickPaper, "应渲染 S01 研究论文卡片");
    await ui1.act(async () => pickPaper.click());
    await ui1.flush();

    const origInvoke = sbDecision.invoke;
    const origApply = async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "apply_pipeline_template") {
        // 只换成硬暂停的内容，步骤名与邀请卡上写的保持一致：名字对不上时按规则报错，不代选
        const steps = (args.steps as ProjectStepDto[]) ?? [];
        const res = await origInvoke(cmd, {
          ...args,
          steps: [{ ...expRunStep, name: steps[0]!.name }, ...steps.slice(1)],
        });
        return res;
      }
      return origInvoke(cmd, args);
    };
    (globalThis as Record<string, unknown>).__t09Invoke = origApply;

    const confirmTpl = findButton(ui1.body, "保存设定并应用");
    assert.ok(confirmTpl, "S02 应有保存设定并应用按钮");
    await ui1.act(async () => confirmTpl.click());
    await ui1.flush();

    // 1. S04「直接开始」→ S07「新对话执行」：关键决定缺失（硬拦）
    const directStartBtn = findButton(ui1.body, "直接开始");
    assert.ok(directStartBtn, "S04 邀请卡必须出现「直接开始」按钮");
    await ui1.act(async () => directStartBtn.click());
    await ui1.flush();

    assert.ok(ui1.body.querySelector("[data-s07-kickoff-choice='1']"), "点击直接开始后原地展开 S07");
    assert.equal(ui1.useAppStore.getState().page, "terminal", "不跳去项目页");
    assert.ok(findButton(ui1.body, /在这里做/), "T10 起 S07 同时提供「在这里做」");

    const newChatBtn = ui1.body.querySelector(
      "[data-s07-option='new_chat']",
    ) as HTMLButtonElement | null;
    assert.ok(newChatBtn, "S07 应出现「新对话执行」");
    await ui1.act(async () => newChatBtn.click());
    await ui1.flush();

    assert.match(ui1.body.textContent ?? "", /先定好这 1 项才能开始/);
    const confirmStart1 = findButton(ui1.body, "确认开始");
    assert.ok(confirmStart1, "应打开 KickoffConfirmDialog");
    assert.equal(confirmStart1.disabled, true, "关键决定缺失时确认按钮必须禁用");
    await ui1.act(async () => confirmStart1.click());
    await ui1.flush();
    assert.equal(
      sbDecision.calls.filter((c) => c.cmd === "create_workspace").length,
      0,
      "关键决定缺失时 create_workspace 调用必须为 0",
    );
    assert.equal(ui1.useAppStore.getState().pendingTerminal, null);

    // 关闭弹层，模拟该步骤已有工作区 + 未填决定的 TASK.md + 可恢复会话 → 换成「继续原任务」入口同样被硬拦
    const cancel1 = findButton(ui1.body, "取消")!;
    await ui1.act(async () => cancel1.click());
    await ui1.flush();

    const existingExpWsPath = join(sbDecision.worktreesDir, "exp-run");
    mkdirSync(existingExpWsPath, { recursive: true });
    writeFileSync(join(existingExpWsPath, "TASK.md"), "# 实验运行任务书\n尚未填写批准决定\n", "utf8");
    sbDecision.workspaces.push({
      id: "ws-exp-existing",
      repoPath: sbDecision.projectRoot,
      repoName: sbDecision.project.name,
      name: expRunStep.workspaceName,
      branch: "ccode/exp-run",
      worktreePath: existingExpWsPath,
      baseBranch: "main",
      portBase: 18120,
      status: "active",
      createdAt: "2026-12-16T01:00:00Z",
      archivedAt: null,
      mergedAt: null,
      staleUpstream: null,
      setupResult: null,
    });
    sbDecision.sessions.push({
      agent: "claude-code",
      sessionId: "sess-exp-prev",
      projectPath: sbDecision.projectRoot,
      title: "实验运行",
      createdAt: "2026-12-16T01:01:00Z",
      updatedAt: "2026-12-16T01:10:00Z",
      filePath: join(sbDecision.baseDir, "sess-exp.jsonl"),
      tokenUsage: null,
      cliVersion: null,
      pinned: false,
      archived: false,
      customTitle: null,
      tags: [],
      alive: false,
      chainCount: 1,
      workspace: expRunStep.workspaceName,
      stepName: expRunStep.name,
      summary: null,
      live: false,
      source: "cli",
      internal: false,
      handoffFromAgent: null,
      handoffFromSession: null,
      taskId: null,
      taskName: null,
    });

    await ui1.act(async () => findButton(ui1.body, "直接开始")!.click());
    await ui1.flush();
    const resumeS07Btn = ui1.body.querySelector(
      "[data-s07-option='resume_task']",
    ) as HTMLButtonElement | null;
    assert.ok(resumeS07Btn, "有工作区、有 TASK.md、有可恢复会话时 S07 应出现「继续原任务」");
    await ui1.act(async () => resumeS07Btn.click());
    await ui1.flush();

    assert.match(ui1.body.textContent ?? "", /继续原任务/);
    assert.match(ui1.body.textContent ?? "", /先定好这 1 项才能开始/);
    const confirmResume1 = findButton(ui1.body, "继续原任务")!;
    assert.ok(confirmResume1);
    assert.equal(confirmResume1.disabled, true, "「继续原任务」同样受关键决定硬拦禁用");
    assert.equal(sbDecision.calls.filter((c) => c.cmd === "create_workspace").length, 0);
    assert.equal(ui1.useAppStore.getState().pendingTerminal, null);
  } finally {
    await ui1.cleanup();
    sbDecision.cleanup();
  }

  // 2. 研究工具不可用 + 上游材料未保存（同时覆盖 S04「直接开始」、「继续原任务」、右栏「开工」与项目页 ProjectGroup「开始」）
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const reviewSteps = structuredClone(reviewTpl.steps);
  const sbGates = createKickoffSandbox({
    preflightChecks: [
      {
        name: "学术检索环境",
        detail: "Python 检索脚本依赖缺失，无法运行 lit-search",
        blocking: true,
      },
    ],
  });
  const ui2 = mountUiHarness(sbGates.invoke);
  try {
    seedUsableStore(ui2.useAppStore, {
      tabId: "tab-main",
      cwd: sbGates.projectRoot,
      reuseKey: sbGates.mainReuseKey,
    });
    const h = ui2.createElement;
    await ui2.act(async () => {
      ui2.root.render(
        h(
          "div",
          null,
          h(
            ui2.ChatSurface,
            makeChatSurfaceProps({
              cwd: sbGates.projectRoot,
              tabId: "tab-main",
              reuseKey: sbGates.mainReuseKey,
            }),
          ),
          h(ui2.RightPaneResearchSignoff, {
            projectRoot: sbGates.projectRoot,
            activeCwd: sbGates.projectRoot,
            active: true,
          }),
        ),
      );
    });
    await ui2.flush();

    // 套用综述模板进入 S04
    await ui2.act(async () => findButton(ui2.body, /撰写综述/)!.click());
    await ui2.flush();
    await ui2.act(async () => findButton(ui2.body, "保存设定并应用")!.click());
    await ui2.flush();

    // 2a. S04「直接开始」→「新对话执行」：研究工具不可用阻断
    await ui2.act(async () => findButton(ui2.body, "直接开始")!.click());
    await ui2.flush();
    await ui2.act(async () =>
      (ui2.body.querySelector("[data-s07-option='new_chat']") as HTMLButtonElement).click(),
    );
    await ui2.flush();

    assert.match(ui2.body.textContent ?? "", /Python 检索脚本依赖缺失/);
    const confirmToolBlocked = findButton(ui2.body, "确认开始")!;
    assert.equal(confirmToolBlocked.disabled, true, "研究工具不可用时禁止开工");
    assert.equal(sbGates.calls.filter((c) => c.cmd === "create_workspace").length, 0);
    assert.equal(ui2.useAppStore.getState().pendingTerminal, null);
    await ui2.act(async () => findButton(ui2.body, "取消")!.click());
    await ui2.flush();

    // 2b. 为第 1 步（文献检索）放入未保存活跃工作区（readyToMerge/ahead=1），测试第 2 步（文献精读）上游材料未保存门槛
    // 同时验证右栏「开工」按钮与「继续原任务」入口均被同一套门槛拦截
    const searchWt = join(sbGates.worktreesDir, reviewSteps[0]!.workspaceName);
    mkdirSync(searchWt, { recursive: true });
    writeFileSync(join(searchWt, "TASK.md"), "# 文献检索任务书\n已启动但尚未合并保存进项目\n", "utf8");
    sbGates.workspaces.push({
      id: "ws-upstream-search",
      repoPath: sbGates.projectRoot,
      repoName: sbGates.project.name,
      name: reviewSteps[0]!.workspaceName,
      branch: "ccode/lit-search",
      worktreePath: searchWt,
      baseBranch: "main",
      portBase: 18110,
      status: "active",
      createdAt: "2026-12-16T01:00:00Z",
      archivedAt: null,
      mergedAt: null,
      staleUpstream: null,
      setupResult: null,
    });
    sbGates.healthByWsId["ws-upstream-search"] = {
      uncommitted: false,
      conflict: false,
      staleBase: false,
      readyToMerge: true,
      ahead: 1,
      behind: 0,
      conflictFiles: [],
      mainDirty: false,
      mainOffBase: false,
      worktreeHead: "b".repeat(40),
    };
    // 先在研究工具阻断态下验证第 1 步的「继续原任务」同样被工具预检拦下
    sbGates.sessions.push({
      agent: "claude-code",
      sessionId: "sess-search-prev",
      projectPath: sbGates.projectRoot,
      title: "文献检索",
      createdAt: "2026-12-16T01:02:00Z",
      updatedAt: "2026-12-16T01:15:00Z",
      filePath: join(sbGates.baseDir, "sess-search.jsonl"),
      tokenUsage: null,
      cliVersion: null,
      pinned: false,
      archived: false,
      customTitle: null,
      tags: [],
      alive: false,
      chainCount: 1,
      workspace: reviewSteps[0]!.workspaceName,
      stepName: reviewSteps[0]!.name,
      summary: null,
      live: false,
      source: "cli",
      internal: false,
      handoffFromAgent: null,
      handoffFromSession: null,
      taskId: null,
      taskName: null,
    });

    await ui2.act(async () => findButton(ui2.body, "直接开始")!.click());
    await ui2.flush();
    const resumeToolBtn = ui2.body.querySelector(
      "[data-s07-option='resume_task']",
    ) as HTMLButtonElement;
    assert.ok(resumeToolBtn, "S07 出现「继续原任务」");
    await ui2.act(async () => resumeToolBtn.click());
    await ui2.flush();
    assert.match(ui2.body.textContent ?? "", /Python 检索脚本依赖缺失/);
    assert.equal(findButton(ui2.body, "继续原任务")!.disabled, true, "「继续原任务」同样受工具不可用阻断");
    await ui2.act(async () => findButton(ui2.body, "取消")!.click());
    await ui2.flush();

    // 恢复研究工具可用，测试第 2 步（精读步）在「上游检索步未保存」时的阻断：
    // ① 右栏任务书（焦点自动落在未开工的第 2 步「文献精读与笔记」）点「开工」→「新对话执行」
    sbGates.setPreflightChecks([]);
    await ui2.act(async () => {
      ui2.useAppStore.getState().bumpProjectsVersion();
    });
    await ui2.flush();

    const rightPaneSection = ui2.body.querySelector(
      "[data-right-pane-taskbook='1']",
    ) as HTMLElement;
    assert.ok(rightPaneSection, "应挂载右栏任务书区块");
    const rightKickoffBtn = findButton(rightPaneSection, "开工");
    assert.ok(rightKickoffBtn, "右栏未开工焦点步骤应显示「开工」按钮");
    await ui2.act(async () => rightKickoffBtn.click());
    await ui2.flush();

    const rightNewChatBtn = rightPaneSection.querySelector(
      "[data-s07-option='new_chat']",
    ) as HTMLButtonElement;
    assert.ok(rightNewChatBtn, "右栏点击开工后原地展开 S07");
    assert.match(rightPaneSection.textContent ?? "", /精读文献会展开较长原文/);
    await ui2.act(async () => rightNewChatBtn.click());
    await ui2.flush();

    assert.match(ui2.body.textContent ?? "", /上一步「文献检索与筛选」.*还没保存进项目/);
    const confirmUpstream1 = findButton(ui2.body, "确认开始")!;
    assert.equal(confirmUpstream1.disabled, false);
    // 首次点击确认被上游未保存软门拦下，不会调 create_workspace，也不会派发标签
    await ui2.act(async () => confirmUpstream1.click());
    await ui2.flush();
    assert.ok(findButton(ui2.body, "仍要开工"), "上游未保存时首击被拦下并切换为「仍要开工」");
    assert.equal(sbGates.calls.filter((c) => c.cmd === "create_workspace").length, 0);
    assert.equal(ui2.useAppStore.getState().pendingTerminal, null);
    await ui2.act(async () => findButton(ui2.body, "取消")!.click());
    await ui2.flush();

    // ② 测试从 S04「直接开始」自身触发带上游未保存步骤时的「新对话执行」与「继续原任务」双双被拦，以及 ProjectGroup 项目页入口同样被拦：
    // 先把项目设为仅含第 1 步（文献检索，已有未保存工作区 ws-upstream-search），再通过自定义任务包追加第 2 步（文献精读），
    // 使 S04 邀请卡的自然首步即为第 2 步（文献精读）且前置第 1 步处于上游未保存态
    const customNotesPack = {
      id: "pack-notes-only",
      name: "精读专项包",
      description: "基于检索清单开展文献精读",
      author: "test",
      version: "1.0.0",
      steps: [structuredClone(reviewSteps[1]!)],
      params: [],
      skills: [],
      scripts: [],
    };
    const sbS04Upstream = createKickoffSandbox({
      initialSteps: [],
      healthByWsId: {
        "ws-upstream-search": structuredClone(sbGates.healthByWsId["ws-upstream-search"]!),
      },
    });
    const upstreamSearchWt2 = join(sbS04Upstream.worktreesDir, reviewSteps[0]!.workspaceName);
    mkdirSync(upstreamSearchWt2, { recursive: true });
    writeFileSync(join(upstreamSearchWt2, "TASK.md"), "# 文献检索任务书\n正文\n", "utf8");
    sbS04Upstream.workspaces.push({
      ...structuredClone(sbGates.workspaces[0]!),
      repoPath: sbS04Upstream.projectRoot,
      repoName: sbS04Upstream.project.name,
      worktreePath: upstreamSearchWt2,
    });
    const origUpstreamInvoke = sbS04Upstream.invoke;
    const s04UpstreamInvoke = async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "list_task_packs") return [structuredClone(customNotesPack)];
      if (cmd === "add_task_pack_to_project") {
        const incoming = (args.steps as ProjectStepDto[]) ?? [];
        sbS04Upstream.config.steps = [structuredClone(reviewSteps[0]!), ...structuredClone(incoming)];
        sbS04Upstream.config.pipelineOptOut = false;
        return { addedSteps: incoming.length, triggerAdded: false };
      }
      return origUpstreamInvoke(cmd, args);
    };
    (globalThis as Record<string, unknown>).__t09Invoke = s04UpstreamInvoke;
    await ui2.act(async () => {
      seedUsableStore(ui2.useAppStore, {
        tabId: "tab-main",
        cwd: sbS04Upstream.projectRoot,
        reuseKey: sbS04Upstream.mainReuseKey,
      });
      ui2.root.render(
        h(
          ui2.ChatSurface,
          makeChatSurfaceProps({
            cwd: sbS04Upstream.projectRoot,
            tabId: "tab-main",
            reuseKey: sbS04Upstream.mainReuseKey,
          }),
        ),
      );
    });
    await ui2.flush();
    await ui2.act(async () => findButton(ui2.body, /更多/)!.click());
    await ui2.flush();
    await ui2.act(async () => findButton(ui2.body, /精读专项包/)!.click());
    await ui2.flush();

    // S04「直接开始」→「新对话执行」：上游未保存拦下首击
    await ui2.act(async () => findButton(ui2.body, "直接开始")!.click());
    await ui2.flush();
    await ui2.act(async () =>
      (ui2.body.querySelector("[data-s07-option='new_chat']") as HTMLButtonElement).click(),
    );
    await ui2.flush();
    assert.match(ui2.body.textContent ?? "", /上一步「文献检索与筛选」.*还没保存进项目/);
    await ui2.act(async () => findButton(ui2.body, "确认开始")!.click());
    await ui2.flush();
    assert.ok(findButton(ui2.body, "仍要开工"), "S04「直接开始 → 新对话执行」遇上游未保存被软门拦下");
    assert.equal(sbS04Upstream.calls.filter((c) => c.cmd === "create_workspace").length, 0);
    await ui2.act(async () => findButton(ui2.body, "取消")!.click());
    await ui2.flush();

    // 给第 2 步放入已有工作区 + TASK.md + 可恢复会话，测试 S04「直接开始 → 继续原任务」同样被上游未保存拦下
    const notesWt = join(sbS04Upstream.worktreesDir, reviewSteps[1]!.workspaceName);
    mkdirSync(notesWt, { recursive: true });
    writeFileSync(join(notesWt, "TASK.md"), "# 文献精读任务书\n正文\n", "utf8");
    const notesWsObj: WorkspaceDto = {
      id: "ws-notes-existing",
      repoPath: sbS04Upstream.projectRoot,
      repoName: sbS04Upstream.project.name,
      name: reviewSteps[1]!.workspaceName,
      branch: "ccode/lit-notes",
      worktreePath: notesWt,
      baseBranch: "main",
      portBase: 18130,
      status: "active",
      createdAt: "2026-12-16T01:20:00Z",
      archivedAt: null,
      mergedAt: null,
      staleUpstream: null,
      setupResult: null,
    };
    sbS04Upstream.workspaces.push(notesWsObj);
    sbS04Upstream.healthByWsId["ws-notes-existing"] = {
      uncommitted: false,
      conflict: false,
      staleBase: false,
      readyToMerge: true,
      ahead: 1,
      behind: 0,
      conflictFiles: [],
      mainDirty: false,
      mainOffBase: false,
      worktreeHead: "c".repeat(40),
    };
    sbS04Upstream.sessions.push({
      agent: "claude-code",
      sessionId: "sess-notes-prev",
      projectPath: sbS04Upstream.projectRoot,
      title: "文献精读",
      createdAt: "2026-12-16T01:21:00Z",
      updatedAt: "2026-12-16T01:25:00Z",
      filePath: join(sbS04Upstream.baseDir, "sess-notes.jsonl"),
      tokenUsage: null,
      cliVersion: null,
      pinned: false,
      archived: false,
      customTitle: null,
      tags: [],
      alive: false,
      chainCount: 1,
      workspace: reviewSteps[1]!.workspaceName,
      stepName: reviewSteps[1]!.name,
      summary: null,
      live: false,
      source: "cli",
      internal: false,
      handoffFromAgent: null,
      handoffFromSession: null,
      taskId: null,
      taskName: null,
    });

    await ui2.act(async () => findButton(ui2.body, "直接开始")!.click());
    await ui2.flush();
    await ui2.act(async () =>
      (ui2.body.querySelector("[data-s07-option='resume_task']") as HTMLButtonElement).click(),
    );
    await ui2.flush();
    assert.match(ui2.body.textContent ?? "", /上一步「文献检索与筛选」.*还没保存进项目/);
    await ui2.act(async () => findButton(ui2.body, "继续原任务")!.click());
    await ui2.flush();
    assert.ok(findButton(ui2.body, "仍要继续"), "S04「直接开始 → 继续原任务」遇上游未保存同样被拦下");
    assert.equal(sbS04Upstream.calls.filter((c) => c.cmd === "create_workspace").length, 0);
    assert.equal(ui2.useAppStore.getState().pendingTerminal, null);
    await ui2.act(async () => findButton(ui2.body, "取消")!.click());
    await ui2.flush();

    // ③ 从项目页 ProjectGroup 点第 3 步（综述大纲，依赖上游未保存的精读步）核验项目页入口共用同一宿主与门槛
    sbS04Upstream.config.steps = structuredClone(reviewSteps);
    await ui2.act(async () => {
      ui2.root.render(
        h(
          ui2.ProjectGroup,
          {
            project: sbS04Upstream.project,
            repoPath: sbS04Upstream.projectRoot,
            repoName: sbS04Upstream.project.name,
            workspaces: sbS04Upstream.workspaces,
            health: sbS04Upstream.healthByWsId,
            drift: {},
            refreshToken: 2,
            freshGitGuide: false,
            onDismissGitGuide: () => {},
            onRefresh: async () => {},
            onOpenTerminal: () => {},
            onError: () => {},
            pageVisible: true,
          },
          () => null,
        ),
      );
    });
    await ui2.flush();
    const outlineCircle = ui2.body.querySelector(
      "button[aria-label^='综述大纲']",
    ) as HTMLButtonElement | null;
    assert.ok(outlineCircle, "ProjectGroup 应渲染综述大纲步进器节点");
    await ui2.act(async () => outlineCircle.click());
    await ui2.flush();
    const pgStartBtn = findButton(ui2.body, "开始");
    assert.ok(pgStartBtn, "ProjectGroup 聚焦未开工的综述大纲步应有「开始」按钮");
    await ui2.act(async () => pgStartBtn.click());
    await ui2.flush();
    assert.match(
      ui2.body.textContent ?? "",
      /上一步「文献精读与笔记」.*还没保存进项目/,
      "项目页 ProjectGroup 经同一 KickoffHost 显示上游未保存提醒",
    );
    await ui2.act(async () => findButton(ui2.body, "确认开始")!.click());
    await ui2.flush();
    assert.ok(findButton(ui2.body, "仍要开工"), "项目页同样被软门拦下首击");
    assert.equal(sbS04Upstream.calls.filter((c) => c.cmd === "create_workspace").length, 0);
    sbS04Upstream.cleanup();
  } finally {
    await ui2.cleanup();
    sbGates.cleanup();
  }
});

test("【T09 · A21】同 tick 双击确认仅调 1 次 create_workspace；TASK.md 写失败不启动标签且带工作区路径可打开目录；再点开工走「在原工作区补写任务书并继续」不重建工作区，成功后 background: true 留在主对话出状态卡并可切入新标签", async () => {
  const sb = createKickoffSandbox({
    dirLabel: "F3 中文 空格 碱性催化综述",
  });
  const ui = mountUiHarness(sb.invoke);
  try {
    seedUsableStore(ui.useAppStore, {
      tabId: "tab-main",
      cwd: sb.projectRoot,
      reuseKey: sb.mainReuseKey,
    });
    const dispatchedPendings: PendingTerminal[] = [];

    // 真实标签宿主（与 TerminalPage 消费 pendingTerminal.background / focusTabReq 同一契约）
    function SimulatedTabsHost() {
      const [tabs, setTabs] = ui.useState([
        {
          id: "tab-main",
          cwd: sb.projectRoot,
          reuseKey: sb.mainReuseKey,
          title: "主对话",
        },
      ]);
      const [activeId, setActiveId] = ui.useState("tab-main");
      const pendingTerminal = ui.useAppStore((s: any) => s.pendingTerminal);
      const focusTabReq = ui.useAppStore((s: any) => s.focusTabReq);

      ui.useEffect(() => {
        if (!pendingTerminal) return;
        dispatchedPendings.push(structuredClone(pendingTerminal));
        ui.useAppStore.getState().setPendingTerminal(null);
        const existing = tabs.find((t: any) => t.reuseKey === pendingTerminal.reuseKey);
        const nextId = existing ? existing.id : `tab-step-${tabs.length}`;
        const nextTabs = existing
          ? tabs
          : [
              ...tabs,
              {
                id: nextId,
                cwd: pendingTerminal.cwd,
                reuseKey: pendingTerminal.reuseKey ?? "",
                title: pendingTerminal.title ?? "步骤对话",
              },
            ];
        setTabs(nextTabs);
        if (!pendingTerminal.background) {
          setActiveId(nextId);
        }
        ui.useAppStore.getState().setTerminalRunInputs(
          nextTabs.map((t: any) => ({
            tabId: t.id,
            cwd: t.cwd,
            reuseKey: t.reuseKey,
            running: t.id !== "tab-main",
            shell: false,
            attention: null,
          })),
        );
      }, [pendingTerminal, tabs]);

      ui.useEffect(() => {
        if (!focusTabReq) return;
        ui.useAppStore.getState().setFocusTabReq(null);
        if (tabs.some((t: any) => t.id === focusTabReq)) {
          setActiveId(focusTabReq);
        }
      }, [focusTabReq, tabs]);

      ui.useEffect(() => {
        ui.useAppStore.getState().setTerminalActiveTabId(activeId);
      }, [activeId]);

      const cur = tabs.find((t: any) => t.id === activeId) ?? tabs[0]!;
      const h = ui.createElement;
      return h(
        "div",
        { "data-active-tab-id": cur.id, "data-tab-count": String(tabs.length) },
        h(ui.ResearchChecklistButton, {
          projectRoot: sb.projectRoot,
          onOpenChecklist: () => {},
        }),
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: cur.cwd,
            tabId: cur.id,
            reuseKey: cur.reuseKey,
          }),
        ),
        h(ui.RightPaneResearchSignoff, {
          projectRoot: sb.projectRoot,
          activeCwd: cur.cwd,
          active: true,
        }),
      );
    }

    const h = ui.createElement;
    await ui.act(async () => {
      ui.root.render(h(SimulatedTabsHost));
    });
    await ui.flush();

    // S01 → S02 → S04：套用英文综述模板
    await ui.act(async () => findButton(ui.body, /撰写综述/)!.click());
    await ui.flush();
    await ui.act(async () => findButton(ui.body, "保存设定并应用")!.click());
    await ui.flush();

    // 1. 先点 S04「直接开始」→ S07「返回」：零写盘、零建工作区
    const callsBeforeLater = sb.calls.length;
    await ui.act(async () => findButton(ui.body, "直接开始")!.click());
    await ui.flush();
    const s07Box = ui.body.querySelector("[data-s07-kickoff-choice='1']") as HTMLElement;
    assert.ok(s07Box, "原地出现 S07 选择区");
    assert.equal(Boolean(findButton(ui.body, "一起讨论")), false, "选在哪里做时邀请卡原来的按钮收起，只留一个主按钮");
    assert.match(s07Box.textContent ?? "", /检索会产生较多中间记录，建议单独开一段对话/);
    await ui.act(async () => findButton(s07Box, "返回")!.click());
    await ui.flush();
    assert.equal(ui.body.querySelector("[data-s07-kickoff-choice='1']"), null, "点返回立即收起 S07");
    const postLaterCalls = sb.calls.slice(callsBeforeLater).map((c) => c.cmd);
    assert.equal(postLaterCalls.includes("create_workspace"), false);
    assert.equal(postLaterCalls.includes("write_task_draft"), false);
    assert.equal(postLaterCalls.includes("write_workspace_task_md"), false);

    // 2. 再点 S04「直接开始」→「新对话执行」，令首次 write_workspace_task_md 失败，且在同一 tick 内连点两次确认
    sb.setFailWriteWorkspaceTaskMd(true);
    await ui.act(async () => findButton(ui.body, "直接开始")!.click());
    await ui.flush();
    await ui.act(async () =>
      (ui.body.querySelector("[data-s07-option='new_chat']") as HTMLButtonElement).click(),
    );
    await ui.flush();

    const confirmBtn = findButton(ui.body, "确认开始");
    assert.ok(confirmBtn && !confirmBtn.disabled, "检索步无阻断门槛时确认开始可点");

    await ui.act(async () => {
      // 同一同步 tick 内连续双击确认按钮
      confirmBtn.click();
      confirmBtn.click();
    });
    await ui.flush();

    assert.equal(
      sb.calls.filter((c) => c.cmd === "create_workspace").length,
      1,
      "同 tick 双击确认时 create_workspace 必须只调用 1 次",
    );
    assert.equal(
      sb.calls.filter((c) => c.cmd === "write_workspace_task_md").length,
      1,
      "同 tick 双击确认时 write_workspace_task_md 只尝试 1 次",
    );
    assert.equal(
      dispatchedPendings.length,
      0,
      "TASK.md 写入失败前绝不产生任何启动标签请求",
    );

    const createdWs = sb.workspaces[0]!;
    assert.ok(createdWs, "工作区已创建");
    assert.equal(existsSync(join(createdWs.worktreePath, "TASK.md")), false);

    const errBanner = ui.body.querySelector(
      "[data-kickoff-task-write-error='1']",
    ) as HTMLElement | null;
    assert.ok(errBanner, "应显示 TASK.md 写失败定位恢复提示");
    assert.ok(
      (errBanner.textContent ?? "").includes(createdWs.worktreePath),
      "报错内容必须包含工作区路径",
    );
    assert.ok(findButton(errBanner, /重试补写/), "报错区提供「重试补写」按钮");
    const openFolderBtn = findButton(errBanner, /打开工作区目录/);
    assert.ok(openFolderBtn, "报错区提供「打开工作区目录」按钮");
    await ui.act(async () => openFolderBtn.click());
    await ui.flush();
    const revealCalls = sb.calls.filter((c) => c.cmd === "reveal_in_folder");
    assert.equal(revealCalls.length, 1);
    assert.equal(revealCalls[0]!.args.path, createdWs.worktreePath);

    // 3. 再点开工（S04「直接开始」）：检测已有活跃工作区但无 TASK.md，S07 出现「在原工作区补写任务书并继续」
    sb.setFailWriteWorkspaceTaskMd(false);
    const checklistReadsBeforeSuccess = sb.calls.filter(
      (c) => c.cmd === "list_workspaces",
    ).length;

    await ui.act(async () => findButton(ui.body, "直接开始")!.click());
    await ui.flush();

    const s07Recovery = ui.body.querySelector("[data-s07-kickoff-choice='1']") as HTMLElement;
    assert.ok(s07Recovery, "再点开工应打开 S07 恢复选择");
    assert.equal(
      s07Recovery.querySelector("[data-s07-option='new_chat']"),
      null,
      "原工作区缺 TASK.md 时不显示新建工作区的普通开工项",
    );
    const repairOptionBtn = s07Recovery.querySelector(
      "[data-s07-option='repair_task_md']",
    ) as HTMLButtonElement | null;
    assert.ok(repairOptionBtn, "S07 必须出现「在原工作区补写任务书并继续」");
    assert.equal((repairOptionBtn.textContent ?? "").trim(), "在原工作区补写任务书并继续");
    assert.ok(
      repairOptionBtn.title.includes(createdWs.worktreePath),
      "原工作区路径放在按钮的悬停说明里（确认弹层会再明写一次）",
    );

    await ui.act(async () => repairOptionBtn.click());
    await ui.flush();

    const existingWsNotice = ui.body.querySelector(
      "[data-kickoff-existing-workspace='1']",
    ) as HTMLElement | null;
    assert.ok(existingWsNotice, "确认弹层内显示原工作区补写提示与路径");
    assert.ok((existingWsNotice.textContent ?? "").includes(createdWs.worktreePath));
    assert.equal(findButton(ui.body, "确认开始"), null, "恢复弹层主按钮不再显示普通确认开始");

    const confirmRepairBtn = findButton(ui.body, "在原工作区补写任务书并继续");
    assert.ok(confirmRepairBtn && !confirmRepairBtn.disabled, "恢复确认主按钮可点");

    await ui.act(async () => confirmRepairBtn.click());
    await ui.flush();

    // 验证恢复执行结果：create_workspace 总调用数仍为 1，TASK.md 第二次成功落盘，标签请求带 background: true
    assert.equal(
      sb.calls.filter((c) => c.cmd === "create_workspace").length,
      1,
      "补写恢复绝不发第二次 create_workspace",
    );
    assert.equal(
      sb.calls.filter((c) => c.cmd === "write_workspace_task_md").length,
      2,
      "write_workspace_task_md 第二次写入成功",
    );
    assert.equal(existsSync(join(createdWs.worktreePath, "TASK.md")), true);
    assert.match(readFileSync(join(createdWs.worktreePath, "TASK.md"), "utf8"), /文献检索与筛选/);

    assert.equal(dispatchedPendings.length, 1, "TASK.md 写入成功后才派发 1 次启动标签请求");
    assert.equal(dispatchedPendings[0]!.background, true, "启动标签请求必须带 background: true");
    assert.equal(dispatchedPendings[0]!.cwd, createdWs.worktreePath);

    // 4. 开工后留在主对话：主对话仍是当前激活标签，CLI 会话文件零改写，出现 Mesa 状态卡且清单已刷新
    const hostBox = ui.body.querySelector("[data-active-tab-id]") as HTMLElement;
    assert.equal(hostBox.getAttribute("data-active-tab-id"), "tab-main", "开工后主对话仍是当前标签");
    assert.equal(hostBox.getAttribute("data-tab-count"), "2", "新任务标签已在后台创建");
    assert.equal(ui.useAppStore.getState().terminalActiveTabId, "tab-main");
    assert.equal(
      sha256File(sb.mainSessionFile),
      sb.initialMainSessionHash,
      "状态卡绝不写入主对话 CLI 会话文件",
    );

    const statusCard = ui.body.querySelector(
      "[data-mesa-kickoff-status-card='1']",
    ) as HTMLElement | null;
    assert.ok(statusCard, "主对话时间线上方必须出现 Mesa 状态卡");
    assert.match(statusCard.textContent ?? "", /Mesa/);
    assert.match(statusCard.textContent ?? "", /「文献检索与筛选」已在新对话开始/);
    assert.ok(
      (statusCard.textContent ?? "").includes(createdWs.worktreePath),
      "状态卡必须展示工作区执行位置",
    );

    assert.ok(
      sb.calls.filter((c) => c.cmd === "list_workspaces").length > checklistReadsBeforeSuccess,
      "开工成功后自动触发 T03 清单与右栏状态刷新",
    );
    // 右栏默认焦点自动推进到下一个未开工步骤（文献精读与笔记），切回已开工的「文献检索与筛选」即可见双版本标签且无「开工」按钮
    const stepSel = ui.body.querySelector("[aria-label='选择任务书步骤']") as HTMLButtonElement;
    assert.ok(stepSel);
    assert.equal(stepSel.textContent?.trim(), "文献精读与笔记", "第 1 步开工后右栏任务书焦点自动推进到第 2 步");
    await ui.act(async () => stepSel.click());
    const searchOption = [...ui.w.document.querySelectorAll("[role='option']")].find(
      (el) => el.textContent?.trim() === "文献检索与筛选",
    ) as HTMLButtonElement;
    await ui.act(async () => searchOption.click());
    await ui.flush();
    assert.ok(
      ui.body.querySelector("[data-taskbook-tabs='1']"),
      "已开工步骤在右栏任务书展示「执行中的版本 / 下轮草稿」双标签",
    );
    assert.equal(
      findButton(ui.body.querySelector("[data-right-pane-taskbook='1']")!, "开工"),
      null,
      "已开工步骤不再显示「开工」按钮",
    );

    // 5. 点状态卡「进入对话」→ 焦点切到后台新建的任务标签
    const enterBtn = findButton(statusCard, /进入对话/);
    assert.ok(enterBtn, "Mesa 状态卡应有「进入对话」按钮");
    await ui.act(async () => enterBtn.click());
    await ui.flush();

    assert.equal(
      hostBox.getAttribute("data-active-tab-id"),
      "tab-step-1",
      "点击「进入对话」后切换到新任务标签",
    );
    assert.equal(ui.useAppStore.getState().terminalActiveTabId, "tab-step-1");
  } finally {
    await ui.cleanup();
    sb.cleanup();
  }
});

test("【T09 · 继续原任务】已有工作区、TASK.md 与可恢复会话时，主对话选「继续原任务」经确认弹层后台接回原会话并展示 Mesa 状态卡", async () => {
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const searchStep = structuredClone(reviewTpl.steps[0]!);
  const sb = createKickoffSandbox();
  const existingWt = join(sb.worktreesDir, searchStep.workspaceName);
  mkdirSync(existingWt, { recursive: true });
  writeFileSync(join(existingWt, "TASK.md"), "# 文献检索与筛选\n已冻结任务书\n", "utf8");
  sb.workspaces.push({
    id: "ws-resume-1",
    repoPath: sb.projectRoot,
    repoName: sb.project.name,
    name: searchStep.workspaceName,
    branch: "ccode/lit-search",
    worktreePath: existingWt,
    baseBranch: "main",
    portBase: 18150,
    status: "active",
    createdAt: "2026-12-16T02:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
  });
  sb.sessions.push({
    agent: "claude-code",
    sessionId: "sess-resume-target",
    projectPath: sb.projectRoot,
    title: "文献检索历史对话",
    createdAt: "2026-12-16T02:01:00Z",
    updatedAt: "2026-12-16T02:10:00Z",
    filePath: join(sb.baseDir, "sess-resume-target.jsonl"),
    tokenUsage: null,
    cliVersion: null,
    pinned: false,
    archived: false,
    customTitle: null,
    tags: [],
    alive: false,
    chainCount: 1,
    workspace: searchStep.workspaceName,
    stepName: searchStep.name,
    summary: null,
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
  });

  const ui = mountUiHarness(sb.invoke);
  try {
    seedUsableStore(ui.useAppStore, {
      tabId: "tab-main",
      cwd: sb.projectRoot,
      reuseKey: sb.mainReuseKey,
    });
    const h = ui.createElement;
    await ui.act(async () => {
      ui.root.render(
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: sb.projectRoot,
            tabId: "tab-main",
            reuseKey: sb.mainReuseKey,
          }),
        ),
      );
    });
    await ui.flush();

    await ui.act(async () => findButton(ui.body, /撰写综述/)!.click());
    await ui.flush();
    await ui.act(async () => findButton(ui.body, "保存设定并应用")!.click());
    await ui.flush();

    await ui.act(async () => findButton(ui.body, "直接开始")!.click());
    await ui.flush();
    const resumeBtn = ui.body.querySelector(
      "[data-s07-option='resume_task']",
    ) as HTMLButtonElement | null;
    assert.ok(resumeBtn, "S07 应出现「继续原任务」");
    await ui.act(async () => resumeBtn.click());
    await ui.flush();

    const confirmResume = findButton(ui.body, "继续原任务");
    assert.ok(confirmResume && !confirmResume.disabled);
    await ui.act(async () => confirmResume.click());
    await ui.flush();

    assert.equal(sb.calls.filter((c) => c.cmd === "create_workspace").length, 0, "继续原任务不新建工作区");
    const pt = ui.useAppStore.getState().pendingTerminal as PendingTerminal | null;
    assert.ok(pt, "派发接回标签请求");
    assert.equal(pt.background, true, "继续原任务同样以 background: true 后台打开");
    assert.equal(pt.resume?.sessionId, "sess-resume-target", "精确接回该工作区最近会话");

    const statusCard = ui.body.querySelector("[data-mesa-kickoff-status-card='1']") as HTMLElement;
    assert.ok(statusCard);
    assert.match(statusCard.textContent ?? "", /「文献检索与筛选」已在原任务对话继续/);
    assert.ok((statusCard.textContent ?? "").includes(existingWt));
    assert.equal(sha256File(sb.mainSessionFile), sb.initialMainSessionHash);
  } finally {
    await ui.cleanup();
    sb.cleanup();
  }
});
