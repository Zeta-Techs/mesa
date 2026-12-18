import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build, type Plugin } from "esbuild";
import { JSDOM } from "jsdom";

const stubHeavyPlugin: Plugin = {
  name: "stub-heavy",
  setup(b) {
    // 静态资源、Vite worker/url 查询与重型浏览器库在单测里不需要真实加载
    b.onResolve({ filter: /(\.(css|svg|ttf|woff2?|png|webp)(\?.*)?$|\?(url|worker)$|^pdfjs-dist|^monaco-editor)/ }, (args) => ({
      path: args.path,
      namespace: "stub-asset",
    }));
    b.onLoad({ filter: /.*/, namespace: "stub-asset" }, () => ({
      contents: "export default {}; export const GlobalWorkerOptions = {}; export const getDocument = () => ({ promise: Promise.resolve({}) }); export const editor = {}; export const languages = {};",
      loader: "js",
    }));
    // WorkspacesPage 的子视图（文件树、编辑器、步骤流等）与本项目选择逻辑无关，替换为空组件避免拉入 monaco/pdfjs
    const stubComponents = new Set([
      "../components/ProjectGroup",
      "../components/ProjectCodingView",
      "../components/ProjectAgentsView",
      "../components/ProjectSchedulesView",
      "../components/ProjectUserTasksView",
      "../components/ProjectFilePaneHost",
      "../components/ProjectFilePreview",
      "../components/ProjectSettingsDrawer",
      "../components/WorkspaceReviewView",
      "../components/WorkspaceFilesModal",
      "../components/AddProjectModal",
      "../components/TemplatePickModal",
      "../components/InboxDrawer",
    ]);
    b.onResolve({ filter: /^\.\.\/components\// }, (args) =>
      stubComponents.has(args.path) ? { path: args.path, namespace: "stub-comp" } : null,
    );
    b.onLoad({ filter: /.*/, namespace: "stub-comp" }, () => ({
      contents: "export default function Stub() { return null; } export function ProjectFilePaneHost() { return null; }",
      loader: "js",
    }));
  },
};

async function harness() {
  const result = await build({
    stdin: {
      contents: `
        export { createElement, act } from 'react';
        export { createRoot } from 'react-dom/client';
        export {
          default as WorkspacesPage,
          workspaceState,
          selectWorkspacesForRefresh,
        } from './src/pages/WorkspacesPage';
        export { useAppStore } from './src/store';
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    plugins: [stubHeavyPlugin],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const raf = (cb: FrameRequestCallback) => Number(setTimeout(() => cb(Date.now()), 0));
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: raf,
    cancelAnimationFrame: clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  })) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", result.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const root = mod.exports.createRoot(dom.window.document.getElementById("root"));
  return {
    ...mod.exports,
    root,
    dom,
    host: dom.window.document.getElementById("root")!,
    close: async () => {
      await mod.exports.act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("首次点无工作区项目时，即使有工作区的项目先返回也不会跳到后者", async () => {
  const ui = await harness();
  const projectsDef = deferred<any[]>();
  const herPath = "/tmp/her-review";
  const otherPath = "/tmp/other-project";
  const workspaces = [
    {
      id: "ws-her-1",
      name: "lit-search",
      repoPath: herPath,
      repoName: "HER催化综述",
      worktreePath: "/tmp/her-review/.worktrees/lit-search",
      branch: "ccode/lit-search",
      baseBranch: "main",
      status: "active",
      createdAt: "2026-11-01T00:00:00Z",
    },
  ];
  const projects = [
    { id: "p1", name: "HER催化综述", path: herPath, workMode: "research", lastOpened: "2026-11-20T10:00:00Z" },
    { id: "p2", name: "另一个项目", path: otherPath, workMode: "research", lastOpened: "2026-11-19T10:00:00Z" },
  ];

  Object.assign(ui.dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "list_workspaces") return workspaces;
        if (cmd === "list_projects") return projectsDef.promise;
        if (cmd === "home_dir") return "/tmp";
        if (cmd === "list_schedules") return [];
        if (cmd === "list_help_requests") return [];
        if (cmd === "pending_artifact_checks") return [];
        if (cmd === "read_project_config") return { config: { steps: [], resources: [], settings: [] }, warnings: [] };
        if (cmd === "workspace_drift") return { ahead: 0, behind: 0, dirty: 0 };
        if (cmd === "workspace_health") return { state: "clean" };
        if (cmd === "workspace_settings") return { setup: [], teardown: [], run: [], env: [] };
        return [];
      },
    },
  });

  try {
    // 模拟首次从侧栏点击「另一个项目」，此时 list_workspaces 先返回 HER催化综述，list_projects 晚到
    ui.useAppStore.setState({ page: "workspaces", selectProjectReq: otherPath });
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.WorkspacesPage, { visible: true }));
    });
    assert.equal(ui.useAppStore.getState().selectProjectReq, otherPath);

    // list_projects 返回后应准确选中「另一个项目」，不跳到 HER催化综述
    await ui.act(async () => {
      projectsDef.resolve(projects);
      await projectsDef.promise;
    });
    assert.equal(ui.useAppStore.getState().selectProjectReq, null);
    assert.equal(ui.useAppStore.getState().contextLabel?.projectPath, otherPath);
    assert.equal(ui.useAppStore.getState().contextLabel?.project, "另一个项目");
  } finally {
    await ui.close();
  }
});

test("已有项目列表时点击刚新建的项目，会自动补拉一轮再选中而不是跳回第一个项目", async () => {
  const ui = await harness();
  const herPath = "/tmp/her-review";
  const freshPath = "/tmp/fresh-project";
  let projList = [
    { id: "p1", name: "HER催化综述", path: herPath, workMode: "research", lastOpened: "2026-11-20T10:00:00Z" },
  ];

  Object.assign(ui.dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "list_workspaces") return [];
        if (cmd === "list_projects") return projList;
        if (cmd === "home_dir") return "/tmp";
        if (cmd === "list_schedules") return [];
        if (cmd === "list_help_requests") return [];
        if (cmd === "pending_artifact_checks") return [];
        if (cmd === "read_project_config") return { config: { steps: [], resources: [], settings: [] }, warnings: [] };
        return [];
      },
    },
  });

  try {
    ui.useAppStore.setState({ page: "workspaces", selectProjectReq: null });
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.WorkspacesPage, { visible: true }));
    });
    assert.equal(ui.useAppStore.getState().contextLabel?.projectPath, herPath);

    // 后端新增项目，但 WorkspacesPage 内存还是旧表；用户立即点新项目
    projList = [
      ...projList,
      { id: "p3", name: "新建课题", path: freshPath, workMode: "research", lastOpened: "2026-11-20T10:05:00Z" },
    ];
    await ui.act(async () => {
      ui.useAppStore.getState().setSelectProjectReq(freshPath);
    });
    await ui.act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ui.useAppStore.getState().selectProjectReq, null);
    assert.equal(ui.useAppStore.getState().contextLabel?.projectPath, freshPath);
    assert.equal(ui.useAppStore.getState().contextLabel?.project, "新建课题");
  } finally {
    await ui.close();
  }
});

test("确实不存在的项目路径在补拉一轮后静默清空，不会死循环刷新", async () => {
  const ui = await harness();
  const herPath = "/tmp/her-review";
  let listCalls = 0;

  Object.assign(ui.dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "list_workspaces") return [];
        if (cmd === "list_projects") {
          listCalls += 1;
          return [{ id: "p1", name: "HER催化综述", path: herPath, workMode: "research" }];
        }
        if (cmd === "home_dir") return "/tmp";
        if (cmd === "list_schedules") return [];
        if (cmd === "list_help_requests") return [];
        if (cmd === "pending_artifact_checks") return [];
        if (cmd === "read_project_config") return { config: { steps: [], resources: [], settings: [] }, warnings: [] };
        return [];
      },
    },
  });

  try {
    ui.useAppStore.setState({ page: "workspaces", selectProjectReq: null });
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.WorkspacesPage, { visible: true }));
    });
    const before = listCalls;
    await ui.act(async () => {
      ui.useAppStore.getState().setSelectProjectReq("/tmp/deleted-project");
    });
    await ui.act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(ui.useAppStore.getState().selectProjectReq, null);
    assert.equal(listCalls, before + 1);
  } finally {
    await ui.close();
  }
});

test("多活跃工作区刷新时限制 drift 与 health 并发上限，并把健康检查失败原因放进状态详情", async () => {
  const ui = await harness();
  const repoPath = "/tmp/boride-her";
  const workspaces = Array.from({ length: 8 }, (_, i) => ({
    id: `ws-${i + 1}`,
    name: `step-${i + 1}`,
    repoPath,
    repoName: "硼化物析氢",
    worktreePath: `/tmp/wt/step-${i + 1}`,
    branch: `ccode/step-${i + 1}`,
    baseBranch: "master",
    portBase: 4000 + i * 10,
    status: "active",
    createdAt: "2026-11-20T00:00:00Z",
  }));
  let driftInFlight = 0;
  let maxDrift = 0;
  let driftDone = 0;
  let healthInFlight = 0;
  let maxHealth = 0;
  let healthDone = 0;

  Object.assign(ui.dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "list_workspaces") return workspaces;
        if (cmd === "list_projects") {
          return [{ id: "p1", name: "硼化物析氢", path: repoPath, workMode: "research" }];
        }
        if (cmd === "home_dir") return "/tmp";
        if (cmd === "list_schedules") return [];
        if (cmd === "list_help_requests") return [];
        if (cmd === "pending_artifact_checks") return [];
        if (cmd === "read_project_config") return { config: { steps: [], resources: [], settings: [] }, warnings: [] };
        if (cmd === "workspace_settings") return { setup: [], teardown: [], run: [], env: [] };
        if (cmd === "workspace_drift") {
          driftInFlight += 1;
          maxDrift = Math.max(maxDrift, driftInFlight);
          await new Promise((r) => setTimeout(r, 5));
          driftInFlight -= 1;
          driftDone += 1;
          return { healthy: true, canRemount: false, canRelocate: false, canMarkArchived: false, canCleanRecord: true, canResolveMerge: false, issues: [] };
        }
        if (cmd === "workspace_health") {
          healthInFlight += 1;
          maxHealth = Math.max(maxHealth, healthInFlight);
          await new Promise((r) => setTimeout(r, 5));
          healthInFlight -= 1;
          healthDone += 1;
          return { uncommitted: false, ahead: 0, behind: 0, conflict: false, conflictFiles: [], mainOffBase: false, mainDirty: false, staleBase: false, readyToMerge: false, gitdirDetached: false, ledgerPending: false, staleLock: false, mainBranch: "master" };
        }
        return [];
      },
    },
  });

  try {
    ui.useAppStore.setState({ page: "workspaces", selectProjectReq: null });
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.WorkspacesPage, { visible: true }));
    });
    for (let i = 0; i < 40 && healthDone < workspaces.length; i += 1) {
      await ui.act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    assert.equal(driftDone, workspaces.length);
    assert.equal(healthDone, workspaces.length);
    assert.ok(maxDrift > 0 && maxDrift <= 4, `workspace_drift 并发应不超过 4，实际 ${maxDrift}`);
    assert.ok(maxHealth > 0 && maxHealth <= 3, `workspace_health 并发应不超过 3，实际 ${maxHealth}`);

    const failedState = ui.workspaceState(
      workspaces[0],
      undefined,
      { healthy: true, canRemount: false, canRelocate: false, canMarkArchived: false, canCleanRecord: true, canResolveMerge: false, issues: [] },
      "启动进程失败: Too many open files (os error 24)",
      false,
    );
    assert.equal(failedState.label, "检查失败");
    assert.ok(
      failedState.details.some((d: string) => d.includes("Too many open files")),
      `失败详情应包含具体错误原因，实际：${failedState.details.join(" | ")}`,
    );

    // 已保存并收起的归档步骤应给白话绿点状态
    const savedArchived = ui.workspaceState(
      { ...workspaces[0], status: "archived", mergedAt: "2026-11-22T02:25:02Z" },
      undefined,
      { healthy: true, canRemount: false, canRelocate: false, canMarkArchived: false, canCleanRecord: true, canResolveMerge: false, issues: [] },
      undefined,
      false,
    );
    assert.equal(savedArchived.label, "已保存 · 已收起");
    assert.equal(savedArchived.dotClass, "bg-ok-text");
  } finally {
    await ui.close();
  }
});

test("常规刷新跳过其他老项目已保存的工作区，切到该项目时按需即时探测", async () => {
  const ui = await harness();
  const curPath = "/tmp/boride-her";
  const oldPath = "/tmp/old-her";
  const workspaces = [
    {
      id: "ws-cur-1",
      name: "lit-search",
      repoPath: curPath,
      repoName: "硼化物析氢",
      worktreePath: "/tmp/wt/boride/lit-search",
      branch: "ccode/lit-search",
      baseBranch: "master",
      portBase: 4000,
      status: "active",
      createdAt: "2026-11-20T00:00:00Z",
      mergedAt: "2026-11-22T00:00:00Z",
    },
    {
      id: "ws-old-saved",
      name: "lit-search",
      repoPath: oldPath,
      repoName: "HER催化综述",
      worktreePath: "/tmp/wt/old/lit-search",
      branch: "ccode/lit-search",
      baseBranch: "master",
      portBase: 4010,
      status: "active",
      createdAt: "2026-11-10T00:00:00Z",
      mergedAt: "2026-11-11T00:00:00Z",
    },
    {
      id: "ws-old-unsaved",
      name: "draft",
      repoPath: oldPath,
      repoName: "HER催化综述",
      worktreePath: "/tmp/wt/old/draft",
      branch: "ccode/draft",
      baseBranch: "master",
      portBase: 4020,
      status: "active",
      createdAt: "2026-11-12T00:00:00Z",
      mergedAt: null,
    },
  ];
  // 纯函数筛选断言：当前项目全查、其他项目仅查未保存或有活跃终端的
  const picked = ui.selectWorkspacesForRefresh(workspaces, curPath, [], false);
  assert.deepEqual(
    picked.map((w: any) => w.id),
    ["ws-cur-1", "ws-old-unsaved"],
  );
  const pickedWithTerm = ui.selectWorkspacesForRefresh(
    workspaces,
    curPath,
    ["/tmp/wt/old/lit-search"],
    false,
  );
  assert.deepEqual(
    pickedWithTerm.map((w: any) => w.id),
    ["ws-cur-1", "ws-old-saved", "ws-old-unsaved"],
  );

  const healthChecked: string[] = [];
  Object.assign(ui.dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: any) => {
        if (cmd === "list_workspaces") return workspaces;
        if (cmd === "list_projects") {
          return [
            { id: "p1", name: "硼化物析氢", path: curPath, workMode: "research" },
            { id: "p2", name: "HER催化综述", path: oldPath, workMode: "research" },
          ];
        }
        if (cmd === "home_dir") return "/tmp";
        if (cmd === "list_schedules") return [];
        if (cmd === "list_help_requests") return [];
        if (cmd === "pending_artifact_checks") return [];
        if (cmd === "read_project_config") return { config: { steps: [], resources: [], settings: [] }, warnings: [] };
        if (cmd === "workspace_settings") return { setup: [], teardown: [], run: [], env: [] };
        if (cmd === "workspace_drift") {
          return { healthy: true, canRemount: false, canRelocate: false, canMarkArchived: false, canCleanRecord: true, canResolveMerge: false, issues: [] };
        }
        if (cmd === "workspace_health") {
          healthChecked.push(args.id);
          return { uncommitted: false, ahead: 0, behind: 0, conflict: false, conflictFiles: [], mainOffBase: false, mainDirty: false, staleBase: false, readyToMerge: false, gitdirDetached: false, ledgerPending: false, staleLock: false, mainBranch: "master" };
        }
        return [];
      },
    },
  });

  try {
    ui.useAppStore.setState({ page: "workspaces", selectProjectReq: null });
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.WorkspacesPage, { visible: true }));
    });
    await ui.act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    // 首轮仅探测当前项目与跨项目未保存工作区，不碰老项目已保存工作区
    assert.ok(healthChecked.includes("ws-cur-1"));
    assert.ok(healthChecked.includes("ws-old-unsaved"));
    assert.ok(!healthChecked.includes("ws-old-saved"), `首轮不应检查未选中老项目已保存工作区，实际：${healthChecked}`);

    // 切到老项目后，按需即时探测其已保存工作区
    await ui.act(async () => {
      ui.useAppStore.getState().setSelectProjectReq(oldPath);
    });
    await ui.act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.ok(healthChecked.includes("ws-old-saved"), `切到老项目后应按需探测其工作区，实际：${healthChecked}`);
  } finally {
    await ui.close();
  }
});

// 2026-12-06 用户拍板：新建项目默认建普通项目工作区，下方折叠可选「同时请入专家团」，不再主动露出代码项目/日常工作；
// 专家团页「用这个团开项目」也开这一个弹框（请求带 teamId，自动展开并预选）
test("新建项目弹框：默认普通项目轻折叠专家团，从专家团页进来自动展开并直接套上所选流程", async () => {
  const ui = await harness();
  const calls: Array<{ cmd: string; args: any }> = [];
  let projList: any[] = [];
  Object.assign(ui.dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: any) => {
        calls.push({ cmd, args });
        if (cmd === "list_workspaces") return [];
        if (cmd === "list_projects") return projList;
        if (cmd === "home_dir") return "/Users/t";
        if (cmd === "default_project_parent") return "/Users/t/Documents";
        if (cmd === "cloud_sync_provider") return null;
        if (cmd === "list_task_packs") return [];
        if (cmd === "fs_create_dir") return `${args.root}/${args.name}`;
        if (cmd === "register_project") {
          const p = { id: "n1", name: args.name, path: args.path, workMode: "chat", lastOpened: "2026-12-04T00:00:00Z" };
          projList = [p];
          return p;
        }
        if (cmd === "read_project_config") return { config: { steps: [], resources: [], settings: [] }, warnings: [] };
        if (cmd === "discover_resources") return [];
        return [];
      },
    },
  });
  const doc = ui.dom.window.document;
  const text = () => doc.body.textContent ?? "";
  const flush = () => ui.act(async () => new Promise((r) => setTimeout(r, 20)));
  const typeName = async (value: string) => {
    const input = doc.querySelector('input[aria-label="项目名"]') as HTMLInputElement;
    await ui.act(async () => {
      Object.getOwnPropertyDescriptor(ui.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new ui.dom.window.Event("input", { bubbles: true }));
    });
  };
  const button = (label: string) =>
    Array.from(doc.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  try {
    ui.useAppStore.setState({ page: "workspaces", selectProjectReq: null });
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.WorkspacesPage, { visible: true }));
    });

    // 专家团页「用这个团开项目」带着那一套过来：自动展开并预选，不露出代码项目/日常工作
    await ui.act(async () => {
      ui.useAppStore.getState().setNewProjectOpenReq({ token: 1, workMode: "research", teamId: "builtin:research-paper" });
    });
    await flush();
    assert.ok(doc.querySelector('[aria-label="专家团选择"]'), "带团进来默认展开专家团选择");
    assert.ok(!text().includes("代码项目"), "新建弹窗不再主动露出代码项目");
    assert.ok(!text().includes("日常工作"), "新建弹窗不再主动露出日常工作");
    assert.ok(doc.querySelector('[aria-label="选择专家团"]'), "专家团展开后可见选专家团");
    assert.match(text(), /\d+ 位负责人：.+ → .+；建好后进入主对话。/);
    await typeName("电催化论文");
    await ui.act(async () => button("创建").click());
    await flush();
    const cmds = calls.map((c) => c.cmd);
    assert.ok(cmds.includes("fs_create_dir"));
    assert.ok(cmds.includes("register_project"));
    const applied = calls.find((c) => c.cmd === "apply_pipeline_template");
    assert.ok(applied, "建好直接套上所选那一套");
    assert.equal(applied!.args.projectRoot, "/Users/t/Documents/电催化论文");
    assert.equal(
      ui.dom.window.localStorage.getItem("ccode.projectSurface./Users/t/Documents/电催化论文"),
      "tasks",
      "旧项目群页签已退休，归一化落到流程页签",
    );

    // 默认新建是普通项目工作区：专家团收起为一行轻入口，可展开再点「先不用」收回
    calls.length = 0;
    await ui.act(async () => {
      ui.useAppStore.getState().setNewProjectOpenReq({ token: 2 });
    });
    await flush();
    assert.ok(!doc.querySelector('[aria-label="专家团选择"]'), "默认收起专家团选择");
    assert.ok(!doc.querySelector('[aria-label="哪一套研究流程"]'));
    assert.ok(text().includes("同时请入专家团"), "保留轻量折叠入口");
    assert.ok(!text().includes("代码项目") && !text().includes("日常工作"));

    const expandBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("同时请入专家团"),
    ) as HTMLButtonElement;
    await ui.act(async () => expandBtn.click());
    assert.ok(doc.querySelector('[aria-label="专家团选择"]'), "点击后展开选专家团");
    await ui.act(async () => button("先不用").click());
    assert.ok(!doc.querySelector('[aria-label="专家团选择"]'), "点先不用退回普通项目");

    await typeName("随便聊聊");
    await ui.act(async () => button("创建").click());
    await flush();
    assert.ok(calls.some((c) => c.cmd === "register_project"));
    assert.ok(!calls.some((c) => c.cmd === "apply_pipeline_template"));
  } finally {
    await ui.close();
  }
});
