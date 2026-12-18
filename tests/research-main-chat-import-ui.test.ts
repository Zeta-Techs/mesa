/**
 * R2 T07 Zotero 和本地资料原地导入 UI 验收测试（对应 docs/design-research-main-chat.md §04 S03、§06.A、§09 T07、§11 A14–A16）：
 * - A14：主对话 S02 选「我有 Zotero 库」后原地进入 S03；支持非默认数据目录、链接附件基目录、整库范围确认与按分类导入；回显读到 / 匹配全文 / 缺全文数量对得上，可展开查看缺失附件标题；重复导入同批条目提示「这批已导入过，没有重复添加」；
 * - A15：导入与前端配置写回之间另一窗口并发修改 `settings` / `protectedPaths` 且版本号前进（并模拟一次 CAS 冲突与满 3 次重试耗尽恢复）→ 最终写回完整保留对方改动，绝不用旧 `out.config` 覆盖；模拟单步 `write_task_draft` 失败 → 显示「1 个步骤的任务书未同步」与「重试同步」，点「重试同步」只重写失败步，`zotero_import` 调用次数仍为 1；
 * - A16：`zotero_inspect` 报「没找到」→ 显示「选择 Zotero 数据目录」「改用本地资料」「跳过」三个出口，点「跳过」0 次写盘并进入 S04 讨论邀请；0 条可导入（空分类或空本地目录）不出现成功提示；本地资料「选择目录」与右栏清单「导入文献资料 → 从文件导入」零删除/移动调用且原文件哈希不变。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { pathKey } from "../src/path-utils.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import { LIT_SOURCE_CHOICES } from "../src/setting-choices.ts";
import type {
  AppendStepsResultDto,
  DiscoveredResourceDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  ZoteroLibraryDto,
} from "../src/types.ts";
import { sha256File } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t07Invoke === "function") {
      const res = await globalThis.__t07Invoke(cmd, args);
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
  export async function open(opts = {}) {
    if (typeof globalThis.__t07OpenDialog === "function") {
      return await globalThis.__t07OpenDialog(opts);
    }
    return null;
  }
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
      export { default as ResearchMainStartCard } from "./src/components/ResearchMainStartCard";
      export { default as ZoteroImportPanel, ZoteroLibraryModal, ZoteroImportStatusNotice } from "./src/components/ZoteroImportPanel";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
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
      name: "t07-test-boundaries",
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
  openDialogImpl?: (opts: Record<string, unknown>) => Promise<unknown> | unknown,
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
    __t07Invoke: invokeImpl,
    __t07OpenDialog: openDialogImpl ?? (() => null),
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
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.HTMLElement.prototype.scrollTo = function () {};

  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundleSource)(nodeReq, mod, mod.exports);
  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);

  async function flush(cycles = 4) {
    for (let i = 0; i < cycles; i += 1) {
      await mod.exports.act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  return {
    w,
    doc: w.document,
    host,
    root,
    createElement: mod.exports.createElement as typeof import("react").createElement,
    act: mod.exports.act as (cb: () => void | Promise<void>) => Promise<void>,
    useAppStore: mod.exports.useAppStore as typeof import("../src/store").useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    ResearchMainStartCard: mod.exports.ResearchMainStartCard,
    ZoteroImportPanel: mod.exports.ZoteroImportPanel,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    setOpenDialog: (fn: (opts: Record<string, unknown>) => Promise<unknown> | unknown) => {
      g.__t07OpenDialog = fn;
    },
    flush,
    cleanup: async () => {
      await mod.exports.act(async () => {
        root.unmount();
      });
      w.close();
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(g, k, desc);
        else delete g[k];
      }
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

function createTempImportSandbox() {
  const isWindows = process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-t07-"));
  const projectRoot = join(baseDir, "her-review-project");
  const customZoteroDir = join(baseDir, "custom-zotero-dir");
  const linkedBaseDir = join(baseDir, "linked-attachments");
  const localPapersDir = join(baseDir, "local-her-papers");
  const emptyLocalDir = join(baseDir, "empty-local-dir");
  const exportedRisPath = join(baseDir, "scholar-export.ris");

  for (const d of [
    join(projectRoot, ".ccode"),
    join(customZoteroDir, "storage"),
    linkedBaseDir,
    localPapersDir,
    emptyLocalDir,
  ]) {
    mkdirSync(d, { recursive: true });
  }
  const zoteroDbFile = join(customZoteroDir, "zotero.sqlite");
  writeFileSync(zoteroDbFile, "mock-sqlite-header-only-for-hash-check", "utf8");
  const localPdfFile = join(localPapersDir, "nife-ldh-2025.pdf");
  writeFileSync(localPdfFile, "%PDF-1.6\n1 0 obj\nendobj\n%%EOF\n", "utf8");
  const localBibFile = join(localPapersDir, "seed.bib");
  writeFileSync(localBibFile, "@article{nife2025,\n  title={NiFe LDH}\n}\n", "utf8");
  writeFileSync(exportedRisPath, "TY  - JOUR\nTI  - NiFe HER\nER  - \n", "utf8");

  const project: ProjectDto = {
    id: "00000000-0000-4000-8000-000000000707",
    path: projectRoot,
    name: "碱性析氢综述",
    createdAt: "2026-12-16T00:00:00Z",
    lastOpenedAt: "2026-12-16T00:00:00Z",
    workMode: "research",
    defaultAgent: "claude-code",
    defaultProfiles: { "claude-code": "p-claude" },
  };

  const config: ProjectConfigDto = {
    topic: "碱性电解水非贵金属催化剂稳定性",
    settings: [],
    protectedPaths: [],
    artifactDir: "artifacts",
    resources: [],
    steps: [],
    pipelineOptOut: true,
    litSource: "search",
    workMode: "research",
  };

  return {
    isWindows,
    baseDir,
    projectRoot,
    customZoteroDir,
    zoteroDbFile,
    linkedBaseDir,
    localPapersDir,
    localPdfFile,
    localBibFile,
    emptyLocalDir,
    exportedRisPath,
    project,
    config,
    mainReuseKey: projectMainReuseKey(projectRoot, isWindows),
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

test("【T07 · A14】主对话 S02→S03 原地导入：自定义数据目录、链接附件基目录、整库范围确认、按分类导入回显与缺失标题展开、重复导入幂等提示", async () => {
  const sb = createTempImportSandbox();
  const zoteroDbHashBefore = sha256File(sb.zoteroDbFile);
  let versionSeq = 1;
  let importedBatches = 0;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  const customLibrary: ZoteroLibraryDto = {
    dbPath: sb.zoteroDbFile,
    storageDir: join(sb.customZoteroDir, "storage"),
    total: 160,
    collections: [
      { id: 10, name: "HER 工业电流密度稳定性", count: 126 },
      { id: 20, name: "空分类", count: 0 },
    ],
  };

  let nextDialogReturn: string | string[] | null = null;
  const ui = mountUiHarness(
    async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "home_dir") return sb.baseDir;
      if (cmd === "list_projects") return [structuredClone(sb.project)];
      if (cmd === "list_skills") return [];
      if (cmd === "read_project_config") {
        return {
          config: structuredClone(sb.config),
          warnings: [],
          version: `v-${versionSeq}`,
        } satisfies ProjectConfigReadDto;
      }
      if (cmd === "apply_pipeline_template") {
        sb.config.steps = structuredClone((args.steps as ProjectStepDto[]) ?? []);
        sb.config.settings = [...((args.projectSettings as string[]) ?? [])];
        if (typeof args.litSource === "string" && args.litSource) {
          sb.config.litSource = args.litSource;
        }
        sb.config.pipelineOptOut = false;
        versionSeq += 1;
        return { appended: sb.config.steps.length, skipped: [], renamed: [] } satisfies AppendStepsResultDto;
      }
      if (cmd === "zotero_inspect") {
        if (!args.dataDir) {
          // 默认目录给出一个较小默认库，以便测试切换自定义目录
          return {
            dbPath: join(sb.baseDir, "default-zotero", "zotero.sqlite"),
            storageDir: join(sb.baseDir, "default-zotero", "storage"),
            total: 12,
            collections: [{ id: 1, name: "默认库分类", count: 12 }],
          } satisfies ZoteroLibraryDto;
        }
        assert.equal(args.dataDir, sb.customZoteroDir);
        return structuredClone(customLibrary);
      }
      if (cmd === "zotero_import") {
        assert.equal(args.projectRoot, sb.projectRoot);
        assert.equal(args.dataDir, sb.customZoteroDir, "必须携带手动指定的非默认数据目录");
        assert.equal(args.linkedAttachmentBase, sb.linkedBaseDir, "必须携带链接附件基目录");
        assert.equal(args.collectionId, 10, "应按所选分类 ID 导入");
        importedBatches += 1;
        const alreadyImported = importedBatches > 1;
        if (!alreadyImported) {
          sb.config.litSource = "zotero";
          sb.config.resources.push({
            name: "Zotero 题录",
            path: "references.bib",
            type: "reference",
            readonly: true,
            note: "条目/PDF 映射",
          });
          versionSeq += 1;
        }
        return {
          bibRel: "references.bib",
          itemCount: 126,
          pdfCount: 98,
          missingPdf: 28,
          alreadyImported,
          missingTitles: [
            "Missing Linked Catalyst Stability Under 1 A cm-2",
            "Paywalled Alkaline Membrane Degradation Analysis",
          ],
          config: structuredClone(sb.config),
        };
      }
      if (cmd === "write_project_config") {
        assert.equal(args.expectedVersion, `v-${versionSeq}`);
        Object.assign(sb.config, structuredClone(args.config));
        versionSeq += 1;
        return `v-${versionSeq}`;
      }
      if (cmd === "read_task_draft") {
        return { relPath: "", text: null, revision: null };
      }
      return undefined;
    },
    () => nextDialogReturn,
  );

  try {
    assert.equal(LIT_SOURCE_CHOICES.length, 4);
    ui.useAppStore.getState().setPage("terminal");

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: sb.projectRoot,
            tabId: "tab-a14-main",
            reuseKey: sb.mainReuseKey,
          }),
        ),
      );
    });
    await ui.flush(5);

    // S01 → S02：选「撰写综述」并勾选「我有 Zotero 库」应用
    const reviewBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("撰写综述"),
    )!;
    await ui.act(async () => reviewBtn.click());
    await ui.flush(2);

    const zoteroChoiceBtn = [...ui.host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "我有 Zotero 库",
    )!;
    await ui.act(async () => zoteroChoiceBtn.click());

    const applyBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("保存设定并应用"),
    )!;
    await ui.act(async () => applyBtn.click());
    await ui.flush(5);

    // S03 原地出现，且未跳离聊天页，S04 讨论邀请此时尚未展示
    assert.equal(ui.useAppStore.getState().page, "terminal");
    const s03 = ui.host.querySelector("[data-research-main-import='zotero']") as HTMLElement | null;
    assert.ok(s03, "应用后应原地出现 S03 Zotero 导入面板");
    assert.match(s03!.textContent ?? "", /你已有 Zotero 文献，可以先选一个分类。/);
    for (const btnLabel of ["选择分类", "整库", "指定数据目录", "暂时跳过"]) {
      assert.ok(
        [...s03!.querySelectorAll("button")].some((b) => (b.textContent ?? "").trim() === btnLabel),
        `S03 应包含「${btnLabel}」按钮`,
      );
    }
    assert.equal(ui.host.querySelector("[data-research-main-invite='1']"), null);

    // 1. 切换非默认数据目录
    nextDialogReturn = sb.customZoteroDir;
    const pickDirBtn = [...s03!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "指定数据目录",
    )!;
    await ui.act(async () => pickDirBtn.click());
    await ui.flush(4);
    assert.match(s03!.textContent ?? "", /HER 工业电流密度稳定性/);

    // 2. 设置链接附件基目录
    nextDialogReturn = sb.linkedBaseDir;
    const pickLinkedBtn = [...s03!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("链接附件基目录"),
    )!;
    await ui.act(async () => pickLinkedBtn.click());
    await ui.flush(2);
    assert.ok((s03!.textContent ?? "").includes(sb.linkedBaseDir));

    // 3. 点「整库」先弹范围提示（160 条），不直接触发 zotero_import；点「返回」回到分类列表
    const wholeLibBtn = [...s03!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "整库",
    )!;
    await ui.act(async () => wholeLibBtn.click());
    await ui.flush(2);
    const confirmAllBox = s03!.querySelector("[data-zotero-confirm-all='1']") as HTMLElement | null;
    assert.ok(confirmAllBox, "点整库后必须先提示整库条目范围");
    assert.match(confirmAllBox!.textContent ?? "", /160/);
    assert.equal(calls.filter((c) => c.cmd === "zotero_import").length, 0);

    const backFromAllBtn = [...confirmAllBox!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "返回",
    )!;
    await ui.act(async () => backFromAllBtn.click());
    await ui.flush(2);

    // 4. 点分类「HER 工业电流密度稳定性」执行导入
    const colBtn = [...s03!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("HER 工业电流密度稳定性"),
    )!;
    await ui.act(async () => colBtn.click());
    await ui.flush(5);

    const doneBox = ui.host.querySelector("[data-research-import-done='zotero']") as HTMLElement | null;
    assert.ok(doneBox, "导入完成后应原地回显统计结果");
    const doneText = doneBox!.textContent ?? "";
    assert.match(doneText, /读到\s*126\s*条题录/);
    assert.match(doneText, /98\s*篇已有全文（只读引用原 PDF）/);
    assert.match(doneText, /28\s*条缺全文/);

    // 展开缺失附件标题清单
    const expandMissingBtn = [...doneBox!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("缺全文 / 链接附件未找到"),
    )!;
    assert.equal(expandMissingBtn.getAttribute("aria-expanded"), "false");
    await ui.act(async () => expandMissingBtn.click());
    await ui.flush(1);
    assert.equal(expandMissingBtn.getAttribute("aria-expanded"), "true");
    const missingList = doneBox!.querySelector("[data-zotero-missing-titles='1']") as HTMLElement | null;
    assert.ok(missingList);
    assert.match(missingList!.textContent ?? "", /Missing Linked Catalyst Stability Under 1 A cm-2/);
    assert.match(missingList!.textContent ?? "", /Paywalled Alkaline Membrane Degradation Analysis/);

    // 导入完成后 S04 讨论邀请卡已在下方出现
    const inviteCard = ui.host.querySelector("[data-research-main-invite='1']") as HTMLElement | null;
    assert.ok(inviteCard, "导入完成后应在下方展示 S04 讨论邀请卡");
    assert.match(inviteCard!.textContent ?? "", /要先讨论检索范围和筛选标准吗？/);

    // 5. 重复导入同一分类：显示幂等提示「这批已导入过，没有重复添加」
    const repickBtn = [...doneBox!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("导入其他分类"),
    )!;
    await ui.act(async () => repickBtn.click());
    await ui.flush(3);
    const colBtnAgain = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("HER 工业电流密度稳定性"),
    )!;
    await ui.act(async () => colBtnAgain.click());
    await ui.flush(5);
    assert.match(ui.host.textContent ?? "", /这批已导入过，没有重复添加/);
    assert.equal(sha256File(sb.zoteroDbFile), zoteroDbHashBefore, "原库文件哈希不变");
  } finally {
    await ui.cleanup();
    sb.cleanup();
  }
});

test("【T07 · A15】并发窗口修改规则与受保护路径不被导入旧快照覆盖（含 CAS 冲突自动重读与耗尽重试）；单步任务书同步失败显式报告且仅重试失败步", async () => {
  const sb = createTempImportSandbox();
  sb.config.pipelineOptOut = false;
  sb.config.settings = ["去向：投期刊"];
  sb.config.steps = [
    {
      name: "文献检索",
      workspaceName: "lit-search",
      brief: "检索相关文献",
      skills: ["lit-search"],
      requiredSkills: ["lit-search"],
      inputs: [],
      expectedArtifacts: ["papers/screening.md"],
      humanTasks: [],
    },
    {
      name: "文献精读",
      workspaceName: "lit-notes",
      brief: "逐篇精读并整理笔记",
      skills: ["lit-notes"],
      requiredSkills: ["lit-notes"],
      inputs: ["papers/included.json"],
      expectedArtifacts: ["notes/index.json"],
      humanTasks: [],
    },
  ];

  const taskDrafts: Record<string, { text: string; revision: string }> = {
    文献检索: {
      text: "# 文献检索\n\n## 已定方向\n- 只看工业级电流密度\n\n## 预期产物\n- papers/screening.md\n",
      revision: "rev-search-1",
    },
    文献精读: {
      text: "# 文献精读\n\n## 已定方向\n- 提取过电位与稳定性时长\n\n## 预期产物\n- notes/index.json\n",
      revision: "rev-notes-1",
    },
  };

  let versionSeq = 1;
  let simulateOneCasConflict = true;
  let failNotesTaskDraftWrite = true;
  let forceExhaustCasConflicts = false;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  const ui = mountUiHarness(async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "list_skills") return [];
    if (cmd === "zotero_inspect") {
      return {
        dbPath: sb.zoteroDbFile,
        storageDir: join(sb.customZoteroDir, "storage"),
        total: 10,
        collections: [{ id: 10, name: "HER 核心库", count: 10 }],
      } satisfies ZoteroLibraryDto;
    }
    if (cmd === "zotero_import") {
      // 捕获导入那一刻的旧快照（此时还没有另一窗口稍后写入的规则）
      const staleSnapshotAtImport = structuredClone(sb.config);
      staleSnapshotAtImport.litSource = "zotero";
      staleSnapshotAtImport.resources.push({
        name: "Zotero 题录",
        path: "references.bib",
        type: "reference",
        readonly: true,
        note: "映射清单",
      });

      // 模拟后端落盘资源后、前端重读配置前：另一窗口并发修改了项目规则与受保护路径，版本号前进
      sb.config.litSource = "zotero";
      sb.config.resources = structuredClone(staleSnapshotAtImport.resources);
      sb.config.settings = [
        "去向：投期刊",
        "单位规范：统一采用 SI 国际单位制",
        "稳定性门槛：工业电流密度（≥500 mA/cm²）",
      ];
      sb.config.protectedPaths = ["manuscript/locked-outline.md"];
      versionSeq += 2;

      return {
        bibRel: "references.bib",
        itemCount: 10,
        pdfCount: 8,
        missingPdf: 2,
        alreadyImported: false,
        missingTitles: ["Missing A", "Missing B"],
        // 故意返回不含并发新规则的旧快照 out.config，检验前端绝不把 out.config 写回
        config: staleSnapshotAtImport,
      };
    }
    if (cmd === "read_project_config") {
      return {
        config: structuredClone(sb.config),
        warnings: [],
        version: `v-a15-${versionSeq}`,
      } satisfies ProjectConfigReadDto;
    }
    if (cmd === "write_project_config") {
      if (forceExhaustCasConflicts) {
        versionSeq += 1;
        throw new Error("CONFIG_VERSION_CONFLICT: 项目配置已被其他操作更新");
      }
      if (simulateOneCasConflict) {
        simulateOneCasConflict = false;
        // 模拟读完最新配置与写回之间，另一窗口又追加了一条规则并推进版本
        sb.config.settings = [...(sb.config.settings ?? []), "盲审补充：排除纯酸性电解液体系"];
        versionSeq += 1;
        throw new Error("CONFIG_VERSION_CONFLICT: 项目配置已被其他操作更新，请刷新后重试");
      }
      assert.equal(args.expectedVersion, `v-a15-${versionSeq}`);
      Object.assign(sb.config, structuredClone(args.config));
      versionSeq += 1;
      return `v-a15-${versionSeq}`;
    }
    if (cmd === "read_task_draft") {
      const stepName = String(args.stepName ?? "");
      const hit = taskDrafts[stepName];
      return hit
        ? { relPath: `.ccode/tasks/${stepName}.md`, text: hit.text, revision: hit.revision }
        : { relPath: "", text: null, revision: null };
    }
    if (cmd === "write_task_draft") {
      const stepName = String(args.stepName ?? "");
      if (stepName === "文献精读" && failNotesTaskDraftWrite) {
        throw new Error("模拟磁盘占用：文献精读 TASK.md 写入失败");
      }
      taskDrafts[stepName] = {
        text: String(args.content ?? ""),
        revision: `${stepName}-rev-updated`,
      };
      return { revision: `${stepName}-rev-updated` };
    }
    return undefined;
  });

  try {
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.ZoteroImportPanel, {
          projectPath: sb.projectRoot,
          initialMode: "zotero",
          onSkip: () => {},
        }),
      );
    });
    await ui.flush(4);

    const colBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("HER 核心库"),
    )!;
    await ui.act(async () => colBtn.click());
    await ui.flush(6);

    // 1. 验证另一窗口在导入中及 CAS 重试前修改的全部 settings 与 protectedPaths 完整保留
    assert.deepEqual(sb.config.settings, [
      "去向：投期刊",
      "单位规范：统一采用 SI 国际单位制",
      "稳定性门槛：工业电流密度（≥500 mA/cm²）",
      "盲审补充：排除纯酸性电解液体系",
    ]);
    assert.deepEqual(sb.config.protectedPaths, ["manuscript/locked-outline.md"]);
    assert.equal(sb.config.litSource, "zotero");
    assert.ok(
      sb.config.steps[0]!.skills.includes("zotero-sync"),
      "最新步骤应已挂上 zotero-sync 工具适配",
    );

    // 2. 验证第一步「文献检索」任务书已写入文献来源段，第二步「文献精读」失败被显式提示且可单独重试
    assert.match(taskDrafts["文献检索"]!.text, /## 文献来源/);
    assert.doesNotMatch(taskDrafts["文献精读"]!.text, /## 文献来源/);

    const syncWarn = ui.host.querySelector("[data-zotero-sync-failure='1']") as HTMLElement | null;
    assert.ok(syncWarn, "单步任务书同步失败不得被静默吞掉");
    assert.match(syncWarn!.textContent ?? "", /1 个步骤的任务书未同步（文献精读）/);

    assert.equal(calls.filter((c) => c.cmd === "zotero_import").length, 1);
    const searchDraftWritesBeforeRetry = calls.filter(
      (c) => c.cmd === "write_task_draft" && c.args.stepName === "文献检索",
    ).length;
    assert.equal(searchDraftWritesBeforeRetry, 1);

    // 解除模拟故障，点击「重试同步」：只重跑失败的「文献精读」，不再调用 zotero_import，也不重写已成功的「文献检索」
    failNotesTaskDraftWrite = false;
    const retryBtn = [...syncWarn!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("重试同步"),
    )!;
    await ui.act(async () => retryBtn.click());
    await ui.flush(4);

    assert.equal(
      calls.filter((c) => c.cmd === "zotero_import").length,
      1,
      "点「重试同步」不得再次触发 zotero_import",
    );
    assert.equal(
      calls.filter((c) => c.cmd === "write_task_draft" && c.args.stepName === "文献检索").length,
      1,
      "已成功的步骤不得在重试时重复写入",
    );
    assert.match(taskDrafts["文献精读"]!.text, /## 文献来源/);
    assert.equal(
      ui.host.querySelector("[data-zotero-sync-failure='1']"),
      null,
      "重试同步成功后失败横幅应清除",
    );

    // 3. 验证 CAS 连续冲突超过 3 次上限时的明确失败话术，以及解除冲突后点「重试同步」恢复
    forceExhaustCasConflicts = true;
    const repickBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("导入其他分类"),
    )!;
    await ui.act(async () => repickBtn.click());
    await ui.flush(3);

    const writeCountBeforeExhaust = calls.filter((c) => c.cmd === "write_project_config").length;
    const colBtn2 = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("HER 核心库"),
    )!;
    await ui.act(async () => colBtn2.click());
    await ui.flush(6);

    const casAttempts =
      calls.filter((c) => c.cmd === "write_project_config").length - writeCountBeforeExhaust;
    assert.equal(casAttempts, 4, "首次写回 + 最多重试 3 次 = 共 4 次 CAS 写回尝试");
    const conflictBanner = ui.host.querySelector(
      "[data-zotero-sync-failure='1']",
    ) as HTMLElement | null;
    assert.ok(conflictBanner);
    assert.match(
      conflictBanner!.textContent ?? "",
      /导入已完成，步骤工具同步未完成，可重试/,
    );

    forceExhaustCasConflicts = false;
    const importCallsBeforeCasRetry = calls.filter((c) => c.cmd === "zotero_import").length;
    const retryCasBtn = [...conflictBanner!.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("重试同步"),
    )!;
    await ui.act(async () => retryCasBtn.click());
    await ui.flush(4);
    assert.equal(
      calls.filter((c) => c.cmd === "zotero_import").length,
      importCallsBeforeCasRetry,
      "CAS 失败后点重试同步同样不得重复导入",
    );
    assert.equal(ui.host.querySelector("[data-zotero-sync-failure='1']"), null);
  } finally {
    await ui.cleanup();
    sb.cleanup();
  }
});

test("【T07 · A16】Zotero 未找到三出口与跳过零写盘；0 条可导入无虚假成功提示；本地目录与右栏清单文件导入不动原文件", async () => {
  const sb = createTempImportSandbox();
  const pdfHashBefore = sha256File(sb.localPdfFile);
  const bibHashBefore = sha256File(sb.localBibFile);
  const risHashBefore = sha256File(sb.exportedRisPath);

  let versionSeq = 1;
  let inspectShouldMiss = true;
  let nextDialogReturn: string | string[] | null = null;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  const ui = mountUiHarness(
    async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "home_dir") return sb.baseDir;
      if (cmd === "list_projects") return [structuredClone(sb.project)];
      if (cmd === "list_skills") return [];
      if (cmd === "list_workspaces") return [];
      if (cmd === "read_project_config") {
        return {
          config: structuredClone(sb.config),
          warnings: [],
          version: `v-a16-${versionSeq}`,
        } satisfies ProjectConfigReadDto;
      }
      if (cmd === "apply_pipeline_template") {
        sb.config.steps = structuredClone((args.steps as ProjectStepDto[]) ?? []);
        sb.config.settings = [...((args.projectSettings as string[]) ?? [])];
        if (typeof args.litSource === "string" && args.litSource) {
          sb.config.litSource = args.litSource;
        }
        sb.config.pipelineOptOut = false;
        versionSeq += 1;
        return { appended: sb.config.steps.length, skipped: [], renamed: [] } satisfies AppendStepsResultDto;
      }
      if (cmd === "zotero_inspect") {
        if (inspectShouldMiss) {
          throw new Error("没找到 Zotero 数据目录（默认 ~/Zotero）。可在导入时手动指定路径");
        }
        return {
          dbPath: sb.zoteroDbFile,
          storageDir: join(sb.customZoteroDir, "storage"),
          total: 0,
          collections: [{ id: 20, name: "零条目测试分类", count: 1 }],
        } satisfies ZoteroLibraryDto;
      }
      if (cmd === "zotero_import") {
        throw new Error("导入 Zotero 失败: 这个分类下没有可导入的条目");
      }
      if (cmd === "discover_resources") {
        const p = String(args.path ?? "");
        if (pathKey(p, sb.isWindows) === pathKey(sb.emptyLocalDir, sb.isWindows)) {
          return [] satisfies DiscoveredResourceDto[];
        }
        if (pathKey(p, sb.isWindows) === pathKey(sb.localPapersDir, sb.isWindows)) {
          return [
            { path: "nife-ldh-2025.pdf", type: "paper", size: 128, mtime: null, exists: false },
            { path: "seed.bib", type: "reference", size: 64, mtime: null, exists: false },
          ] satisfies DiscoveredResourceDto[];
        }
        return [];
      }
      if (cmd === "import_human_deliverable") {
        assert.equal(args.targetOverride, "papers/imports/");
        return {
          destPath: join(sb.projectRoot, "papers", "imports", "scholar-export.ris"),
          destRel: "papers/imports/scholar-export.ris",
          registered: false,
          registerError: null,
        };
      }
      if (cmd === "write_project_config") {
        Object.assign(sb.config, structuredClone(args.config));
        versionSeq += 1;
        return `v-a16-${versionSeq}`;
      }
      if (cmd === "read_task_draft") {
        return { relPath: "", text: null, revision: null };
      }
      return undefined;
    },
    () => nextDialogReturn,
  );

  const WRITE_OR_MUTATE_CMDS = new Set([
    "write_project_config",
    "zotero_import",
    "import_human_deliverable",
    "write_task_draft",
    "delete_file",
    "remove_file",
    "move_file",
    "rename_file",
  ]);

  try {
    // 1. S02 选 Zotero 应用后 zotero_inspect 报「没找到」→ 出三个出口，点「跳过」零写盘直达 S04
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: sb.projectRoot,
            tabId: "tab-a16-main",
            reuseKey: sb.mainReuseKey,
          }),
        ),
      );
    });
    await ui.flush(5);

    const reviewBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("撰写综述"),
    )!;
    await ui.act(async () => reviewBtn.click());
    await ui.flush(2);
    const zoteroChoiceBtn = [...ui.host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "我有 Zotero 库",
    )!;
    await ui.act(async () => zoteroChoiceBtn.click());
    const applyBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("保存设定并应用"),
    )!;
    await ui.act(async () => applyBtn.click());
    await ui.flush(5);

    const missingBox = ui.host.querySelector("[data-zotero-missing='1']") as HTMLElement | null;
    assert.ok(missingBox, "找不到 Zotero 时应显示无库回退面板");
    const exitLabels = [...missingBox!.querySelectorAll("button")].map((b) =>
      (b.textContent ?? "").trim(),
    );
    assert.deepEqual(exitLabels, ["选择 Zotero 数据目录", "改用本地资料", "跳过"]);

    calls.length = 0;
    const skipBtn = [...missingBox!.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "跳过",
    )!;
    await ui.act(async () => skipBtn.click());
    await ui.flush(2);

    assert.equal(
      calls.filter((c) => WRITE_OR_MUTATE_CMDS.has(c.cmd)).length,
      0,
      "无 Zotero 时选跳过必须 0 次写盘调用",
    );
    assert.ok(
      ui.host.querySelector("[data-research-main-invite='1']"),
      "跳过后立即展示讨论邀请，不阻塞主对话",
    );

    // 2. 0 条可导入测试（Zotero 分类 0 条报错 + 本地空目录 0 条）：均不得出现成功回显
    inspectShouldMiss = false;
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.ZoteroImportPanel, {
          projectPath: sb.projectRoot,
          initialMode: "zotero",
          allowModeSwitch: true,
          onSkip: () => {},
        }),
      );
    });
    await ui.flush(4);
    const zeroColBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("零条目测试分类"),
    )!;
    await ui.act(async () => zeroColBtn.click());
    await ui.flush(4);
    assert.equal(
      ui.host.querySelector("[data-research-import-done]"),
      null,
      "Zotero 0 条可导入不得出现成功提示",
    );
    assert.match(ui.host.textContent ?? "", /没有可导入的条目/);

    // 切到本地资料模式，选空目录：同样 0 次配置写入且无成功提示
    const switchLocalTab = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("本地 PDF / 题录"),
    )!;
    await ui.act(async () => switchLocalTab.click());
    await ui.flush(2);

    calls.length = 0;
    nextDialogReturn = sb.emptyLocalDir;
    const pickLocalDirBtn = [...ui.host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "选择目录",
    )!;
    await ui.act(async () => pickLocalDirBtn.click());
    await ui.flush(4);
    assert.equal(ui.host.querySelector("[data-research-import-done]"), null);
    assert.equal(calls.filter((c) => c.cmd === "write_project_config").length, 0);
    assert.match(ui.host.textContent ?? "", /未找到可登记的 PDF 或题录文件/);

    // 3. 本地资料「选择目录」只读登记非空目录：不删、不移、不改原文件
    calls.length = 0;
    nextDialogReturn = sb.localPapersDir;
    await ui.act(async () => pickLocalDirBtn.click());
    await ui.flush(5);

    const localDone = ui.host.querySelector(
      "[data-research-import-done='local-dir']",
    ) as HTMLElement | null;
    assert.ok(localDone, "非空本地目录应只读登记并回显");
    assert.match(localDone!.textContent ?? "", /已只读登记 2 项本地资料/);
    assert.equal(sb.config.litSource, "folder");
    assert.equal(sb.config.resources.length, 2);
    assert.ok(sb.config.resources.every((r) => r.readonly === true));

    // 4. 主对话右栏「清单 → 导入文献资料」重入入口：原地弹窗从文件导入，不切项目页，不调任何删除/移动命令
    ui.useAppStore.getState().setPage("terminal");
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: sb.projectRoot,
          activeCwd: sb.projectRoot,
          active: true,
        }),
      );
    });
    await ui.flush(5);

    const openImportFromChecklistBtn = [...ui.host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "导入文献资料",
    )!;
    await ui.act(async () => openImportFromChecklistBtn.click());
    await ui.flush(3);
    assert.equal(ui.useAppStore.getState().page, "terminal", "右栏导入入口不得跳转到项目档案页");

    calls.length = 0;
    nextDialogReturn = [sb.exportedRisPath];
    const fromFileBtn = [...ui.doc.body.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "从文件导入",
    )!;
    await ui.act(async () => fromFileBtn.click());
    await ui.flush(5);

    assert.equal(calls.filter((c) => c.cmd === "import_human_deliverable").length, 1);
    assert.equal(
      calls.some((c) => /delete|remove|move|rename|trash/i.test(c.cmd)),
      false,
      "本地资料导入严禁调用任何删除或移动命令",
    );
    assert.ok(existsSync(sb.localPdfFile) && sha256File(sb.localPdfFile) === pdfHashBefore);
    assert.ok(existsSync(sb.localBibFile) && sha256File(sb.localBibFile) === bibHashBefore);
    assert.ok(existsSync(sb.exportedRisPath) && sha256File(sb.exportedRisPath) === risHashBefore);
  } finally {
    await ui.cleanup();
    sb.cleanup();
  }
});
