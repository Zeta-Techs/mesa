import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { COMPOSER_STASH_STORAGE_KEY } from "../src/composer-drafts.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import {
  canApply,
  cwdDiffersFromProject,
  defaultDecisions,
  importStatusLabel,
  pathBasename,
  suggestTargetDir,
} from "../src/session-transfer.ts";
import {
  canExecuteProjectMove,
  canExecuteProjectTrash,
  DEFAULT_TRANSFER_EXPORT_OPTIONS,
  detectSyncFolderKind,
  PROJECT_COPY_SCOPES,
  splitArchivedProjects,
} from "../src/project-exit-transfer.ts";
import type { ImportPreviewEntryDto } from "../src/types.ts";

function e(
  over: Partial<ImportPreviewEntryDto> & { index: number; status: string },
): ImportPreviewEntryDto {
  return {
    agent: "claude-code",
    sessionId: "s",
    title: "t",
    projectPath: "/Users/alice/Ccode",
    cwd: null,
    provider: null,
    reason: null,
    needsClientRegister: false,
    ...over,
  };
}

test("pathBasename 取末段", () => {
  assert.equal(pathBasename("/Users/alice/Ccode"), "Ccode");
  assert.equal(pathBasename("C:\\work\\Ccode\\"), "Ccode");
});

test("同名注册项目优先推荐", () => {
  const r = suggestTargetDir("/Users/alice/Ccode", [
    "/Users/bob/docs/other",
    "/Users/bob/work/Ccode",
  ]);
  assert.equal(r.recommended, "/Users/bob/work/Ccode");
  assert.equal(r.fallbackName, "Ccode");
});

test("没有同名项目时只给末段名", () => {
  const r = suggestTargetDir("/Users/alice/foo", ["/tmp/bar"]);
  assert.equal(r.recommended, null);
  assert.equal(r.fallbackName, "foo");
});

test("Windows 同名忽略大小写", () => {
  const r = suggestTargetDir("C:\\Alice\\Ccode", ["D:\\bob\\ccode"], true);
  assert.equal(r.recommended, "D:\\bob\\ccode");
});

test("状态文案", () => {
  assert.equal(importStatusLabel("ok"), "可导入");
  assert.equal(importStatusLabel("needs-path"), "需选目录");
  assert.equal(importStatusLabel("conflict"), "已存在，将跳过");
  assert.equal(importStatusLabel("unsupported"), "不支持");
});

test("defaultDecisions：冲突默认跳过，needs-path 填推荐", () => {
  const d = defaultDecisions(
    [
      e({ index: 0, status: "ok", projectPath: "/a/Ccode" }),
      e({ index: 1, status: "needs-path", projectPath: "/a/Ccode" }),
      e({ index: 2, status: "conflict", projectPath: "/a/x" }),
      e({ index: 3, status: "unsupported", projectPath: "" }),
    ],
    ["/b/Ccode"],
  );
  assert.equal(d[0].skip, false);
  assert.equal(d[0].targetDir, "/a/Ccode");
  assert.equal(d[1].skip, false);
  assert.equal(d[1].targetDir, "/b/Ccode");
  assert.equal(d[2].skip, true);
  assert.equal(d[3].skip, true);
});

test("defaultDecisions：ok 默认落到文件 cwd，needs-path 仍按主仓名推荐", () => {
  const wt = "/a/.ccode/worktrees/search";
  const d = defaultDecisions(
    [
      e({
        index: 0,
        status: "ok",
        projectPath: "/a/Ccode",
        cwd: wt,
      }),
      e({
        index: 1,
        status: "needs-path",
        projectPath: "/a/Ccode",
        cwd: wt,
      }),
    ],
    ["/b/Ccode"],
  );
  assert.equal(d[0].targetDir, wt);
  assert.equal(d[1].targetDir, "/b/Ccode");
});

test("cwdDiffersFromProject：工作区路径与主仓不同", () => {
  assert.equal(
    cwdDiffersFromProject({
      projectPath: "/a/Ccode",
      cwd: "/a/.ccode/worktrees/search",
    }),
    true,
  );
  assert.equal(
    cwdDiffersFromProject({ projectPath: "/a/Ccode", cwd: "/a/Ccode" }),
    false,
  );
  assert.equal(
    cwdDiffersFromProject({ projectPath: "/a/Ccode", cwd: null }),
    false,
  );
});

test("canApply：needs-path 未填目录不可执行", () => {
  const entries = [
    e({ index: 0, status: "ok" }),
    e({ index: 1, status: "needs-path" }),
  ];
  const miss = canApply(entries, {
    0: { skip: false, targetDir: "/a" },
    1: { skip: false, targetDir: "" },
  });
  assert.equal(miss.ok, false);
  assert.deepEqual(miss.missing, [1]);
  const ok = canApply(entries, {
    0: { skip: false, targetDir: "/a" },
    1: { skip: false, targetDir: "/b" },
  });
  assert.equal(ok.ok, true);
});

test("canApply：跳过的 needs-path 不拦", () => {
  const r = canApply([e({ index: 0, status: "needs-path" })], {
    0: { skip: true, targetDir: "" },
  });
  assert.equal(r.ok, true);
});

test("R09 双端镜像与退出分层纯逻辑：云同步目录识别、归档折叠分流与移动/回收站门禁", () => {
  const rustSrc = fs.readFileSync("src-tauri/src/projects/exit_transfer.rs", "utf8");
  for (const needle of ["onedrive", "icloud", "dropbox", "nutstore", "坚果云", "google drive"]) {
    assert.ok(rustSrc.includes(`"${needle}"`), `Rust exit_transfer.rs 缺少云同步关键字 ${needle}`);
  }
  assert.equal(detectSyncFolderKind("C:\\Users\\me\\OneDrive\\Thesis"), "OneDrive 同步目录");
  assert.equal(detectSyncFolderKind("/Users/me/Library/Mobile Documents/com~apple~CloudDocs/proj"), "iCloud 云盘目录");
  assert.equal(detectSyncFolderKind("/Users/me/Nutstore/proj"), "坚果云同步目录");
  assert.equal(detectSyncFolderKind("D:\\work\\local-proj"), null);

  const part = splitArchivedProjects([
    { id: "a", archivedAt: null },
    { id: "b", archivedAt: "2026-12-16T10:00:00Z" },
    { id: "c" },
  ]);
  assert.deepEqual(part.active.map((x) => x.id), ["a", "c"]);
  assert.deepEqual(part.archived.map((x) => x.id), ["b"]);

  assert.equal(PROJECT_COPY_SCOPES.length, 3);
  assert.deepEqual(DEFAULT_TRANSFER_EXPORT_OPTIONS, {
    includeDeliverables: true,
    includeRawMaterials: false,
    includeResearchMemory: false,
    includeChatExcerpts: false,
    selectedFiles: [],
  });

  const baseInspect = {
    canonicalPath: "/work/proj",
    projectId: "p-1",
    isArchived: false,
    archivedAt: null,
    activeRuns: [] as string[],
    enabledSchedules: [],
    pausedSchedules: [],
    nestedProjects: [] as string[],
    syncFolderKind: null,
    externalLinks: [],
    undeliveredWorkspaces: [],
    estimatedFileCount: 12,
    estimatedBytes: 4096,
    toolDependencies: [],
  };
  assert.equal(canExecuteProjectMove(baseInspect).allowed, true);
  assert.equal(canExecuteProjectTrash(baseInspect).allowed, true);
  assert.equal(
    canExecuteProjectMove({ ...baseInspect, activeRuns: ["后台检索任务"] }).allowed,
    false,
  );
  assert.equal(
    canExecuteProjectTrash({ ...baseInspect, nestedProjects: ["子课题 (/work/proj/sub)"] }).allowed,
    false,
  );
});

async function mountExitModal(
  onInvoke: (cmd: string, args: Record<string, any>) => any,
  store = { terminalRunInputs: [] as unknown[], requestCloseTab: (_tabId: string) => {} },
) {
  const calls: Array<{ cmd: string; args: Record<string, any> }> = [];
  const bundle = await build({
    stdin: {
      contents: `export {createElement, act} from 'react';
        export {createRoot} from 'react-dom/client';
        export {ProjectExitTransferModal} from './src/components/ProjectExitTransferModal';`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    plugins: [
      {
        name: "r09-stubs",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
            path: "invoke",
            namespace: "r09-stub",
          }));
          b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, () => ({
            path: "dialog",
            namespace: "r09-stub",
          }));
          b.onResolve({ filter: /^\.\.\/store$/ }, () => ({
            path: "store",
            namespace: "r09-stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "r09-stub" }, (a) => ({
            loader: "js",
            contents:
              a.path === "invoke"
                ? "export const invoke = (cmd, args) => globalThis.__r09Invoke(cmd, args);"
                : a.path === "store"
                  ? "export const useAppStore = { getState: () => globalThis.__r09Store };"
                  : "export const open = async () => null; export const save = async () => '/exports/out.ccode-project.zip';",
          }));
        },
      },
    ],
  });
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [k, v] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    __r09Store: store,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (fn: FrameRequestCallback) => {
      fn(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
    __r09Invoke: async (cmd: string, args: Record<string, any> = {}) => {
      calls.push({ cmd, args });
      return onInvoke(cmd, args);
    },
  })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement, act, createRoot, ProjectExitTransferModal } = compiled.exports;
  const root = createRoot(dom.window.document.getElementById("root")!);
  const document = dom.window.document;
  return {
    createElement,
    act,
    root,
    document,
    storage: dom.window.localStorage,
    calls,
    ProjectExitTransferModal,
    body: () => document.body.textContent ?? "",
    button: (label: string) =>
      [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.trim().includes(label),
      )!,
    setValue(el: HTMLInputElement, val: string) {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
        el,
        val,
      );
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    },
    async cleanup() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [k, d] of restore) {
        if (d) Object.defineProperty(globalThis, k, d);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

test("R09 / V09A：移交包导入先试读单独标出不可续聊项与保持暂停的定时计划，确认后恢复新目录副本", async () => {
  const mounted = await mountExitModal((cmd) => {
    if (cmd === "inspect_project_transfer_import") {
      return {
        bundleDigest: "sha256-her-bundle-a",
        sourceProjectName: "HER 综述",
        workMode: "research",
        exportedAt: "2026-12-16T12:00:00Z",
        appVersion: "0.2.3",
        totalFiles: 8,
        totalBytes: 24576,
        integrityOk: true,
        canImport: true,
        checksumMismatches: [],
        externalReferences: [
          {
            path: "/zotero/catalyst-2025.pdf",
            title: "Zotero: Catalyst 2025",
            sourceKind: "zotero",
            existsOnHost: false,
            note: "本机未找到该外部原文件，导入后将保留来源记录并标为「外链断开」，可稍后重新定位",
          },
        ],
        missingExternalCount: 1,
        excludedObjects: ["本机 API 密钥、OAuth 登录态与连接凭据（keys.json）"],
        toolDependencies: ["Python 3.8+", "Zotero 本地文献库"],
        nonResumableSessions: [
          {
            kind: "cli_session",
            label: "检索策略讨论",
            agent: "cursor",
            resumable: false,
            reason: "Cursor 原生续聊库不在包内，仅恢复只读记录",
          },
        ],
        pausedScheduleNames: ["每周文献巡检"],
        missingCredentials: ["本机尚未配置 codex 的可用连接或凭据（导入仅恢复文件，不会自动发起调用）"],
        safetyNote:
          "导入过程只恢复项目文件与来源清单：随包定时计划保持暂停不会自行重启，未经授权不安装工具、不执行脚本、不自动调用任何模型",
      };
    }
    if (cmd === "apply_project_transfer_import") {
      return {
        project: {
          id: "fresh-project-uuid",
          path: "/new-disk/HER 综述-restored",
          name: "HER 综述",
          createdAt: "2026-12-16T13:00:00Z",
          lastOpenedAt: "2026-12-16T13:00:00Z",
          workMode: "research",
        },
        restoredFiles: 8,
        restoredExternalSources: 1,
        nonResumableCount: 1,
        pausedSchedulesImported: ["每周文献巡检"],
        missingCredentials: ["codex"],
      };
    }
    return null;
  });

  try {
    let mutated: any = null;
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.ProjectExitTransferModal, {
          mode: "import",
          projectPath: "",
          projectName: "",
          onClose: () => {},
          onProjectMutated: (ev: any) => {
            mutated = ev;
          },
        }),
      ),
    );
    const zipInput = mounted.document.querySelector<HTMLInputElement>('input[aria-label="移交包路径"]')!;
    await mounted.act(async () => mounted.setValue(zipInput, "/downloads/her.ccode-project.zip"));
    await mounted.act(async () => mounted.button("试读校验").click());

    assert.match(mounted.body(), /SHA-256 完整性校验通过/);
    assert.match(mounted.body(), /不可直接续聊项/);
    assert.match(mounted.body(), /检索策略讨论（cursor）/);
    assert.match(mounted.body(), /随包定时计划（保持暂停）：每周文献巡检 — 导入后不会自行重启/);
    assert.match(mounted.body(), /外部引用来源清单（1 项，本机缺失 1 项）/);
    assert.equal(mounted.calls.filter((c) => c.cmd === "apply_project_transfer_import").length, 0);

    const parentInput = mounted.document.querySelector<HTMLInputElement>(
      'input[aria-label="导入目标上级目录"]',
    )!;
    await mounted.act(async () => mounted.setValue(parentInput, "/new-disk"));
    await mounted.act(async () => mounted.button("确认恢复到新目录").click());

    assert.ok(mutated?.activeProject);
    assert.equal(mutated.activeProject.id, "fresh-project-uuid");
    assert.equal(
      mounted.calls.find((c) => c.cmd === "apply_project_transfer_import")?.args.expectedBundleDigest,
      "sha256-her-bundle-a",
    );
  } finally {
    await mounted.cleanup();
  }
});

test("B03/B04 预演移交包 A 后修改路径立刻清空旧预览并禁用确认；搬迁计划迁移失败不静默关窗", async () => {
  let closedCount = 0;
  const mounted = await mountExitModal((cmd, args) => {
    if (cmd === "inspect_project_transfer_import") {
      return {
        bundleDigest: args.zipPath === "/downloads/a.zip" ? "digest-a" : "digest-b",
        sourceProjectName: args.zipPath === "/downloads/a.zip" ? "Paper A" : "Paper B",
        workMode: "research", exportedAt: "2026-12-20T00:00:00Z", appVersion: "0.2.3",
        totalFiles: 2, totalBytes: 100, integrityOk: true, canImport: true,
        checksumMismatches: [], externalReferences: [], missingExternalCount: 0,
        excludedObjects: [], toolDependencies: [], nonResumableSessions: [],
        pausedScheduleNames: [], missingCredentials: [], safetyNote: "ok",
      };
    }
    if (cmd === "inspect_project_exit_status") {
      return {
        canonicalPath: "/src/proj", projectId: "p1", isArchived: false, archivedAt: null,
        activeRuns: [], enabledSchedules: ["每日巡检"], pausedSchedules: [],
        nestedProjects: [], syncFolderKind: null, externalLinks: [],
        undeliveredWorkspaces: [], estimatedFileCount: 2, estimatedBytes: 100, toolDependencies: [],
      };
    }
    if (cmd === "move_project_dir") {
      return {
        project: { id: "p1", path: "/dst/proj", name: "Proj" },
        verifiedFiles: 2, verifiedBytes: 100, usedCopyVerify: true, relocatedSchedules: 0,
        sourceCleanupWarning: "原目录已保留",
        scheduleMigrationError: "项目目录已迁移，但关联定时计划未能改绑到新目录（只读）",
      };
    }
    return null;
  });
  try {
    // B03：预演 A 后改成 B，旧预览必须立即失效且确认按钮禁用
    await mounted.act(async () =>
      mounted.root.render(mounted.createElement(mounted.ProjectExitTransferModal, {
        mode: "import", projectPath: "", projectName: "", onClose: () => { closedCount += 1; },
      })),
    );
    const zipInput = mounted.document.querySelector<HTMLInputElement>('input[aria-label="移交包路径"]')!;
    await mounted.act(async () => mounted.setValue(zipInput, "/downloads/a.zip"));
    await mounted.act(async () => mounted.button("试读校验").click());
    assert.match(mounted.body(), /来源项目：Paper A/);
    const parentInput = mounted.document.querySelector<HTMLInputElement>('input[aria-label="导入目标上级目录"]')!;
    await mounted.act(async () => mounted.setValue(parentInput, "/restore"));
    assert.equal(mounted.button("确认恢复到新目录").disabled, false);

    // 修改路径到 B -> 预览立即清空，确认按钮立刻禁用，不可带着 Paper A 的名字恢复 B
    await mounted.act(async () => mounted.setValue(zipInput, "/downloads/b.zip"));
    assert.doesNotMatch(mounted.body(), /来源项目：Paper A/);
    assert.equal(mounted.button("确认恢复到新目录").disabled, true);
    assert.equal(mounted.calls.filter((c) => c.cmd === "apply_project_transfer_import").length, 0);

    // B04：搬迁后若返回 scheduleMigrationError，展示显式错误且不静默关窗
    await mounted.act(async () =>
      mounted.root.render(mounted.createElement(mounted.ProjectExitTransferModal, {
        mode: "move", projectPath: "/src/proj", projectName: "Proj", onClose: () => { closedCount += 1; },
      })),
    );
    const moveParent = mounted.document.querySelector<HTMLInputElement>('input[aria-label="目标上级目录"]')!;
    await mounted.act(async () => mounted.setValue(moveParent, "/dst"));
    await mounted.act(async () => mounted.button("确认安全移动项目").click());
    assert.match(mounted.body(), /关联定时计划未能改绑到新目录/);
    assert.equal(closedCount, 0, "定时计划迁移失败时不得静默关闭弹窗");
  } finally {
    await mounted.cleanup();
  }
});

test("A01 移动成功只关闭原路径上已经清空的主对话标签", async (t) => {
  const projectPath = "/source/mesa-a01";
  const newPath = "/target/mesa-a01";
  for (const condition of ["empty", "queued", "legacy-stash"] as const) {
    await t.test(condition, async () => {
      const closed: string[] = [];
      const tab = { tabId: "old-main", reuseKey: projectMainReuseKey(projectPath), cwd: projectPath,
        running: false, queuedCount: condition === "queued" ? 1 : 0 };
      const mounted = await mountExitModal((cmd) => {
        if (cmd === "inspect_project_exit_status") return {
          canonicalPath: projectPath, activeRuns: [], enabledSchedules: [], pausedSchedules: [],
          nestedProjects: [], externalLinks: [], undeliveredWorkspaces: [],
        };
        if (cmd === "move_project_dir") return { project: { path: newPath }, verifiedFiles: 1 };
        return null;
      }, {
        terminalRunInputs: [
          { ...tab, tabId: "other", cwd: "/source/other", reuseKey: projectMainReuseKey("/source/other") },
          { ...tab, tabId: "session", sessionId: "existing-session" },
          tab,
        ],
        requestCloseTab: (id) => { closed.push(id); },
      });
      try {
        if (condition === "legacy-stash") {
          mounted.storage.setItem(COMPOSER_STASH_STORAGE_KEY,
            JSON.stringify({ "tab:old-main": { text: "暂存", paths: [], updatedAt: Date.now() } }));
        }
        await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.ProjectExitTransferModal, {
          mode: "move", projectPath, projectName: "mesa-a01", onClose: () => {},
        })));
        const parent = mounted.document.querySelector<HTMLInputElement>('input[aria-label="目标上级目录"]')!;
        await mounted.act(async () => mounted.setValue(parent, "/target"));
        await mounted.act(async () => mounted.button("确认安全移动项目").click());
        assert.ok(mounted.calls.some((call) => call.cmd === "move_project_dir"));
        assert.deepEqual(closed, condition === "empty" ? ["old-main"] : []);
      } finally {
        await mounted.cleanup();
      }
    });
  }
});

test("R09 / V09B：校验失败阻断导入，危险区移到回收站展示规范路径、云同步、外链保护与嵌套项目拦截", async () => {
  let inspectMode: "tampered" | "trash" = "tampered";
  const mounted = await mountExitModal((cmd) => {
    if (cmd === "inspect_project_transfer_import" && inspectMode === "tampered") {
      return {
        sourceProjectName: "损坏包",
        workMode: "research",
        exportedAt: "2026-12-16T12:00:00Z",
        appVersion: "0.2.3",
        totalFiles: 2,
        totalBytes: 512,
        integrityOk: false,
        canImport: false,
        checksumMismatches: ["data/dataset.csv 校验失败（SHA-256 不一致）"],
        externalReferences: [],
        missingExternalCount: 0,
        excludedObjects: [],
        toolDependencies: [],
        nonResumableSessions: [],
        pausedScheduleNames: [],
        missingCredentials: [],
        safetyNote: "校验未通过",
      };
    }
    if (cmd === "inspect_project_exit_status") {
      return {
        canonicalPath: "C:\\Users\\me\\OneDrive\\HER-Parent",
        projectId: "p-parent",
        isArchived: false,
        archivedAt: null,
        activeRuns: [],
        enabledSchedules: [],
        pausedSchedules: [],
        nestedProjects: ["子课题（C:\\Users\\me\\OneDrive\\HER-Parent\\sub）"],
        syncFolderKind: "OneDrive 同步目录",
        externalLinks: ["C:\\Users\\me\\Zotero\\storage\\paper.pdf"],
        undeliveredWorkspaces: ["step-2（分支 mesa/step-2）"],
        estimatedFileCount: 35,
        estimatedBytes: 1048576,
        toolDependencies: [],
      };
    }
    return null;
  });

  try {
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.ProjectExitTransferModal, {
          mode: "import",
          projectPath: "",
          projectName: "",
          onClose: () => {},
        }),
      ),
    );
    const zipInput = mounted.document.querySelector<HTMLInputElement>('input[aria-label="移交包路径"]')!;
    await mounted.act(async () => mounted.setValue(zipInput, "/downloads/tampered.zip"));
    await mounted.act(async () => mounted.button("试读校验").click());
    assert.match(mounted.body(), /校验未通过（已阻断导入）/);
    assert.match(mounted.body(), /data\/dataset\.csv 校验失败/);
    assert.equal(mounted.button("确认恢复到新目录").disabled, true);

    inspectMode = "trash";
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.ProjectExitTransferModal, {
          mode: "trash",
          projectPath: "C:\\Users\\me\\OneDrive\\HER-Parent",
          projectName: "HER-Parent",
          onClose: () => {},
        }),
      ),
    );
    assert.match(mounted.body(), /OneDrive 同步目录/);
    assert.match(mounted.body(), /外部只读引用保护：已登记的 1 个项目外文件/);
    assert.match(mounted.body(), /未合并工作区提醒/);
    assert.match(mounted.body(), /目录内包含嵌套子项目/);
    assert.equal(mounted.button("确认移到回收站").disabled, true);
  } finally {
    await mounted.cleanup();
  }
});
