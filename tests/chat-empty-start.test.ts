import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  chatGreeting,
  resolveChatCwd,
  starterContextFor,
} from "../src/chat-empty-start.ts";
import {
  canCleanSandboxSamplePath,
  classifyFirstUseScenario,
  isSandboxSamplePath,
  planSandboxSampleProject,
  planScratchToProjectConversion,
  shouldRenderWorkspaceFlowBanner,
} from "../src/first-use-discovery.ts";

test("~ 与空目录展开成家目录", () => {
  assert.equal(resolveChatCwd("~", "/Users/u"), "/Users/u");
  assert.equal(resolveChatCwd("", "/Users/u"), "/Users/u");
  assert.equal(resolveChatCwd("~/x", "/Users/u/"), "/Users/u/x");
  assert.equal(resolveChatCwd("/proj/a", "/Users/u"), "/proj/a");
});

test("目录类型识别：登记项目按工作方式，家目录 / 随手聊 / 未登记归 general", () => {
  const projects = [
    { path: "/proj/r", workMode: "research" },
    { path: "/proj/c", workMode: "coding" },
  ];
  assert.equal(starterContextFor("/proj/r", projects), "research");
  assert.equal(starterContextFor("/proj/c/", projects), "coding");
  assert.equal(starterContextFor("/Users/u", projects), "general");
  assert.equal(starterContextFor("/Users/u/ccode/scratch", projects), "general");
});

test("问候按时段", () => {
  assert.equal(chatGreeting(8), "早上好");
  assert.equal(chatGreeting(12), "中午好");
  assert.equal(chatGreeting(15), "下午好");
  assert.equal(chatGreeting(20), "晚上好");
  assert.equal(chatGreeting(2), "夜深了");
});

const uiBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ChatEmptyStart } from './src/components/ChatEmptyStart';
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
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

function loadUiMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

test("ChatEmptyStart UI：新会话下方彻底干净不渲染起手胶囊，仅恢复占位标签保留接回提示", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const { createElement, act, createRoot, ChatEmptyStart } = loadUiMod();
  const rootEl = dom.window.document.getElementById("root")!;
  const root = createRoot(rootEl);

  try {
    // 1) 普通新会话：整排起手提示 / 接着做 / 请几家研讨都不再出现
    await act(async () => {
      root.render(
        createElement(ChatEmptyStart, {
          cwd: "/proj/r",
          homeDir: "/Users/u",
          onPickPrompt: () => {},
          onPickProject: () => {},
          onConsult: () => {},
        }),
      );
    });
    assert.equal(rootEl.textContent?.trim(), "", "新会话输入框下方不应渲染任何标签");
    assert.equal(rootEl.querySelectorAll("button").length, 0);

    // 2) 恢复占位标签：仍展示「这段对话还没接回 · 接着聊 · 看离开时的画面」
    let restored = 0;
    let shown = 0;
    await act(async () => {
      root.render(
        createElement(ChatEmptyStart, {
          cwd: "/proj/r",
          homeDir: "/Users/u",
          resumeSessionId: "s-1",
          onRestore: () => {
            restored += 1;
          },
          onShowScreen: () => {
            shown += 1;
          },
        }),
      );
    });
    assert.match(rootEl.textContent ?? "", /这段对话还没接回/);
    const buttons = Array.from(rootEl.querySelectorAll("button"));
    assert.deepEqual(
      buttons.map((b) => b.textContent?.trim()),
      ["接着聊", "看离开时的画面"],
    );
    await act(async () => {
      buttons[0].click();
      buttons[1].click();
    });
    assert.equal(restored, 1);
    assert.equal(shown, 1);

    await act(async () => {
      root.unmount();
    });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

test("R33 / V33A：分场景路由区分无项目、已有目录无账号、已选科研与老用户回上次位置", () => {
  // 1) 无项目首次打开：允许直接浏览本地，不自动发起付费回合，无常驻顶部指引
  const noProj = classifyFirstUseScenario({
    homeDir: "/Users/u",
    projects: [],
    profileCount: 0,
    userSessionCount: 0,
    hasLastChat: false,
  });
  assert.equal(noProj.scenario, "no_project");
  assert.equal(noProj.localReadAllowed, true);
  assert.equal(noProj.autoOpenPaidTurn, false);
  assert.equal(noProj.showPersistentTopGuide, false);
  assert.equal(noProj.showResearchSetupCard, false);

  // 2) 无账号打开已有本地目录：允许先读本地文件，不弹科研设定卡
  const localDir = classifyFirstUseScenario({
    activeCwd: "/Users/u/papers-folder",
    homeDir: "/Users/u",
    projects: [],
    profileCount: 0,
    userSessionCount: 0,
    hasLastChat: false,
  });
  assert.equal(localDir.scenario, "existing_dir");
  assert.equal(localDir.localReadAllowed, true);
  assert.equal(localDir.showResearchSetupCard, false);

  // 3) 已选科研项目：未配资料且未跳过时可出短设定卡，配好资料或跳过后不再重复出
  const researchFresh = classifyFirstUseScenario({
    activeCwd: "/proj/her",
    homeDir: "/Users/u",
    projects: [{ path: "/proj/her", workMode: "research", hasConfiguredMaterials: false }],
    profileCount: 1,
    userSessionCount: 0,
    hasLastChat: false,
  });
  assert.equal(researchFresh.scenario, "research_selected");
  assert.equal(researchFresh.showResearchSetupCard, true);

  const researchReady = classifyFirstUseScenario({
    activeCwd: "/proj/her",
    homeDir: "/Users/u",
    projects: [{ path: "/proj/her", workMode: "research", hasConfiguredMaterials: true }],
    profileCount: 1,
    userSessionCount: 2,
    hasLastChat: true,
  });
  assert.equal(researchReady.scenario, "research_selected");
  assert.equal(researchReady.showResearchSetupCard, false);

  // 4) 老用户回归：直达上次停留项目与步骤位置，零自动付费
  const returning = classifyFirstUseScenario({
    homeDir: "C:\\Users\\u",
    projects: [{ path: "C:\\Work\\TopicA", workMode: "research" }],
    profileCount: 1,
    userSessionCount: 5,
    hasLastChat: true,
    lastPlace: { kind: "project", path: "c:/work/topica", ownerStepIndex: 2 },
    isWindows: true,
  });
  assert.equal(returning.scenario, "returning_user");
  assert.deepEqual(returning.startAction, {
    kind: "project",
    path: "C:\\Work\\TopicA",
    ownerStepIndex: 2,
  });
  assert.equal(returning.autoOpenPaidTurn, false);
});

test("R33 / V33A：随手聊确认转项目分配独立目录保留草稿，独立示例沙盒可安全一键清除", () => {
  const scratchPlan = planScratchToProjectConversion({
    cwd: "C:\\Users\\u\\ccode\\scratch",
    homeDir: "C:\\Users\\u",
    sessionTitle: "0417|综述|HER催化剂整理",
    draftText: "先核对这 12 篇文献的过电位条件",
    existingProjectPaths: ["C:\\Users\\u\\ccode\\projects\\0417 综述 HER催化剂整理"],
    isWindows: true,
  });
  assert.ok(scratchPlan);
  assert.equal(scratchPlan.kind, "create_dedicated_dir");
  assert.equal(scratchPlan.refusesSharedScratchRoot, true);
  assert.equal(scratchPlan.projectName, "0417 综述 HER催化剂整理-2");
  assert.equal(
    scratchPlan.targetDir,
    "C:\\Users\\u\\ccode\\projects\\0417 综述 HER催化剂整理-2",
  );
  assert.equal(scratchPlan.preservedDraftText, "先核对这 12 篇文献的过电位条件");

  // 普通未登记目录保持原地登记
  const folderPlan = planScratchToProjectConversion({
    cwd: "/Users/u/my-notes",
    homeDir: "/Users/u",
  });
  assert.ok(folderPlan);
  assert.equal(folderPlan.kind, "register_existing_dir");
  assert.equal(folderPlan.targetDir, "/Users/u/my-notes");

  // 独立沙盒示例路径与清理防护
  const sample = planSandboxSampleProject("C:\\Users\\u", true)!;
  assert.equal(sample.sampleDir, "C:\\Users\\u\\ccode\\sandbox-samples\\mesa-sample-review");
  assert.equal(isSandboxSamplePath(sample.sampleDir, "C:\\Users\\u", true), true);
  assert.equal(isSandboxSamplePath(sample.sandboxRootDir, "C:\\Users\\u", true), false);
  assert.equal(
    canCleanSandboxSamplePath({
      targetPath: sample.sampleDir,
      homeDir: "C:\\Users\\u",
      protectedUserPaths: ["D:\\HER综述\\HER"],
      isWindows: true,
    }).allowed,
    true,
  );
  assert.equal(
    canCleanSandboxSamplePath({
      targetPath: "D:\\HER综述\\HER",
      homeDir: "C:\\Users\\u",
      protectedUserPaths: ["D:\\HER综述\\HER"],
      isWindows: true,
    }).allowed,
    false,
  );
});

test("R33 / V33B：普通空白对话与日常项目不恢复常驻顶部工作指引，仅在有待恢复/争用事件时按需提示", () => {
  for (const workKind of ["general", "coding", "research"] as const) {
    assert.equal(
      shouldRenderWorkspaceFlowBanner({
        workKind,
        turnCount: 0,
        ticketCount: 0,
        hasRecoveryRun: false,
        hasHostJobContention: false,
        hasLastReceipt: false,
        recommendNewSession: false,
      }),
      false,
      `${workKind} 空白新对话不应显示常驻顶部工作指引`,
    );
  }
  // 普通项目即使已有多轮对话，在无票据/争用/续聊事件时也不挂常驻横幅
  assert.equal(
    shouldRenderWorkspaceFlowBanner({
      workKind: "general",
      turnCount: 6,
      ticketCount: 0,
      hasRecoveryRun: false,
      hasHostJobContention: false,
      hasLastReceipt: false,
      recommendNewSession: false,
    }),
    false,
  );
  // 出现限流恢复票据或长作业争用时按需弹出提示
  assert.equal(
    shouldRenderWorkspaceFlowBanner({
      workKind: "general",
      turnCount: 0,
      ticketCount: 1,
      hasRecoveryRun: false,
      hasHostJobContention: false,
      hasLastReceipt: false,
      recommendNewSession: false,
    }),
    true,
  );
});
