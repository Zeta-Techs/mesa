import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import type { CodingOverviewDto } from "../src/types.ts";
import {
  buildBranchPickerModel,
  formatWorktreePathLabel,
  shouldLoadBranchPicker,
  suggestNewChatBranch,
  validateNewChatBranch,
} from "../src/chat-branch-picker.ts";

function sampleOverview(): CodingOverviewDto {
  return {
    repoPath: "/Users/me/Documents/Ccode",
    baseBranch: "main",
    isRepo: true,
    createdInitialCommit: false,
    merging: false,
    mergingCwd: null,
    origin: null,
    remoteBranches: [],
    lanes: [],
    worktrees: [
      {
        path: "/Users/me/Documents/Ccode",
        branch: "main",
        isPrimary: true,
        isBase: true,
        dirty: false,
        ahead: 0,
        behind: 0,
        unpushed: 0,
        hasUpstream: true,
        detached: false,
        lastCommitAt: null,
        dirtyCount: 0,
        upstreamBehind: 0,
        ledgerPending: false,
      },
      {
        path: "/Users/me/Documents/Ccode/.claude/worktrees/feat-a",
        branch: "feat/a",
        isPrimary: false,
        isBase: false,
        dirty: true,
        ahead: 2,
        behind: 0,
        unpushed: 2,
        hasUpstream: false,
        detached: false,
        lastCommitAt: null,
        dirtyCount: 3,
        upstreamBehind: 0,
        ledgerPending: false,
      },
      {
        path: "/Users/me/ccode/worktrees/Ccode/fix/login",
        branch: "fix/login",
        isPrimary: false,
        isBase: false,
        dirty: false,
        ahead: 0,
        behind: 0,
        unpushed: 0,
        hasUpstream: false,
        detached: false,
        lastCommitAt: null,
        dirtyCount: 0,
        upstreamBehind: 0,
        ledgerPending: false,
      },
    ],
    branches: [
      {
        name: "main",
        worktreePath: "/Users/me/Documents/Ccode",
        isPrimary: true,
        isBase: true,
        dirty: false,
        ahead: 0,
        behind: 0,
        unpushed: 0,
        hasUpstream: true,
        upstreamBehind: 0,
      },
      {
        name: "feat/a",
        worktreePath: "/Users/me/Documents/Ccode/.claude/worktrees/feat-a",
        isPrimary: false,
        isBase: false,
        dirty: true,
        ahead: 2,
        behind: 0,
        unpushed: 2,
        hasUpstream: false,
        upstreamBehind: 0,
      },
      {
        name: "windows_native_chat_replay",
        worktreePath: null,
        isPrimary: false,
        isBase: false,
        dirty: false,
        ahead: 1,
        behind: 0,
        unpushed: 0,
        hasUpstream: false,
        upstreamBehind: 0,
      },
    ],
  };
}

test("shouldLoadBranchPicker：跳过随手聊与主目录，放行真实项目与工作树", () => {
  assert.equal(shouldLoadBranchPicker("", "/Users/me", false), false);
  assert.equal(shouldLoadBranchPicker("~", "/Users/me", false), false);
  assert.equal(shouldLoadBranchPicker("/Users/me", "/Users/me", false), false);
  assert.equal(shouldLoadBranchPicker("/Users/me/ccode/scratch", "/Users/me", false), false);
  assert.equal(shouldLoadBranchPicker("C:\\Users\\me\\ccode\\scratch", "C:\\Users\\me", true), false);
  assert.equal(shouldLoadBranchPicker("/Users/me/Documents/Ccode", "/Users/me", false), true);
  assert.equal(shouldLoadBranchPicker("/Users/me/ccode/worktrees/Ccode/feat-a", "/Users/me", false), true);
});

test("formatWorktreePathLabel：主仓内工作树写相对路径，主仓外折 ~", () => {
  assert.equal(
    formatWorktreePathLabel(
      "/Users/me/Documents/Ccode/.claude/worktrees/feat-a",
      "/Users/me/Documents/Ccode",
      "/Users/me",
      false,
    ),
    ".claude/worktrees/feat-a",
  );
  assert.equal(
    formatWorktreePathLabel(
      "/Users/me/ccode/worktrees/Ccode/fix/login",
      "/Users/me/Documents/Ccode",
      "/Users/me",
      false,
    ),
    "~/ccode/worktrees/Ccode/fix/login",
  );
});

test("buildBranchPickerModel：主目录排第一、当前关联工作树紧随其后、未建树本地分支单列且可搜索", () => {
  const ov = sampleOverview();
  const model = buildBranchPickerModel(
    ov,
    "/Users/me/ccode/worktrees/Ccode/fix/login",
    "/Users/me",
    false,
    "",
  );
  assert.equal(model.repoName, "Ccode");
  assert.equal(model.activeLabel, "fix/login");
  assert.equal(model.inLinkedWorktree, true);
  assert.deepEqual(
    model.worktrees.map((w) => [w.branch, w.isPrimary, w.current]),
    [
      ["main", true, false],
      ["fix/login", false, true],
      ["feat/a", false, false],
    ],
  );
  assert.deepEqual(
    model.unattachedBranches.map((b) => b.name),
    ["windows_native_chat_replay"],
  );

  const filtered = buildBranchPickerModel(ov, "/Users/me/Documents/Ccode", "/Users/me", false, "replay");
  assert.equal(filtered.worktrees.length, 0);
  assert.deepEqual(
    filtered.unattachedBranches.map((b) => b.name),
    ["windows_native_chat_replay"],
  );
});

test("suggestNewChatBranch / validateNewChatBranch：留空自动命名并避开冲突，非法字符拦截", () => {
  const fixedNow = new Date(2026, 11, 4, 13, 5);
  assert.equal(suggestNewChatBranch(["main"], fixedNow), "chat/1204-1305");
  assert.equal(suggestNewChatBranch(["main", "chat/1204-1305"], fixedNow), "chat/1204-1305-2");
  assert.equal(validateNewChatBranch(""), null);
  assert.equal(validateNewChatBranch("  feat/new-ui  "), null);
  assert.ok(validateNewChatBranch("bad branch"));
  assert.ok(validateNewChatBranch("a..b"));
});

const uiBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ChatBranchPicker } from './src/components/ChatBranchPicker';
      export { subscribeToasts } from './src/toast';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

function loadUiMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

test("ChatBranchPicker UI：切换已有工作树、本地分支建工作树、从基准新建工作树均走正确命令", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const ov = sampleOverview();
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        calls.push({ cmd, args });
        if (cmd === "coding_overview") return ov;
        if (cmd === "coding_create_worktree") {
          const branch = String(args.branch ?? "");
          return {
            ok: true,
            code: "ok",
            message: `已创建工作树 ${branch}`,
            worktree: {
              path: `/Users/me/ccode/worktrees/Ccode/${branch}`,
              branch,
              isPrimary: false,
              isBase: false,
              dirty: false,
              ahead: 0,
              behind: 0,
              unpushed: 0,
              hasUpstream: false,
              detached: false,
              lastCommitAt: null,
              dirtyCount: 0,
              upstreamBehind: 0,
              ledgerPending: false,
            },
          };
        }
        return null;
      },
      transformCallback: () => 1,
    },
  });

  const { createElement, act, createRoot, ChatBranchPicker, subscribeToasts } = loadUiMod();
  const doc = dom.window.document;
  const rootEl = doc.getElementById("root")!;
  const root = createRoot(rootEl);
  const picked: Array<{ wt: string; repo: string }> = [];
  const emittedToasts: string[] = [];
  const offToast = subscribeToasts((n: { message: string }) => emittedToasts.push(n.message));
  const resolvedRepos: Array<string | null> = [];

  try {
    await act(async () => {
      root.render(
        createElement(ChatBranchPicker, {
          cwd: "/Users/me/Documents/Ccode",
          homeDir: "/Users/me",
          isWindows: false,
          onResolvedRepo: (r: string | null) => resolvedRepos.push(r),
          onPickWorktree: (wt: string, repo: string) => picked.push({ wt, repo }),
        }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(resolvedRepos[resolvedRepos.length - 1], "/Users/me/Documents/Ccode");
    const trigger = doc.querySelector<HTMLButtonElement>("[data-branch-picker-trigger]");
    assert.ok(trigger, "Git 仓库应显示分支芯片");
    assert.match(trigger.textContent ?? "", /main/);

    // 1) 点开菜单并切换到已有工作树 feat/a
    await act(async () => {
      trigger.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const featBtn = doc.querySelector<HTMLButtonElement>(
      '[data-worktree-row="/Users/me/Documents/Ccode/.claude/worktrees/feat-a"]',
    );
    assert.ok(featBtn, "应列出已有工作树 feat/a");
    await act(async () => {
      featBtn.click();
    });
    assert.deepEqual(picked[0], {
      wt: "/Users/me/Documents/Ccode/.claude/worktrees/feat-a",
      repo: "/Users/me/Documents/Ccode",
    });

    // 2) 再点开菜单，点未建树本地分支 windows_native_chat_replay → 自动走 source=local 建工作树
    await act(async () => {
      trigger.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const localBtn = doc.querySelector<HTMLButtonElement>(
      '[data-local-branch="windows_native_chat_replay"]',
    );
    assert.ok(localBtn, "应列出未建工作树的本地分支");
    await act(async () => {
      localBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const localCreate = calls.find(
      (c) => c.cmd === "coding_create_worktree" && c.args.branch === "windows_native_chat_replay",
    );
    assert.ok(localCreate, "应调用 coding_create_worktree 为本地分支建树");
    assert.deepEqual(localCreate.args.source, { kind: "local" });
    assert.equal(picked[1]?.wt, "/Users/me/ccode/worktrees/Ccode/windows_native_chat_replay");

    // 3) 再点开菜单，点「在新工作树中开始」直接点创建 → 走 source=fromBase 并自动生成 chat/... 分支名
    await act(async () => {
      trigger.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const newTrigger = doc.querySelector<HTMLButtonElement>("[data-new-worktree-trigger]");
    assert.ok(newTrigger, "底部应有「在新工作树中开始」按钮");
    await act(async () => {
      newTrigger.click();
    });
    const submitBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("创建并切换"),
    );
    assert.ok(submitBtn);
    await act(async () => {
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const fromBaseCreate = calls.find(
      (c) =>
        c.cmd === "coding_create_worktree" &&
        typeof c.args.branch === "string" &&
        c.args.branch.startsWith("chat/"),
    );
    assert.ok(fromBaseCreate, "留空应自动起 chat/ 分支名走 fromBase 建树");
    assert.deepEqual(fromBaseCreate.args.source, { kind: "fromBase" });
    assert.deepEqual(emittedToasts, [], "创建并切换工作树芯片当场变化，不弹多余右下角提示");

    await act(async () => {
      root.unmount();
    });
  } finally {
    offToast();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

test("ChatBranchPicker UI：主目录不给删除按钮，关联工作树支持就地确认删除并在删除当前工作树后自动切回主目录", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const ov = sampleOverview();
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        calls.push({ cmd, args });
        if (cmd === "coding_overview") return { ...ov, worktrees: [...ov.worktrees] };
        if (cmd === "coding_remove_worktree") {
          const wtPath = String(args.worktreePath ?? "");
          ov.worktrees = ov.worktrees.filter((w) => w.path !== wtPath);
          return null;
        }
        return null;
      },
      transformCallback: () => 1,
    },
  });

  const { createElement, act, createRoot, ChatBranchPicker, subscribeToasts } = loadUiMod();
  const doc = dom.window.document;
  const rootEl = doc.getElementById("root")!;
  const root = createRoot(rootEl);
  const picked: Array<{ wt: string; repo: string }> = [];
  const emittedToasts: string[] = [];
  const offToast = subscribeToasts((n: { message: string }) => emittedToasts.push(n.message));

  try {
    // 当前就在关联工作树 fix/login 里
    await act(async () => {
      root.render(
        createElement(ChatBranchPicker, {
          cwd: "/Users/me/ccode/worktrees/Ccode/fix/login",
          homeDir: "/Users/me",
          isWindows: false,
          onPickWorktree: (wt: string, repo: string) => picked.push({ wt, repo }),
        }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    const trigger = doc.querySelector<HTMLButtonElement>("[data-branch-picker-trigger]")!;
    await act(async () => {
      trigger.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    // 主目录绝对没有删除按钮
    assert.equal(
      doc.querySelector('[data-remove-worktree="/Users/me/Documents/Ccode"]'),
      null,
      "主目录不能有删除工作树按钮",
    );

    // 1) 删除干净的当前关联工作树 fix/login（默认不删分支）→ 成功后自动切回主目录
    const rmClean = doc.querySelector<HTMLButtonElement>(
      '[data-remove-worktree="/Users/me/ccode/worktrees/Ccode/fix/login"]',
    );
    assert.ok(rmClean, "关联工作树应显示删除按钮");
    await act(async () => {
      rmClean.click();
    });
    const confirmClean = doc.querySelector<HTMLButtonElement>("[data-confirm-remove-worktree]");
    assert.ok(confirmClean);
    assert.match(confirmClean.textContent ?? "", /确认删除/);
    await act(async () => {
      confirmClean.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const cleanCall = calls.find(
      (c) =>
        c.cmd === "coding_remove_worktree" &&
        c.args.worktreePath === "/Users/me/ccode/worktrees/Ccode/fix/login",
    );
    assert.ok(cleanCall, "应调用 coding_remove_worktree");
    assert.equal(cleanCall.args.deleteBranch, false);
    assert.equal(cleanCall.args.force, false);
    assert.deepEqual(picked[0], {
      wt: "/Users/me/Documents/Ccode",
      repo: "/Users/me/Documents/Ccode",
    });

    // 2) 删除有未提交改动的关联工作树 feat/a 并勾选同时删除本地分支 → force: true, deleteBranch: true
    const rmDirty = doc.querySelector<HTMLButtonElement>(
      '[data-remove-worktree="/Users/me/Documents/Ccode/.claude/worktrees/feat-a"]',
    );
    assert.ok(rmDirty);
    await act(async () => {
      rmDirty.click();
    });
    const checkbox = doc.querySelector<HTMLInputElement>(
      '[data-remove-worktree-confirm] input[type="checkbox"]',
    );
    assert.ok(checkbox);
    await act(async () => {
      checkbox.click();
    });
    const confirmDirty = doc.querySelector<HTMLButtonElement>("[data-confirm-remove-worktree]");
    assert.ok(confirmDirty);
    assert.match(confirmDirty.textContent ?? "", /强制删除/);
    await act(async () => {
      confirmDirty.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const dirtyCall = calls.find(
      (c) =>
        c.cmd === "coding_remove_worktree" &&
        c.args.worktreePath === "/Users/me/Documents/Ccode/.claude/worktrees/feat-a",
    );
    assert.ok(dirtyCall);
    assert.equal(dirtyCall.args.deleteBranch, true);
    assert.equal(dirtyCall.args.force, true);
    assert.deepEqual(emittedToasts, [], "删除工作树成功直接从列表消失，不弹多余右下角提示");

    await act(async () => {
      root.unmount();
    });
  } finally {
    offToast();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
