/**
 * R5 T19 收回重复的日常入口综合验收测试（对应 docs/design-research-main-chat.md §09 T19、§11 A42/A43、§12 原入口退役清单）：
 * 1. A42 — 历史助手记录只读可查，桌面日常提问收归主对话且零付费独立助手调用：
 *    - `openAssistantHistory` 以只读历史与诊断模式渲染旧 `.ccode/assistant-history` 问答与派活单记录，隐藏付费输入框并展示「进入主对话提问」；
 *    - 桌面端调用 `openAssistant(path, question, focus)`（如报错提示「问问为什么」或快捷键）不再拉起独立付费面板，而是直达项目主对话并预填问题草稿（不自动发送），全程 `project_assistant_chat` 调用数为 0。
 * 2. A42 — 旧研讨发起弹层退场转入 T16 独立会审，既有历史研讨记录只读可读且可带回任务书：
 *    - 遗留 `openConsult` 请求经 `ConsultHost` 规范化为预填种子，不调用 `consult_create` / `consult_cost_stats`，直达主对话并自动拉起预填好问题、材料与目标步骤的 T16 `IndependentReviewModal`；
 *    - 顶栏「协作 → 历史研讨记录」列出既有 `.ccode/consults` 记录，点击打开 `ConsultView` 阅读多模型结论，点「带回商量」直达主对话右栏任务书而非旧流程页。
 * 3. A42 — 高级流程编辑可达，旧深链目标缺失或步骤已删时明确说明且绝不静默新建空项目：
 *    - `ResearchAdvancedFlowGate` 默认展示主对话工作空间入口卡并折叠步进器；触发「高级流程与项目设置」请求后自动展开高级流程编辑器；
 *    - 指向不存在/已移走目录的旧跳转给出明确说明并引导重新定位，0 次新建目录、0 次新建空白主对话；指向已删步骤的跳转回退到主对话概览并提示说明。
 * 4. A43 — 普通项目、编程项目、任务级偏好 `step:<步骤名>` 模型绑定与每日上限、手机诊断桥接与后台长作业入口零功能损失：
 *    - 科研项目日常隐藏独立 `files` 页签并将 `agents` 呈现为「任务偏好」，编程与办公项目保留完整页签与专属工作面路由；
 *    - `ProjectAgentsView`「任务级偏好」完整保留 `step:<步骤名>` 绑定槽、子任务覆写与每日自动单上限（3 单）；
 *    - `ProjectAssistantHost` 常驻保持飞书、手机工作台、桌宠与派活回音后台桥接零损失；
 *    - 科研项目主对话 `WorkspaceFlowStrip` 空闲零横条，本机长作业运行时仅出单行可点提示并直达右栏「后台任务」。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { planProjectDestination } from "../src/project-route-plan.ts";
import {
  PROJECT_AGENTS_LABEL,
  normalizeProjectSurfaceTab,
  projectSurfaceTabsForMode,
  projectTaskLabel,
} from "../src/project-surface.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t19Invoke === "function") {
      const res = await globalThis.__t19Invoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/researcher";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "git_status") return { isRepo: true, files: [] };
    if (cmd === "desk_sync_state") return { active: Boolean(args?.state?.active), paneBranches: {}, paneStats: {}, costUsd: null };
    if (cmd === "feishu_status") return { enabled: false, connected: false, bound: false };
    if (cmd === "mobile_workbench_status") return { running: false, pairedDevices: [] };
    if (cmd === "desk_pet_is_open") return false;
    if (/exist|list|files|refs|paths|search|inspect|discover|acceptances|preflight|updates|proposals|dispatches|errors|log_read/i.test(cmd)) return [];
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
  export function getCurrentWebviewWindow() { return { label: "main", listen: async () => () => {}, onFocusChanged: async () => () => {}, onDragDropEvent: regDrop, setTheme: async () => {}, setEffects: async () => {} }; }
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
      import React, { useMemo, useRef, useState } from "react";
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      export { IS_WINDOWS } from "./src/hotkeys";
      export { subscribeToasts } from "./src/toast";
      export { consumeMainChatPrefill, subscribeMainChatPrefill } from "./src/main-chat-prefill";
      export { navigateToProjectDestination } from "./src/project-route";
      export { subscribeRightPaneModuleRequest } from "./src/right-pane";
      export { requestAdvancedFlowOpen } from "./src/advanced-flow-gate";
      export { default as ProjectAssistantHost } from "./src/components/ProjectAssistantHost";
      export { default as ConsultHost } from "./src/components/ConsultHost";
      export { default as ResearchAdvancedFlowGate, openAdvancedProjectFlowSettings } from "./src/components/ResearchAdvancedFlowGate";
      export { default as ProjectAgentsView } from "./src/components/ProjectAgentsView";
      export { default as WorkspaceFlowStrip } from "./src/components/WorkspaceFlowStrip";
      import { useAppStore } from "./src/store";
      import { sanitizeDeskPaneIds } from "./src/collab-desk";
      import { computeSpaceLayout } from "./src/space-layout";
      import CollabMenuButton from "./src/components/CollabMenuButton";
      import ConsultPage from "./src/pages/ConsultPage";
      import { useCollabDesk } from "./src/components/useCollabDesk";

      export function ConsultToReviewBench({ projectRoot }) {
        const page = useAppStore((s) => s.page);
        const [tabs, setTabs] = useState([
          {
            id: "tab-main",
            initialCwd: projectRoot,
            initialAgentId: "claude-code",
            initialTitle: "研究主对话",
            initialModel: "claude-sonnet-4-6",
            permission: "write_tree",
            reuseKey: "project-main:" + projectRoot.toLowerCase(),
          },
        ]);
        const [activeId, setActiveId] = useState("tab-main");
        const [extraPaneIds, setExtraPaneIds] = useState([]);
        const [focusedPaneId, setFocusedPaneId] = useState(null);
        const [launcherOpen, setLauncherOpen] = useState(false);
        const tabSeqRef = useRef(1);
        const statuses = useMemo(
          () => ({ "tab-main": { cwd: projectRoot, title: "研究主对话", agentId: "claude-code", running: true, runId: "run-main" } }),
          [projectRoot],
        );
        const sessionByTab = useMemo(() => ({ "tab-main": { agentId: "claude-code", conv: [] } }), []);
        const visiblePaneIds = useMemo(
          () => sanitizeDeskPaneIds(activeId, extraPaneIds, new Set(tabs.map((t) => t.id))),
          [activeId, extraPaneIds, tabs],
        );
        const focusedId = focusedPaneId && visiblePaneIds.includes(focusedPaneId) ? focusedPaneId : activeId;

        const addTab = (init) => {
          tabSeqRef.current += 1;
          const id = "tab-rev-" + tabSeqRef.current;
          setTabs((prev) => [
            ...prev,
            {
              id,
              initialCwd: init?.cwd ?? projectRoot,
              initialAgentId: init?.agentId ?? "codex",
              initialTitle: init?.title ?? id,
              initialModel: init?.model ?? "gpt-5.4",
              permission: init?.permission ?? "discuss",
            },
          ]);
          setActiveId(id);
          return id;
        };

        const desk = useCollabDesk({
          activeId,
          focusedId,
          visiblePaneIds,
          tabs,
          statuses,
          sessionByTab,
          activeCwd: projectRoot,
          launcherOpen,
          onOpenLauncher: () => setLauncherOpen(true),
          onCloseLauncher: () => setLauncherOpen(false),
          onExitDesk: () => {
            setExtraPaneIds([]);
            setFocusedPaneId(null);
          },
          onInspectPaneBranch: () => {},
          addTab,
          setActiveId,
          setExtraPaneIds,
          setFocusedPaneId,
          setChatSurfaceForTabs: () => {},
          sendRawToTab: async () => null,
          prefillToTab: () => {},
          toast: () => {},
        });

        return (
          <div>
            <CollabMenuButton
              inCurrentScope={desk.inCurrentScope}
              visiblePaneCount={visiblePaneIds.length}
              memberCount={desk.memberPaneIds.length}
              maxVisiblePanes={
                computeSpaceLayout({
                  viewportWidth: 1440,
                  rightPaneOpen: true,
                  memberCount: Math.max(1, desk.memberPaneIds.length),
                }).maxVisiblePanes
              }
              reviewRecordCount={desk.reviewRecordCount}
              activeReviewStageLabel={desk.activeReviewStageLabel}
              legacyConsultCount={desk.legacyConsultCount}
              onOpenPrimaryAction={desk.openPrimaryActionModal}
              onOpenPresetsLauncher={() => setLauncherOpen(true)}
              onOpenReviewPanel={desk.openReviewPanel}
              onOpenConsultHistory={desk.openConsultHistory}
              onExitDesk={desk.requestExitDesk}
            />
            {desk.barNode}
            {desk.launcherNode}
            {page === "consult" && <ConsultPage />}
          </div>
        );
      }
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  loader: {
    ".css": "empty",
    ".png": "dataurl",
    ".svg": "empty",
    ".woff": "empty",
    ".woff2": "empty",
    ".ttf": "empty",
  },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "stub-tauri-and-assets",
      setup(b) {
        b.onResolve(
          { filter: /^@tauri-apps\/(api|plugin-)/ },
          (args) => ({ path: args.path, namespace: "tauri-stub" }),
        );
        b.onLoad({ filter: /.*/, namespace: "tauri-stub" }, () => ({
          contents: TAURI_STUB,
          loader: "js",
        }));
        b.onResolve({ filter: /^monaco-editor/ }, (args) => ({
          path: args.path,
          namespace: "monaco-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "monaco-stub" }, () => ({
          contents: "export const editor = {}; export const languages = {}; export default {};",
          loader: "js",
        }));
        b.onResolve({ filter: /\?(worker|url)$/ }, (args) => ({
          path: args.path,
          namespace: "asset-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "asset-stub" }, () => ({
          contents: 'export default "";',
          loader: "js",
        }));
        b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({
          path: args.path,
          namespace: "svg-raw",
        }));
        b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({
          contents: 'export default "<svg></svg>";',
          loader: "js",
        }));
      },
    },
  ],
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cachedMod: any = null;
function loadBundle() {
  if (cachedMod) return cachedMod;
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", compiledBundle.outputFiles[0].text);
  fn(req, mod, mod.exports);
  cachedMod = mod.exports;
  return cachedMod;
}

function setupDom() {
  const dom = new JSDOM(
    '<!doctype html><html><body><div class="ccode-app-main"><div id="root"></div></div><div id="ccode-assistant-dock"></div></body></html>',
    { url: "http://localhost/" },
  );
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [k, v] of Object.entries(globals)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  return {
    dom,
    cleanup() {
      dom.window.close();
      for (const [k, desc] of Object.entries(saved)) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
      delete (globalThis as Record<string, unknown>).__t19Invoke;
    },
  };
}

async function flushTicks(act: (fn: () => Promise<void>) => Promise<void>, count = 4) {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

test("A42-1 & A43：项目助手历史记录只读可查、桌面提问收归主对话（零付费独立问答）且手机/飞书/桌宠后台桥接完整运行", async () => {
  const { dom, cleanup } = setupDom();
  const tmpRoot = mkdtempSync(join(tmpdir(), "mesa-t19-assistant-"));
  const projectRoot = join(tmpRoot, "her-review");
  mkdirSync(join(projectRoot, ".ccode"), { recursive: true });

  const mod = loadBundle();
  const { createElement, act, createRoot, useAppStore, IS_WINDOWS, consumeMainChatPrefill, ProjectAssistantHost } = mod;

  let assistantChatCalls = 0;
  const bridgeCommands = new Set<string>();
  const projectDto = {
    id: "proj-her",
    name: "HER 碱性析氢综述",
    path: projectRoot,
    workMode: "research",
    hasPipeline: true,
    agentBindings: { "step:文献检索": "p-claude" },
  };

  (globalThis as Record<string, unknown>).__t19Invoke = async (cmd: string) => {
    bridgeCommands.add(cmd);
    if (cmd === "project_assistant_chat") {
      assistantChatCalls += 1;
      throw new Error("桌面只读历史与主对话路由下严禁触发独立 project_assistant_chat 付费调用");
    }
    if (cmd === "list_projects") return [projectDto];
    if (cmd === "list_dir") return [];
    if (cmd === "read_project_config") {
      return {
        exists: true,
        config: {
          topic: "碱性析氢催化剂综述",
          steps: [{ name: "文献检索" }, { name: "精读与笔记" }],
          rules: {},
        },
      };
    }
    if (cmd === "assistant_log_read") {
      return [
        {
          at: "2026-12-10T09:30:00.000Z",
          question: "目前检索步还差几篇全文？",
          answer: "已纳入 96 篇，其中 8 篇待获取全文；建议先核对高影响因子综述。",
          connection: "Claude Sonnet 4.6",
        },
        {
          at: "2026-12-10T10:15:00.000Z",
          question: "帮我安排补齐表格缺失测试时长",
          answer: "已起草派活单供你确认：\n\n:::work-order\ntarget: step 1\ntitle: 核对未报告测试时长样本\ngoal: 复查 4 篇未报告测试时长的文献原始附录\ndone: 更新 screening.md 备注列\n:::",
          connection: "Claude Sonnet 4.6",
        },
      ];
    }
    if (cmd === "assistant_project_brief") {
      return { lines: ["当前位于文献检索，8 篇全文待补"] };
    }
    if (cmd === "project_memory_for_ai") {
      return { text: "", included: 2, omitted: 0 };
    }
    if (cmd === "run_list") return [];
    if (cmd === "list_sessions") return [];
    return undefined;
  };

  useAppStore.setState({
    page: "workspaces",
    projectPaths: [projectRoot],
    projectKinds: { [projectRoot.toLowerCase()]: "research" },
    profiles: [
      { id: "p-claude", name: "Claude 科研", agent: "claude-code", models: ["claude-sonnet-4-6"] },
    ],
    agents: [{ id: "claude-code", name: "Claude Code", installed: true }],
    sessions: [],
    assistantReq: null,
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(createElement(ProjectAssistantHost));
    });
    await flushTicks(act, 3);

    // A43：验证手机端（飞书、手机工作台）、桌宠与派活回音后台桥接均正常初始化
    assert.ok(
      bridgeCommands.has("assistant_open_dispatches") || bridgeCommands.has("feishu_status"),
      "ProjectAssistantHost 必须继续承载飞书/手机/回音后台巡检桥接",
    );

    // A42：从「历史助手记录与只读诊断」打开旧记录，问答与历史方案完整可读，且底部无付费聊天输入框
    await act(async () => {
      useAppStore.getState().openAssistantHistory(projectRoot);
    });
    await flushTicks(act, 5);

    const bodyText = dom.window.document.body.textContent ?? "";
    assert.ok(bodyText.includes("历史助手记录与只读诊断"), "应展示只读历史助手抽屉标题");
    assert.ok(bodyText.includes("目前检索步还差几篇全文？"), "旧问答问题应完整可读");
    assert.ok(bodyText.includes("已纳入 96 篇，其中 8 篇待获取全文"), "旧问答回答应完整可读");
    assert.ok(bodyText.includes("核对未报告测试时长样本"), "历史派活方案卡片应完整可读");
    const readonlyFooter = dom.window.document.querySelector('[data-testid="assistant-readonly-history-footer"]');
    assert.ok(readonlyFooter, "应渲染只读诊断与手机端保留说明底栏");

    const enterMainBtn = dom.window.document.querySelector(
      '[data-testid="assistant-readonly-enter-main-chat"]',
    ) as HTMLButtonElement | null;
    assert.ok(enterMainBtn, "应提供一键进入主对话提问按钮");
    await act(async () => {
      enterMainBtn!.click();
    });
    await flushTicks(act, 3);

    assert.equal(useAppStore.getState().assistantReq, null, "进入主对话后应关闭只读历史抽屉");
    assert.equal(useAppStore.getState().page, "terminal", "应跳转到主对话所在运行页");
    assert.equal(assistantChatCalls, 0, "查阅历史与跳转主对话全程不得触发付费 project_assistant_chat");

    // A42：桌面报错「问问为什么」等调用 openAssistant 时，直接预填进主对话输入框而不弹独立付费面板
    await act(async () => {
      useAppStore.getState().setPage("workspaces");
      useAppStore.getState().openAssistant(projectRoot, "为什么核验脚本退出码为 1？", {
        title: "核验失败",
        detail: "cite_check.py 提示缺失 2 个 bibKey",
      });
    });
    await flushTicks(act, 3);

    assert.equal(useAppStore.getState().assistantReq, null, "桌面 openAssistant 不应再打开独立助手抽屉");
    assert.equal(useAppStore.getState().page, "terminal", "桌面 openAssistant 应路由至主对话");
    const prefilled = consumeMainChatPrefill(projectRoot, IS_WINDOWS);
    assert.ok(prefilled && prefilled.includes("为什么核验脚本退出码为 1？"), "诊断问题应预填至主对话草稿");
    assert.ok(prefilled && prefilled.includes("cite_check.py 提示缺失 2 个 bibKey"), "诊断上下文应一并带入主对话草稿");
    assert.equal(assistantChatCalls, 0, "桌面诊断路由全程 0 次 project_assistant_chat 调用");
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("A42-2：旧研讨发起请求自动转接至 T16 独立会审，且「协作 → 历史研讨记录」保留旧记录可读与带回任务书", async () => {
  const { dom, cleanup } = setupDom();
  const tmpRoot = mkdtempSync(join(tmpdir(), "mesa-t19-consult-"));
  const projectRoot = join(tmpRoot, "catalyst-project");
  mkdirSync(join(projectRoot, "papers"), { recursive: true });
  writeFileSync(join(projectRoot, "papers", "screening.md"), "# 检索筛选记录\n", "utf8");

  const mod = loadBundle();
  const { createElement, act, createRoot, useAppStore, ConsultHost, ConsultToReviewBench } = mod;

  let retiredConsultCreateCalls = 0;
  const legacyConsultRecord = {
    meta: {
      id: "c-legacy-01",
      title: "1208|研究|高熵合金对照纳入边界",
      titleSource: "auto",
      createdAt: "2026-12-08T14:00:00Z",
      question: "高熵合金催化剂是否应纳入本次碱性 HER 主表？",
      materials: [{ path: "papers/screening.md", range: "", kind: "" }],
      members: [
        { id: "m1", name: "Claude", family: "anthropic", agent: "claude-code", profileId: "p-claude", model: "claude-sonnet-4-6", canReadProject: true, seesImages: false },
        { id: "m2", name: "GPT", family: "openai", agent: "codex", profileId: "p-codex", model: "gpt-5.4", canReadProject: true, seesImages: false },
      ],
      crossRounds: 1,
      relayLimit: 2,
      step: "文献检索",
    },
    messages: [
      {
        id: "msg-1",
        at: "2026-12-08T14:01:00Z",
        role: "member",
        member: "m1",
        phase: "r1",
        round: 1,
        text: "建议单列附表而不混入双金属主表。\n结论：高熵合金单列附表，避免机理主表混杂多活性位点体系\n依据：papers/screening.md\n没把握：无",
        conclusion: "高熵合金单列附表，避免机理主表混杂多活性位点体系",
        refs: [{ raw: "papers/screening.md", path: "papers/screening.md", loc: "", state: "ok" }],
        unsure: "无",
        pass: false,
        status: "ok",
        error: null,
        mentions: [],
        costUsd: 0.02,
        durationMs: 1200,
      },
      {
        id: "msg-2",
        at: "2026-12-08T14:01:20Z",
        role: "member",
        member: "m2",
        phase: "r1",
        round: 1,
        text: "同意作为边界体系单独讨论。\n结论：仅在机制展望节引用代表性高熵体系，不进定量过电位主表\n依据：papers/screening.md\n没把握：无",
        conclusion: "仅在机制展望节引用代表性高熵体系，不进定量过电位主表",
        refs: [{ raw: "papers/screening.md", path: "papers/screening.md", loc: "", state: "ok" }],
        unsure: "无",
        pass: false,
        status: "ok",
        error: null,
        mentions: [],
        costUsd: 0.02,
        durationMs: 1300,
      },
    ],
  };

  (globalThis as Record<string, unknown>).__t19Invoke = async (cmd: string) => {
    if (cmd === "consult_create" || cmd === "consult_cost_stats") {
      retiredConsultCreateCalls += 1;
      throw new Error(`已退役命令 ${cmd} 不得再被调用`);
    }
    if (cmd === "list_projects") {
      return [{ id: "proj-cat", name: "催化剂对比综述", path: projectRoot, workMode: "research", hasPipeline: true }];
    }
    if (cmd === "list_dir") return [];
    if (cmd === "read_project_config") {
      return {
        exists: true,
        config: {
          topic: "催化剂对比综述",
          steps: [{ name: "文献检索", prompt: "执行检索" }, { name: "精读与笔记", prompt: "精读文献" }],
          rules: {},
        },
      };
    }
    if (cmd === "consult_list") {
      return [
        {
          id: "c-legacy-01",
          projectRoot,
          title: legacyConsultRecord.meta.title,
          members: legacyConsultRecord.meta.members,
          createdAt: legacyConsultRecord.meta.createdAt,
          updatedAt: "2026-12-08T14:02:00Z",
          messageCount: 2,
          busy: false,
          step: "文献检索",
        },
      ];
    }
    if (cmd === "consult_read") return { consult: legacyConsultRecord, running: [], busy: false };
    if (cmd === "independent_review_list") return [];
    if (cmd === "unified_delivery_list") return [];
    if (cmd === "search_files") return ["papers/screening.md"];
    if (cmd === "run_list") return [];
    if (cmd === "list_sessions") return [];
    return undefined;
  };

  useAppStore.setState({
    page: "terminal",
    projectPaths: [projectRoot],
    projectKinds: { [projectRoot.toLowerCase()]: "research" },
    profiles: [
      { id: "p-claude", name: "Claude", agent: "claude-code", models: ["claude-sonnet-4-6"] },
      { id: "p-codex", name: "Codex", agent: "codex", models: ["gpt-5.4"] },
      { id: "p-kimi", name: "Kimi", agent: "kimi", models: ["kimi-k2.5"] },
    ],
    agents: [
      { id: "claude-code", name: "Claude Code", installed: true },
      { id: "codex", name: "Codex", installed: true },
      { id: "kimi", name: "Kimi Code", installed: true },
    ],
    consultReq: null,
    consultOpen: null,
    discussCarryReq: null,
  });

  const projectCfg = {
    topic: "催化剂对比综述",
    steps: [{ name: "文献检索", prompt: "执行检索" }, { name: "精读与笔记", prompt: "精读文献" }],
    rules: {},
  };

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(ConsultHost),
          createElement(ConsultToReviewBench, { projectRoot }),
        ),
      );
    });
    await flushTicks(act, 4);

    // 1. 触发遗留 openConsult 请求：应自动拉起 T16 独立会审弹窗并预填问题、材料与目标步骤
    await act(async () => {
      useAppStore.getState().openConsult({
        projectRoot,
        question: "检索式是否遗漏双原子位点对照文献？",
        step: "文献检索",
        materials: [{ path: "papers/screening.md", range: "1-20" }],
      });
    });
    await flushTicks(act, 5);

    assert.equal(retiredConsultCreateCalls, 0, "不得调用已退役的 consult_create / consult_cost_stats");
    assert.equal(useAppStore.getState().consultReq, null, "ConsultHost 应消费并清空 consultReq");
    const questionInput = dom.window.document.querySelector(
      "[data-review-question-input='1']",
    ) as HTMLTextAreaElement | null;
    assert.ok(questionInput, "应自动拉起 T16 独立会审配置弹窗");
    assert.equal(questionInput!.value, "检索式是否遗漏双原子位点对照文献？", "独立会审弹窗应预填原请求问题");
    const targetStepSelect = dom.window.document.querySelector(
      "[data-review-target-step-select='1']",
    ) as HTMLSelectElement | null;
    assert.equal(targetStepSelect?.value, "文献检索", "独立会审弹窗应预选对应步骤任务书");
    assert.ok(
      (dom.window.document.body.textContent ?? "").includes("papers/screening.md"),
      "预填材料应带入独立会审共享材料区",
    );

    // 关闭独立会审弹窗，测试「协作 → 历史研讨记录」只读回看与带回任务书
    const cancelModalBtn = Array.from(dom.window.document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "取消",
    );
    assert.ok(cancelModalBtn, "独立会审弹窗应有取消按钮");
    await act(async () => {
      cancelModalBtn!.click();
    });
    await flushTicks(act, 2);

    const collabTrigger = dom.window.document.querySelector(
      "[data-desk-open-btn='1']",
    ) as HTMLButtonElement | null;
    assert.ok(collabTrigger, "应渲染顶栏协作按钮");
    await act(async () => {
      collabTrigger!.click();
    });
    await flushTicks(act, 2);

    const historyEntry = dom.window.document.querySelector(
      "[data-collab-open-consult-history='1']",
    ) as HTMLButtonElement | null;
    assert.ok(historyEntry, "协作菜单次级应提供「历史研讨记录」入口");
    await act(async () => {
      historyEntry!.click();
    });
    await flushTicks(act, 3);

    const openLegacyBtn = dom.window.document.querySelector(
      "[data-open-legacy-consult='c-legacy-01']",
    ) as HTMLButtonElement | null;
    assert.ok(openLegacyBtn, "历史研讨记录弹窗应列出既有 .ccode/consults 记录");
    await act(async () => {
      openLegacyBtn!.click();
    });
    await flushTicks(act, 4);

    assert.equal(useAppStore.getState().page, "consult", "点击历史研讨应打开只读回放页");
    const consultText = dom.window.document.body.textContent ?? "";
    assert.ok(consultText.includes("高熵合金单列附表"), "历史研讨第一家结论应完整可读");
    assert.ok(consultText.includes("仅在机制展望节引用代表性高熵体系"), "历史研讨第二家结论应完整可读");

    // 点击「带回商量」应路由回 terminal 主对话 + 右栏任务书，不再切回旧 workspaces 流程页
    const carryBtn = Array.from(dom.window.document.querySelectorAll("button")).find(
      (b) => (b.getAttribute("aria-label") ?? "").includes("带回商量") || (b.textContent ?? "").includes("带回商量"),
    );
    assert.ok(carryBtn, "历史研讨记录应保留「带回商量」动作");
    await act(async () => {
      carryBtn!.click();
    });
    await flushTicks(act, 4);

    assert.equal(useAppStore.getState().page, "terminal", "历史研讨带回结论应直达主对话而非旧流程页");
    assert.equal(
      useAppStore.getState().discussCarryReq?.stepName,
      "文献检索",
      "应向主对话右栏任务书写入对应步骤的结论带回请求",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("A42-3：高级流程编辑按需可达，且旧深链指向缺失目录或已删步骤时明确说明、零静默建空项目", async () => {
  const { dom, cleanup } = setupDom();
  const tmpRoot = mkdtempSync(join(tmpdir(), "mesa-t19-route-"));
  const existingDir = join(tmpRoot, "real-research-proj");
  const missingDir = join(tmpRoot, "moved-away-proj");
  mkdirSync(existingDir, { recursive: true });

  const mod = loadBundle();
  const {
    createElement,
    act,
    createRoot,
    useAppStore,
    IS_WINDOWS,
    subscribeToasts,
    navigateToProjectDestination,
    subscribeRightPaneModuleRequest,
    requestAdvancedFlowOpen,
    ResearchAdvancedFlowGate,
  } = mod;

  const toasts: string[] = [];
  const unsubToast = subscribeToasts((item: { message: string }) => {
    toasts.push(item.message);
  });
  const requestedModules: string[] = [];
  const unsubPane = subscribeRightPaneModuleRequest((m: string) => {
    requestedModules.push(m);
  });

  let terminalCreateCalls = 0;
  (globalThis as Record<string, unknown>).__t19Invoke = async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "pty_spawn" || cmd === "chat_channel_start") {
      terminalCreateCalls += 1;
    }
    if (cmd === "list_projects") {
      return [
        { id: "p-1", name: "在位综述项目", path: existingDir, workMode: "research", hasPipeline: true },
        { id: "p-2", name: "已移走项目", path: missingDir, workMode: "research", hasPipeline: true },
      ];
    }
    if (cmd === "list_dir") {
      const target = String(args?.path ?? "");
      if (!existsSync(target)) throw new Error("ENOENT: directory not found");
      return [];
    }
    if (cmd === "read_project_config") {
      return {
        exists: true,
        config: {
          topic: "在位综述项目",
          steps: [{ name: "文献检索" }, { name: "精读与笔记" }],
          rules: {},
        },
      };
    }
    if (cmd === "run_list") return [];
    if (cmd === "list_sessions") return [];
    return undefined;
  };

  useAppStore.setState({
    page: "terminal",
    projectPaths: [existingDir, missingDir],
    projectKinds: {
      [existingDir.toLowerCase()]: "research",
      [missingDir.toLowerCase()]: "research",
    },
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(
          ResearchAdvancedFlowGate,
          { projectPath: existingDir, projectName: "在位综述项目" },
          createElement("div", { "data-testid": "inner-advanced-stepper" }, "高级步骤与交付合同编辑器"),
        ),
      );
    });
    await flushTicks(act, 2);

    // 默认折叠步进器，仅展示主对话工作空间入口卡
    assert.equal(
      dom.window.document.querySelector('[data-testid="inner-advanced-stepper"]'),
      null,
      "日常默认不得直接铺开整页步进器",
    );
    assert.ok(
      dom.window.document.querySelector('[data-testid="gate-open-main-chat"]'),
      "应展示进入主对话主按钮",
    );

    // 模拟从主对话「更多（⋯）→ 高级流程与项目设置」发出展开请求
    await act(async () => {
      requestAdvancedFlowOpen(existingDir, IS_WINDOWS);
    });
    await flushTicks(act, 2);

    assert.ok(
      dom.window.document.querySelector('[data-testid="inner-advanced-stepper"]'),
      "触发高级流程编辑请求后应自动展开原流程步骤与交付合同编辑器",
    );

    // 旧深链指向已移走目录：明确提示重新定位，绝不新建目录、绝不静默建空白主对话
    const missingPlan = await navigateToProjectDestination({
      projectRoot: missingDir,
      focus: "overview",
    });
    assert.equal(missingPlan.kind, "missing_project");
    assert.equal(existsSync(missingDir), false, "严禁在磁盘上静默创建缺失目录");
    assert.equal(terminalCreateCalls, 0, "缺失目录跳转不得启动任何空白会话进程");
    assert.ok(
      toasts.some((m) => m.includes("找不到项目目录") && m.includes("未自动新建同名项目")),
      "应向用户清晰说明目录缺失且不自动建空项目",
    );

    // 旧深链指向已删除步骤：回退到主对话 + 项目概览并说明缺失步骤名
    const deletedStepPlan = await navigateToProjectDestination({
      projectRoot: existingDir,
      focus: "step",
      stepName: "已删的旧实验步",
    });
    assert.equal(deletedStepPlan.kind, "open_main_chat");
    if (deletedStepPlan.kind === "open_main_chat") {
      assert.equal(deletedStepPlan.rightPaneModule, "overview");
      assert.ok(deletedStepPlan.missingTargetNotice?.includes("已删的旧实验步"));
    }
    assert.ok(requestedModules.includes("overview"), "步骤缺失时应安全落回项目概览右栏");
  } finally {
    unsubToast();
    unsubPane();
    await act(async () => {
      root.unmount();
    });
    cleanup();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("A43：任务级偏好保留 step:<步骤名> 绑定与每日 3 单上限，编程/普通目标项目保留原工作面，科研长作业常态无横条且有任务时直达右栏后台任务", async () => {
  // 1. 纯逻辑核对：科研隐藏独立文件页签并改称「任务偏好」，编程与办公页签与跳转零损失
  assert.deepEqual(projectSurfaceTabsForMode("research"), ["tasks", "schedules", "agents"]);
  assert.equal(normalizeProjectSurfaceTab("files", "research"), "tasks");
  assert.equal(PROJECT_AGENTS_LABEL, "任务偏好");
  assert.equal(projectTaskLabel("research"), "高级流程");
  assert.equal(projectTaskLabel("coding"), "编程");
  assert.equal(projectTaskLabel("office"), "目标");
  assert.deepEqual(projectSurfaceTabsForMode("coding"), ["tasks", "files", "schedules", "agents"]);
  assert.deepEqual(projectSurfaceTabsForMode("office"), ["tasks", "files", "schedules", "agents"]);

  const codingPlan = planProjectDestination({
    projectRoot: "/repo/code-app",
    focus: "schedules",
    project: { id: "c-1", path: "/repo/code-app", name: "CodeApp", workMode: "coding", hasPipeline: false } as never,
    dirExists: true,
    steps: [],
    isWindows: false,
  });
  assert.equal(codingPlan.kind, "open_manage_page");
  if (codingPlan.kind === "open_manage_page") {
    assert.equal(codingPlan.surfaceTab, "schedules", "编程项目定时跳转保持原项目管理定时页无损失");
  }

  const officePlan = planProjectDestination({
    projectRoot: "/work/office-goals",
    focus: "goal",
    taskId: "goal-42",
    project: { id: "o-1", path: "/work/office-goals", name: "组会周报", workMode: "office", hasPipeline: false } as never,
    dirExists: true,
    steps: [],
    isWindows: false,
  });
  assert.equal(officePlan.kind, "open_manage_page");
  if (officePlan.kind === "open_manage_page") {
    assert.equal(officePlan.taskId, "goal-42", "普通目标项目跳转保持直达具体目标详情");
  }

  // 2. 组件核对：ProjectAgentsView 保留 step:<步骤名> 模型绑定与每日上限，WorkspaceFlowStrip 常态零横条、活跃长作业一键开右栏后台任务
  const { dom, cleanup } = setupDom();
  const projectRoot = "/projects/her-review";
  const mod = loadBundle();
  const { createElement, act, createRoot, useAppStore, ProjectAgentsView, WorkspaceFlowStrip } = mod;

  let activeHostJobs: Array<Record<string, unknown>> = [];
  let openedTasksPane = 0;

  (globalThis as Record<string, unknown>).__t19Invoke = async (cmd: string) => {
    if (cmd === "list_projects") {
      return [
        {
          id: "proj-her",
          name: "HER 综述",
          path: projectRoot,
          workMode: "research",
          hasPipeline: true,
          agentBindings: {
            "step:文献检索": "p-claude",
            "step:精读与笔记": "p-codex",
          },
        },
      ];
    }
    if (cmd === "read_project_config") {
      return {
        exists: true,
        config: {
          steps: [{ name: "文献检索" }, { name: "精读与笔记" }],
        },
        warnings: [],
      };
    }
    if (cmd === "delegation_read") {
      return {
        enabled: true,
        dailyCap: 3,
        rules: [{ fromStep: "精读与笔记", toStep: "文献检索", kind: "supplement", autoApprove: true }],
      };
    }
    if (cmd === "host_job_list") return activeHostJobs;
    if (cmd === "recovery_ticket_list") return [];
    if (cmd === "assess_writer_isolation") {
      return { tier: "isolated_readonly", requiresManualAck: false, summary: "只读隔离正常" };
    }
    return undefined;
  };

  useAppStore.setState({
    page: "workspaces",
    profiles: [
      { id: "p-claude", name: "Claude 检索连接", agent: "claude-code", models: ["claude-sonnet-4-6"] },
      { id: "p-codex", name: "Codex 精读连接", agent: "codex", models: ["gpt-5.4"] },
    ],
    settings: { hiddenProfiles: [] } as never,
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(ProjectAgentsView, {
            project: {
              id: "proj-her",
              name: "HER 综述",
              path: projectRoot,
              workMode: "research",
              hasPipeline: true,
              defaultAgent: "claude-code",
              defaultProfiles: { "claude-code": "p-claude", codex: "p-codex" },
              taskBindings: {
                "step:文献检索": { profile: "p-claude", model: "claude-sonnet-4-6" },
                "step:精读与笔记": { profile: "p-codex", model: "gpt-5.4" },
              },
            },
            onProjectChanged: () => {},
            onError: () => {},
            onOpenGoals: () => {},
          }),
          createElement("div", { id: "strip-idle-mount" },
            createElement(WorkspaceFlowStrip, {
              cwd: projectRoot,
              turnCount: 3,
              onOpenSignoff: () => {},
              onOpenDesk: () => {},
              onOpenTasks: () => {
                openedTasksPane += 1;
              },
              onPrefillPrompt: () => {},
            }),
          ),
        ),
      );
    });
    await flushTicks(act, 4);

    const agentsText = dom.window.document.body.textContent ?? "";
    assert.ok(agentsText.includes("任务级偏好"), "科研步骤绑定区应更新为「任务级偏好」");
    assert.ok(agentsText.includes("文献检索") && agentsText.includes("Claude 检索连接"), "step:文献检索 绑定槽必须原样保留生效");
    assert.ok(agentsText.includes("精读与笔记") && agentsText.includes("Codex 精读连接"), "step:精读与笔记 绑定槽必须原样保留生效");

    const stripIdleMount = dom.window.document.getElementById("strip-idle-mount")!;
    assert.equal(stripIdleMount.textContent?.trim() ?? "", "", "科研项目无长作业/限流异常时顶部应完全收起无常驻工作指引");

    // 注入一条运行中的本机长作业，挂载新实例验证单行提醒与直达右栏「后台任务」
    activeHostJobs = [
      {
        jobId: "job-dft-1",
        generation: 1,
        label: "DFT 吸附能批处理",
        command: "python run_dft.py",
        subpath: "calc/dft",
        state: "running",
        pid: 4242,
        startedAt: "2026-12-16T08:00:00Z",
      },
    ];
    await act(async () => {
      root.render(
        createElement("div", { id: "strip-active-mount" },
          createElement(WorkspaceFlowStrip, {
            key: "active-strip",
            cwd: projectRoot,
            turnCount: 3,
            onOpenSignoff: () => {},
            onOpenDesk: () => {},
            onOpenTasks: () => {
              openedTasksPane += 1;
            },
            onPrefillPrompt: () => {},
          }),
        ),
      );
    });
    await flushTicks(act, 4);

    const stripActiveMount = dom.window.document.getElementById("strip-active-mount")!;
    const alertBtn = stripActiveMount.querySelector("button");
    assert.ok(alertBtn, "本机长作业运行中时应在顶部出现单行可点提示");
    await act(async () => {
      alertBtn!.click();
    });
    assert.equal(openedTasksPane, 1, "点击顶部单行长作业提示应直达右栏「后台任务」");
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});
