/**
 * R3 T14b 主对话换模型「带着项目进展接续」与交接逐项勾选验收测试
 * （对应 docs/design-research-main-chat.md §04 S13、§05「项目主对话的长期连续性」、§11 A31）：
 * - A31 完整链路：
 *   1. 桩出科研项目：已确认知识 2 条（含 1 条「已定」决定及来源版本）、待重新确认 1 条、T13 正式版本、2 份资料、未确认推测 1 条；
 *   2. 在主对话问进度：`loadProjectContextPack`（及 `main_chat_project_context`）引用已确认记录与正式版本，待重新确认显式单列；
 *   3. 发起换模型：主对话原地弹出「带着项目进展接续」预览面板，列出 1–8 类条目（默认勾 1–7 类、不勾第 8 类并标「不会写进长期知识」），手动取消勾选其中 1 份资料；
 *   4. 确认后：`relay_prepare` 收到的 `projectHandoff.includeIds` 不含该资料与未确认推测（且不含任何前端正文），落盘交接简报与接力抬头中均零出现该资料；
 *   5. 新会话启动成功：主指向切换为新会话，时间线顶部渲染接力卡，点击「查看原对话」打开前序旧会话；
 *   6. 再问上次决定：交接正文包含那条「已定」研究决定的完整原文与确认来源，「待重新确认」单列不当结论；
 * - 失败回退与取消：
 *   1. 桩出新会话启动失败 → 标签回到原会话，主对话指向仍是旧会话，已写交接简报文件保留供重试但未 `relay_attach`；
 *   2. 预览面板点「取消」 → `relay_prepare` 0 次调用、零写文件，原会话不变；
 * - 非科研项目与普通聊天回归：
 *   编程项目、非 `project-main:` 普通子会话、随手聊发起换模型 → 不出交接预览面板，`relay_prepare` 参数不含 `projectHandoff` 键，与改动前完全一致。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { composeRelayPrompt, type RelayTarget } from "../src/chat-relay.ts";
import {
  buildRelayPrepareInvokeArgs,
  buildSelectedHandoffRequest,
  computeDefaultHandoffCheckedIds,
  groupHandoffItemsByCategory,
  HYPOTHESIS_BADGE_TEXT,
  isResearchMainChatForHandoff,
  setCategoryHandoffCheckedIds,
  toggleHandoffItemId,
  type MainChatHandoffItemDto,
  type ProjectHandoffRequestDto,
  type RelaySourceDto,
} from "../src/main-chat-handoff.ts";
import { decideProjectMainAction, projectMainReuseKey } from "../src/quick-chat.ts";
import type { RelayPickState } from "../src/terminal-view-types.ts";
import type { ChatMessageDto, ProfileDto, ProjectDto, RunDto, SessionMetaDto } from "../src/types.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t14bInvoke === "function") {
      const res = await globalThis.__t14bInvoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/u";
    if (cmd === "research_profile_context") return "";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "workspace_env_for") return [];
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
      export { createElement, act, useState } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      export { default as ChatSurface } from "./src/components/ChatSurface";
      export { loadProjectContextPack } from "./src/project-context-load";
      export { buildRelayPrepareInvokeArgs } from "./src/main-chat-handoff";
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
      name: "t14b-test-boundaries",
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
    __t14bInvoke: invokeImpl,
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
    join(process.cwd(), "t14b-handoff-ui.bundle.cjs"),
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
    root,
    act,
    flush,
    createElement: mod.exports.createElement,
    useState: mod.exports.useState,
    useAppStore: mod.exports.useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    loadProjectContextPack: mod.exports.loadProjectContextPack as (
      input: Record<string, unknown>,
    ) => Promise<string>,
    buildRelayPrepareInvokeArgs: mod.exports.buildRelayPrepareInvokeArgs as typeof buildRelayPrepareInvokeArgs,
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

function makeTextMsg(role: "user" | "assistant", text: string, id: string): ChatMessageDto {
  return {
    id,
    role,
    timestamp: "2026-12-16T08:00:00Z",
    blocks: [{ kind: "text", text }],
  };
}

function makeProfiles(): ProfileDto[] {
  return [
    {
      id: "prof-claude",
      name: "Claude 科研连接",
      agent: "claude-code",
      accountType: "api_key",
      baseUrl: "https://api.example.com",
      models: ["claude-sonnet-4-5"],
      hasKey: true,
      env: {},
      extraArgs: [],
    },
    {
      id: "prof-codex",
      name: "Codex 科研连接",
      agent: "codex",
      accountType: "api_key",
      baseUrl: "https://api.example.com",
      models: ["gpt-5.4"],
      hasKey: true,
      env: {},
      extraArgs: [],
    },
  ];
}

function buildA31HandoffFixture(projectRoot: string) {
  const source: RelaySourceDto = {
    agent: "claude-code",
    sessionId: "sess-claude-old",
    filePath: join(projectRoot, "claude-old.jsonl"),
    cwd: projectRoot,
    title: "碱性电解水析氢综述",
  };
  writeFileSync(source.filePath, "{\"role\":\"user\"}\n", "utf8");

  const items: Array<MainChatHandoffItemDto & { md: string }> = [
    {
      id: "goal:topic",
      category: "confirmed_goals",
      categoryLabel: "已确认的项目目标与限定条件",
      title: "研究课题目标",
      summary: "碱性电解水非贵金属催化剂长期稳定性综述",
      sourceNote: "来源：.ccode/project.toml 课题设定",
      defaultChecked: true,
      md: "- **研究课题目标**：碱性电解水非贵金属催化剂长期稳定性综述（来源：`.ccode/project.toml`）",
    },
    {
      id: "goal:memory:mem-decided-1",
      category: "confirmed_goals",
      categoryLabel: "已确认的项目目标与限定条件",
      title: "已定研究决定",
      summary: "只纳入工业级电流密度（≥500 mA/cm²）且稳定性时长 ≥100 h 的实验研究",
      sourceNote: "依据：检索范围讨论人工拍板 · 版本：lit-search:v1 · 记录 ID：mem-decided-1",
      defaultChecked: true,
      badge: "已定",
      md: "- **[已定]** 只纳入工业级电流密度（≥500 mA/cm²）且稳定性时长 ≥100 h 的实验研究\n  - 来源与凭据：依据：检索范围讨论人工拍板 · 版本：lit-search:v1 · 记录 ID：mem-decided-1",
    },
    {
      id: "goal:memory:mem-confirmed-2",
      category: "confirmed_goals",
      categoryLabel: "已确认的项目目标与限定条件",
      title: "已确认知识（已确认 · 文献检索）",
      summary: "对比基准固定采用商业 Pt/C 与 RuO2",
      sourceNote: "依据：验收时人工确认 · 记录 ID：mem-confirmed-2",
      defaultChecked: true,
      md: "- **[已确认 · 文献检索]** 对比基准固定采用商业 Pt/C 与 RuO2\n  - 来源与凭据：依据：验收时人工确认 · 记录 ID：mem-confirmed-2",
    },
    {
      id: "task:step:lit-search",
      category: "current_tasks",
      categoryLabel: "当前任务与正式版本",
      title: "第 1 步 · 文献检索与筛选",
      summary: "状态：已保存｜正式版本：v1（正式版本已保存 104 篇，其中 102 篇有全文，2 篇仅允许按摘要使用）",
      sourceNote: "工作区标识：lit-search",
      defaultChecked: true,
      badge: "正式版本 v1",
      md: "- **第 1 步「文献检索与筛选」**（工作区 `lit-search`）：状态：已保存｜正式版本：v1（104 篇，102 篇全文，2 篇仅摘要）",
    },
    {
      id: "resource:cfg:public-bench",
      category: "resources",
      categoryLabel: "可引用资料",
      title: "公开析氢基准数据集（papers/public-her-benchmark.csv）",
      summary: "类型：data · 只读资料 · 备注：可共享基准表",
      sourceNote: "来源：项目登记资料（.ccode/project.toml）",
      defaultChecked: true,
      badge: "只读",
      md: "- **资料「公开析氢基准数据集」**｜路径：`papers/public-her-benchmark.csv`",
    },
    {
      id: "resource:cfg:embargo-secret",
      category: "resources",
      categoryLabel: "可引用资料",
      title: "课题组未发表保密手稿（papers/embargo-secret-991.pdf）",
      summary: "类型：paper · 只读资料 · 备注：禁用共享手稿991",
      sourceNote: "来源：项目登记资料（.ccode/project.toml）",
      defaultChecked: true,
      badge: "只读",
      md: "- **资料「课题组未发表保密手稿」**｜路径：`papers/embargo-secret-991.pdf`｜禁用共享手稿991",
    },
    {
      id: "issue:stale_memory:mem-stale-1",
      category: "open_issues",
      categoryLabel: "未解决问题",
      title: "待重新确认的知识 · 早期初筛",
      summary: "早期初筛仅 42 篇的过期数字（来源文件已变化：papers/included.json；未重新确认前不当作有效结论）",
      sourceNote: "记录 ID：mem-stale-1 · 变化文件：papers/included.json",
      defaultChecked: true,
      badge: "待重新确认",
      md: "- **[待重新确认的知识 · 不得当作当前有效结论]** 原记录「早期初筛仅 42 篇的过期数字」（记录 ID：`mem-stale-1`）——依据文件 `papers/included.json` 已发生变化。",
    },
    {
      id: "forbid:rule:keep-existing",
      category: "forbidden_scope",
      categoryLabel: "禁止范围",
      title: "项目规则边界",
      summary: "不要改用户没让动的文件。",
      sourceNote: "来源：项目工作规则",
      defaultChecked: true,
      md: "- **项目规则**：不要改用户没让动的文件。",
    },
    {
      id: "session:source:claude-code:sess-claude-old",
      category: "related_sessions",
      categoryLabel: "相关会话链接",
      title: "前序主对话 · Claude Code",
      summary: "会话 sess-claude-old · 标题：碱性电解水析氢综述",
      defaultChecked: true,
      md: "- **前序主对话**：Claude Code（会话 `sess-claude-old`）",
    },
    {
      id: "dialogue:relay_brief",
      category: "prior_dialogue",
      categoryLabel: "上段对话摘要",
      title: "上段对话记录简报（共 2 轮）",
      summary: "Claude Code 做了 2 轮 · 最近一问：目前项目进度到哪了？",
      sourceNote: "来自 Claude Code（会话 sess-claude-old）",
      defaultChecked: true,
      md: "---\n\n# 〔Mesa 交接简报〕碱性电解水析氢综述\n\n## 用户原话\n> 目前项目进度到哪了？\n",
    },
    {
      id: "hypothesis:last_reply:sess-claude-old",
      category: "unconfirmed_hypotheses",
      categoryLabel: "未确认推测",
      title: "上段模型回复中的未确认推断与建议",
      summary: "模型推测高熵合金可能占纳入文献一半以上，尚未经核实确认",
      sourceNote: "来源：Claude Code 会话 sess-claude-old 最后一轮模型输出",
      defaultChecked: false,
      badge: HYPOTHESIS_BADGE_TEXT,
      md: `- **[未确认模型推断 · ${HYPOTHESIS_BADGE_TEXT}]** 模型推测高熵合金可能占纳入文献一半以上`,
    },
  ];

  const renderBriefOnBackend = (includeIds: readonly string[], briefName: string): string => {
    const set = new Set(includeIds);
    const chosen = items.filter((it) => set.has(it.id));
    const lines = [
      "# 〔Mesa 科研主对话交接简报〕碱性电解水析氢综述",
      "",
      ...chosen.map((c) => c.md),
    ];
    const text = lines.join("\n");
    const ccodeDir = join(projectRoot, ".ccode");
    mkdirSync(ccodeDir, { recursive: true });
    const fullPath = join(ccodeDir, briefName);
    writeFileSync(fullPath, text, "utf8");
    return fullPath;
  };

  return {
    source,
    items: items.map(({ md: _md, ...dto }) => dto),
    renderBriefOnBackend,
  };
}

test("纯逻辑契约：8 类分组、默认勾选 1–7 类不勾第 8 类、参数扩展向后兼容", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mesa-t14b-pure-"));
  try {
    const fx = buildA31HandoffFixture(tmp);
    const defaults = computeDefaultHandoffCheckedIds(fx.items);
    assert.ok(!defaults.includes("hypothesis:last_reply:sess-claude-old"), "第 8 类未确认推测默认绝不勾选");
    assert.ok(defaults.includes("goal:memory:mem-decided-1"), "已定决定默认勾选");
    assert.ok(defaults.includes("resource:cfg:public-bench"), "资料 1 默认勾选");
    assert.ok(defaults.includes("resource:cfg:embargo-secret"), "资料 2 初始默认勾选（由用户手动取消）");
    assert.ok(defaults.includes("dialogue:relay_brief"), "上段对话摘要默认勾选");

    const groups = groupHandoffItemsByCategory(fx.items);
    assert.equal(groups.length, 8);
    assert.equal(groups[7]!.spec.id, "unconfirmed_hypotheses");
    assert.equal(groups[7]!.spec.note, HYPOTHESIS_BADGE_TEXT);

    const toggled = toggleHandoffItemId(defaults, "resource:cfg:embargo-secret");
    assert.ok(!toggled.includes("resource:cfg:embargo-secret"));
    const req = buildSelectedHandoffRequest(tmp, fx.items, toggled);
    assert.ok(!req.includeIds.includes("resource:cfg:embargo-secret"));

    const clearedResources = setCategoryHandoffCheckedIds(
      defaults,
      fx.items.filter((i) => i.category === "resources"),
      false,
    );
    assert.ok(!clearedResources.includes("resource:cfg:public-bench"));
    assert.ok(!clearedResources.includes("resource:cfg:embargo-secret"));

    const target: RelayTarget = {
      agentId: "codex",
      profileId: "prof-codex",
      model: "gpt-5.4",
      mode: "new",
      resumeSession: null,
    };
    const legacyArgs = buildRelayPrepareInvokeArgs({
      source: fx.source,
      target,
      hasWords: true,
      projectHandoff: null,
    });
    assert.deepEqual(Object.keys(legacyArgs).sort(), [
      "allowSameAgent",
      "resumeSession",
      "source",
      "targetAgent",
      "withWords",
    ]);
    assert.equal("projectHandoff" in legacyArgs, false, "非科研主对话严禁附带 projectHandoff 字段");

    const researchArgs = buildRelayPrepareInvokeArgs({
      source: fx.source,
      target,
      hasWords: false,
      projectHandoff: req,
    });
    assert.equal(researchArgs.withWords, false);
    assert.deepEqual(researchArgs.projectHandoff, req);

    assert.equal(
      isResearchMainChatForHandoff({
        cwd: tmp,
        reuseKey: projectMainReuseKey(tmp),
        workMode: "research",
        hasRegisteredProject: true,
      }),
      true,
    );
    assert.equal(
      isResearchMainChatForHandoff({
        cwd: tmp,
        reuseKey: projectMainReuseKey(tmp),
        workMode: "coding",
        hasRegisteredProject: true,
      }),
      false,
    );
    assert.equal(
      isResearchMainChatForHandoff({
        cwd: tmp,
        reuseKey: "session:sub-1",
        workMode: "research",
        hasRegisteredProject: true,
      }),
      false,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("A31 UI 验收：问进度引确认记录 → 换模型逐项勾选排除禁用资料 → 接续后主指向切换、原对话可打开、上次决定可查", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mesa-t14b-a31-"));
  const fx = buildA31HandoffFixture(tmp);
  const reuseKey = projectMainReuseKey(tmp, process.platform === "win32");
  const project: ProjectDto = {
    id: "proj-a31",
    name: "非贵金属析氢综述",
    path: tmp,
    workMode: "research",
  };

  const relayPrepareCalls: Array<Record<string, unknown>> = [];
  let writtenBriefPath = "";
  let shouldFailNewLaunch = false;

  const runs: RunDto[] = [
    {
      id: "run-claude-1",
      projectRoot: tmp,
      taskKind: "chat",
      isolationPath: tmp,
      runtime: "pty",
      agent: "claude-code",
      profileId: "prof-claude",
      permission: "write_tree",
      reuseKey,
      sessionId: "sess-claude-old",
      internal: false,
      sentinel: false,
      createdAt: "2026-12-16T08:00:00Z",
      closedAt: null,
      status: "running",
      taskId: "",
      capabilities: {
        interactive: true,
        headless: false,
        structuredEvents: false,
        resumeById: true,
      },
    },
  ];

  const sessions: SessionMetaDto[] = [
    {
      agent: "claude-code",
      sessionId: "sess-claude-old",
      filePath: fx.source.filePath,
      projectPath: tmp,
      cwd: tmp,
      title: "碱性电解水析氢综述",
      alive: true,
      live: false,
      reader: false,
      titleByUser: false,
      updatedAt: "2026-12-16T08:10:00Z",
    },
  ];

  const ui = mountUiHarness(async (cmd, args) => {
    if (cmd === "list_projects") return [project];
    if (cmd === "read_project_config") {
      return {
        version: "v-cfg-1",
        warnings: [],
        config: {
          workMode: "research",
          topic: "碱性电解水非贵金属催化剂长期稳定性综述",
          settings: ["目标语言：英文", "去向：投期刊（ACS Catalysis）"],
          steps: [
            { name: "文献检索与筛选", workspaceName: "lit-search", prompt: "检索文献" },
            { name: "文献精读", workspaceName: "lit-notes", prompt: "精读文献" },
          ],
          resources: [
            { name: "公开析氢基准数据集", path: "papers/public-her-benchmark.csv", type: "data", readonly: true, note: "可共享基准表" },
            { name: "课题组未发表保密手稿", path: "papers/embargo-secret-991.pdf", type: "paper", readonly: true, note: "禁用共享手稿991" },
          ],
        },
      };
    }
    if (cmd === "read_project_memory") {
      return [
        "- 已定：只纳入工业级电流密度（≥500 mA/cm²）且稳定性时长 ≥100 h 的实验研究",
        "- 「文献检索与筛选」验收时记下：对比基准固定采用商业 Pt/C 与 RuO2",
        "- 待重新确认：另有 1 条知识的来源文件已变化（mem-stale-1），不得沿用为当前结论",
      ].join("\n");
    }
    if (cmd === "main_chat_project_context") {
      return [
        "## 本地项目进展与已确认记录（Mesa 权威事实）",
        "- 当前进展：已完成 1/2 步，第 1 步「文献检索与筛选」正式版本 v1 已保存",
        "### 流程步骤与正式版本",
        "- 第 1 步「文献检索与筛选」：已保存｜正式版本：v1（已保存 104 篇，其中 102 篇有全文，2 篇仅允许按摘要使用）",
        "### 已确认项目知识（有效记录）",
        "- 已定：只纳入工业级电流密度（≥500 mA/cm²）且稳定性时长 ≥100 h 的实验研究",
        "- 「文献检索与筛选」验收时记下：对比基准固定采用商业 Pt/C 与 RuO2",
        "### 待重新确认（来源文件已变化，不得直接当作当前有效结论）",
        "- [mem-stale-1] 早期初筛仅 42 篇的过期数字（变化文件：papers/included.json）",
      ].join("\n");
    }
    if (cmd === "main_chat_handoff_items") {
      return fx.items;
    }
    if (cmd === "relay_prepare") {
      relayPrepareCalls.push(args);
      const handoff = args.projectHandoff as ProjectHandoffRequestDto | undefined;
      const briefName = "handoff-20261216T090000Z-a31b.md";
      writtenBriefPath = fx.renderBriefOnBackend(
        handoff ? handoff.includeIds : fx.items.map((i) => i.id),
        briefName,
      );
      const withWords = Boolean(args.withWords);
      return {
        kind: "full",
        briefPath: writtenBriefPath,
        briefName,
        framing: `〔Mesa 接力〕这段对话之前由 Claude Code（会话 sess-claude-old）做，交接简报在 .ccode/${briefName}。${
          withWords
            ? "先读完它，再按 ---- 下面我这句话做；不要复述简报。"
            : "先读完它，再按简报接着做；不要复述简报。"
        }`,
        resumeSessionId: null,
        resumeProvider: null,
        summary: "交接简报：共 2 轮",
      };
    }
    if (cmd === "relay_segment") {
      return {
        parentAgent: "claude-code",
        parentSession: "sess-claude-old",
        parentTitle: "碱性电解水析氢综述",
        parentFile: fx.source.filePath,
        kind: "full",
        messages: [
          makeTextMsg("user", "目前项目进度到哪了？", "old-u1"),
          makeTextMsg("assistant", "第 1 步文献检索正式版本 v1 已保存 104 篇。", "old-a1"),
        ],
        moreBefore: false,
      };
    }
    return undefined;
  });

  try {
    ui.useAppStore.setState({
      profiles: makeProfiles(),
      sessions,
      openSessionReq: null,
      page: "terminal",
    });

    // --- 1. 在主对话问进度：上下文包引用确认记录、正式版本，且「待重新确认」显式单列 ---
    const pack = await ui.loadProjectContextPack({
      name: project.name,
      path: project.path,
      workMode: "research",
      kind: "session",
      reuseKey,
      agentId: "claude-code",
      native: true,
    });
    assert.ok(pack.includes("只纳入工业级电流密度（≥500 mA/cm²）且稳定性时长 ≥100 h 的实验研究"));
    assert.ok(pack.includes("正式版本：v1"));
    assert.ok(pack.includes("待重新确认"));
    assert.ok(pack.includes("mem-stale-1"));

    // --- 2. 挂载主对话宿主：发起换模型，预览面板列出 8 类条目，取消勾选保密资料 ---
    let activeTabState = {
      agentId: "claude-code",
      sessionId: "sess-claude-old",
      messages: [
        makeTextMsg("user", "目前项目进度到哪了？", "m-u1"),
        makeTextMsg("assistant", "第 1 步正式版本 v1 已保存 104 篇，有 2 条有效确认记录。", "m-a1"),
      ] as ChatMessageDto[],
      relayPick: {
        agentId: "codex",
        profileId: "prof-codex",
        model: "gpt-5.4",
        mode: "new",
        resumeSession: null,
      } as RelayTarget | null,
    };
    let rerenderHost: (() => void) | null = null;

    function MainChatHarness() {
      const [, setTick] = ui.useState(0);
      rerenderHost = () => setTick((n: number) => n + 1);
      const relayState: RelayPickState = {
        available: true,
        blocked: null,
        pick: activeTabState.relayPick,
        options: [],
        source: fx.source,
      };
      return ui.createElement(ui.ChatSurface, {
        messages: activeTabState.messages,
        state: "linked",
        syncState: "watching",
        loading: false,
        active: true,
        agentId: activeTabState.agentId,
        cwd: tmp,
        reuseKey,
        tabId: "tab-main-a31",
        sessionId: activeTabState.sessionId,
        sessionFile: fx.source.filePath,
        running: true,
        canResume: true,
        attention: "done",
        readOnly: false,
        readonlySupported: true,
        skills: [],
        mcps: [],
        relay: relayState,
        onRelayPick: (next: RelayTarget | null) => {
          activeTabState = { ...activeTabState, relayPick: next };
          rerenderHost?.();
        },
        onRelayConfirm: async (message: string, projectHandoff?: ProjectHandoffRequestDto | null) => {
          const hasWords = message.trim().length > 0;
          const invokeArgs = ui.buildRelayPrepareInvokeArgs({
            source: fx.source,
            target: activeTabState.relayPick!,
            hasWords,
            projectHandoff,
          });
          const prepared = (await (globalThis as any).__t14bInvoke("relay_prepare", invokeArgs)) as {
            framing: string;
            briefName: string;
          };
          if (shouldFailNewLaunch) {
            runs.push({
              ...runs[0]!,
              id: "run-codex-failed",
              agent: "codex",
              profileId: "prof-codex",
              sessionId: "sess-codex-unwritten",
              status: "failed",
              createdAt: "2026-12-16T09:01:00Z",
            });
            return { error: "Codex 没起来（模拟启动失败），已回到 Claude Code，主对话指向不变" };
          }
          const newSessionFile = join(tmp, "codex-new.jsonl");
          writeFileSync(newSessionFile, "{\"role\":\"user\"}\n", "utf8");
          const firstUserText = hasWords
            ? composeRelayPrompt(prepared.framing, message)
            : prepared.framing;
          activeTabState = {
            agentId: "codex",
            sessionId: "sess-codex-new",
            relayPick: null,
            messages: [
              makeTextMsg("user", firstUserText, "new-u1"),
              makeTextMsg(
                "assistant",
                "已接手项目进展。根据交接记录中的已定决定（lit-search:v1），我们只纳入 ≥500 mA/cm² 且 ≥100 h 的实验研究。",
                "new-a1",
              ),
            ],
          };
          runs.push({
            ...runs[0]!,
            id: "run-codex-2",
            agent: "codex",
            profileId: "prof-codex",
            sessionId: "sess-codex-new",
            status: "running",
            createdAt: "2026-12-16T09:05:00Z",
          });
          sessions.push({
            agent: "codex",
            sessionId: "sess-codex-new",
            filePath: newSessionFile,
            projectPath: tmp,
            cwd: tmp,
            title: "碱性电解水析氢综述",
            alive: true,
            live: false,
            reader: false,
            titleByUser: false,
            updatedAt: "2026-12-16T09:05:00Z",
          });
          ui.useAppStore.setState({ sessions: [...sessions] });
          rerenderHost?.();
          return { error: null };
        },
        onSend: async () => null,
        onAllowWrite: () => {},
        onOpenTerminal: () => {},
        hooksEnabled: false,
        hasStatusBar: false,
      });
    }

    await ui.act(async () => {
      ui.root.render(ui.createElement(MainChatHarness));
    });
    await ui.flush(6);

    const panel = ui.doc.querySelector("[data-testid='main-chat-handoff-panel']");
    assert.ok(panel, "科研主对话发起换模型时应原地渲染交接预览勾选面板");
    assert.ok((panel!.textContent ?? "").includes("带着项目进展接续"));
    assert.ok((panel!.textContent ?? "").includes(HYPOTHESIS_BADGE_TEXT));

    const secretCheckbox = panel!.querySelector(
      "input[type='checkbox'][data-handoff-id='resource:cfg:embargo-secret']",
    ) as HTMLInputElement | null;
    const publicCheckbox = panel!.querySelector(
      "input[type='checkbox'][data-handoff-id='resource:cfg:public-bench']",
    ) as HTMLInputElement | null;
    const hypothesisCheckbox = panel!.querySelector(
      "input[type='checkbox'][data-handoff-id='hypothesis:last_reply:sess-claude-old']",
    ) as HTMLInputElement | null;
    assert.ok(secretCheckbox && publicCheckbox && hypothesisCheckbox);
    assert.equal(secretCheckbox!.checked, true, "第 3 类资料初始默认勾选");
    assert.equal(publicCheckbox!.checked, true);
    assert.equal(hypothesisCheckbox!.checked, false, "第 8 类未确认推测默认不勾选");

    // 取消勾选保密手稿资料
    await ui.act(async () => {
      secretCheckbox!.click();
    });
    await ui.flush(2);
    assert.equal(secretCheckbox!.checked, false, "点击后应取消勾选该资料");

    // --- 2b. 先测点「取消」：不调 relay_prepare、不写盘、主指向与原会话不变 ---
    const cancelBtn = panel!.querySelector("[data-testid='handoff-cancel-btn']") as HTMLButtonElement;
    assert.ok(cancelBtn);
    await ui.act(async () => {
      cancelBtn.click();
    });
    await ui.flush(3);
    assert.equal(relayPrepareCalls.length, 0, "取消接续不得调用 relay_prepare");
    assert.equal(ui.doc.querySelector("[data-testid='main-chat-handoff-panel']"), null);
    assert.equal(activeTabState.sessionId, "sess-claude-old");

    // 重新发起换模型并再次取消勾选保密手稿资料
    await ui.act(async () => {
      activeTabState = {
        ...activeTabState,
        relayPick: {
          agentId: "codex",
          profileId: "prof-codex",
          model: "gpt-5.4",
          mode: "new",
          resumeSession: null,
        },
      };
      rerenderHost?.();
    });
    await ui.flush(6);
    const reopenedPanel = ui.doc.querySelector("[data-testid='main-chat-handoff-panel']")!;
    assert.ok(reopenedPanel);
    const reopenedSecretCheckbox = reopenedPanel.querySelector(
      "input[type='checkbox'][data-handoff-id='resource:cfg:embargo-secret']",
    ) as HTMLInputElement;
    await ui.act(async () => {
      reopenedSecretCheckbox.click();
    });
    await ui.flush(2);
    assert.equal(reopenedSecretCheckbox.checked, false);

    // --- 3. 测「失败回退」：模拟新模型启动失败 → 主指向仍是旧会话，标签留在原会话，交接文件保留 ---
    shouldFailNewLaunch = true;
    const confirmBtn = reopenedPanel.querySelector("[data-testid='handoff-confirm-btn']") as HTMLButtonElement;
    assert.ok(confirmBtn);
    await ui.act(async () => {
      confirmBtn.click();
    });
    await ui.flush(4);

    assert.equal(activeTabState.agentId, "claude-code", "新模型启动失败后标签应保持在原会话 Agent");
    assert.equal(activeTabState.sessionId, "sess-claude-old", "新模型启动失败后标签应保持原会话 ID");
    assert.ok(
      ui.doc.querySelector("[data-testid='handoff-submit-error']"),
      "启动失败后应原地显示回退提示",
    );
    assert.ok(existsSync(writtenBriefPath), "启动失败时已写的交接文件保留可供重试");
    const decisionAfterFail = decideProjectMainAction({
      projectPath: tmp,
      isWindows: process.platform === "win32",
      openTabs: [],
      runs,
      sessions,
      sessionsScanned: true,
    });
    assert.equal(decisionAfterFail.kind, "resume_session");
    if (decisionAfterFail.kind === "resume_session") {
      assert.equal(decisionAfterFail.session.sessionId, "sess-claude-old", "启动失败不得切换项目主对话指向");
    }

    // --- 4. 再测「确认并接续成功」 ---
    shouldFailNewLaunch = false;
    await ui.act(async () => {
      confirmBtn.click();
    });
    await ui.flush(6);

    assert.equal(relayPrepareCalls.length, 2);
    const lastCall = relayPrepareCalls[1]!;
    const passedHandoff = lastCall.projectHandoff as ProjectHandoffRequestDto;
    assert.ok(passedHandoff, "科研主对话接续必须向 relay_prepare 传 projectHandoff");
    assert.ok(
      !passedHandoff.includeIds.includes("resource:cfg:embargo-secret"),
      "取消勾选的资料 ID 严禁进入 includeIds",
    );
    assert.ok(
      !passedHandoff.includeIds.includes("hypothesis:last_reply:sess-claude-old"),
      "默认未勾选的未确认推测严禁进入 includeIds",
    );
    assert.ok(passedHandoff.includeIds.includes("resource:cfg:public-bench"));
    assert.ok(passedHandoff.includeIds.includes("goal:memory:mem-decided-1"));

    const briefContent = readFileSync(writtenBriefPath, "utf8");
    assert.ok(!briefContent.includes("embargo-secret-991.pdf"), "交接文件严禁包含取消勾选的资料路径");
    assert.ok(!briefContent.includes("禁用共享手稿991"), "交接文件严禁包含取消勾选的资料备注");
    assert.ok(!briefContent.includes("模型推测高熵合金"), "交接文件严禁包含未勾选的未确认推测");

    // --- 5. 再查上次决定：交接正文包含「已定」决定的完整原文与确认来源，待重新确认单列不当结论 ---
    assert.ok(
      briefContent.includes("只纳入工业级电流密度（≥500 mA/cm²）且稳定性时长 ≥100 h 的实验研究"),
      "交接正文必须包含已定研究决定原文",
    );
    assert.ok(
      briefContent.includes("检索范围讨论人工拍板") && briefContent.includes("lit-search:v1"),
      "交接正文必须包含已定决定的来源与版本",
    );
    assert.ok(
      briefContent.includes("待重新确认的知识 · 不得当作当前有效结论"),
      "待重新确认的知识必须单列并标明不当作结论",
    );

    // --- 6. 新会话启动成功后：主指向已切换到新会话，时间线顶部可点击「查看原对话」打开旧会话 ---
    assert.equal(activeTabState.agentId, "codex");
    assert.equal(activeTabState.sessionId, "sess-codex-new");
    assert.equal(
      ui.doc.querySelector("[data-testid='main-chat-handoff-panel']"),
      null,
      "接续成功后交接勾选面板应关闭",
    );
    const decisionAfterSuccess = decideProjectMainAction({
      projectPath: tmp,
      isWindows: process.platform === "win32",
      openTabs: [],
      runs,
      sessions,
      sessionsScanned: true,
    });
    assert.equal(decisionAfterSuccess.kind, "resume_session");
    if (decisionAfterSuccess.kind === "resume_session") {
      assert.equal(decisionAfterSuccess.session.agent, "codex");
      assert.equal(decisionAfterSuccess.session.sessionId, "sess-codex-new", "主对话找回逻辑应命中新主会话");
    }

    const relayCard = ui.doc.querySelector("[data-testid='chat-relay-card']");
    assert.ok(relayCard, "新主会话时间线顶部应渲染接力历史卡");
    assert.ok((relayCard!.textContent ?? "").includes("Claude Code"));

    const openOrigBtn = ui.doc.querySelector("[data-testid='relay-open-original']") as HTMLButtonElement | null;
    assert.ok(openOrigBtn, "接力历史卡顶行应提供「查看原对话」按钮");
    await ui.act(async () => {
      openOrigBtn!.click();
    });
    await ui.flush(4);

    assert.deepEqual(ui.useAppStore.getState().openSessionReq, {
      agent: "claude-code",
      sessionId: "sess-claude-old",
    });
    assert.equal(ui.useAppStore.getState().page, "sessions");
  } finally {
    await ui.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("非科研项目（编程项目）与普通聊天子会话换模型：不出预览面板，relay_prepare 参数与改动前一致", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mesa-t14b-non-research-"));
  const fx = buildA31HandoffFixture(tmp);
  const codingProject: ProjectDto = {
    id: "proj-coding-1",
    name: "后端重构仓库",
    path: tmp,
    workMode: "coding",
  };
  let listedProjects: ProjectDto[] = [codingProject];
  let handoffItemsCalls = 0;

  const ui = mountUiHarness(async (cmd) => {
    if (cmd === "list_projects") return listedProjects;
    if (cmd === "main_chat_handoff_items") {
      handoffItemsCalls += 1;
      return fx.items;
    }
    return undefined;
  });

  try {
    ui.useAppStore.setState({
      profiles: makeProfiles(),
    });

    const relayPick: RelayTarget = {
      agentId: "codex",
      profileId: "prof-codex",
      model: "gpt-5.4",
      mode: "new",
      resumeSession: null,
    };
    const relayState: RelayPickState = {
      available: true,
      blocked: null,
      pick: relayPick,
      options: [],
      source: fx.source,
    };

    // 1. 编程项目主对话
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.ChatSurface, {
          messages: [makeTextMsg("user", "修一下构建脚本", "c-u1")],
          state: "linked",
          syncState: "watching",
          loading: false,
          active: true,
          agentId: "claude-code",
          cwd: tmp,
          reuseKey: projectMainReuseKey(tmp, process.platform === "win32"),
          running: true,
          canResume: true,
          attention: "done",
          readOnly: false,
          readonlySupported: true,
          skills: [],
          mcps: [],
          relay: relayState,
          onRelayPick: () => {},
          onSend: async () => null,
          onAllowWrite: () => {},
          onOpenTerminal: () => {},
          hooksEnabled: false,
          hasStatusBar: false,
        }),
      );
    });
    await ui.flush(5);

    assert.equal(
      ui.doc.querySelector("[data-testid='main-chat-handoff-panel']"),
      null,
      "编程项目换模型不出科研交接勾选面板",
    );
    assert.equal(handoffItemsCalls, 0, "编程项目不请求 main_chat_handoff_items");
    assert.ok(
      (ui.body.textContent ?? "").includes("下一句交给 Codex"),
      "编程项目保持原有单行接力提示条",
    );

    // 2. 普通非主对话子会话（即使在科研项目目录下，reuseKey 不是 project-main:）
    const researchProject: ProjectDto = {
      id: "proj-res-sub",
      name: "综述子会话测试",
      path: tmp,
      workMode: "research",
    };
    listedProjects = [researchProject];
    ui.useAppStore.setState((s: { projectsVersion: number }) => ({
      projectsVersion: s.projectsVersion + 1,
    }));
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.ChatSurface, {
          messages: [makeTextMsg("user", "单独问一个小问题", "s-u1")],
          state: "linked",
          syncState: "watching",
          loading: false,
          active: true,
          agentId: "claude-code",
          cwd: tmp,
          reuseKey: "quick-chat:sub-123",
          running: true,
          canResume: true,
          attention: "done",
          readOnly: false,
          readonlySupported: true,
          skills: [],
          mcps: [],
          relay: relayState,
          onRelayPick: () => {},
          onSend: async () => null,
          onAllowWrite: () => {},
          onOpenTerminal: () => {},
          hooksEnabled: false,
          hasStatusBar: false,
        }),
      );
    });
    await ui.flush(5);

    assert.equal(
      ui.doc.querySelector("[data-testid='main-chat-handoff-panel']"),
      null,
      "普通聊天 / 随手聊换模型不出科研交接预览面板",
    );
    assert.equal(handoffItemsCalls, 0);

    // 校验非科研 / 普通聊天发给 relay_prepare 的参数结构与改动前逐键一致
    const invokeArgs = ui.buildRelayPrepareInvokeArgs({
      source: fx.source,
      target: relayPick,
      hasWords: true,
    });
    assert.deepEqual(invokeArgs, {
      source: fx.source,
      targetAgent: "codex",
      resumeSession: null,
      withWords: true,
      allowSameAgent: false,
    });
  } finally {
    await ui.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  }
});
