/**
 * R2 T08a 任务书预览、主对话讨论入口与多窗口冲突对照 UI 验收测试
 * （对应 docs/design-research-main-chat.md §04 S04/S05、§06.B、§09 T08、§11 F0/F1，验收 A17、A18）：
 * - A17：F0 草稿不存在时点「预览任务书」原地打开 Markdown 只读预览并关闭 → `write_task_draft` 调用 0 次、`.ccode/drafts/` 零新增文件；
 *   模拟播种失败时留在邀请卡报错可重试、不填输入框；恢复后点「一起讨论」→ `write_task_draft` 调用 1 次写入拼装稿，
 *   主对话输入框出现开场白（「在主对话里继续」）、未自动发送、不另开 `discuss:` 标签；已有正文的草稿点「一起讨论」→ 0 次写入。
 * - A18：F1 右栏「任务书」默认定位第一个未开工步骤（草稿不存在显示「尚未生成，点一起讨论或编辑时生成」，读取/展开零写盘；
 *   已有正文显示简洁阅读版并可展开全文）；两个编辑器实例（右栏编辑器与项目页内联编辑器）先后保存同一任务书 →
 *   第二次旧 revision 写入被 CAS 拒写，本地文字完整保留，点「对照」可见左「你的版本」右「磁盘最新版本」按行差异，
 *   覆盖期间磁盘再次变化会二次进对照，点「用我的版本覆盖」以最新 revision 写入成功，「放弃我的改动，载入磁盘版」可恢复磁盘版，
 *   全程无任何不带 revision 的写入。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { pathKey } from "../src/path-utils.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import type {
  AppendStepsResultDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  TaskDraftDto,
} from "../src/types.ts";
import { createF1ReviewFixture, sha256File, sha256Text } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t08aInvoke === "function") {
      const res = await globalThis.__t08aInvoke(cmd, args);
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
      export { default as ChatSurface } from "./src/components/ChatSurface";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { default as RightPaneTaskDraftSection } from "./src/components/RightPaneTaskDraftSection";
      export { default as TaskDraftInlineModal } from "./src/components/TaskDraftInlineModal";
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
      name: "t08a-test-boundaries",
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
              globalThis.__t08aConfirmCalls?.push({ msg, opts });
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
    __t08aInvoke: invokeImpl,
    __t08aConfirmCalls: confirmCalls,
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
    join(process.cwd(), "t08a-ui-bundle.cjs"),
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
    confirmCalls,
    createElement: mod.exports.createElement,
    useAppStore: mod.exports.useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    RightPaneTaskDraftSection: mod.exports.RightPaneTaskDraftSection,
    TaskDraftInlineModal: mod.exports.TaskDraftInlineModal,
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

/** 与后端 `projects.rs` `draft_rel_path` / `read_task_draft` / `write_task_draft` 同语义的真实磁盘 CAS 桩 */
function createDiskDraftCasHandlers(
  getProjectRoot: () => string,
  getSteps: () => readonly ProjectStepDto[],
  opts?: { shouldFailWrite?: () => boolean },
) {
  function resolveDraftRel(stepName: string): string {
    const step = getSteps().find((s) => s.name === stepName);
    if (!step) throw new Error(`步骤不存在: ${stepName}`);
    const base = (step.workspaceName?.trim() || step.name.trim())
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, "");
    return `.ccode/drafts/${base || "draft"}.md`;
  }

  function readTaskDraft(args: Record<string, unknown>): TaskDraftDto {
    const stepName = String(args.stepName ?? "");
    const relPath = resolveDraftRel(stepName);
    const abs = join(getProjectRoot(), ...relPath.split("/"));
    if (!existsSync(abs)) {
      return { relPath, text: null, revision: null };
    }
    const text = readFileSync(abs, "utf8");
    return { relPath, text, revision: sha256Text(text) };
  }

  function writeTaskDraft(args: Record<string, unknown>): TaskDraftDto {
    if (!("expectedRevision" in args)) {
      throw new Error("缺少 expectedRevision 参数，拒绝无版本校验写入");
    }
    if (opts?.shouldFailWrite?.()) {
      throw new Error("模拟磁盘权限不足，任务书草稿写入失败");
    }
    const stepName = String(args.stepName ?? "");
    const content = String(args.content ?? "");
    const expected = (args.expectedRevision as string | null) ?? null;
    const relPath = resolveDraftRel(stepName);
    const abs = join(getProjectRoot(), ...relPath.split("/"));
    const curText = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    const curRev = curText !== null ? sha256Text(curText) : null;
    if (curRev !== expected) {
      throw new Error(
        "任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。请先保留本次编辑，再重新打开对比。",
      );
    }
    mkdirSync(dirname(abs), { recursive: true });
    const normalized = content.replace(/\r\n/g, "\n");
    writeFileSync(abs, normalized, "utf8");
    return { relPath, text: normalized, revision: sha256Text(normalized) };
  }

  return { resolveDraftRel, readTaskDraft, writeTaskDraft };
}

function createF0TaskbookFixture() {
  const isWindows = process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-t08a-f0-"));
  const projectRoot = join(baseDir, "blank-research");
  mkdirSync(join(projectRoot, ".ccode"), { recursive: true });

  const project: ProjectDto = {
    id: "00000000-0000-4000-8000-0000000000a7",
    path: projectRoot,
    name: "新建综述项目",
    createdAt: "2026-12-15T08:00:00Z",
    lastOpenedAt: "2026-12-15T08:00:00Z",
    workMode: "research",
    defaultAgent: "claude-code",
    defaultProfiles: { "claude-code": "p-claude" },
  };

  const config: ProjectConfigDto = {
    settings: [],
    artifactDir: "artifacts",
    resources: [],
    steps: [],
    pipelineOptOut: true,
    litSource: "search",
    workMode: "research",
  };

  let versionSeq = 1;
  let failWriteDraft = false;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const draftCas = createDiskDraftCasHandlers(
    () => projectRoot,
    () => config.steps,
    { shouldFailWrite: () => failWriteDraft },
  );

  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args: structuredClone(args) });
    if (cmd === "home_dir") return baseDir;
    if (cmd === "list_projects") return [structuredClone(project)];
    if (cmd === "list_task_packs" || cmd === "list_skills" || cmd === "run_list") return [];
    if (cmd === "research_upstream_acceptances" || cmd === "read_artifacts_manifest") return [];
    if (cmd === "project_memory_for_ai") return { lines: [] };
    if (cmd === "research_profile_context") return "";
    if (cmd === "read_project_config") {
      const p = String(args.path ?? "");
      if (pathKey(p, isWindows) === pathKey(projectRoot, isWindows)) {
        return {
          config: structuredClone(config),
          warnings: [],
          version: `v-t08a-${versionSeq}`,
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
    if (cmd === "read_task_draft") return draftCas.readTaskDraft(args);
    if (cmd === "write_task_draft") return draftCas.writeTaskDraft(args);
    return undefined;
  };

  return {
    isWindows,
    baseDir,
    projectRoot,
    draftsDir: join(projectRoot, ".ccode", "drafts"),
    project,
    config,
    calls,
    mainReuseKey: projectMainReuseKey(projectRoot, isWindows),
    setFailWriteDraft: (fail: boolean) => {
      failWriteDraft = fail;
    },
    invoke,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

test("【T08a · A17】S04 预览空稿零写入且不建 .ccode/drafts；播种失败留在卡上可重试；点「一起讨论」才写 1 次拼装稿并预填主对话输入框（不自动发、不另开 discuss 标签）；已有正文草稿点「一起讨论」零写入", async () => {
  const f0 = createF0TaskbookFixture();
  const ui = mountUiHarness(f0.invoke);
  try {
    const sentMessages: string[] = [];
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f0.projectRoot,
            tabId: "tab-t08a-main",
            reuseKey: f0.mainReuseKey,
            onSend: async (msg: string) => {
              sentMessages.push(msg);
              return null;
            },
          }),
        ),
      );
    });
    await ui.flush(5);

    // 套用英文综述模板并填主题进入 S04 讨论邀请卡
    const pickReviewBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("撰写综述"),
    )!;
    await ui.act(async () => pickReviewBtn.click());
    await ui.flush(2);

    const settingsCard = ui.host.querySelector("[data-research-main-settings='review']") as HTMLElement;
    const topicInput = settingsCard.querySelector("input") as HTMLInputElement;
    await ui.act(async () => {
      setNativeInputValue(ui.w, topicInput, "碱性电解水非贵金属催化剂工业电流密度长期稳定性");
    });

    const applyBtn = [...settingsCard.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("保存设定并应用"),
    )!;
    await ui.act(async () => applyBtn.click());
    await ui.flush(4);

    const inviteCard = ui.host.querySelector("[data-research-main-invite='1']") as HTMLElement | null;
    assert.ok(inviteCard, "应用模板后应展示 S04 任务书邀请卡");
    assert.equal(existsSync(f0.draftsDir), false, "进入 S04 时磁盘上不应提前创建 .ccode/drafts/");

    // 1. 草稿不存在 → 点「预览任务书」→ 验证渲染课题/设定/产物/验收条件 → 关闭：write_task_draft 调用 0 次，磁盘无新文件
    f0.calls.length = 0;
    const previewBtn = [...inviteCard!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "预览任务书",
    )!;
    assert.ok(previewBtn, "S04 邀请卡必须提供「预览任务书」按钮");
    await ui.act(async () => previewBtn.click());
    await ui.flush(4);

    const previewModal = ui.host.ownerDocument.querySelector("[data-task-draft-modal='preview']") as HTMLElement | null;
    assert.ok(previewModal, "点击「预览任务书」应在主对话内原地打开只读预览窗");
    const previewText = previewModal!.textContent ?? "";
    assert.match(previewText, /课题主题/);
    assert.match(previewText, /碱性电解水非贵金属催化剂工业电流密度长期稳定性/);
    assert.match(previewText, /待确认的全局设定/);
    assert.match(previewText, /预期产物/);
    assert.match(previewText, /验收条件/);

    const closePreviewBtn = [...previewModal!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "关闭",
    )!;
    await ui.act(async () => closePreviewBtn.click());
    await ui.flush(2);

    assert.equal(ui.host.ownerDocument.querySelector("[data-task-draft-modal='preview']"), null);
    assert.equal(
      f0.calls.filter((c) => c.cmd === "write_task_draft").length,
      0,
      "预览任务书打开与关闭期间 write_task_draft 调用次数必须为 0",
    );
    assert.equal(existsSync(f0.draftsDir), false, "预览任务书关闭后磁盘 .ccode/drafts/ 不得新增任何文件");

    // 2. 模拟播种写盘失败：点「一起讨论」应留在邀请卡上报错、可重试，绝不预填输入框
    f0.setFailWriteDraft(true);
    const discussBtn = [...inviteCard!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "一起讨论",
    )!;
    await ui.act(async () => discussBtn.click());
    await ui.flush(4);

    assert.ok(ui.host.querySelector("[data-research-main-invite='1']"), "播种失败时必须留在邀请卡上");
    assert.match(ui.host.textContent ?? "", /任务书准备失败/);
    const composer = ui.host.querySelector("textarea") as HTMLTextAreaElement;
    assert.equal(composer.value, "", "播种失败时不得把开场白塞进输入框");

    // 3. 恢复写盘后点「重试」（或「一起讨论」）：write_task_draft 调用 1 次写入拼装稿，输入框填入主对话版开场白且未发送，不另开 discuss: 标签
    f0.setFailWriteDraft(false);
    f0.calls.length = 0;
    const retryBtn = [...ui.host.querySelectorAll("[data-research-main-invite='1'] button")].find(
      (b) => (b.textContent ?? "").trim() === "重试",
    )!;
    await ui.act(async () => retryBtn.click());
    await ui.flush(4);

    const writeCalls = f0.calls.filter((c) => c.cmd === "write_task_draft");
    assert.equal(writeCalls.length, 1, "点「一起讨论」必须且仅调用 1 次 write_task_draft");
    const draftPath = join(f0.draftsDir, "lit-search.md");
    assert.equal(existsSync(draftPath), true, "点「一起讨论」后应在 .ccode/drafts/ 生成任务书草稿");
    const seededText = readFileSync(draftPath, "utf8");
    assert.match(seededText, /## 课题主题/);
    assert.match(seededText, /## 已定方向/);
    assert.match(seededText, /## 待拍板/);
    assert.match(seededText, /## 预期产物/);

    assert.equal(ui.host.querySelector("[data-research-main-invite]"), null);
    assert.equal(sentMessages.length, 0, "开场白填入输入框后不得自动发送");
    assert.equal(
      ui.useAppStore.getState().pendingTerminal,
      null,
      "主对话原地讨论不得另开 discuss: 标签",
    );
    assert.match(composer.value, /\.ccode\/drafts\/lit-search\.md/);
    assert.match(composer.value, /我说开始，就给我启动卡/);
    assert.doesNotMatch(composer.value, /回 Mesa 点「开始」/);

    // 用户仍可在输入框继续改字并正常发送追问
    await ui.act(async () => {
      setNativeInputValue(ui.w, composer, `${composer.value}\n补充：我只关心 >=500 mA/cm2 长期稳定性。`);
    });
    const sendBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      /发送/.test(b.getAttribute("aria-label") ?? b.title ?? ""),
    ) as HTMLButtonElement | undefined;
    if (sendBtn && !sendBtn.disabled) {
      await ui.act(async () => sendBtn.click());
    } else {
      await ui.act(async () => {
        composer.dispatchEvent(new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
    }
    await ui.flush(2);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0]!, /只关心 >=500 mA\/cm2 长期稳定性/);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }

  // 4. 已有正文的草稿点「一起讨论」：0 次写入，保留既有草稿全文
  const f0Existing = createF0TaskbookFixture();
  const ui2 = mountUiHarness(f0Existing.invoke);
  try {
    mkdirSync(f0Existing.draftsDir, { recursive: true });
    const existingPath = join(f0Existing.draftsDir, "lit-search.md");
    const existingBody = [
      "# 文献检索与筛选",
      "",
      "研究者已预先撰写的检索方案正文：限定 2019–2026 年碱性析氢工业级测试文献。",
      "",
      "## 已定方向",
      "- 测试时长门槛：>=100 h",
      "",
    ].join("\n");
    writeFileSync(existingPath, existingBody, "utf8");
    const hashBefore = sha256File(existingPath);

    await ui2.act(async () => {
      ui2.root.render(
        ui2.createElement(
          ui2.ChatSurface,
          makeChatSurfaceProps({
            cwd: f0Existing.projectRoot,
            tabId: "tab-t08a-existing",
            reuseKey: f0Existing.mainReuseKey,
          }),
        ),
      );
    });
    await ui2.flush(5);

    const pickReviewBtn = [...ui2.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("撰写综述"),
    )!;
    await ui2.act(async () => pickReviewBtn.click());
    await ui2.flush(2);

    const applyBtn = [...ui2.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("保存设定并应用"),
    )!;
    await ui2.act(async () => applyBtn.click());
    await ui2.flush(4);

    f0Existing.calls.length = 0;
    const inviteCard = ui2.host.querySelector("[data-research-main-invite='1']") as HTMLElement;
    const discussBtn = [...inviteCard.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "一起讨论",
    )!;
    await ui2.act(async () => discussBtn.click());
    await ui2.flush(4);

    assert.equal(
      f0Existing.calls.filter((c) => c.cmd === "write_task_draft").length,
      0,
      "已有正文的草稿点「一起讨论」时 write_task_draft 调用数必须为 0",
    );
    assert.equal(sha256File(existingPath), hashBefore, "已有任务书草稿磁盘内容不得被覆盖");
    const composer = ui2.host.querySelector("textarea") as HTMLTextAreaElement;
    assert.match(composer.value, /我说开始，就给我启动卡/);
  } finally {
    await ui2.cleanup();
    f0Existing.cleanup();
  }
});

test("【T08a · A18】F1 右栏任务书阅读与两编辑器并发保存冲突对照：旧版本写入被拒、保留本地文字、左右差异对照、用我的版本覆盖（含二次冲突重验）与载入磁盘版、全程携带 revision", async () => {
  const f1 = createF1ReviewFixture();
  const draftCas = createDiskDraftCasHandlers(
    () => f1.projectRoot,
    () => f1.steps,
  );
  const stub = f1.createTauriInvokeStub({
    onInvoke: (cmd, args) => {
      if (cmd === "read_task_draft") return draftCas.readTaskDraft(args);
      if (cmd === "write_task_draft") return draftCas.writeTaskDraft(args);
      if (cmd === "read_artifacts_manifest" || cmd === "research_upstream_acceptances") return [];
      if (cmd === "project_memory_for_ai") return { lines: [] };
      if (cmd === "research_profile_context") return "";
      return undefined;
    },
  });

  const ui = mountUiHarness(stub.invoke);
  const outlineStep = f1.steps[2]!; // F1 前两步有活跃工作区，第三个步骤「综述大纲」为第一个未开工步骤
  const outlineDraftPath = join(f1.projectRoot, ".ccode", "drafts", "outline.md");

  try {
    // 1. 先挂载右栏：验证焦点步骤自动落在第一个未开工步骤「综述大纲」，草稿不存在时显示「尚未生成，点一起讨论或编辑时生成」，读取与展开全文均零写盘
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

    const taskbookSec = ui.host.querySelector("[data-right-pane-taskbook='1']") as HTMLElement | null;
    assert.ok(taskbookSec, "右栏 tasks 内页必须挂载「任务书」区块");
    const stepSelect = taskbookSec!.querySelector("[aria-label='选择任务书步骤']") as HTMLButtonElement;
    assert.equal(stepSelect.textContent?.trim(), outlineStep.name, "应自动聚焦第一个未开工步骤「综述大纲」");
    assert.match(
      taskbookSec!.textContent ?? "",
      /尚未生成，点一起讨论或编辑时生成/,
      "草稿文件不存在时应提示尚未生成",
    );
    assert.equal(existsSync(outlineDraftPath), false, "只读查看右栏任务书不得在磁盘创建草稿文件");

    const expandBtn = [...taskbookSec!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "展开全文",
    )!;
    await ui.act(async () => expandBtn.click());
    await ui.flush(4);
    assert.ok(taskbookSec!.querySelector("[data-taskbook-full='1']"));
    assert.equal(
      stub.calls.filter((c) => c.cmd === "write_task_draft").length,
      0,
      "空稿展开全文只读预览期间 write_task_draft 调用数必须为 0",
    );
    assert.equal(existsSync(outlineDraftPath), false);

    // 2. 在磁盘写入初始草稿 v1，准备两个并行的编辑器实例（实例 A：右栏任务书编辑器；实例 B：StepFlow 共用的 TaskDraftInlineModal）
    mkdirSync(dirname(outlineDraftPath), { recursive: true });
    const v1Content = [
      "# 综述大纲",
      "",
      "## 课题主题",
      "碱性电解水非贵金属催化剂工业电流密度长期稳定性综述",
      "",
      "## 已定方向",
      "- 骨架顺序：初版骨架待细化",
      "- 图表计划：核心机理与寿命对照图",
      "",
    ].join("\n");
    writeFileSync(outlineDraftPath, v1Content, "utf8");
    const rev1 = sha256Text(v1Content);

    function renderDualEditors(modalOpen: boolean) {
      return ui.createElement(
        "div",
        null,
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f1.projectRoot,
          activeCwd: f1.projectRoot,
          active: true,
        }),
        ui.createElement(ui.TaskDraftInlineModal, {
          open: modalOpen,
          projectPath: f1.projectRoot,
          stepName: outlineStep.name,
          draftHasBody: true,
          onClose: () => {},
        }),
      );
    }

    // 先验证已有正文时的右栏简洁阅读版与展开全文
    await ui.act(async () => {
      ui.root.render(renderDualEditors(false));
    });
    await ui.flush(5);

    const paneSec = ui.host.querySelector("[data-right-pane-taskbook='1']") as HTMLElement;
    const collapseBtn = [...paneSec.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "收起全文",
    );
    if (collapseBtn) {
      await ui.act(async () => collapseBtn.click());
      await ui.flush(2);
    }
    assert.ok(paneSec.querySelector("[data-taskbook-concise='1']"), "草稿存在时默认显示简洁阅读版");
    assert.match(paneSec.textContent ?? "", /初版骨架待细化/);

    // 同时在两个编辑器实例中进入编辑态（两者均拿到 rev1）
    const paneEditBtn = [...paneSec.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "编辑",
    )!;
    await ui.act(async () => paneEditBtn.click());
    await ui.flush(4);

    await ui.act(async () => {
      ui.root.render(renderDualEditors(true));
    });
    await ui.flush(4);

    const paneEditorBox = ui.host.querySelector("[data-taskbook-editor='1']") as HTMLElement;
    const modalEditorBox = ui.host.ownerDocument.querySelector("[data-task-draft-modal='edit']") as HTMLElement;
    assert.ok(paneEditorBox, "窗口 A（右栏编辑器）已进入编辑态");
    assert.ok(modalEditorBox, "窗口 B（项目页内联编辑器）已进入编辑态");

    const paneTextarea = paneEditorBox.querySelector("textarea") as HTMLTextAreaElement;
    const modalTextarea = modalEditorBox.querySelector("textarea") as HTMLTextAreaElement;

    const v2FromModal = v1Content.replace(
      "- 骨架顺序：初版骨架待细化",
      "- 骨架顺序：窗口 B 先行保存的按失活机制推进四章结构",
    );
    const vLocalInPane = v1Content.replace(
      "- 骨架顺序：初版骨架待细化",
      "- 骨架顺序：窗口 A 本地撰写的按工况电流密度推进五章结构",
    );

    await ui.act(async () => {
      setNativeInputValue(ui.w, modalTextarea, v2FromModal);
      setNativeInputValue(ui.w, paneTextarea, vLocalInPane);
    });

    stub.calls.length = 0;

    // 3. 实例 B 先保存：携带 expectedRevision=rev1 成功落盘，磁盘版本推进为 rev2
    const modalSaveBtn = [...modalEditorBox.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "保存",
    )!;
    await ui.act(async () => modalSaveBtn.click());
    await ui.flush(4);

    const rev2 = sha256File(outlineDraftPath);
    assert.notEqual(rev2, rev1);
    assert.match(readFileSync(outlineDraftPath, "utf8"), /窗口 B 先行保存的按失活机制推进四章结构/);

    // 4. 实例 A 后保存：仍持旧 rev1，被后端 CAS 拒绝；本地文字必须保留，显示「磁盘上的版本已被修改」与「对照」按钮
    const paneSaveBtn = [...paneEditorBox.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "保存",
    )!;
    await ui.act(async () => paneSaveBtn.click());
    await ui.flush(4);

    assert.equal(
      paneTextarea.value.includes("窗口 A 本地撰写的按工况电流密度推进五章结构"),
      true,
      "CAS 拒写后必须完整保留用户本地文字，绝不丢失",
    );
    assert.match(
      readFileSync(outlineDraftPath, "utf8"),
      /窗口 B 先行保存的按失活机制推进四章结构/,
      "CAS 拒写时磁盘内容绝不被静默覆盖",
    );

    const conflictAlert = paneEditorBox.querySelector("[data-task-draft-conflict='1']") as HTMLElement | null;
    assert.ok(conflictAlert, "拒写后应弹出冲突提示条");
    assert.match(conflictAlert!.textContent ?? "", /磁盘上的版本已被修改/);
    assert.equal(paneSaveBtn.disabled, true, "冲突未裁决前禁用普通保存，杜绝最后写入者静默覆盖");

    // 5. 点「对照」：左右两栏同时展示「你的版本」与「磁盘最新版本」并按行标出差异
    const compareToggleBtn = conflictAlert!.querySelector(
      "[data-task-draft-compare-toggle='1']",
    ) as HTMLButtonElement;
    assert.equal((compareToggleBtn.textContent ?? "").trim(), "对照");
    await ui.act(async () => compareToggleBtn.click());
    await ui.flush(3);

    const compareView = conflictAlert!.querySelector("[data-task-draft-compare-view='1']") as HTMLElement | null;
    assert.ok(compareView, "点「对照」后应展开左右对照视图");
    const compareText = compareView!.textContent ?? "";
    assert.match(compareText, /你的版本/);
    assert.match(compareText, /磁盘最新版本/);
    assert.match(compareText, /窗口 A 本地撰写的按工况电流密度推进五章结构/);
    assert.match(compareText, /窗口 B 先行保存的按失活机制推进四章结构/);
    assert.ok(
      compareView!.querySelectorAll("[data-diff-changed='1']").length >= 1,
      "对照视图应按行标出差异行",
    );

    // 6. 覆盖期间模拟磁盘又被改写为 v3 → 点「用我的版本覆盖」（持 rev2）再次触发 CAS 保护并自动刷新最新磁盘版继续对照
    const v3External = v2FromModal.replace(
      "- 图表计划：核心机理与寿命对照图",
      "- 图表计划：外部会话中途追加的原位表征对照总表",
    );
    writeFileSync(outlineDraftPath, v3External, "utf8");
    const rev3 = sha256Text(v3External);

    const overwriteBtn1 = [...compareView!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("用我的版本覆盖"),
    )!;
    await ui.act(async () => overwriteBtn1.click());
    await ui.flush(4);

    assert.equal(
      sha256File(outlineDraftPath),
      rev3,
      "对照期间磁盘再次变化时，「用我的版本覆盖」仍走 CAS 不得盲目覆盖 v3",
    );
    assert.match(
      paneEditorBox.textContent ?? "",
      /外部会话中途追加的原位表征对照总表/,
      "二次冲突后应自动刷新展示最新磁盘版本供再次核对",
    );
    assert.ok(paneTextarea.value.includes("窗口 A 本地撰写的按工况电流密度推进五章结构"));

    // 7. 核对最新 v3 后再次点「用我的版本覆盖」：携带最新 rev3 CAS 写入成功
    const overwriteBtn2 = [...paneEditorBox.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("用我的版本覆盖"),
    )!;
    await ui.act(async () => overwriteBtn2.click());
    await ui.flush(4);

    assert.equal(ui.host.querySelector("[data-taskbook-editor='1']"), null, "覆盖保存成功后退出编辑态");
    assert.match(
      readFileSync(outlineDraftPath, "utf8"),
      /窗口 A 本地撰写的按工况电流密度推进五章结构/,
      "磁盘已更新为确认覆盖后的本地版本",
    );

    // 8. 另测「放弃我的改动，载入磁盘版」：重新进入编辑并发冲突后选择载入磁盘版
    const reopenEditBtn = [...(ui.host.querySelector("[data-right-pane-taskbook='1']") as HTMLElement).querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "编辑",
    )!;
    await ui.act(async () => reopenEditBtn.click());
    await ui.flush(4);

    const editorAgain = ui.host.querySelector("[data-taskbook-editor='1']") as HTMLElement;
    const textareaAgain = editorAgain.querySelector("textarea") as HTMLTextAreaElement;
    await ui.act(async () => {
      setNativeInputValue(ui.w, textareaAgain, "# 综述大纲\n\n准备放弃的一版草稿改动\n");
    });
    const v5Disk = "# 综述大纲\n\n## 已定方向\n- 最终采用磁盘权威版本 v5\n";
    writeFileSync(outlineDraftPath, v5Disk, "utf8");

    const saveAgainBtn = [...editorAgain.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "保存",
    )!;
    await ui.act(async () => saveAgainBtn.click());
    await ui.flush(4);

    const compareToggleAgain = editorAgain.querySelector(
      "[data-task-draft-compare-toggle='1']",
    ) as HTMLButtonElement;
    await ui.act(async () => compareToggleAgain.click());
    await ui.flush(3);

    const discardBtn = [...editorAgain.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "放弃我的改动，载入磁盘版",
    )!;
    await ui.act(async () => discardBtn.click());
    await ui.flush(2);

    assert.equal(editorAgain.querySelector("[data-task-draft-conflict='1']"), null);
    assert.equal(textareaAgain.value, v5Disk, "选择放弃本地改动后编辑器应载入最新磁盘版内容");

    // 9. 全程核验：所有 write_task_draft 调用均显式携带非空 SHA-256 expectedRevision，0 次无版本裸写
    const allDraftWrites = stub.calls.filter((c) => c.cmd === "write_task_draft");
    assert.ok(allDraftWrites.length >= 4);
    for (const call of allDraftWrites) {
      assert.equal(
        "expectedRevision" in call.args,
        true,
        "每次 write_task_draft 都必须显式携带 expectedRevision 字段",
      );
      assert.equal(
        typeof call.args.expectedRevision === "string" && call.args.expectedRevision.length === 64,
        true,
        `对已存在任务书的所有写入都必须携带 64 位 SHA-256 revision，实际为: ${String(call.args.expectedRevision)}`,
      );
    }

    // 确认临时目录内仅生成了目标步骤草稿，无任何多余杂项文件
    assert.deepEqual(readdirSync(join(f1.projectRoot, ".ccode", "drafts")), ["outline.md"]);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});
