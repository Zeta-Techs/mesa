/**
 * R4 T18 项目概览、定时草案与人工事项在主对话里就地处理 UI 验收测试
 * （对应 docs/design-research-main-chat.md §03 概览、§04 S14、§06 F、§11 A40、A41）：
 * 1. A40（主对话定时草案就地确认、防重、修改保授权、停用与漏跑不自动补跑）：
 *    - 主对话说「每周一更新」先出可编辑定时草案卡（不跳页），点取消后 `create_schedule` 调用次数为 0；
 *    - 再次发「每周一更新」并连点两次「确认创建计划」：严格只建 1 项（`create_schedule` 调用 1 次），
 *      卡上显示固定时区与下次运行时间；
 *    - 修改运行时间（09:00 → 10:30）后保存：检查 `update_schedule` 的 `patch` 入参仅含改动字段，
 *      原有 `grant`（联网档、单次预算）、`profileId`、`model`、`followup` 等授权与筛选字段原样保留不丢；
 *    - 停用后状态切换为已停用，能展开查看运行历史；
 *    - 机器睡眠漏跑（`missed_asleep`）只展示漏跑报告供人确认（忽略或手动补跑），绝不自动调用收费运行。
 * 2. A41（右栏项目概览同源数字、原地处理文件/人工事项/定时结果、主对话回执与草稿/焦点保护）：
 *    - 右栏「＋ → 概览」与标题区「概览」共用可扩展 `ProjectOverviewPane`；
 *    - 概览资料数量（已纳入、有全文、仅摘要、待获取）与 T05 `useResearchChecklist` 同源一致；
 *    - 最近决定仅含已确认项目知识与正式验收记录，排除未确认推测与已撤销项；需重核成果复用 T17a；
 *    - 全局用量与活跃度热力图不出现在项目概览（0 次 `get_usage_stats` / `usage_activity` 调用）；
 *    - 从概览依次打开文件、处理一条人工事项、处理一次定时结果，均在当前工作空间完成并可返回概览，
 *      处理人工事项与定时结果后主对话出现 T11 原生 Mesa 状态回执；
 *    - 后台刷新期间，主对话输入框草稿与焦点保持不变，概览内正在编辑的备注也不被覆盖。
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createF2SupplementFixture } from "./research-main-chat-fixtures.ts";
import {
  buildMinimalScheduleUpdatePatch,
  computeNextRunSlot,
  detectUserScheduleIntent,
  extractUnackedMissedRun,
  formatNextRunWithTimeZone,
  resolveDisplayTimeZone,
} from "../src/schedule-draft.ts";
import type { ChatMessageDto, HumanTaskStateDto, ScheduleDto } from "../src/types.ts";

const FIXED_NOW = new Date(2026, 11, 16, 14, 30, 0); // 2026-12-16 14:30 (周三)
const FIXED_TZ = "Asia/Shanghai (UTC+08:00)";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t18Invoke === "function") {
      return await globalThis.__t18Invoke(cmd, args);
    }
    return null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen(event, handler) {
    const map = globalThis.__t18EventListeners;
    if (map) {
      let set = map.get(event);
      if (!set) { set = new Set(); map.set(event, set); }
      set.add(handler);
      return () => set.delete(handler);
    }
    return () => {};
  }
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
      export { default as ProjectOverviewPane } from "./src/components/ProjectOverviewPane";
      export { default as RightPaneTabBar } from "./src/components/RightPaneTabBar";
      export { openRightPaneModule, createInitialRightPaneState } from "./src/right-pane";
      export { useResearchChecklist } from "./src/use-research-checklist";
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
      name: "t18-test-boundaries",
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

const bundleSource = compiledBundle.outputFiles[0]!.text;
const nodeReq = createRequire(import.meta.url);

function mountUiHarness(
  invokeImpl: (cmd: string, args: Record<string, unknown>) => Promise<unknown> | unknown,
) {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17575/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const g = globalThis as Record<string, unknown>;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  const eventListeners = new Map<string, Set<(evt: { event: string; payload: unknown }) => void>>();

  class StubDOMMatrix {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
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
    requestAnimationFrame: (cb: FrameRequestCallback) => Number(setTimeout(() => cb(0), 0)),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    DOMMatrix: StubDOMMatrix,
    IS_REACT_ACT_ENVIRONMENT: true,
    __t18Invoke: async (cmd: string, args: Record<string, unknown> = {}) => await invokeImpl(cmd, args),
    __t18EventListeners: eventListeners,
  };
  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }
  const NoopObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  (w as unknown as Record<string, unknown>).ResizeObserver = g.ResizeObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).IntersectionObserver = g.IntersectionObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).DOMMatrix = StubDOMMatrix;
  (w as unknown as Record<string, unknown>).matchMedia = g.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  w.Element.prototype.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON() {} }) as DOMRect;

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundleSource)(nodeReq, mod, mod.exports);
  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);

  async function flush(turns = 6): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await mod.exports.act(async () => {
        await Promise.resolve();
      });
    }
  }

  function emitTauriEvent(event: string, payload: unknown): void {
    const set = eventListeners.get(event);
    if (!set) return;
    for (const fn of set) fn({ event, payload });
  }

  return {
    window: w,
    document: w.document,
    host,
    root,
    flush,
    emitTauriEvent,
    createElement: mod.exports.createElement as typeof import("react").createElement,
    act: mod.exports.act as typeof import("react").act,
    useAppStore: mod.exports.useAppStore as typeof import("../src/store.ts").useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    ProjectOverviewPane: mod.exports.ProjectOverviewPane,
    RightPaneTabBar: mod.exports.RightPaneTabBar,
    openRightPaneModule: mod.exports.openRightPaneModule,
    createInitialRightPaneState: mod.exports.createInitialRightPaneState,
    async cleanup() {
      await mod.exports.act(async () => root.unmount());
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(g, k, desc);
        else Reflect.deleteProperty(g, k);
      }
      dom.window.close();
    },
  };
}

function setReactInputValue(
  win: JSDOM["window"],
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
): void {
  const proto =
    el.tagName === "TEXTAREA"
      ? win.HTMLTextAreaElement.prototype
      : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, nextValue);
  el.dispatchEvent(new win.Event("input", { bubbles: true }));
  el.dispatchEvent(new win.Event("change", { bubbles: true }));
}

function makeUserMessage(text: string): ChatMessageDto {
  return {
    role: "user",
    timestamp: "2026-12-16T14:30:00Z",
    blocks: [{ kind: "text", text }],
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

test("纯逻辑校验：固定时间与固定时区下次运行推算、模型消息防误触、最小更新补丁保留未触碰授权", () => {
  assert.equal(resolveDisplayTimeZone("Asia/Shanghai", FIXED_NOW), FIXED_TZ);
  const nextMonday = computeNextRunSlot(
    { frequency: "weekly", weekday: 1, hour: 9, minute: 0 },
    FIXED_NOW,
  );
  assert.ok(nextMonday);
  assert.equal(
    formatNextRunWithTimeZone(nextMonday, FIXED_TZ, true),
    `2026-12-21 09:00（${FIXED_TZ}）`,
  );

  // 模型消息气泡里的「每周一更新」绝不触发用户定时草案
  const assistantOnly: ChatMessageDto[] = [
    {
      role: "assistant",
      timestamp: "2026-12-16T14:30:00Z",
      blocks: [{ kind: "text", text: "建议你设置每周一更新文献清单" }],
    },
  ];
  assert.equal(
    detectUserScheduleIntent(assistantOnly, {
      projectRoot: "/proj/her",
      projectName: "HER 综述",
      timeZone: FIXED_TZ,
    }),
    null,
  );

  // 修改运行时间仅产出 hour/minute 补丁，不触碰既有 grant / profileId / model / followup
  const existingSchedule: ScheduleDto = {
    id: "sched-1",
    name: "HER 周一巡检",
    projectRoot: "/proj/her",
    skill: "lit-watch",
    profileId: "pf-codex",
    model: "gpt-5.2-codex",
    frequency: "weekly",
    weekday: 1,
    hour: 9,
    minute: 0,
    enabled: true,
    lastRunAt: null,
    lastStatus: null,
    skipIfUnreviewed: true,
    timeoutMinutes: 45,
    grant: { network: "academic", budgetUsd: 1.5 },
    grantRequest: { at: "2026-12-15T09:00:00Z", blocked: ["https://publisher.example/paywall"] },
    followup: { maxRounds: 3, days: 7, budgetUsd: 2.0, probe: "scripts/check.py" },
    history: [],
  };
  const patch = buildMinimalScheduleUpdatePatch(existingSchedule, {
    name: "HER 周一巡检",
    frequency: "weekly",
    weekday: 1,
    intervalHours: 6,
    time: "10:30",
  });
  assert.deepEqual(patch, { hour: 10, minute: 30 });
});

test("A40：主对话说「每周一更新」先取消无计划，再确认连点只建 1 项并显示时区与下次运行，修改保授权、停用查历史、睡眠漏跑只报告不自动补跑", async () => {
  const f2 = createF2SupplementFixture();
  f2.adoptSearchCandidate();
  let schedSeq = 0;
  const schedules: ScheduleDto[] = [];
  const updateCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  let createCalls = 0;
  let paidAutoRunCalls = 0;
  const missedResolveCalls: Array<{ id: string; replay: boolean }> = [];

  const stub = f2.createTauriInvokeStub({
    onInvoke: async (cmd, args) => {
      if (cmd === "list_profiles") {
        return [
          {
            id: "pf-codex-main",
            name: "Codex 科研网关",
            agent: "codex",
            models: ["gpt-5.2-codex"],
          },
        ];
      }
      if (cmd === "list_schedules") {
        return structuredClone(schedules);
      }
      if (cmd === "create_schedule") {
        createCalls += 1;
        schedSeq += 1;
        const inp = args.input as Record<string, any>;
        const slot = computeNextRunSlot(
          {
            frequency: inp.frequency,
            weekday: inp.weekday ?? 1,
            intervalHours: inp.intervalHours ?? null,
            hour: inp.hour,
            minute: inp.minute,
          },
          FIXED_NOW,
        );
        const nextIso = slot
          ? `${slot.getFullYear()}-${String(slot.getMonth() + 1).padStart(2, "0")}-${String(slot.getDate()).padStart(2, "0")}T${String(slot.getHours()).padStart(2, "0")}:${String(slot.getMinutes()).padStart(2, "0")}:00`
          : null;
        const created: ScheduleDto = {
          id: `sched-a40-${schedSeq}`,
          name: String(inp.name || "HER 定时巡检"),
          projectRoot: String(inp.projectRoot),
          skill: String(inp.skill || "lit-watch"),
          profileId: "pf-codex-main",
          model: "gpt-5.2-codex",
          frequency: String(inp.frequency),
          weekday: inp.weekday ?? null,
          intervalHours: inp.intervalHours ?? null,
          hour: Number(inp.hour),
          minute: Number(inp.minute),
          enabled: true,
          lastRunAt: null,
          lastStatus: null,
          nextRunAt: nextIso,
          skipIfUnreviewed: true,
          timeoutMinutes: 45,
          grant: { network: "academic", budgetUsd: 1.5 },
          grantRequest: { at: "2026-12-15T09:00:00Z", blocked: ["https://paywall.example"] },
          followup: { maxRounds: 3, days: 7, budgetUsd: 2.0, probe: null },
          history: [
            {
              at: "2026-12-15T09:05:00Z",
              status: "ok",
              summary: "检索 3 个学术源，新命中 2 篇进入清单",
              newEntries: 2,
              runId: "run-hist-1",
            },
            {
              at: "2026-12-16T08:30:00Z",
              status: "skipped",
              skipReason: "missed_asleep",
              skipCount: 1,
              noop: false,
              summary: "已跳过：电脑在睡眠",
              scheduledFor: "2026-12-16T08:00:00",
            },
          ],
        };
        schedules.push(created);
        return structuredClone(created);
      }
      if (cmd === "save_watch_subscriptions") {
        return null;
      }
      if (cmd === "update_schedule") {
        const id = String(args.id);
        const patch = structuredClone((args.patch ?? {}) as Record<string, unknown>);
        updateCalls.push({ id, patch });
        const target = schedules.find((s) => s.id === id);
        if (!target) throw new Error(`找不到定时任务 ${id}`);
        if (typeof patch.name === "string") target.name = patch.name;
        if (typeof patch.frequency === "string") target.frequency = patch.frequency;
        if (typeof patch.weekday === "number") target.weekday = patch.weekday;
        if (typeof patch.hour === "number") target.hour = patch.hour;
        if (typeof patch.minute === "number") target.minute = patch.minute;
        if (typeof patch.enabled === "boolean") {
          target.enabled = patch.enabled;
          if (!patch.enabled) target.nextRunAt = null;
        }
        if (patch.grant) target.grant = patch.grant as ScheduleDto["grant"];
        if (patch.profileId !== undefined) target.profileId = (patch.profileId as string) || null;
        if (patch.model !== undefined) target.model = (patch.model as string) || null;
        if (target.enabled) {
          const slot = computeNextRunSlot(
            {
              frequency: target.frequency,
              weekday: target.weekday,
              intervalHours: target.intervalHours,
              hour: target.hour,
              minute: target.minute,
            },
            FIXED_NOW,
          );
          target.nextRunAt = slot
            ? `${slot.getFullYear()}-${String(slot.getMonth() + 1).padStart(2, "0")}-${String(slot.getDate()).padStart(2, "0")}T${String(slot.getHours()).padStart(2, "0")}:${String(slot.getMinutes()).padStart(2, "0")}:00`
            : null;
        }
        return structuredClone(target);
      }
      if (cmd === "run_schedule_now") {
        paidAutoRunCalls += 1;
        return null;
      }
      if (cmd === "schedule_missed_resolve") {
        const id = String(args.id);
        const replay = Boolean(args.replay);
        missedResolveCalls.push({ id, replay });
        const target = schedules.find((s) => s.id === id);
        if (target) {
          for (const rec of target.history) {
            if (rec.status === "skipped" && rec.skipReason === "missed_asleep") {
              rec.noop = true;
            }
          }
        }
        return null;
      }
      return undefined;
    },
  });

  const ui = mountUiHarness(stub.invoke);
  try {
    const mainReuseKey = f2.mainRun.reuseKey!;
    ui.useAppStore.setState({
      page: "terminal",
      terminalRunInputs: [{ tabId: "tab-main", cwd: f2.projectRoot, reuseKey: mainReuseKey }],
    } as Partial<ReturnType<typeof ui.useAppStore.getState>>);

    // 1) 第 1 次说「每周一更新」：弹出可编辑草案卡，点取消后 create_schedule 为 0
    const msgs1 = [makeUserMessage("每周一更新")];
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-main",
            reuseKey: mainReuseKey,
            messages: msgs1,
          }),
        ),
      );
    });
    await ui.flush(8);

    const draftCard1 = ui.host.querySelector('[data-testid="schedule-draft-card"]');
    assert.ok(draftCard1, "主对话内应就地出现可编辑定时草案卡，不跳离主对话");
    assert.equal(draftCard1.getAttribute("data-schedule-state"), "draft");
    assert.equal(ui.useAppStore.getState().page, "terminal", "严禁跳去 workspaces/定时页");

    const cancelBtn = draftCard1.querySelector<HTMLButtonElement>(
      '[data-testid="schedule-draft-cancel"]',
    )!;
    await ui.act(async () => {
      cancelBtn.click();
    });
    await ui.flush(5);
    assert.equal(createCalls, 0, "取消草案不得创建任何计划");
    assert.equal(ui.host.querySelector('[data-testid="schedule-draft-card"]'), null);

    // 2) 第 2 次说「每周一更新」：点确认（同一 tick 连点两次）只建 1 项，显示时区与下次运行
    const msgs2 = [
      ...msgs1,
      {
        role: "assistant" as const,
        timestamp: "2026-12-16T14:31:00Z",
        blocks: [{ kind: "text" as const, text: "已取消刚才的草案。" }],
      },
      makeUserMessage("每周一更新这个方向的新论文"),
    ];
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-main",
            reuseKey: mainReuseKey,
            messages: msgs2,
          }),
        ),
      );
    });
    await ui.flush(8);

    const draftCard2 = ui.host.querySelector('[data-testid="schedule-draft-card"]')!;
    assert.ok(draftCard2, "第二次提出应重新给出草案卡");
    assert.match(
      draftCard2.querySelector('[data-testid="schedule-draft-risk-badges"]')?.textContent ?? "",
      /使用 AI/,
      "草案卡应明确标注涉及 AI 与外部联网服务",
    );

    const confirmBtn = draftCard2.querySelector<HTMLButtonElement>(
      '[data-testid="schedule-draft-confirm"]',
    )!;
    await ui.act(async () => {
      confirmBtn.click();
      confirmBtn.click();
    });
    await ui.flush(10);

    assert.equal(createCalls, 1, "双击/重复点击确认严格只创建 1 项定时计划");
    assert.equal(schedules.length, 1);

    const managedCard = ui.host.querySelector('[data-testid="schedule-draft-card"]')!;
    assert.equal(managedCard.getAttribute("data-schedule-state"), "enabled");
    const tzText =
      managedCard.querySelector('[data-testid="schedule-created-timezone"]')?.textContent ?? "";
    const nextRunText =
      managedCard.querySelector('[data-testid="schedule-created-next-run"]')?.textContent ?? "";
    assert.match(tzText, /UTC/);
    assert.match(nextRunText, /09:00/);
    assert.match(nextRunText, /UTC/);

    // 睡眠漏跑只展示漏跑报告横幅，绝不自动调用收费运行
    assert.equal(paidAutoRunCalls, 0, "睡眠漏跑唤醒后严禁自行调用收费运行");
    const missedBanner = managedCard.querySelector('[data-testid="schedule-missed-run-banner"]');
    assert.ok(missedBanner, "应展示睡眠漏跑报告");
    assert.match(missedBanner.textContent ?? "", /未自行补跑收费模型任务/);

    const dismissMissedBtn = managedCard.querySelector<HTMLButtonElement>(
      '[data-testid="schedule-missed-dismiss-btn"]',
    )!;
    await ui.act(async () => {
      dismissMissedBtn.click();
    });
    await ui.flush(6);
    assert.deepEqual(missedResolveCalls, [{ id: schedules[0]!.id, replay: false }]);
    assert.equal(paidAutoRunCalls, 0);
    assert.equal(extractUnackedMissedRun(schedules[0]!), null);

    // 3) 修改时间（09:00 → 10:30）：未改的授权字段（grant / profileId / model / followup / grantRequest）原样保留
    const editToggleBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="schedule-managed-edit-toggle"]',
    )!;
    await ui.act(async () => {
      editToggleBtn.click();
    });
    await ui.flush(4);

    const timeInput = ui.host.querySelector<HTMLInputElement>(
      '[data-testid="schedule-edit-time"]',
    )!;
    await ui.act(async () => {
      setReactInputValue(ui.window, timeInput, "10:30");
    });
    await ui.flush(3);

    const saveEditBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="schedule-managed-save-edit"]',
    )!;
    await ui.act(async () => {
      saveEditBtn.click();
    });
    await ui.flush(6);

    assert.equal(updateCalls.length, 1);
    assert.deepEqual(
      updateCalls[0]!.patch,
      { hour: 10, minute: 30 },
      "update_schedule 补丁只含用户改动过的时间字段，不得重置未触碰的授权字段",
    );
    assert.deepEqual(schedules[0]!.grant, { network: "academic", budgetUsd: 1.5 });
    assert.equal(schedules[0]!.profileId, "pf-codex-main");
    assert.equal(schedules[0]!.model, "gpt-5.2-codex");
    assert.ok(schedules[0]!.grantRequest, "既有待确认授权请求不得被清掉");
    assert.ok(schedules[0]!.followup, "既有跟进授权不得被清掉");
    assert.match(
      ui.host.querySelector('[data-testid="schedule-created-next-run"]')?.textContent ?? "",
      /10:30/,
    );

    // 4) 停用后状态变为 disabled，且能展开查看历史运行
    const toggleEnabledBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="schedule-managed-toggle-enabled"]',
    )!;
    await ui.act(async () => {
      toggleEnabledBtn.click();
    });
    await ui.flush(6);

    const disabledCard = ui.host.querySelector('[data-testid="schedule-draft-card"]')!;
    assert.equal(disabledCard.getAttribute("data-schedule-state"), "disabled");
    assert.match(
      disabledCard.querySelector('[data-testid="schedule-created-next-run"]')?.textContent ?? "",
      /已停用/,
    );

    const historyBtn = disabledCard.querySelector<HTMLButtonElement>(
      '[data-testid="schedule-managed-history-toggle"]',
    )!;
    await ui.act(async () => {
      historyBtn.click();
    });
    await ui.flush(6);

    const historyList = disabledCard.querySelector('[data-testid="schedule-managed-history-list"]');
    assert.ok(historyList, "停用后仍能展开查看历史运行");
    assert.match(historyList.textContent ?? "", /检索 3 个学术源，新命中 2 篇进入清单/);
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});

test("A41：从右栏项目概览同源核对资料数，原地打开文件、处理人工事项与定时结果产生 Mesa 回执，后台刷新不抢焦点不覆盖编辑", async () => {
  const f2 = createF2SupplementFixture();
  f2.adoptSearchCandidate();
  let globalUsageCalls = 0;
  const openedFiles: Array<{ path: string; root: string; line: number | null; fromOverview?: boolean }> = [];
  const watchDecisions: Array<{ runId: string; entryId: string; decision: string }> = [];
  let adoptedWatchRuns = 0;
  let receiptSeq = 0;
  const receiptsState: Array<Record<string, unknown>> = [];

  const humanTasksState: HumanTaskStateDto[] = [
    {
      step: f2.steps[0]!.name,
      title: "核对检索式与数据库范围",
      done: false,
      target: "papers/included.json",
      explicitCancel: false,
    },
  ];

  const schedulesState: ScheduleDto[] = [
    {
      id: "sched-a41-1",
      name: "每周一 HER 新文献巡检",
      projectRoot: f2.projectRoot,
      skill: "lit-watch",
      profileId: "pf-codex",
      model: "gpt-5.2-codex",
      frequency: "weekly",
      weekday: 1,
      hour: 9,
      minute: 0,
      enabled: true,
      lastRunAt: "2026-12-15T09:05:00Z",
      lastStatus: "ok",
      nextRunAt: "2026-12-21T09:00:00",
      grant: { network: "academic", budgetUsd: 1.0 },
      history: [
        {
          at: "2026-12-15T09:05:00Z",
          status: "ok",
          summary: "新命中 1 篇候选文献待归入清单",
          newEntries: 1,
          runId: "watch-run-a41",
          isolationPath: `${f2.projectRoot}-watch-iso`,
          adopted: false,
          noop: false,
        },
      ],
    },
  ];

  const watchEntriesState = [
    {
      id: "w-entry-1",
      title: "Operando XAS of NiFe-LDH in Alkaline HER",
      authors: "Zhang et al.",
      journal: "Nature Catalysis",
      pubDate: "2026-12-14",
      url: "https://doi.org/10.1000/nife-2026",
      relevance: "推荐",
      zhSummary: "原位谱学揭示碱性析氢活性位重构机制",
      decision: "",
    },
  ];

  const stub = f2.createTauriInvokeStub({
    onInvoke: async (cmd, args) => {
      if (
        cmd === "get_usage_stats" ||
        cmd === "usage_activity" ||
        cmd === "usage_activity_agents" ||
        cmd === "plan_quota_overview"
      ) {
        globalUsageCalls += 1;
        return null;
      }
      if (cmd === "read_file_preview") {
        const p = String(args.path ?? "");
        // 后端 root 是必填参数，漏传时整条命令报错
        if (!args.root) throw new Error("missing required key root");
        if (p.endsWith("TASK.md")) {
          return {
            text: "# 研究任务书\n\n系统梳理过渡金属基碱性析氢（HER）电催化剂的活性位点与衰减机制。\n",
          };
        }
        return { text: "# 文件预览内容\n" };
      }
      if (cmd === "project_memory_read") {
        return {
          entries: [
            {
              text: "已确认决定：时间范围限定在 2020–2026 年同行评审实验研究",
              stalePaths: [],
              meta: { id: "mem-1", state: "active", sourcePath: "TASK.md" },
            },
            {
              text: "已撤销的早期猜测：包含纯理论无实验验证预印本",
              stalePaths: [],
              meta: { id: "mem-revoked", state: "revoked", sourcePath: "TASK.md" },
            },
          ],
        };
      }
      if (cmd === "list_schedules") {
        return structuredClone(schedulesState);
      }
      if (cmd === "list_human_task_states") {
        return structuredClone(humanTasksState);
      }
      if (cmd === "set_human_task_check") {
        const hit = humanTasksState.find(
          (h) => h.step === args.step && h.title === args.title,
        );
        if (hit) hit.done = Boolean(args.checked);
        return null;
      }
      if (cmd === "watch_run_entries") {
        return structuredClone(watchEntriesState);
      }
      if (cmd === "watch_run_decide") {
        const entryId = String(args.entryId);
        const decision = String(args.decision);
        watchDecisions.push({ runId: String(args.runId), entryId, decision });
        const row = watchEntriesState.find((e) => e.id === entryId);
        if (row) row.decision = decision;
        return null;
      }
      if (cmd === "adopt_watch_run") {
        adoptedWatchRuns += 1;
        const rec = schedulesState[0]!.history[0]!;
        rec.adopted = true;
        return ["notes/inbox.md"];
      }
      if (cmd === "record_main_chat_receipts") {
        const entries = Array.isArray(args.entries) ? (args.entries as Array<Record<string, unknown>>) : [];
        for (const e of entries) {
          const idem = String(e.idempotencyKey ?? "");
          if (idem && receiptsState.some((r) => r.idempotencyKey === idem)) continue;
          receiptSeq += 1;
          receiptsState.push({
            seq: receiptSeq,
            idempotencyKey: idem,
            kind: e.kind ?? "action_executed",
            taskLabel: e.taskLabel ?? "",
            workspaceName: e.workspaceName ?? null,
            worktreePath: e.worktreePath ?? null,
            runId: e.runId ?? null,
            sourceKind: e.sourceKind ?? "action_card",
            sourceRef: e.sourceRef ?? null,
            title: e.title ?? "",
            summary: e.summary ?? "",
            occurredAt: e.occurredAt ?? "2026-12-16T14:35:00Z",
            notifiedAt: null,
          });
        }
        return structuredClone(receiptsState);
      }
      if (cmd === "list_main_chat_receipts") {
        return {
          entries: structuredClone(receiptsState),
          latestSeq: receiptSeq,
          unnotifiedCount: receiptsState.length,
          hasMore: false,
        };
      }
      return undefined;
    },
  });

  const ui = mountUiHarness(stub.invoke);
  try {
    const mainReuseKey = f2.mainRun.reuseKey!;
    ui.useAppStore.setState({
      page: "terminal",
      terminalRunInputs: [{ tabId: "tab-main", cwd: f2.projectRoot, reuseKey: mainReuseKey }],
    } as Partial<ReturnType<typeof ui.useAppStore.getState>>);

    // 验证右栏「＋」支持打开 "overview" 模块
    const nextPane = ui.openRightPaneModule(ui.createInitialRightPaneState(), "overview");
    assert.equal(nextPane.open, true);
    assert.equal(nextPane.active, "overview");
    assert.deepEqual(nextPane.tabs, ["overview"]);

    // 同屏挂载主对话 ChatSurface 与右栏 ProjectOverviewPane（模拟主对话左 + 概览右双栏工作空间）
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          "div",
          { style: { display: "flex", width: "1200px", height: "800px" } },
          ui.createElement(
            "div",
            { style: { flex: 1 } },
            ui.createElement(
              ui.ChatSurface,
              makeChatSurfaceProps({
                cwd: f2.projectRoot,
                tabId: "tab-main",
                reuseKey: mainReuseKey,
                messages: [makeUserMessage("先看看当前课题的整体进展")],
              }),
            ),
          ),
          ui.createElement(
            "div",
            { style: { width: "400px" } },
            ui.createElement(ui.ProjectOverviewPane, {
              projectRoot: f2.projectRoot,
              active: true,
              now: FIXED_NOW,
              timeZone: FIXED_TZ,
              onOpenFile: (file: { path: string; root: string; line: number | null; fromOverview?: boolean }) => {
                openedFiles.push(file);
              },
            }),
          ),
        ),
      );
    });
    await ui.flush(10);

    const overviewPane = ui.host.querySelector('[data-testid="project-overview-pane"]')!;
    assert.ok(overviewPane, "右栏应渲染项目概览面板");

    // 1. 核对七大分区、同源资料数字、已确认决定过滤与排除全局用量
    assert.equal(globalUsageCalls, 0, "项目概览不得拉取全局 Token 用量或热力图");
    assert.match(
      overviewPane.querySelector('[data-testid="overview-section-goal"]')?.textContent ?? "",
      /过渡金属基碱性析氢（HER）电催化剂/,
    );
    assert.match(
      overviewPane.querySelector('[data-testid="overview-section-stages"]')?.textContent ?? "",
      /整体进度4 \/ 5 步已保存进项目.*文献检索与筛选.*润色与定稿接下来/,
    );

    // 同源资料数字：F2 采纳补料后正式清单共 119 篇（与 A37 T05 同源清单一致）
    const matSecText =
      overviewPane.querySelector('[data-testid="overview-section-materials"]')?.textContent ?? "";
    assert.match(matSecText, /已纳入.*119 篇/);
    assert.match(matSecText, /有全文/);
    assert.match(matSecText, /仅摘要/);
    assert.match(matSecText, /待获取/);

    // 最近决定：只展示 active 已确认决定，绝不展示 revoked 或推测
    const decSecText =
      overviewPane.querySelector('[data-testid="overview-section-decisions"]')?.textContent ?? "";
    assert.match(decSecText, /时间范围限定在 2020–2026 年同行评审实验研究/);
    assert.doesNotMatch(decSecText, /已撤销的早期猜测/);

    // 需重核成果：复用 T17a 影响清单
    const staleSec = overviewPane.querySelector('[data-testid="overview-section-stale_artifacts"]')!;
    assert.ok(staleSec.querySelectorAll("button").length > 0, "需重核成果应展示 T17a 定位到的受影响文件");

    // 定时任务分区：显示时区、下次运行与 AI/联网风险标签
    const schedSecText =
      overviewPane.querySelector('[data-testid="overview-section-schedules"]')?.textContent ?? "";
    assert.match(schedSecText, /每周一 HER 新文献巡检/);
    assert.match(schedSecText, /Asia\/Shanghai \(UTC\+08:00\)/);
    assert.match(schedSecText, /使用 AI/);

    // 2. 在主对话输入框聚焦并输入草稿，确保后续所有概览操作与后台刷新不抢焦点、不覆盖草稿
    const composerTextarea = ui.host.querySelector<HTMLTextAreaElement>("textarea")!;
    assert.ok(composerTextarea, "主对话应存在输入框");
    await ui.act(async () => {
      composerTextarea.focus();
      setReactInputValue(ui.window, composerTextarea, "正在主对话撰写第 3 节草稿，切勿被概览覆盖");
    });
    await ui.flush(3);
    assert.equal(ui.document.activeElement, composerTextarea);

    // 3. 从概览打开文件（点击「已纳入」打开 papers/included.json）
    const includedRowBtn = overviewPane.querySelector<HTMLButtonElement>(
      '[data-testid="overview-row-mat-included"]',
    )!;
    await ui.act(async () => {
      includedRowBtn.click();
    });
    await ui.flush(4);
    assert.equal(openedFiles.length, 1);
    assert.match(openedFiles[0]!.path.replace(/\\/g, "/"), /papers\/included\.json$/);
    assert.equal(openedFiles[0]!.fromOverview, true);
    assert.equal(composerTextarea.value, "正在主对话撰写第 3 节草稿，切勿被概览覆盖");

    // 4. 从概览打开一条人工事项，填入本地核对备注，触发后台刷新验证备注与主对话焦点/草稿均不被覆盖，再完成并验证主对话回执
    const humanRowBtn = overviewPane.querySelector<HTMLButtonElement>(
      `[data-testid="overview-row-ht-${f2.steps[0]!.name}-核对检索式与数据库范围"]`,
    )!;
    await ui.act(async () => {
      humanRowBtn.click();
    });
    await ui.flush(4);

    const noteInput = ui.host.querySelector<HTMLInputElement>(
      '[data-testid="overview-human-task-note-input"]',
    )!;
    await ui.act(async () => {
      setReactInputValue(ui.window, noteInput, "已对照 Web of Science 与 PubMed 检索式");
      composerTextarea.focus();
    });
    await ui.flush(3);
    assert.equal(ui.document.activeElement, composerTextarea);

    // 模拟后台定时任务完成事件触发概览后台刷新
    await ui.act(async () => {
      ui.emitTauriEvent("scheduler-run-done", { projectRoot: f2.projectRoot });
    });
    await ui.flush(6);
    assert.equal(
      ui.document.activeElement,
      composerTextarea,
      "后台刷新期间严禁抢占主对话输入框焦点",
    );
    assert.equal(
      composerTextarea.value,
      "正在主对话撰写第 3 节草稿，切勿被概览覆盖",
      "后台刷新期间严禁覆盖主对话输入框草稿",
    );
    assert.equal(
      noteInput.value,
      "已对照 Web of Science 与 PubMed 检索式",
      "后台刷新期间严禁覆盖用户正在编辑的概览备注",
    );

    // 点击标记人工事项已完成，并点「返回概览」回到原处
    const toggleHumanBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="overview-human-task-toggle-btn"]',
    )!;
    await ui.act(async () => {
      toggleHumanBtn.click();
    });
    await ui.flush(8);
    assert.equal(humanTasksState[0]!.done, true);

    const backFromHumanBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="overview-subview-back"]',
    )!;
    await ui.act(async () => {
      backFromHumanBtn.click();
    });
    await ui.flush(4);

    // 主对话应已出现人工事项处理完成的 T11 Mesa 原生回执
    assert.match(
      ui.host.textContent ?? "",
      /已在项目概览处理：核对检索式与数据库范围/,
      "处理人工事项后主对话应出现原生 Mesa 状态回执",
    );

    // 5. 从概览打开定时结果，留下新命中并采纳本轮结果，自动回到概览且主对话出现第二条 Mesa 回执
    const schedRowBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="overview-row-sched-sched-a41-1"]',
    )!;
    await ui.act(async () => {
      schedRowBtn.click();
    });
    await ui.flush(8);

    const keepEntryBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="overview-watch-keep-w-entry-1"]',
    )!;
    assert.ok(keepEntryBtn, "应在概览子视图原地展示巡检命中供纳入或忽略");
    await ui.act(async () => {
      keepEntryBtn.click();
    });
    await ui.flush(4);
    assert.deepEqual(watchDecisions, [
      { runId: "watch-run-a41", entryId: "w-entry-1", decision: "included" },
    ]);

    const adoptBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="overview-schedule-adopt-btn"]',
    )!;
    await ui.act(async () => {
      adoptBtn.click();
    });
    await ui.flush(3);

    const adoptConfirmBtn = ui.host.querySelector<HTMLButtonElement>(
      '[data-testid="overview-schedule-adopt-confirm"]',
    )!;
    await ui.act(async () => {
      adoptConfirmBtn.click();
    });
    await ui.flush(8);

    assert.equal(adoptedWatchRuns, 1);
    assert.ok(
      ui.host.querySelector('[data-testid="overview-section-schedules"]'),
      "采纳定时结果后应自动回到概览分区原处",
    );
    assert.match(
      ui.host.textContent ?? "",
      /已在项目概览处理：每周一 HER 新文献巡检/,
      "处理定时结果后主对话应出现原生 Mesa 状态回执",
    );
    assert.equal(
      composerTextarea.value,
      "正在主对话撰写第 3 节草稿，切勿被概览覆盖",
      "完成全部概览操作后主对话草稿依然完好无损",
    );
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});
