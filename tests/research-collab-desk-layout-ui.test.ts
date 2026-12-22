/**
 * R4 T15 会话列表与协作桌统一验收测试
 * （对应 docs/design-research-main-chat.md §02、§03、§06 E、§09 T15、§11 F4，验收 A33、A34）：
 * - 纯逻辑单测（collab-desk-membership.ts + space-layout.ts）：
 *   1. 成员变更只来自明确动作（开启协作桌、加入对话、分屏组入、移出成员、结束协作、标签永久关闭）；
 *   2. 布局动作（列表/多栏切换、调换栏位顺序、从「另有 N 位」切入隐藏成员、窗口缩放、切项目）一律不改 `memberPaneIds`；
 *   3. `SpaceViewMode`（auto / list / multi）尊重手动选择，窗口宽度仅在 `auto` 下决定可见栏数；
 *   4. 「结束协作」状态变换在列表视图与多栏视图下一致回到单栏；
 *   5. 快照与待放行跨栏指令按会话身份（`tabId + runId + generation + grantRevision`）绑定，调换栏位不漂移、重启换代次拒绝旧单。
 * - A33（F4 协作夹具）：
 *   三栏协作桌 → 切列表（并在列表视图选中成员验证完整输入框可追问）→ 切回多栏 → 调换两栏 → 在某栏有待审批（工具审批 + 跨栏待放行）时再调换并再切一次列表/多栏。
 *   断言：成员集合不变；各栏未发送草稿原样保留；模型与权限（含原子改档后的 grantRevision）不变；在途消息仍在原接收会话；审批对象仍跟原会话走；全程新建/启动会话调用次数为 0。
 * - A34（F4 协作夹具）：
 *   项目 A 开三栏协作桌 → 切到项目 B（B 中不露出旧项目协作控制条或额外分屏栏，B 的标签不进 A 的成员）→ 回到项目 A 按原成员恢复 → 切到列表视图点「结束协作」。
 *   断言：会话全部留在侧栏且仍在运行；没有启动新分屏、没有打开协作桌启动器；停止或关闭调用次数为 0。
 * - 窄窗自适应与「另有 N 位」切换：
 *   成员 3 位、窗口宽度 1280（仅够 2 栏）时自动展示 2 栏与「另有 1 位」；点击「另有 1 位」切换隐藏成员入场后，被换下的成员仍在后台运行且草稿保留。
 * - 停止任务只停选中栏：
 *   三栏同时运行时点击某栏「停止任务」（及列表视图点击「停止任务」），仅中断选中栏，不影响其他成员、不解散协作桌。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { sanitizeDeskPaneIds } from "../src/collab-desk.ts";
import { loadPersistedDeskLayout } from "../src/collab-desk-layout.ts";
import {
  buildDeskPaneSnapshots,
  computeExitDeskOutcome,
  createEmptyDeskMembership,
  createInitialDeskMembership,
  deriveDeskLayoutProjection,
  isDeliveryTargetSessionMatch,
  isDeskInCurrentScope,
  joinMemberToDesk,
  joinSplitTabsToDesk,
  planSplitPair,
  launchDeskMembership,
  pruneClosedTabsFromDesk,
  removeMemberFromDesk,
  resolveScopeKeyForTab,
  revealHiddenDeskMember,
  setDeskViewMode,
  swapDeskPaneOrder,
  toggleDeskViewMode,
} from "../src/collab-desk-membership.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import { computeSpaceLayout } from "../src/space-layout.ts";
import type { ChatMessageDto } from "../src/types.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t15Invoke === "function") {
      const res = await globalThis.__t15Invoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/u";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "git_status") return { isRepo: true, files: [] };
    if (cmd === "desk_sync_state") return { active: Boolean(args?.state?.active), paneBranches: {}, paneStats: {}, costUsd: null };
    if (/exist|list|files|refs|paths|search|inspect|discover|acceptances|preflight|updates/i.test(cmd)) return [];
    return null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen(event, handler) {
    if (typeof globalThis.__t15Listen === "function") {
      return globalThis.__t15Listen(event, handler);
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
      import React, { useMemo, useState } from "react";
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      export { default as ChatSurface } from "./src/components/ChatSurface";
      export { useCollabDesk } from "./src/components/useCollabDesk";
      import { sanitizeDeskPaneIds } from "./src/collab-desk";
      import ChatSurfaceComp from "./src/components/ChatSurface";
      import { useCollabDesk as useCollabDeskHook } from "./src/components/useCollabDesk";

      export function CollabDeskTestBench({
        initialTabs,
        initialActiveId,
        statuses,
        sessionByTab,
        rightPaneOpen = false,
        rightPaneWidth = 360,
        onTrackEvent,
        exposeRef,
      }) {
        const [tabs, setTabs] = useState(initialTabs);
        const [activeId, setActiveId] = useState(initialActiveId);
        const [extraPaneIds, setExtraPaneIds] = useState([]);
        const [focusedPaneId, setFocusedPaneId] = useState(null);
        const [launcherOpen, setLauncherOpen] = useState(false);

        const visiblePaneIds = useMemo(
          () => sanitizeDeskPaneIds(activeId, extraPaneIds, new Set(tabs.map((t) => t.id))),
          [activeId, extraPaneIds, tabs],
        );
        const splitActive = visiblePaneIds.length >= 2;
        const focusedId =
          splitActive && focusedPaneId && visiblePaneIds.includes(focusedPaneId)
            ? focusedPaneId
            : activeId;
        const focusedTab = tabs.find((t) => t.id === focusedId);
        const activeCwd = statuses[focusedId]?.cwd ?? focusedTab?.initialCwd ?? "~";

        const activateTab = (id) => {
          if (splitActive && visiblePaneIds.includes(id)) {
            setFocusedPaneId(id);
            return;
          }
          setActiveId(id);
          setFocusedPaneId(id);
        };

        const exitCollabSplit = () => {
          setExtraPaneIds([]);
          setFocusedPaneId(null);
        };

        const addTab = (init) => {
          onTrackEvent?.("addTab", init);
          const id = "tab-new-" + (tabs.length + 1);
          setTabs((prev) => [
            ...prev,
            {
              id,
              initialCwd: init?.cwd,
              initialAgentId: init?.agentId ?? "claude-code",
              initialTitle: init?.title ?? "新对话",
              initialModel: init?.model ?? "",
              permission: init?.permission ?? "write_tree",
              permissionMode: init?.permissionMode ?? "ask",
              nativeMode: true,
            },
          ]);
          setActiveId(id);
          return id;
        };

        const collabDesk = useCollabDeskHook({
          activeId,
          focusedId,
          visiblePaneIds,
          tabs,
          statuses,
          sessionByTab,
          activeCwd,
          rightPaneOpen,
          rightPaneWidth,
          launcherOpen,
          onOpenLauncher: () => {
            onTrackEvent?.("openLauncher", null);
            setLauncherOpen(true);
          },
          onCloseLauncher: () => setLauncherOpen(false),
          onExitDesk: exitCollabSplit,
          onInspectPaneBranch: () => {},
          onInterruptPane: (tid) => onTrackEvent?.("interruptPane", { tabId: tid }),
          addTab,
          setActiveId,
          setExtraPaneIds,
          setFocusedPaneId,
          setChatSurfaceForTabs: () => {},
          sendRawToTab: async (tid, text) => {
            onTrackEvent?.("sendRawToTab", { tabId: tid, text });
            return null;
          },
          prefillToTab: (tid, text) => onTrackEvent?.("prefillToTab", { tabId: tid, text }),
          toast: (msg, tone) => onTrackEvent?.("toast", { msg, tone }),
        });

        if (exposeRef) {
          exposeRef.current = {
            get tabs() { return tabs; },
            get activeId() { return activeId; },
            get focusedId() { return focusedId; },
            get extraPaneIds() { return extraPaneIds; },
            get visiblePaneIds() { return visiblePaneIds; },
            get splitActive() { return splitActive; },
            get launcherOpen() { return launcherOpen; },
            get memberPaneIds() { return collabDesk.memberPaneIds; },
            get inCurrentScope() { return collabDesk.inCurrentScope; },
            activateTab,
            setLauncherOpen,
            adjudicatePaneTierChange: collabDesk.adjudicatePaneTierChange,
            removeMember: collabDesk.removeMember,
            joinSplitTabs: collabDesk.joinSplitTabs,
            requestExitDesk: collabDesk.requestExitDesk,
            closeTabPermanently: (id) => {
              onTrackEvent?.("closeTab", { tabId: id });
              setTabs((prev) => prev.filter((x) => x.id !== id));
            },
          };
        }

        return React.createElement(
          "div",
          { "data-test-workbench": "1" },
          React.createElement(
            "aside",
            { "data-test-sidebar": "1" },
            tabs.map((t) =>
              React.createElement(
                "button",
                {
                  key: "side-" + t.id,
                  type: "button",
                  "data-sidebar-tab": t.id,
                  onClick: () => activateTab(t.id),
                },
                t.initialTitle || t.id,
              ),
            ),
          ),
          collabDesk.barNode,
          React.createElement(
            "div",
            { "data-test-panes": "1", className: splitActive ? "flex" : "" },
            tabs.map((t) => {
              const paneIdx = splitActive ? visiblePaneIds.indexOf(t.id) : -1;
              const tabVisible = splitActive ? paneIdx >= 0 : t.id === activeId;
              const { paneClass, paneStyle, collapsed } = collabDesk.getPaneBox(paneIdx, tabVisible);
              const sess = sessionByTab[t.id] ?? {};
              const st = statuses[t.id] ?? {};
              return React.createElement(
                "div",
                {
                  key: t.id,
                  "data-pane-host": t.id,
                  "data-pane-visible": tabVisible ? "1" : "0",
                  "data-desk-pane-idx": splitActive && paneIdx >= 0 ? paneIdx : undefined,
                  className: paneClass,
                  style: paneStyle,
                  onPointerDownCapture: splitActive && tabVisible ? () => setFocusedPaneId(t.id) : undefined,
                },
                splitActive && paneIdx >= 0 && collapsed
                  ? collabDesk.renderSlimStrip(t.id, paneIdx)
                  : splitActive && paneIdx >= 0
                    ? collabDesk.renderPaneHead(t.id, paneIdx, t.id === focusedId)
                    : null,
                React.createElement(
                  "div",
                  { className: collapsed ? "hidden" : "flex flex-col" },
                  React.createElement(ChatSurfaceComp, {
                    tabId: t.id,
                    cwd: st.cwd ?? t.initialCwd ?? "~",
                    reuseKey: t.reuseKey,
                    sessionId: st.sessionId ?? sess.sessionId ?? ("sess-" + t.id),
                    messages: sess.conv ?? [],
                    state: st.attention === "confirm" ? "awaiting_approval" : st.attention === "working" ? "working" : "idle",
                    syncState: "waiting",
                    loading: false,
                    active: tabVisible && !collapsed,
                    agentId: st.agentId ?? t.initialAgentId ?? "claude-code",
                    running: Boolean(st.running),
                    canResume: false,
                    attention: st.attention ?? null,
                    readOnly: Boolean(t.readonly || t.permission === "discuss"),
                    readonlySupported: true,
                    skills: [],
                    mcps: [],
                    hooksEnabled: false,
                    hasStatusBar: false,
                    approval: sess.approval ?? null,
                    onApproveTool: (decision) => onTrackEvent?.("approveTool", { tabId: t.id, decision }),
                    launchPick: {
                      editable: false,
                      agentId: st.agentId ?? t.initialAgentId ?? "claude-code",
                      profileId: st.profileId ?? "p-default",
                      model: st.model ?? t.initialModel ?? "",
                      models: [st.model ?? t.initialModel ?? "model-1"],
                      effort: t.effort ?? "",
                      effortLevels: [],
                      permission: t.permission === "discuss" ? "discuss" : "write_tree",
                      permissionMode: t.permission === "discuss" ? null : (t.permissionMode ?? "ask"),
                      permissionModes: ["ask", "auto", "full"],
                      readonlySupported: true,
                      rememberPermission: false,
                    },
                    onSend: async (text) => {
                      onTrackEvent?.("userSend", { tabId: t.id, text });
                      return null;
                    },
                    onInterrupt: () => {
                      if (collabDesk.memberPaneIds.includes(t.id)) {
                        collabDesk.interruptPane(t.id);
                      } else {
                        onTrackEvent?.("interruptPane", { tabId: t.id });
                      }
                    },
                    onAllowWrite: () => {},
                    onOpenTerminal: () => {},
                  }),
                ),
              );
            }),
          ),
          collabDesk.launcherNode,
        );
      }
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
      name: "t15-test-boundaries",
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
  initialViewportWidth = 1600,
) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  Object.defineProperty(w, "innerWidth", {
    value: initialViewportWidth,
    configurable: true,
    writable: true,
  });

  const listeners = new Map<string, Set<(ev: { event: string; payload: unknown }) => void>>();
  const registerListen = (event: string, handler: (ev: { event: string; payload: unknown }) => void) => {
    let bucket = listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      listeners.set(event, bucket);
    }
    bucket.add(handler);
    return () => {
      bucket?.delete(handler);
    };
  };
  const emitTauriEvent = (event: string, payload: unknown) => {
    const bucket = listeners.get(event);
    if (!bucket) return;
    for (const fn of Array.from(bucket)) {
      fn({ event, payload });
    }
  };

  const g = globalThis as Record<string, unknown>;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];

  class StubDOMMatrix {
    multiplySelf() { return this; }
    preMultiplySelf() { return this; }
    invertSelf() { return this; }
    translateSelf() { return this; }
    scaleSelf() { return this; }
    rotateSelf() { return this; }
  }

  const bindings: Record<string, unknown> = {
    window: w,
    document: w.document,
    navigator: w.navigator,
    localStorage: w.localStorage,
    sessionStorage: w.sessionStorage,
    HTMLElement: w.HTMLElement,
    HTMLInputElement: w.HTMLInputElement,
    HTMLTextAreaElement: w.HTMLTextAreaElement,
    HTMLButtonElement: w.HTMLButtonElement,
    HTMLSelectElement: w.HTMLSelectElement,
    Element: w.Element,
    Node: w.Node,
    Event: w.Event,
    MouseEvent: w.MouseEvent,
    KeyboardEvent: w.KeyboardEvent,
    CustomEvent: w.CustomEvent,
    MutationObserver: w.MutationObserver,
    getComputedStyle: w.getComputedStyle.bind(w),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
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
    __t15Invoke: invokeImpl,
    __t15Listen: registerListen,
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
    join(process.cwd(), "t15-ui-bundle.cjs"),
    process.cwd(),
  );

  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);
  const act: (fn: () => Promise<void> | void) => Promise<void> = mod.exports.act;
  const flush = async (rounds = 5) => {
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
    root,
    act,
    flush,
    emitTauriEvent,
    setViewportWidth: async (nextW: number) => {
      await act(async () => {
        Object.defineProperty(w, "innerWidth", {
          value: nextW,
          configurable: true,
          writable: true,
        });
        w.dispatchEvent(new w.Event("resize"));
      });
      await flush(3);
    },
    createElement: mod.exports.createElement,
    useAppStore: mod.exports.useAppStore,
    CollabDeskTestBench: mod.exports.CollabDeskTestBench,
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

function setTextareaValue(w: JSDOM["window"], el: HTMLTextAreaElement, nextValue: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, nextValue);
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
}

function makeMsg(role: "user" | "assistant", text: string, id: string): ChatMessageDto {
  return {
    id,
    role,
    timestamp: "2026-12-16T03:00:00Z",
    blocks: [{ kind: "text", text }],
  };
}

function createF4FixtureDirs() {
  const isWindows = process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-t15-f4-"));
  const projectARoot = join(baseDir, "碱性电解水 综述 项目A");
  const projectBRoot = join(baseDir, "固态电池 对照 项目B");
  mkdirSync(join(projectARoot, ".ccode"), { recursive: true });
  mkdirSync(join(projectBRoot, ".ccode"), { recursive: true });
  return {
    isWindows,
    baseDir,
    projectARoot,
    projectBRoot,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

// ---------------------------------------------------------------------------
// 1. 纯逻辑单元测试
// ---------------------------------------------------------------------------

test("【T15 纯逻辑 1】成员变更只来自明确动作；一切布局动作与切项目绝不修改 memberPaneIds", () => {
  const scopeA = "scope:/proj/a";
  const scopeB = "scope:/proj/b";

  // 初始空态：即使外部传来多栏可见列表，没有明确动作绝不入桌
  const empty = createEmptyDeskMembership();
  assert.deepEqual(empty.memberPaneIds, []);
  const prunedEmpty = pruneClosedTabsFromDesk(empty, new Set(["t1", "t2", "t3", "t-b"]));
  assert.deepEqual(prunedEmpty.memberPaneIds, []);

  // 明确动作 1：开启 3 栏协作桌
  const s0 = launchDeskMembership({
    paneIds: ["t1", "t2", "t3"],
    ownerScopeKey: scopeA,
  });
  assert.deepEqual(s0.memberPaneIds, ["t1", "t2", "t3"]);
  assert.deepEqual(s0.paneOrder, ["t1", "t2", "t3"]);
  assert.equal(s0.ownerScopeKey, scopeA);

  // 布局动作 1：切列表 → 切多栏 → 切回自动
  const sList = toggleDeskViewMode(s0, false);
  assert.equal(sList.viewMode, "list");
  assert.deepEqual(sList.memberPaneIds, ["t1", "t2", "t3"]);

  const sMulti = toggleDeskViewMode(sList, true);
  assert.equal(sMulti.viewMode, "multi");
  assert.deepEqual(sMulti.memberPaneIds, ["t1", "t2", "t3"]);

  const sAuto = setDeskViewMode(sMulti, "auto");
  assert.equal(sAuto.viewMode, "auto");
  assert.deepEqual(sAuto.memberPaneIds, ["t1", "t2", "t3"]);

  // 布局动作 2：调换第 1 栏与第 2 栏顺序
  const sSwapped = swapDeskPaneOrder(sAuto, "t1", "t2");
  assert.deepEqual(sSwapped.paneOrder, ["t2", "t1", "t3"], "仅展示顺序变化");
  assert.deepEqual(sSwapped.memberPaneIds, ["t1", "t2", "t3"], "成员数组完全不变");

  // 布局动作 3：窄窗（1280px 只够 2 栏）派生可见栏与隐藏成员，再将隐藏成员切入
  const projNarrow = deriveDeskLayoutProjection({
    state: sSwapped,
    activeTabId: "t2",
    activeTabScopeKey: scopeA,
    viewportWidth: 1280,
    rightPaneOpen: false,
  });
  assert.deepEqual(projNarrow.visibleMemberIds, ["t2", "t1"]);
  assert.deepEqual(projNarrow.hiddenMemberIds, ["t3"]);
  assert.equal(projNarrow.space.hiddenMemberCount, 1);

  const sRevealed = revealHiddenDeskMember(sSwapped, "t3", projNarrow.space.visibleCount);
  assert.deepEqual(sRevealed.paneOrder, ["t2", "t3", "t1"]);
  assert.deepEqual(sRevealed.memberPaneIds, ["t1", "t2", "t3"], "切入隐藏成员绝不改变成员集合");

  // 布局动作 4：切换到项目 B，旧项目协作栏不在 B 中展示，且 B 的标签不进入成员
  assert.equal(isDeskInCurrentScope(sRevealed, "t-b", scopeB), false);
  const projInB = deriveDeskLayoutProjection({
    state: sRevealed,
    activeTabId: "t-b",
    activeTabScopeKey: scopeB,
    viewportWidth: 1920,
    rightPaneOpen: false,
  });
  assert.equal(projInB.deskExists, true);
  assert.equal(projInB.inCurrentScope, false);
  assert.deepEqual(projInB.visibleMemberIds, []);
  assert.deepEqual(projInB.hiddenMemberIds, ["t2", "t3", "t1"]);
  assert.deepEqual(sRevealed.memberPaneIds, ["t1", "t2", "t3"]);

  // 切回项目 A：按原成员与展示顺序完整恢复
  const projBackA = deriveDeskLayoutProjection({
    state: sRevealed,
    activeTabId: "t1",
    activeTabScopeKey: scopeA,
    viewportWidth: 1920,
    rightPaneOpen: false,
  });
  assert.equal(projBackA.inCurrentScope, true);
  assert.deepEqual(projBackA.visibleMemberIds, ["t2", "t3", "t1"]);

  // 明确动作 2 & 3：显式加入第 4 位成员、显式移出 1 位成员
  const sJoined = joinMemberToDesk(sRevealed, "t4", { visibleCount: 3 });
  assert.deepEqual(sJoined.memberPaneIds, ["t1", "t2", "t3", "t4"]);

  const sRemoved = removeMemberFromDesk(sJoined, "t4");
  assert.deepEqual(sRemoved.memberPaneIds, ["t1", "t2", "t3"]);

  // 明确动作 4：分屏组入与持久化恢复
  const sSplit = joinSplitTabsToDesk(createEmptyDeskMembership(), "t1", "t2", scopeA);
  assert.deepEqual(sSplit.memberPaneIds, ["t1", "t2"]);

  const restored = createInitialDeskMembership({
    paneIds: ["t1", "t2", "t3"],
    paneOrder: ["t3", "t1", "t2"],
    viewMode: "list",
    ownerScopeKey: scopeA,
    mode: "confirm",
    allowAllCommand: false,
    maxRounds: 20,
    paneMeta: {},
  });
  assert.deepEqual(restored.memberPaneIds, ["t1", "t2", "t3"]);
  assert.deepEqual(restored.paneOrder, ["t3", "t1", "t2"]);
  assert.equal(restored.viewMode, "list");
});

test("【T15 纯逻辑 2】SpaceViewMode 手动优先（宽度只在 auto 决定）、结束协作状态变换与会话身份绑定", () => {
  // 窄窗 1000px + 右栏展开：auto 下回落为 1 栏列表，但用户手动选 multi 时尊重用户选择并排多栏
  const autoNarrow = computeSpaceLayout({
    viewportWidth: 1000,
    rightPaneOpen: true,
    rightPaneWidth: 360,
    memberCount: 3,
    viewMode: "auto",
  });
  assert.equal(autoNarrow.visibleCount, 1);
  assert.equal(autoNarrow.listMode, true);
  assert.equal(autoNarrow.hiddenMemberCount, 2);

  const manualMultiOnNarrow = computeSpaceLayout({
    viewportWidth: 1000,
    rightPaneOpen: true,
    rightPaneWidth: 360,
    memberCount: 3,
    viewMode: "multi",
  });
  assert.equal(manualMultiOnNarrow.visibleCount, 3);
  assert.equal(manualMultiOnNarrow.listMode, false);
  assert.equal(manualMultiOnNarrow.hiddenMemberCount, 0);

  // 宽屏 1920px：用户手动选 list 时强制 1 栏列表
  const manualListOnWide = computeSpaceLayout({
    viewportWidth: 1920,
    rightPaneOpen: false,
    memberCount: 3,
    viewMode: "list",
  });
  assert.equal(manualListOnWide.visibleCount, 1);
  assert.equal(manualListOnWide.listMode, true);
  assert.equal(manualListOnWide.hiddenMemberCount, 2);

  // 结束协作：列表视图与多栏视图产出的退出结果一致——清成员、空分屏栏、保留当前查看会话
  const activeDesk = launchDeskMembership({
    paneIds: ["t1", "t2", "t3"],
    ownerScopeKey: "scope:/proj/a",
  });
  const exitFromMulti = computeExitDeskOutcome({
    state: activeDesk,
    activeTabId: "t1",
    focusedTabId: "t2",
  });
  assert.deepEqual(exitFromMulti.nextState.memberPaneIds, []);
  assert.equal(exitFromMulti.nextActiveId, "t2");
  assert.deepEqual(exitFromMulti.nextExtraPaneIds, []);
  assert.equal(exitFromMulti.nextFocusedPaneId, null);

  const exitFromList = computeExitDeskOutcome({
    state: setDeskViewMode(activeDesk, "list"),
    activeTabId: "t3",
    focusedTabId: null,
  });
  assert.deepEqual(exitFromList.nextState.memberPaneIds, []);
  assert.equal(exitFromList.nextActiveId, "t3");
  assert.deepEqual(exitFromList.nextExtraPaneIds, []);
  assert.equal(exitFromList.nextFocusedPaneId, null);

  // 会话身份绑定：调换栏位不改变快照中的 runId/generation/grantRevision，重启换代次拒绝旧待放行单
  const snaps = buildDeskPaneSnapshots({
    deskActive: true,
    inCurrentScope: true,
    deskId: "desk-x",
    blindRevealed: false,
    memberPaneIds: ["t1", "t2"],
    visiblePaneIds: ["t2", "t1"], // 屏幕上已调换顺序
    tabs: [
      { id: "t1", initialAgentId: "agy", initialModel: "gemini-3.1-pro", permissionMode: "ask", runId: "run-1" },
      { id: "t2", initialAgentId: "codex", initialModel: "gpt-5.4", permissionMode: "ask", runId: "run-2" },
    ],
    statuses: {
      t1: { running: true, startedAt: 10, runId: "run-1" },
      t2: { running: true, startedAt: 20, runId: "run-2" },
    },
    sessionByTab: {},
    paneMeta: {
      t1: { alias: "Agy", canCommand: true, branch: null },
      t2: { alias: "Codex", canCommand: false, branch: null },
    },
    autoBranches: {},
    grants: {
      t2: { deskId: "desk-x", generation: 20, runId: "run-2", revision: 3, tier: "auto" },
    },
  });
  const snapT2 = snaps.find((s) => s.tabId === "t2")!;
  assert.equal(snapT2.permissionTier, "auto");
  assert.equal(snapT2.grantRevision, 3);
  assert.equal(
    isDeliveryTargetSessionMatch(
      { targetTabId: "t2", targetRunId: "run-2", targetGeneration: 20 },
      snapT2,
    ),
    true,
  );
  assert.equal(
    isDeliveryTargetSessionMatch(
      { targetTabId: "t2", targetRunId: "run-2", targetGeneration: 21 },
      snapT2,
    ),
    false,
    "目标会话重启到代次 21 后，旧代次 20 的待放行指令必须拒绝",
  );

  // 作用域键：项目根、工作副本与 project-main 复用键归一到同一 scope
  const skRoot = resolveScopeKeyForTab({
    cwd: "C:\\Proj\\Alpha",
    projectPaths: ["C:\\Proj\\Alpha"],
    workspaces: [{ repoPath: "C:\\Proj\\Alpha", worktreePath: "C:\\WT\\alpha-lit" }],
    isWindows: true,
  });
  const skWt = resolveScopeKeyForTab({
    cwd: "c:/wt/alpha-lit/papers",
    projectPaths: ["C:\\Proj\\Alpha"],
    workspaces: [{ repoPath: "C:\\Proj\\Alpha", worktreePath: "C:\\WT\\alpha-lit" }],
    isWindows: true,
  });
  const skMainKey = resolveScopeKeyForTab({
    cwd: "",
    reuseKey: projectMainReuseKey("C:\\Proj\\Alpha", true),
    isWindows: true,
  });
  assert.equal(skRoot, skWt);
  assert.equal(skRoot, skMainKey);
  assert.ok(sanitizeDeskPaneIds("t1", ["t2"], new Set(["t1", "t2"])).length === 2);
});

// ---------------------------------------------------------------------------
// 2. A33：三栏协作桌 → 切列表 → 切回多栏 → 调换两栏 → 审批中再切一次
// ---------------------------------------------------------------------------

test("【T15 · A33】三栏切列表、直接追问、切回多栏、调换两栏并在审批期间再次切换，成员/草稿/模型/权限/在途消息/审批对象零漂移且不新建会话", async () => {
  const f4 = createF4FixtureDirs();
  const trackedEvents: Array<{ kind: string; payload: any }> = [];
  const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let latestSyncedState: any = null;

  const ui = mountUiHarness(async (cmd, args) => {
    invokeCalls.push({ cmd, args });
    if (cmd === "desk_sync_state") {
      latestSyncedState = args.state;
      return { active: Boolean((args.state as any)?.active), paneBranches: {}, paneStats: {}, costUsd: 0.42 };
    }
    if (cmd === "desk_adjudicate_tier_change") {
      const req = args.req as Record<string, any>;
      return {
        accepted: true,
        requested: req.requestedTier,
        approved: req.requestedTier,
        effective: req.requestedTier,
        rejectionReason: null,
        cacheImpact: "partial",
        cacheNote: "工具重算",
        newGrantRevision: Number(req.expectedGrantRevision ?? 1) + 1,
      };
    }
    if (cmd === "desk_approve_delivery") {
      return null;
    }
    return undefined;
  }, 1650);

  try {
    ui.useAppStore.setState({
      projectPaths: [f4.projectARoot, f4.projectBRoot],
      profiles: [
        { id: "p-agy", agent: "agy", name: "Agy 官方", models: ["gemini-3.1-pro"], slotMissing: false },
        { id: "p-claude", agent: "claude-code", name: "Claude 官方", models: ["claude-opus-4-6"], slotMissing: false },
        { id: "p-codex", agent: "codex", name: "Codex 官方", models: ["gpt-5.4"], slotMissing: false },
        { id: "p-gemini", agent: "gemini", name: "Gemini 官方", models: ["gemini-2.5-pro"], slotMissing: false },
      ],
    });

    const initialTabs = [
      {
        id: "t-main",
        initialCwd: f4.projectARoot,
        initialAgentId: "agy",
        initialTitle: "项目A主会话",
        initialModel: "gemini-3.1-pro",
        permission: "write_tree",
        permissionMode: "ask",
        reuseKey: projectMainReuseKey(f4.projectARoot, f4.isWindows),
        runId: "run-a-main",
        nativeMode: true,
      },
      {
        id: "t-rev1",
        initialCwd: f4.projectARoot,
        initialAgentId: "claude-code",
        initialTitle: "评审席一",
        initialModel: "claude-opus-4-6",
        permission: "discuss",
        readonly: true,
        permissionMode: null,
        runId: "run-a-rev1",
        nativeMode: true,
      },
      {
        id: "t-rev2",
        initialCwd: f4.projectARoot,
        initialAgentId: "codex",
        initialTitle: "评审席二",
        initialModel: "gpt-5.4",
        permission: "write_tree",
        permissionMode: "ask",
        runId: "run-a-rev2",
        nativeMode: true,
      },
      {
        id: "t-proj-b",
        initialCwd: f4.projectBRoot,
        initialAgentId: "gemini",
        initialTitle: "项目B会话",
        initialModel: "gemini-2.5-pro",
        permission: "write_tree",
        permissionMode: "ask",
        reuseKey: projectMainReuseKey(f4.projectBRoot, f4.isWindows),
        runId: "run-b-main",
        nativeMode: true,
      },
    ];

    const statuses: Record<string, any> = {
      "t-main": {
        running: true,
        agentId: "agy",
        profileId: "p-agy",
        model: "gemini-3.1-pro",
        title: "项目A主会话",
        cwd: f4.projectARoot,
        attention: null,
        runId: "run-a-main",
        startedAt: 101,
        sessionId: "sess-a-main",
      },
      "t-rev1": {
        running: true,
        agentId: "claude-code",
        profileId: "p-claude",
        model: "claude-opus-4-6",
        title: "评审席一",
        cwd: f4.projectARoot,
        attention: "working",
        runId: "run-a-rev1",
        startedAt: 202,
        sessionId: "sess-a-rev1",
      },
      "t-rev2": {
        running: true,
        agentId: "codex",
        profileId: "p-codex",
        model: "gpt-5.4",
        title: "评审席二",
        cwd: f4.projectARoot,
        attention: null,
        runId: "run-a-rev2",
        startedAt: 303,
        sessionId: "sess-a-rev2",
      },
      "t-proj-b": {
        running: true,
        agentId: "gemini",
        profileId: "p-gemini",
        model: "gemini-2.5-pro",
        title: "项目B会话",
        cwd: f4.projectBRoot,
        attention: null,
        runId: "run-b-main",
        startedAt: 404,
        sessionId: "sess-b-main",
      },
    };

    const sessionByTab: Record<string, any> = {
      "t-main": {
        agentId: "agy",
        sessionId: "sess-a-main",
        conv: [makeMsg("assistant", "主对话已整理好检索策略初稿。", "m-a1")],
      },
      "t-rev1": {
        agentId: "claude-code",
        sessionId: "sess-a-rev1",
        pendingReply: true,
        conv: [makeMsg("assistant", "评审席一正在核对纳入排除标准。", "m-r1")],
      },
      "t-rev2": {
        agentId: "codex",
        sessionId: "sess-a-rev2",
        conv: [makeMsg("assistant", "评审席二准备复核统计口径。", "m-r2")],
      },
      "t-proj-b": {
        agentId: "gemini",
        sessionId: "sess-b-main",
        conv: [makeMsg("assistant", "项目 B 的独立记录。", "m-b1")],
      },
    };

    const benchRef: { current: any } = { current: null };
    const renderBench = () =>
      ui.createElement(ui.CollabDeskTestBench, {
        initialTabs,
        initialActiveId: "t-main",
        statuses,
        sessionByTab,
        onTrackEvent: (kind: string, payload: any) => trackedEvents.push({ kind, payload }),
        exposeRef: benchRef,
      });

    await ui.act(async () => {
      ui.root.render(renderBench());
    });
    await ui.flush();

    // 打开启动器，选「组合已开对话」把项目 A 的 3 段已开对话组入协作桌（确认项目 B 没有被预勾选！）
    await ui.act(async () => {
      benchRef.current.setLauncherOpen(true);
    });
    await ui.flush();

    const existingTabBtn = Array.from(ui.body.querySelectorAll("[role='tab']")).find((b) =>
      b.textContent?.includes("组合已开对话"),
    ) as HTMLButtonElement;
    assert.ok(existingTabBtn, "启动器应包含组合已开对话页签");
    await ui.act(async () => existingTabBtn.click());
    await ui.flush(2);

    const submitLaunchBtn = ui.body.querySelector("[data-desk-launch-submit='1']") as HTMLButtonElement;
    await ui.act(async () => submitLaunchBtn.click());
    await ui.flush();

    assert.deepEqual(
      benchRef.current.memberPaneIds,
      ["t-main", "t-rev1", "t-rev2"],
      "启动器默认只预勾当前项目的 3 段对话，项目 B 未被预勾入桌",
    );
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-main", "t-rev1", "t-rev2"]);

    // 对 t-rev2 做一次原子权限升级（ask -> auto，grantRevision 升为 2），后续切换不得丢失或重新请求授权
    const tierAccepted = await benchRef.current.adjudicatePaneTierChange("t-rev2", "auto");
    assert.equal(tierAccepted, true);
    await ui.flush();
    const tierCallsBeforeSwitches = invokeCalls.filter((c) => c.cmd === "desk_adjudicate_tier_change").length;
    assert.equal(tierCallsBeforeSwitches, 1);

    // 在三栏各自的真实 ChatComposer 输入框中写入不同的未发送草稿
    const getTextareaForTab = (tid: string) =>
      ui.body.querySelector(`[data-pane-host='${tid}'] textarea`) as HTMLTextAreaElement;
    await ui.act(async () => {
      setTextareaValue(ui.w, getTextareaForTab("t-main"), "主会话未发送草稿：请补充碱性条件");
      setTextareaValue(ui.w, getTextareaForTab("t-rev1"), "评审席一未发送草稿：核对催化剂寿命");
      setTextareaValue(ui.w, getTextareaForTab("t-rev2"), "评审席二未发送草稿：检查电流密度单位");
    });
    await ui.flush(2);

    // 触发一条发往 t-rev1 的跨栏在途消息（wait: true）
    await ui.act(async () => {
      ui.emitTauriEvent("desk:deliver", {
        deliveryId: "del-inflight-r1",
        deskId: "desk-live",
        fromTabId: "t-main",
        fromAlias: "Agy",
        targetTabId: "t-rev1",
        targetAlias: "Claude",
        message: "请核查 12 篇待确认文献的实验时长",
        roundNumber: 1,
        maxRounds: 20,
        wait: true,
      });
    });
    await ui.flush();
    assert.match(
      ui.body.querySelector("[data-collab-desk-bar]")?.textContent ?? "",
      /Agy → Claude · 第 1 次/,
      "控制条应显示发往评审席一的在途跨栏消息",
    );

    // 记录切换前的会话新建/启动类调用基线（之后全程必须保持新增 0 次）
    const spawnCmdRe = /^(pty_spawn|chat_channel_start|create_workspace)$/;
    const baseAddTabCount = trackedEvents.filter((e) => e.kind === "addTab").length;
    const baseSpawnCount = invokeCalls.filter((c) => spawnCmdRe.test(c.cmd)).length;

    // 第一步：三栏 → 切列表视图
    const toggleViewBtn = () =>
      ui.body.querySelector("[data-desk-toggle-view='1']") as HTMLButtonElement;
    await ui.act(async () => toggleViewBtn().click());
    await ui.flush();

    assert.equal(benchRef.current.splitActive, false, "切列表视图后仅单栏可见");
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-main", "t-rev1", "t-rev2"], "成员集合不变");
    const barInList = ui.body.querySelector("[data-collab-desk-bar]")!;
    assert.match(barInList.textContent ?? "", /协作进行中 · 第 1 轮/);
    assert.match(barInList.textContent ?? "", /另有 2 位/);

    // 在列表视图中通过「另有 2 位」切换到 t-rev1，验证它是完整真实会话、保留草稿并能直接发送追问
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-hidden-members='1']") as HTMLButtonElement).click();
    });
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-hidden-pick='t-rev1']") as HTMLButtonElement).click();
    });
    await ui.flush();
    assert.equal(benchRef.current.activeId, "t-rev1");
    assert.equal(
      ui.body.querySelector("[data-pane-host='t-rev1']")?.getAttribute("data-pane-visible"),
      "1",
    );
    assert.equal(getTextareaForTab("t-rev1").value, "评审席一未发送草稿：核对催化剂寿命");

    // 第二步：列表视图 → 切回多栏
    await ui.act(async () => toggleViewBtn().click());
    await ui.flush();
    assert.equal(benchRef.current.splitActive, true);
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-main", "t-rev1", "t-rev2"]);
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-main", "t-rev1", "t-rev2"]);

    // 第三步：调换前两栏位置（t-rev1 与 t-main 互换）
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-swap-pane='t-rev1']") as HTMLButtonElement).click();
    });
    await ui.flush();
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-rev1", "t-main", "t-rev2"]);
    assert.deepEqual(
      benchRef.current.memberPaneIds,
      ["t-main", "t-rev1", "t-rev2"],
      "调换栏位顺序绝不改动成员集合",
    );
    // 校验第 0 栏栏头展示的是 t-rev1（非指挥），第 1 栏栏头展示的是 t-main（仍带指挥皇冠）
    const crownRev1 = ui.body.querySelector("[data-desk-crown='t-rev1']") as HTMLButtonElement;
    const crownMain = ui.body.querySelector("[data-desk-crown='t-main']") as HTMLButtonElement;
    assert.equal(crownRev1.getAttribute("aria-pressed"), "false");
    assert.equal(crownMain.getAttribute("aria-pressed"), "true");

    // 第四步：在 t-rev2 处于待审批（工具审批 + 跨栏待放行）时，调换 t-rev2 栏位并再做一次列表 ↔ 多栏切换
    statuses["t-rev2"] = { ...statuses["t-rev2"], attention: "confirm" };
    sessionByTab["t-rev2"] = {
      ...sessionByTab["t-rev2"],
      approval: {
        id: "tool-appr-r2",
        kind: "command",
        title: "运行统计校验脚本",
        command: "python scripts/check_stats.py",
      },
    };
    await ui.act(async () => {
      ui.root.render(renderBench());
    });
    await ui.act(async () => {
      ui.emitTauriEvent("desk:delivery-pending", {
        deliveryId: "del-pending-r2",
        deskId: "desk-live",
        fromTabId: "t-main",
        fromAlias: "Agy",
        targetTabId: "t-rev2",
        targetAlias: "Codex",
        message: "请对纳入表做独立交叉计数",
        roundNumber: 2,
        maxRounds: 20,
        wait: false,
      });
    });
    await ui.flush();

    // 调换 t-rev2 到中间栏，再切列表 → 再恢复多栏
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-swap-pane='t-rev2']") as HTMLButtonElement).click();
    });
    await ui.flush();
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-rev1", "t-rev2", "t-main"]);

    await ui.act(async () => toggleViewBtn().click());
    await ui.flush();
    assert.equal(benchRef.current.splitActive, false);

    await ui.act(async () => toggleViewBtn().click());
    await ui.flush();
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-rev1", "t-rev2", "t-main"]);

    // --- A33 全部核心断言 ---
    // 1) 成员集合不变
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-main", "t-rev1", "t-rev2"]);

    // 2) 三栏未发送草稿原样保留
    assert.equal(getTextareaForTab("t-main").value, "主会话未发送草稿：请补充碱性条件");
    assert.equal(getTextareaForTab("t-rev1").value, "评审席一未发送草稿：核对催化剂寿命");
    assert.equal(getTextareaForTab("t-rev2").value, "评审席二未发送草稿：检查电流密度单位");

    // 3) 模型、权限与授权修订号不变，且没有因切视图重新请求授权
    await ui.act(async () => {
      await new Promise((r) => setTimeout(r, 220));
    });
    await ui.flush();
    assert.ok(latestSyncedState?.active, "desk_sync_state 应保持激活快照");
    const syncedByTab = Object.fromEntries(
      (latestSyncedState.panes as any[]).map((p) => [p.tabId, p]),
    );
    assert.equal(syncedByTab["t-main"].model, "gemini-3.1-pro");
    assert.equal(syncedByTab["t-main"].permissionTier, "ask");
    assert.equal(syncedByTab["t-rev1"].model, "claude-opus-4-6");
    assert.equal(syncedByTab["t-rev1"].permissionTier, "discuss");
    assert.equal(syncedByTab["t-rev2"].model, "gpt-5.4");
    assert.equal(syncedByTab["t-rev2"].permissionTier, "auto");
    assert.equal(syncedByTab["t-rev2"].grantRevision, 2);
    assert.equal(
      invokeCalls.filter((c) => c.cmd === "desk_adjudicate_tier_change").length,
      tierCallsBeforeSwitches,
      "切视图与换栏位不得重复请求授权",
    );

    // 4) 在途消息仍绑定在原接收会话 t-rev1，待审批横幅与「等你批准」状态跟着 t-rev2 走（未串到 t-main 或 t-rev1）
    const hostRev2 = ui.body.querySelector("[data-pane-host='t-rev2']")!;
    const hostMain = ui.body.querySelector("[data-pane-host='t-main']")!;
    assert.ok(
      hostRev2.querySelector("[data-desk-pending-banner='del-pending-r2']"),
      "待放行横幅必须跟在 t-rev2 所在栏位下",
    );
    assert.equal(
      hostMain.querySelector("[data-desk-pending-banner='del-pending-r2']"),
      null,
      "原来的右栏位置（现为 t-main）不得残留 t-rev2 的审批横幅",
    );
    assert.match(
      hostRev2.querySelector("[data-desk-pane-head='t-rev2']")?.textContent ?? "",
      /等你批准/,
    );
    assert.ok(
      ui.body.querySelector("[data-desk-awaiting-jump='t-rev2']"),
      "顶栏待审批直跳胶囊仍指向 t-rev2",
    );

    // 点击放行按钮，验证放行指令按原 deliveryId 发往原会话
    await ui.act(async () => {
      (hostRev2.querySelector("[data-desk-approve='del-pending-r2']") as HTMLButtonElement).click();
    });
    await ui.flush();
    assert.ok(
      invokeCalls.some(
        (c) => c.cmd === "desk_approve_delivery" && c.args.deliveryId === "del-pending-r2",
      ),
    );

    // 5) 全程新建/启动会话调用次数为 0
    assert.equal(trackedEvents.filter((e) => e.kind === "addTab").length - baseAddTabCount, 0);
    assert.equal(invokeCalls.filter((c) => spawnCmdRe.test(c.cmd)).length - baseSpawnCount, 0);
  } finally {
    await ui.cleanup();
    f4.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. A34：项目 A 开协作桌 → 切项目 B → 回项目 A → 列表视图点「结束协作」
// ---------------------------------------------------------------------------

test("【T15 · A34】项目 A 开协作桌后切到项目 B 再返回 A（B 不自动入桌），在列表视图点「结束协作」保留全部运行会话、不起新分屏、不开启动器、零误停", async () => {
  const f4 = createF4FixtureDirs();
  const trackedEvents: Array<{ kind: string; payload: any }> = [];
  const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  const ui = mountUiHarness(async (cmd, args) => {
    invokeCalls.push({ cmd, args });
    return undefined;
  }, 1650);

  try {
    ui.useAppStore.setState({
      projectPaths: [f4.projectARoot, f4.projectBRoot],
      profiles: [
        { id: "p-agy", agent: "agy", name: "Agy 官方", models: ["gemini-3.1-pro"], slotMissing: false },
        { id: "p-claude", agent: "claude-code", name: "Claude 官方", models: ["claude-opus-4-6"], slotMissing: false },
        { id: "p-codex", agent: "codex", name: "Codex 官方", models: ["gpt-5.4"], slotMissing: false },
      ],
    });

    const initialTabs = [
      {
        id: "t-a1",
        initialCwd: f4.projectARoot,
        initialAgentId: "agy",
        initialTitle: "A主对话",
        initialModel: "gemini-3.1-pro",
        reuseKey: projectMainReuseKey(f4.projectARoot, f4.isWindows),
        nativeMode: true,
      },
      {
        id: "t-a2",
        initialCwd: f4.projectARoot,
        initialAgentId: "claude-code",
        initialTitle: "A评审一",
        initialModel: "claude-opus-4-6",
        permission: "discuss",
        readonly: true,
        nativeMode: true,
      },
      {
        id: "t-a3",
        initialCwd: f4.projectARoot,
        initialAgentId: "codex",
        initialTitle: "A评审二",
        initialModel: "gpt-5.4",
        nativeMode: true,
      },
      {
        id: "t-b1",
        initialCwd: f4.projectBRoot,
        initialAgentId: "claude-code",
        initialTitle: "B主对话",
        initialModel: "claude-opus-4-6",
        reuseKey: projectMainReuseKey(f4.projectBRoot, f4.isWindows),
        nativeMode: true,
      },
    ];

    const statuses: Record<string, any> = {
      "t-a1": { running: true, agentId: "agy", cwd: f4.projectARoot, attention: "working" },
      "t-a2": { running: true, agentId: "claude-code", cwd: f4.projectARoot, attention: "working" },
      "t-a3": { running: true, agentId: "codex", cwd: f4.projectARoot, attention: "working" },
      "t-b1": { running: true, agentId: "claude-code", cwd: f4.projectBRoot, attention: null },
    };

    const benchRef: { current: any } = { current: null };
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.CollabDeskTestBench, {
          initialTabs,
          initialActiveId: "t-a1",
          statuses,
          sessionByTab: {},
          onTrackEvent: (kind: string, payload: any) => trackedEvents.push({ kind, payload }),
          exposeRef: benchRef,
        }),
      );
    });
    await ui.flush();

    // 在项目 A 中组合已开对话开启 3 栏协作桌
    await ui.act(async () => benchRef.current.setLauncherOpen(true));
    await ui.flush();
    const existingTabBtn = Array.from(ui.body.querySelectorAll("[role='tab']")).find((b) =>
      b.textContent?.includes("组合已开对话"),
    ) as HTMLButtonElement;
    await ui.act(async () => existingTabBtn.click());
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-launch-submit='1']") as HTMLButtonElement).click();
    });
    await ui.flush();

    assert.deepEqual(benchRef.current.memberPaneIds, ["t-a1", "t-a2", "t-a3"]);
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-a1", "t-a2", "t-a3"]);
    assert.ok(ui.body.querySelector("[data-collab-desk-bar]"), "项目 A 显示协作桌控制条");

    // 切到项目 B（点击侧栏 t-b1）
    await ui.act(async () => {
      (ui.body.querySelector("[data-sidebar-tab='t-b1']") as HTMLButtonElement).click();
    });
    await ui.flush();

    assert.equal(benchRef.current.inCurrentScope, false, "项目 B 不属于项目 A 的协作桌作用域");
    assert.equal(
      ui.body.querySelector("[data-collab-desk-bar]"),
      null,
      "切到项目 B 后不展示项目 A 的协作桌控制条",
    );
    assert.deepEqual(
      benchRef.current.visiblePaneIds,
      ["t-b1"],
      "项目 B 仅单栏显示自身会话，不并排露出项目 A 的协作栏",
    );
    assert.deepEqual(
      benchRef.current.memberPaneIds,
      ["t-a1", "t-a2", "t-a3"],
      "项目 B 的标签绝不会自动并入项目 A 的协作桌成员",
    );

    // 切回项目 A（点击侧栏 t-a1）
    await ui.act(async () => {
      (ui.body.querySelector("[data-sidebar-tab='t-a1']") as HTMLButtonElement).click();
    });
    await ui.flush();

    assert.equal(benchRef.current.inCurrentScope, true);
    assert.deepEqual(
      benchRef.current.memberPaneIds,
      ["t-a1", "t-a2", "t-a3"],
      "回到项目 A 后协作桌按原成员恢复，不含 t-b1",
    );
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-a1", "t-a2", "t-a3"]);
    assert.ok(ui.body.querySelector("[data-collab-desk-bar]"));

    // 先切到列表视图，再在列表视图点击「结束协作」
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-toggle-view='1']") as HTMLButtonElement).click();
    });
    await ui.flush();
    assert.equal(benchRef.current.splitActive, false, "已进入单栏列表视图");

    const launcherOpensBeforeExit = trackedEvents.filter((e) => e.kind === "openLauncher").length;
    const exitBtn = ui.body.querySelector("[data-desk-exit='1']") as HTMLButtonElement;
    assert.ok(exitBtn, "列表视图控制条必须提供明确的「结束协作」按钮");
    assert.match(exitBtn.textContent ?? "", /结束协作/);

    await ui.act(async () => exitBtn.click());
    await ui.flush();

    // --- A34 全部核心断言 ---
    assert.deepEqual(benchRef.current.memberPaneIds, [], "协作成员关系已解除");
    assert.equal(ui.body.querySelector("[data-collab-desk-bar]"), null, "协作控制条已收起");
    assert.equal(loadPersistedDeskLayout(new Set(["t-a1", "t-a2", "t-a3", "t-b1"])), null);

    // 1) 所有会话都仍在侧栏且保持运行
    assert.equal(ui.body.querySelectorAll("[data-sidebar-tab]").length, 4);
    assert.deepEqual(
      benchRef.current.tabs.map((t: any) => t.id),
      ["t-a1", "t-a2", "t-a3", "t-b1"],
    );
    assert.equal(statuses["t-a1"].running, true);
    assert.equal(statuses["t-a2"].running, true);
    assert.equal(statuses["t-a3"].running, true);

    // 2) 没有启动新分屏、没有打开启动器
    assert.equal(benchRef.current.splitActive, false);
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-a1"]);
    assert.equal(benchRef.current.launcherOpen, false);
    assert.equal(
      trackedEvents.filter((e) => e.kind === "openLauncher").length,
      launcherOpensBeforeExit,
      "列表视图点结束协作不得弹出协作桌启动器",
    );
    assert.equal(ui.body.querySelector("[data-desk-launch-submit='1']"), null);

    // 3) 没有任何停止任务或关闭标签调用
    assert.equal(trackedEvents.filter((e) => e.kind === "interruptPane").length, 0);
    assert.equal(trackedEvents.filter((e) => e.kind === "closeTab").length, 0);
    assert.equal(
      invokeCalls.filter((c) => /^(chat_channel_interrupt|pty_kill)$/.test(c.cmd)).length,
      0,
    );
  } finally {
    await ui.cleanup();
    f4.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. 窄窗「另有 1 位」切换保活 + 「停止任务」只停选中栏
// ---------------------------------------------------------------------------

test("【T15 · 窄窗与单栏停任务】宽度仅够 2 栏时显示 2 栏与「另有 1 位」并支持无损换人；「停止任务」只停选中栏不影响同伴", async () => {
  const f4 = createF4FixtureDirs();
  const trackedEvents: Array<{ kind: string; payload: any }> = [];

  // 初始窗口宽度设为 1280px（computeSpaceLayout: 1280 - 220 = 1060 -> maxVisiblePanes = 2）
  const ui = mountUiHarness(async () => undefined, 1280);

  try {
    ui.useAppStore.setState({
      projectPaths: [f4.projectARoot],
      profiles: [
        { id: "p-agy", agent: "agy", name: "Agy 官方", models: ["gemini-3.1-pro"], slotMissing: false },
        { id: "p-claude", agent: "claude-code", name: "Claude 官方", models: ["claude-opus-4-6"], slotMissing: false },
        { id: "p-codex", agent: "codex", name: "Codex 官方", models: ["gpt-5.4"], slotMissing: false },
      ],
    });

    const initialTabs = [
      { id: "t-1", initialCwd: f4.projectARoot, initialAgentId: "agy", initialTitle: "主控", initialModel: "gemini-3.1-pro", nativeMode: true },
      { id: "t-2", initialCwd: f4.projectARoot, initialAgentId: "claude-code", initialTitle: "审稿A", initialModel: "claude-opus-4-6", nativeMode: true },
      { id: "t-3", initialCwd: f4.projectARoot, initialAgentId: "codex", initialTitle: "审稿B", initialModel: "gpt-5.4", nativeMode: true },
    ];

    const statuses: Record<string, any> = {
      "t-1": { running: true, agentId: "agy", model: "gemini-3.1-pro", cwd: f4.projectARoot, attention: "working" },
      "t-2": { running: true, agentId: "claude-code", model: "claude-opus-4-6", cwd: f4.projectARoot, attention: "working" },
      "t-3": { running: true, agentId: "codex", model: "gpt-5.4", cwd: f4.projectARoot, attention: "working" },
    };

    const benchRef: { current: any } = { current: null };
    const renderBench = () =>
      ui.createElement(ui.CollabDeskTestBench, {
        initialTabs,
        initialActiveId: "t-1",
        statuses,
        sessionByTab: {
          "t-1": { pendingReply: true },
          "t-2": { pendingReply: true },
          "t-3": { pendingReply: true },
        },
        onTrackEvent: (kind: string, payload: any) => trackedEvents.push({ kind, payload }),
        exposeRef: benchRef,
      });

    await ui.act(async () => {
      ui.root.render(renderBench());
    });
    await ui.flush();

    // 开启 3 位成员协作桌
    await ui.act(async () => benchRef.current.setLauncherOpen(true));
    await ui.flush();
    const existingTabBtn = Array.from(ui.body.querySelectorAll("[role='tab']")).find((b) =>
      b.textContent?.includes("组合已开对话"),
    ) as HTMLButtonElement;
    await ui.act(async () => existingTabBtn.click());
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-launch-submit='1']") as HTMLButtonElement).click();
    });
    await ui.flush();

    // 1) 窄窗断言：成员 3 位，可见 2 栏，顶栏展示「另有 1 位」
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-1", "t-2", "t-3"]);
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-1", "t-2"]);
    const hiddenBtn = ui.body.querySelector("[data-desk-hidden-members='1']") as HTMLButtonElement;
    assert.ok(hiddenBtn, "窄窗放不下第 3 栏时必须显示「另有 1 位」按钮");
    assert.match(hiddenBtn.textContent ?? "", /另有 1 位/);

    // 在 t-2 被换下前给它写一段未发送草稿
    const getTextarea = (tid: string) =>
      ui.body.querySelector(`[data-pane-host='${tid}'] textarea`) as HTMLTextAreaElement;
    await ui.act(async () => {
      setTextareaValue(ui.w, getTextarea("t-2"), "t-2 被换下前的草稿");
    });

    // 2) 点击「另有 1 位」切入 t-3，验证被换下的 t-2 仍在运行且出现在「另有 1 位」菜单中
    await ui.act(async () => hiddenBtn.click());
    const pickT3 = ui.body.querySelector("[data-desk-hidden-pick='t-3']") as HTMLButtonElement;
    assert.ok(pickT3, "展开菜单应列出隐藏运行中的第 3 位成员");
    assert.match(pickT3.textContent ?? "", /运行中/);
    await ui.act(async () => pickT3.click());
    await ui.flush();

    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-1", "t-3"]);
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-1", "t-2", "t-3"]);
    assert.equal(statuses["t-2"].running, true, "被换下的 t-2 保持运行");
    assert.equal(getTextarea("t-2").value, "t-2 被换下前的草稿", "被换下的 t-2 草稿完整保留");

    // 再次点开「另有 1 位」，确认现在里面列出的是仍在运行中的 t-2
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-hidden-members='1']") as HTMLButtonElement).click();
    });
    const pickT2 = ui.body.querySelector("[data-desk-hidden-pick='t-2']") as HTMLButtonElement;
    assert.ok(pickT2, "被换下的 t-2 应出现在「另有 1 位」列表里");
    assert.match(pickT2.textContent ?? "", /运行中/);

    // 3) 窗口拉宽到 1650px（auto 模式自动展开 3 栏，「另有 N 位」消失）
    await ui.setViewportWidth(1650);
    assert.deepEqual(benchRef.current.visiblePaneIds, ["t-1", "t-3", "t-2"]);
    assert.equal(ui.body.querySelector("[data-desk-hidden-members='1']"), null);

    // 4) 「停止任务」只停选中那一栏，不影响其他成员、不解散协作桌
    const stopT3Btn = ui.body.querySelector("[data-desk-stop-pane='t-3']") as HTMLButtonElement;
    assert.ok(stopT3Btn, "忙碌栏头应提供独立的「停止任务」按钮");
    await ui.act(async () => stopT3Btn.click());
    await ui.flush();

    assert.deepEqual(
      trackedEvents.filter((e) => e.kind === "interruptPane").map((e) => e.payload.tabId),
      ["t-3"],
      "点击 t-3 的停止任务只向 t-3 发送中断，绝不波及 t-1 或 t-2",
    );
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-1", "t-2", "t-3"], "停止单栏任务不解散协作桌");
    assert.equal(benchRef.current.splitActive, true);

    // 切到列表视图选中 t-2，点击控制条上的「停止任务」同样只停 t-2
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-toggle-view='1']") as HTMLButtonElement).click();
    });
    await ui.flush();
    await ui.act(async () => {
      (ui.body.querySelector("[data-sidebar-tab='t-2']") as HTMLButtonElement).click();
    });
    await ui.flush();
    const stopFocusedBtn = ui.body.querySelector("[data-desk-stop-focused='1']") as HTMLButtonElement;
    assert.ok(stopFocusedBtn, "列表视图选中忙碌会话时控制条应提供「停止任务」按钮");
    await ui.act(async () => stopFocusedBtn.click());
    await ui.flush();
    assert.deepEqual(
      trackedEvents.filter((e) => e.kind === "interruptPane").map((e) => e.payload.tabId),
      ["t-3", "t-2"],
      "列表视图点击停止任务仅停当前选中的 t-2，不影响 t-1",
    );

    // 5) 显式「移出」与「加入协作」按钮可独立改变成员，不误停或关闭原会话
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-toggle-view='1']") as HTMLButtonElement).click();
    });
    await ui.flush();
    await ui.act(async () => {
      (ui.body.querySelector("[data-desk-remove-member='t-2']") as HTMLButtonElement).click();
    });
    await ui.flush();
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-1", "t-3"], "显式点移出后成员变为 2 位");
    assert.equal(statuses["t-2"].running, true, "被移出的会话仍在侧栏运行");

    // 在侧栏点开已移出的同项目会话 t-2，自动进入列表视图，点「加入协作」显式重新入桌
    await ui.act(async () => {
      (ui.body.querySelector("[data-sidebar-tab='t-2']") as HTMLButtonElement).click();
    });
    await ui.flush();
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-1", "t-3"], "仅查看同项目非成员会话不会自动入桌");
    const joinCurrentBtn = ui.body.querySelector("[data-desk-join-current='1']") as HTMLButtonElement;
    assert.ok(joinCurrentBtn, "查看同项目非成员会话时提供显式「加入协作」入口");
    await ui.act(async () => joinCurrentBtn.click());
    await ui.flush();
    assert.deepEqual(benchRef.current.memberPaneIds, ["t-1", "t-3", "t-2"], "点击加入协作后才显式入桌");
  } finally {
    await ui.cleanup();
    f4.cleanup();
  }
});

test("【4.9】分屏的两段对话归属不同时只并排：不进协作组、给一句提示；同项目（含工作副本）照常入组", async () => {
  const f4 = createF4FixtureDirs();
  const nested = join(f4.projectARoot, "nested");
  const worktree = join(f4.baseDir, "wt", "notes");
  const tracked: Array<{ kind: string; payload: any }> = [];
  const ui = mountUiHarness(async (cmd) =>
    cmd === "list_workspaces"
      ? [{ id: "w1", name: "notes", repoPath: f4.projectARoot, worktreePath: worktree, branch: "b", baseBranch: "main", status: "active", mergedAt: null }]
      : undefined, 1650);
  try {
    ui.useAppStore.setState({ projectPaths: [f4.projectARoot, nested] });
    const cwds: Record<string, string> = { "t-main": f4.projectARoot, "t-nested": nested, "t-ws": worktree, "t-other": f4.projectARoot };
    const ref: { current: any } = { current: null };
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.CollabDeskTestBench, {
        initialTabs: Object.entries(cwds).map(([id, cwd]) => ({ id, initialCwd: cwd, initialAgentId: "claude-code", initialTitle: id })),
        initialActiveId: "t-main",
        statuses: Object.fromEntries(Object.entries(cwds).map(([id, cwd]) => [id, { running: true, agentId: "claude-code", cwd, attention: null }])),
        sessionByTab: {},
        onTrackEvent: (kind: string, payload: any) => tracked.push({ kind, payload }),
        exposeRef: ref,
      }));
    });
    await ui.flush();
    const split = async (a: string, b: string) => { await ui.act(async () => { await ref.current.joinSplitTabs(a, b); }); await ui.flush(); };

    await split("t-main", "t-nested");
    assert.deepEqual(ref.current.visiblePaneIds, ["t-main", "t-nested"], "照样并排");
    assert.deepEqual(ref.current.memberPaneIds, [], "不同项目不进协作组");
    assert.equal(ref.current.inCurrentScope, false);
    assert.ok(tracked.some((e) => e.kind === "toast" && /不同项目/.test(e.payload.msg)));

    // 收起一栏回到单栏
    await ui.act(async () => ref.current.removeMember("t-nested"));
    await ui.flush();
    assert.deepEqual(ref.current.visiblePaneIds, ["t-main"]);

    // 工作副本属于同一项目：照常入组
    await split("t-main", "t-ws");
    assert.deepEqual(ref.current.memberPaneIds, ["t-main", "t-ws"]);
    assert.deepEqual(ref.current.visiblePaneIds, ["t-main", "t-ws"]);

    // 已有协作组时再和别的项目并排：成员名单不变，切走再回来协作组还在
    await split("t-main", "t-nested");
    assert.deepEqual(ref.current.memberPaneIds, ["t-main", "t-ws"]);
    assert.deepEqual(ref.current.visiblePaneIds, ["t-main", "t-nested"]);
    await ui.act(async () => ref.current.activateTab("t-other"));
    await ui.flush();
    assert.deepEqual(ref.current.visiblePaneIds, ["t-other"]);
    await ui.act(async () => ref.current.activateTab("t-main"));
    await ui.flush();
    assert.deepEqual(ref.current.memberPaneIds, ["t-main", "t-ws"]);
  } finally {
    await ui.cleanup();
    f4.cleanup();
  }
});

test("并排一步到位：窄窗两段直接多栏；桌上有别人或已满时只并排、成员不变；可见栏里没有就提到最前", () => {
  const scope = "scope:/p";
  const empty = createEmptyDeskMembership();
  const pair = planSplitPair(empty, "t1", "t2", scope, 1);
  assert.ok(pair.kind === "desk");
  assert.equal(pair.state.viewMode, "multi", "放不下两栏时也不停在列表视图");
  const narrow = deriveDeskLayoutProjection({
    state: pair.state, activeTabId: "t1", activeTabScopeKey: scope, viewportWidth: 1000, rightPaneOpen: true, rightPaneWidth: 360,
  });
  assert.deepEqual(narrow.visibleMemberIds, ["t1", "t2"]);

  const wide = planSplitPair(empty, "t1", "t2", scope, 3);
  assert.ok(wide.kind === "desk" && wide.state.viewMode === "auto");

  const three = launchDeskMembership({ paneIds: ["a", "b", "t1"], ownerScopeKey: scope, viewMode: "auto" });
  assert.deepEqual(planSplitPair(three, "t1", "t2", scope, 1), { kind: "plain", reason: "narrow" });
  const promoted = planSplitPair(three, "t1", "t2", scope, 2);
  assert.ok(promoted.kind === "desk");
  assert.deepEqual(promoted.state.paneOrder, ["t1", "t2", "a", "b"]);

  const full = launchDeskMembership({ paneIds: ["a", "b", "c", "t1"], ownerScopeKey: scope, viewMode: "auto" });
  assert.deepEqual(planSplitPair(full, "t1", "t2", scope, 3), { kind: "plain", reason: "desk_full" });
});
