import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  buildProjectLifecyclePreview,
  buildReadOnlyFolderOpenRequest,
  normalizeProjectDirInspection,
} from "../src/project-lifecycle.ts";
import {
  continueRoute,
  keepWorkspaceResume,
  pickLiveWorkspaceSession,
  pickWorkspaceResume,
  shouldResumeWorkspaceSession,
  workspaceCarrySource,
} from "../src/workspace-resume.ts";
import type { SessionMetaDto } from "../src/types.ts";

function session(over: Partial<SessionMetaDto>): SessionMetaDto {
  return {
    agent: "claude-code",
    sessionId: "s-x",
    projectPath: "/repo",
    title: null,
    createdAt: null,
    updatedAt: null,
    filePath: "/f",
    tokenUsage: null,
    cliVersion: null,
    pinned: false,
    archived: false,
    customTitle: null,
    tags: [],
    alive: false,
    chainCount: 1,
    workspace: "lit-search",
    stepName: null,
    summary: null,
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
    ...over,
  };
}

test("去终端 resume：取该工作区最近活跃的一条（列表已降序，第一个命中即最新）", () => {
  const out = pickWorkspaceResume(
    [
      session({ sessionId: "s-new", workspace: "lit-search" }),
      session({ sessionId: "s-old", workspace: "lit-search" }),
    ],
    "lit-search",
    "/repo",
  );
  assert.deepEqual(out, { agentId: "claude-code", sessionId: "s-new" });
});

test("去终端 resume：工作区名与仓库路径都要匹配（路径去尾斜杠）", () => {
  const sessions = [
    session({ sessionId: "s-other-ws", workspace: "data-eda" }),
    session({
      sessionId: "s-other-repo",
      workspace: "lit-search",
      projectPath: "/other",
    }),
    session({ sessionId: "s-hit", workspace: "lit-search" }),
  ];
  const out = pickWorkspaceResume(sessions, "lit-search", "/repo/");
  assert.equal(out?.sessionId, "s-hit");
});

test("去终端 resume：项目根会话（无 workspace）不算该工作区的", () => {
  const out = pickWorkspaceResume(
    [session({ sessionId: "s-root", workspace: null })],
    "lit-search",
    "/repo",
  );
  assert.equal(out, null);
});

test("去终端 resume：排除归档 / 内部无头 / live 中的会话", () => {
  const out = pickWorkspaceResume(
    [
      session({ sessionId: "s-archived", archived: true }),
      session({ sessionId: "s-internal", internal: true }),
      session({ sessionId: "s-live", live: true }),
      session({ sessionId: "s-ok" }),
    ],
    "lit-search",
    "/repo",
  );
  assert.equal(out?.sessionId, "s-ok");
});

test("评审退回接回原会话，开工和按意见重写新开", () => {
  assert.equal(shouldResumeWorkspaceSession(), true);
  assert.equal(shouldResumeWorkspaceSession({ hasPrompt: true }), false);
  assert.equal(
    shouldResumeWorkspaceSession({ hasPrompt: true, resumeSession: true }),
    true,
  );
  assert.equal(
    shouldResumeWorkspaceSession({ hasPrompt: true, resumeSession: false }),
    false,
  );
});

test("去终端：步骤绑定是另一家 Agent 时不接回历史会话", () => {
  assert.equal(
    keepWorkspaceResume({
      sessionAgentId: "claude-code",
      stepAgentId: "codex",
    }),
    false,
  );
  assert.equal(
    keepWorkspaceResume({
      explicitResume: true,
      sessionAgentId: "claude-code",
      stepAgentId: "codex",
    }),
    true,
  );
  assert.equal(
    keepWorkspaceResume({
      sessionAgentId: "codex",
      stepAgentId: "codex",
    }),
    true,
  );
  assert.equal(
    keepWorkspaceResume({ sessionAgentId: "claude-code" }),
    true,
  );
  assert.equal(
    keepWorkspaceResume({ stepAgentId: "codex" }),
    false,
  );
});

test("换 Agent 继续：另一家的最近会话可带上，同一家或没有则不问", () => {
  const sessions = [
    session({ sessionId: "s-new", agent: "claude-code", filePath: "/f-new" }),
    session({ sessionId: "s-old", agent: "codex", filePath: "/f-old" }),
  ];
  assert.equal(
    workspaceCarrySource(sessions, "lit-search", "/repo", "codex")?.sessionId,
    "s-new",
  );
  assert.equal(
    workspaceCarrySource(sessions, "lit-search", "/repo", "claude-code"),
    null,
  );
  assert.equal(
    workspaceCarrySource(
      [session({ live: true, agent: "claude-code" })],
      "lit-search",
      "/repo",
      "codex",
    ),
    null,
  );
});

test("去终端 resume：全排除或无会话时返回 null（去终端降级为新标签）", () => {
  assert.equal(pickWorkspaceResume([], "lit-search", "/repo"), null);
  assert.equal(
    pickWorkspaceResume(
      [session({ live: true })],
      "lit-search",
      "/repo",
    ),
    null,
  );
});

test("步骤「继续」：上次是同一家 Agent 就接回原会话，另一家才问带不带，「新开一轮」直接新开", () => {
  const sessions = [
    session({ sessionId: "s-live", live: true }),
    session({ sessionId: "s-last", agent: "claude-code" }),
  ];
  // 还在跑的不接（resume 同一会话会冲突），取下一条
  assert.deepEqual(continueRoute(sessions, "lit-search", "/repo", "claude-code"), { kind: "resume", sessionId: "s-last" });
  const carry = continueRoute(sessions, "lit-search", "/repo", "codex");
  assert.equal(carry.kind, "carry");
  assert.equal(carry.kind === "carry" && carry.source.sessionId, "s-last");
  assert.deepEqual(continueRoute(sessions, "lit-search", "/repo", "claude-code", true), { kind: "fresh" });
  assert.deepEqual(continueRoute([], "lit-search", "/repo", "claude-code"), { kind: "first" }, "工作区一段对话都没有：发开工指令");
  // 别的工作区的会话不算
  assert.deepEqual(continueRoute(sessions, "lit-notes", "/repo", "claude-code"), { kind: "first" });
});

test("去终端看看 / 回答：这一步有对话还在跑时认出它（交给终端页找持有的标签），不 resume 更早的那条", () => {
  const sessions = [
    session({ sessionId: "s-live", live: true }),
    session({ sessionId: "s-old" }),
  ];
  assert.deepEqual(pickLiveWorkspaceSession(sessions, "lit-search", "/repo/"), { agentId: "claude-code", sessionId: "s-live" });
  assert.equal(pickLiveWorkspaceSession([session({ sessionId: "s-old" })], "lit-search", "/repo"), null);
});

test("Windows 路径方言：盘符大小写与正反斜杠差异通过 isWindows=true 统一匹配", () => {
  const winSess = [
    session({ sessionId: "s-win", projectPath: "C:\\Users\\Alice\\Repo\\" }),
    session({ sessionId: "s-win-live", projectPath: "c:/users/alice/repo", live: true }),
  ];
  assert.deepEqual(
    pickLiveWorkspaceSession(winSess, "lit-search", "C:/Users/Alice/Repo", true),
    { agentId: "claude-code", sessionId: "s-win-live" },
  );
  assert.deepEqual(
    pickWorkspaceResume([winSess[0]!], "lit-search", "c:\\users\\alice\\repo", true),
    { agentId: "claude-code", sessionId: "s-win" },
  );
});

test("R06 V06A/V06B：目录预检与模板影响预览、仅打开零写盘请求、同名/只读/离线拦截及复制身份识别", () => {
  // 1. 新建项目按需建项预览 & 同名已存在拦截
  const freshPreview = buildProjectLifecyclePreview({
    creating: true,
    parent: "/Users/alice/Documents",
    name: "电解水研究",
    pickedPath: null,
    createdPath: null,
    mode: "research",
    modeLocked: false,
    teamSummary: { name: "英文综述", stepNames: ["文献检索", "精读笔记", "综述大纲"], source: "builtin" },
    inspection: normalizeProjectDirInspection({
      inputPath: "/Users/alice/Documents/电解水研究",
      canonicalPath: "/Users/alice/Documents/电解水研究",
      exists: false,
      isDir: false,
      accessible: false,
      writable: false,
      isEmpty: false,
      accessError: "目标文件夹不存在",
    }),
    isWindows: false,
  });
  assert.equal(freshPreview.targetPath, "/Users/alice/Documents/电解水研究");
  assert.match(freshPreview.templateImpact, /新建一个文件夹.*英文综述/);
  for (const text of [freshPreview.templateImpact, freshPreview.researchConversionNotice ?? ""]) {
    assert.doesNotMatch(text, /project\.toml|身份卡|按需建项/, "不露内部文件名");
  }
  assert.equal(freshPreview.registrationBlockedReason, null);

  const sameNameBlocked = buildProjectLifecyclePreview({
    creating: true,
    parent: "/Users/alice/Documents",
    name: "已存在课题",
    pickedPath: null,
    createdPath: null,
    mode: "chat",
    modeLocked: false,
    teamSummary: null,
    inspection: normalizeProjectDirInspection({
      canonicalPath: "/Users/alice/Documents/已存在课题",
      exists: true,
      isDir: true,
      accessible: true,
      writable: true,
    }),
    isWindows: false,
  });
  assert.match(sameNameBlocked.registrationBlockedReason ?? "", /已存在同名文件夹/);

  // 2. 只读目录拦截登记但允许「仅打开」零写盘
  const readOnlyExisting = buildProjectLifecyclePreview({
    creating: false,
    parent: "",
    name: "共享只读库",
    pickedPath: "/mnt/readonly/papers",
    createdPath: null,
    mode: "chat",
    modeLocked: false,
    teamSummary: null,
    inspection: normalizeProjectDirInspection({
      canonicalPath: "/mnt/readonly/papers",
      exists: true,
      isDir: true,
      accessible: true,
      writable: false,
      isGitRepo: true,
      discoveredResourceCount: 6,
    }),
    isWindows: false,
  });
  assert.equal(readOnlyExisting.canOpenReadOnly, true);
  assert.match(readOnlyExisting.registrationBlockedReason ?? "", /只读.*仅打开/);
  assert.ok(readOnlyExisting.metadataBadges.includes("只读目录"));
  assert.ok(readOnlyExisting.metadataBadges.includes("Git 仓库"));

  const roReq = buildReadOnlyFolderOpenRequest({
    dirPath: "C:\\Papers\\HER\\",
    folderName: "HER",
    agentId: "claude-code",
    isWindows: true,
  });
  assert.equal(roReq.autoStart, false);
  assert.equal(roReq.reuseKey, "folder-open:c:/papers/her");
});

test("R06 V06A/V06B UI：仅打开零写盘不调 register_project、复制旧项目身份 fork_new_id 与新建取消自动清理空幽灵目录", async () => {
  const built = await build({
    stdin: {
      contents: `
        export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { default as ProjectLifecycleModalBody } from "./src/components/ProjectLifecycleModalBody";
        export { useAppStore } from "./src/store";
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    define: { "process.env.NODE_ENV": '"development"' },
    plugins: [
      {
        name: "stub-dialog",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, (a) => ({
            path: a.path,
            namespace: "stub-dialog",
          }));
          b.onLoad({ filter: /.*/, namespace: "stub-dialog" }, () => ({
            contents: `export const open = async () => null;`,
            loader: "ts",
          }));
        },
      },
    ],
  });

  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [k, v] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (fn: FrameRequestCallback) => {
      fn(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
  })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }

  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let inspectMock: Record<string, unknown> | null = null;
  let failRegisterOnce = false;

  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        calls.push({ cmd, args });
        if (cmd === "inspect_project_dir") return inspectMock;
        if (cmd === "home_dir") return "/Users/t";
        if (cmd === "default_project_parent") return "/Users/t/Documents";
        if (cmd === "cloud_sync_provider") return null;
        if (cmd === "list_task_packs") return [];
        if (cmd === "read_project_config") {
          return { config: { steps: [], resources: [], settings: [] }, warnings: [] };
        }
        if (cmd === "fs_create_dir") return `${args.root}/${args.name}`;
        if (cmd === "cleanup_empty_new_project_dir") return true;
        if (cmd === "register_project") {
          if (failRegisterOnce) {
            failRegisterOnce = false;
            throw new Error("模拟注册写入失败");
          }
          return {
            id: args.duplicatePolicy === "fork_new_id" ? "id-forked-new" : "id-1",
            name: args.name,
            path: args.path,
            workMode: "chat",
          };
        }
        if (cmd === "write_project_config") return "v1";
        return [];
      },
    },
  });

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", built.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, ProjectLifecycleModalBody, useAppStore } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const doc = dom.window.document;
  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }
  };

  try {
    // 1. 已有目录点「仅打开」：零写盘（不调用 register_project / write_project_config）直接进运行页看文件
    inspectMock = {
      inputPath: "/data/her-folder",
      canonicalPath: "/data/her-folder",
      exists: true,
      isDir: true,
      accessible: true,
      writable: true,
      isEmpty: false,
      accessError: null,
      hasMesaConfig: false,
      tomlProjectId: null,
      detectedWorkMode: null,
      stepCount: 0,
      isGitRepo: true,
      childWorkspaceCount: 0,
      discoveredResourceCount: 3,
      matchedRegistered: null,
      copiedFromProject: null,
    };
    let closed = 0;
    await act(async () => {
      root.render(
        h(ProjectLifecycleModalBody, {
          path: "/data/her-folder",
          existingMode: null,
          onClose: () => {
            closed += 1;
          },
          onRegistered: () => {},
        }),
      );
    });
    await flush();
    const openOnlyBtn = [...doc.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "仅打开",
    )!;
    assert.ok(openOnlyBtn, "打开已有目录必须提供「仅打开」零写盘入口");
    calls.length = 0;
    await act(async () => openOnlyBtn.click());
    await flush();
    assert.equal(closed, 1);
    assert.equal(
      calls.some((c) => c.cmd === "register_project" || c.cmd === "write_project_config"),
      false,
      "「仅打开」不得写项目配置或写注册表",
    );
    assert.equal(useAppStore.getState().pendingTerminal?.cwd, "/data/her-folder");

    // 2. 复制自已有项目的旧 id 目录：提示冲突并默认带 duplicatePolicy = "fork_new_id" 独立登记
    inspectMock = {
      ...inspectMock,
      inputPath: "/data/her-copy",
      canonicalPath: "/data/her-copy",
      hasMesaConfig: true,
      tomlProjectId: "orig-uuid",
      copiedFromProject: {
        id: "orig-uuid",
        name: "原 HER 课题",
        path: "/data/her-orig",
        workMode: "research",
      },
    };
    const registered: any[] = [];
    await act(async () => {
      root.render(
        h(ProjectLifecycleModalBody, {
          key: "copy-case",
          path: "/data/her-copy",
          existingMode: null,
          onClose: () => {},
          onRegistered: (p: any) => registered.push(p),
        }),
      );
    });
    await flush();
    assert.match(doc.body.textContent ?? "", /像是从已有项目「原 HER 课题」复制来的/);
    calls.length = 0;
    const addBtn = [...doc.querySelectorAll("button")].find((b) => b.textContent?.trim() === "添加")!;
    await act(async () => addBtn.click());
    await flush();
    const regCall = calls.find((c) => c.cmd === "register_project");
    assert.equal(regCall?.args.duplicatePolicy, "fork_new_id");
    assert.equal(registered[0]?.id, "id-forked-new");

    // 3. 新建项目中途注册失败：自动调用 cleanup_empty_new_project_dir 清理刚建的空幽灵目录
    inspectMock = null;
    failRegisterOnce = true;
    await act(async () => {
      root.render(
        h(ProjectLifecycleModalBody, {
          key: "create-fail-cleanup",
          path: null,
          existingMode: null,
          onClose: () => {},
          onRegistered: () => {},
        }),
      );
    });
    await flush();
    const nameInput = doc.querySelector('input[aria-label="项目名"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
        nameInput,
        "半途失败课题",
      );
      nameInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await flush();
    calls.length = 0;
    const createBtn = [...doc.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "创建",
    )!;
    await act(async () => createBtn.click());
    await flush();
    assert.ok(calls.some((c) => c.cmd === "fs_create_dir"));
    const cleanCall = calls.find((c) => c.cmd === "cleanup_empty_new_project_dir");
    assert.equal(
      cleanCall?.args.path,
      "/Users/t/Documents/半途失败课题",
      "新建失败必须清理本次刚建的空目录，不留幽灵目录",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, d] of restore) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
