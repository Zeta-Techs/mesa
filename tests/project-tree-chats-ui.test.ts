import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import type { SessionMetaDto } from "../src/types.ts";

// 侧栏项目树挂对话（2026-10-23 第一期）：真组件 + 桩掉 store / 开对话入口，看列什么、点了交给谁
const bundle = await build({
  stdin: {
    contents: `export {createElement} from 'react'; export {act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Tree} from './src/components/ProjectTree';`,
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
      name: "boundaries",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/store$/ }, () => ({ path: "store", namespace: "stub" }));
        b.onResolve({ filter: /quick-chat-launch$/ }, () => ({ path: "launch", namespace: "stub" }));
        b.onResolve({ filter: /\/AskAiModal$/ }, () => ({ path: "askai", namespace: "stub" }));
        b.onResolve({ filter: /\/ConfirmDialog$/ }, () => ({ path: "confirm", namespace: "stub" }));
        b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: "svg-raw" }));
        b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({
          contents: `export default '<svg viewBox="0 0 16 16"></svg>';`,
          loader: "js",
        }));
        b.onLoad({ filter: /^confirm$/, namespace: "stub" }, () => ({
          contents: `
            export const confirmDialog = async (...a) => { window.__calls.push(["confirmDialog", ...a]); return true; };
            export const alertDialog = async () => {};
            export const confirmDialogOpen = () => false;
            export const ConfirmDialogHost = () => null;`,
          loader: "js",
        }));
        b.onLoad({ filter: /^store$/, namespace: "stub" }, () => ({
          contents: `
            const st = () => window.__treeStore;
            export const useAppStore = Object.assign((sel) => sel(st()), {
              getState: st,
              setState: (p) => Object.assign(st(), typeof p === "function" ? p(st()) : p),
            });
            export const loadOfficialAliases = async () => ({});
            export const cachedOfficialAliases = () => ({});`,
          loader: "js",
        }));
        b.onLoad({ filter: /^launch$/, namespace: "stub" }, () => ({
          contents: `
            export const openConversation = (...a) => window.__calls.push(["openConversation", ...a]);
            export const openQuickChat = () => window.__calls.push(["openQuickChat"]);
            export const prefetchConversation = () => {};
            export const scratchDir = async () => "/Users/u/ccode/scratch";`,
          loader: "js",
        }));
        b.onLoad({ filter: /^askai$/, namespace: "stub" }, () => ({
          contents: `export const startProjectChat = (...a) => window.__calls.push(["startProjectChat", ...a]);`,
          loader: "js",
        }));
      },
    },
  ],
});

function session(over: Partial<SessionMetaDto>): SessionMetaDto {
  return {
    agent: "claude-code",
    sessionId: "s",
    projectPath: "/work/review",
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
    alive: true,
    chainCount: 1,
    workspace: null,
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

const PROJECT = {
  path: "/work/review",
  name: "综述流程测试",
  workMode: "research",
  defaultAgent: "codex",
  defaultProfiles: { codex: "p-codex" },
};

const reviewChats = Array.from({ length: 6 }, (_, i) =>
  session({
    sessionId: `r${i}`,
    agent: i === 1 ? "codex" : "claude-code",
    customTitle: `09${20 + i}|研究|镁硫电池第${i}篇精读`,
    updatedAt: `2026-10-2${i}T00:00:00Z`,
  }),
);

async function renderTree(
  store: Record<string, unknown> = {},
  /** 换掉 list_workspaces 的返回（第几次调用 → 结果）；不给 = 一直空 */
  workspaces?: (call: number) => unknown[],
  opts: {
    selectedRoot?: string | null;
    active?: boolean;
    liftCurrent?: boolean;
    storage?: Record<string, string>;
    consults?: unknown[];
    invokeExtra?: (command: string, args?: unknown) => unknown;
  } = {},
) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  for (const [key, value] of Object.entries(opts.storage ?? {})) dom.window.localStorage.setItem(key, value);
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const calls: unknown[][] = [];
  let wsCalls = 0;
  const pages: string[] = [];
  const reqs: Record<string, unknown> = {};
  Object.assign(dom.window, {
    __calls: calls,
    __treeStore: {
      projectsVersion: 0,
      projectPaths: [PROJECT.path, "/work/code"],
      terminalRunInputs: [
        {
          tabId: "t1",
          title: "",
          agentId: "claude-code",
          model: "",
          cwd: PROJECT.path,
          running: true,
          shell: false,
          attention: "confirm",
          sessionId: "r5",
        },
      ],
      terminalActiveTabId: "t1",
      page: "terminal",
      sessions: [
        ...reviewChats,
        session({ sessionId: "sc1", projectPath: "/Users/u/ccode/scratch", customTitle: "1023|探索|截图区块内容询问" }),
        session({ sessionId: "gone", alive: false, customTitle: "源文件不在了" }),
      ],
      profiles: [{ id: "p-codex", agent: "codex", models: [] }],
      loadSessions: async () => [],
      hideSessionsWhileDeleting: () => () => {},
      setPage: (p: string) => pages.push(p),
      setSessionsProjectPathReq: (p: string) => {
        reqs.projectPath = p;
      },
      setSessionsScratchReq: (on: boolean) => {
        reqs.scratch = on;
      },
      setOpenSessionReq: (r: unknown) => {
        reqs.openSession = r;
      },
      // 标题栏放大镜 / 快捷键留下的「搜索对话和项目」待办（App 的 openRailSearch 置位），树领走即清
      railSearchReq: false,
      takeRailSearch(this: { railSearchReq: boolean }) {
        if (!this.railSearchReq) return false;
        this.railSearchReq = false;
        return true;
      },
      // 侧栏现算的项目归类（附录 B）与对话文件夹 ⋯ 的请团 / 项目设置
      setProjectKinds: () => {},
      setProjectOwners: () => {},
      setTeamTargetProject: () => {},
      setProjectSettingsReq: () => {},
      setProjectSurfaceReq: () => {},
      // ⌘0 的「光标落到侧栏」待办，同上领走即清
      focusRailReq: false,
      takeFocusRail(this: { focusRailReq: boolean }) {
        if (!this.focusRailReq) return false;
        this.focusRailReq = false;
        return true;
      },
      ...store,
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (command: string, args?: unknown) => {
        if (command === "set_session_meta" || command === "delete_session" || command === "set_session_step") {
          calls.push([command, args]);
          return null;
        }
        if (command === "list_projects") return [PROJECT, { path: "/work/code", name: "Ccode", workMode: "coding" }];
        // 研讨列表与研讨事件（课题下挂研讨行，2026-11-11）
        if (command === "consult_list") return opts.consults ?? [];
        if (command === "plugin:event|listen") return 0;
        if (command === "plugin:event|unlisten") return null;
        if (command === "list_workspaces") {
          wsCalls += 1;
          return workspaces ? workspaces(wsCalls) : [];
        }
        if (opts.invokeExtra) {
          const hit = opts.invokeExtra(command, args);
          if (hit !== undefined) return hit;
        }
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement: h, act, createRoot, Tree } = compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  // 桩 store 不订阅：改了桩里的值后 rerender 一遍，组件才读到新值。
  // 树本体按 props 记忆（切对话时不陪跑），带一个每次都变的 tick 让它真的重画（真 store 靠订阅触发，不需要）
  let tick = 0;
  const rerender = () =>
    act(async () => {
      root.render(
        h(Tree, {
          selectedRoot: opts.selectedRoot ?? null,
          active: opts.active ?? false,
          liftCurrent: opts.liftCurrent,
          onSelect: (p: string) => pages.push(`project:${p}`),
          __tick: ++tick,
        }),
      );
    });
  await rerender();
  // 等 list_projects 回来再渲一遍
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  const button = (label: string) => {
    const found = Array.from(host.querySelectorAll("button")).find(
      (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label,
    );
    assert.ok(found, `缺少按钮：${label}`);
    return found!;
  };
  const chatGroup = (name: string) => host.querySelector(`[aria-label="${name} 的对话"]`);
  return {
    host,
    act,
    calls,
    pages,
    reqs,
    button,
    chatGroup,
    rerender,
    wsCalls: () => wsCalls,
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of restore) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("正在聊的项目默认展开：固定列 5 段 + 「显示更多」（不写段数，2026-10-31），标题去掉日期类型前缀，等确认的那段行尾是琥珀光标", async () => {
  const view = await renderTree();
  try {
    const group = view.chatGroup("综述流程测试");
    assert.ok(group, "当前标签所在的项目应默认展开");
    // 每段后面还有一个只有图标的 ⋯，取有字的按钮
    const rows = Array.from(group!.querySelectorAll("button"))
      .map((b) => b.textContent?.trim())
      .filter(Boolean);
    assert.deepEqual(rows, [
      "镁硫电池第5篇精读",
      "镁硫电池第4篇精读",
      "镁硫电池第3篇精读",
      "镁硫电池第2篇精读",
      "镁硫电池第1篇精读",
      "显示更多",
    ]);
    const first = view.button("镁硫电池第5篇精读");
    // 光标在行尾单独那一列，不在标题按钮里（右边这一列不让标题进来）
    assert.equal(first.querySelector(".ccode-run-caret"), null, "标题按钮里不放状态光标");
    const caret = first.parentElement?.querySelector("[data-run-slot] .ccode-run-caret");
    assert.equal(caret?.getAttribute("data-state"), "confirm", "等你确认的那段行尾是琥珀光标（不再是黄点）");
    assert.equal(caret?.getAttribute("aria-label"), "等你确认");
    assert.equal(first.getAttribute("aria-current"), "true", "正看着的这段铺选中底");
    assert.match(first.title, /0925\|研究\|镁硫电池第5篇精读/, "完整标题在悬停里");
    // 随手聊没在聊，收着
    assert.equal(view.chatGroup("随手聊"), null);
  } finally {
    await view.close();
  }
});

test("点一段对话交给 openConversation，项目给这家设的连接一并带上；源文件不在的不列", async () => {
  const view = await renderTree();
  try {
    await view.act(async () => view.button("镁硫电池第1篇精读").click());
    const call = view.calls.find((c) => c[0] === "openConversation")!;
    assert.equal((call[1] as SessionMetaDto).sessionId, "r1");
    const opts = call[2] as { preferredProfileId?: string; onSkipped?: () => void };
    assert.equal(opts.preferredProfileId, "p-codex");
    // 点下去这一行当场亮，不等切过去；没切成（确认框里取消）就收回
    const row = () => view.button("镁硫电池第1篇精读");
    assert.equal(row().getAttribute("aria-current"), "true");
    await view.act(async () => opts.onSkipped?.());
    assert.equal(row().getAttribute("aria-current"), null);
    assert.ok(!view.host.textContent?.includes("源文件不在了"));
  } finally {
    await view.close();
  }
});

test("「显示更多」在原地多列、列完了出「收起」；随手聊点开才列，展开记下来", async () => {
  const view = await renderTree();
  try {
    await view.act(async () => view.button("显示更多").click());
    const group = view.chatGroup("综述流程测试")!;
    assert.ok(group.textContent?.includes("镁硫电池第0篇精读"), "第 6 段列出来了");
    assert.ok(!group.textContent?.includes("显示更多"), "列完了不再有「显示更多」");
    await view.act(async () => view.button("收起").click());
    assert.ok(!view.chatGroup("综述流程测试")!.textContent?.includes("镁硫电池第0篇精读"));
    await view.act(async () => view.button("综述流程测试 的更多操作").click());
    for (const gone of ["在对话页看全部对话", "请几家研讨…", "请专家团进来…", "清除 Mesa 痕迹…"]) {
      assert.ok(!Array.from(view.host.querySelectorAll("button")).some((b) => b.textContent?.includes(gone)), `菜单不应再出现「${gone}」`);
    }
    assert.ok(!Array.from(view.host.querySelectorAll("button")).some((b) => b.textContent?.includes("没动的对话")), "菜单不应再出现「收尾 N 天没动的对话」");
    await view.act(async () => view.button("展开「随手聊」的对话").click());
    const scratch = view.chatGroup("随手聊");
    assert.ok(scratch);
    assert.equal(scratch!.textContent?.trim(), "截图区块内容询问");
    assert.equal(
      JSON.parse(globalThis.localStorage.getItem("ccode.projectTreeChats") ?? "{}").scratch,
      true,
    );
  } finally {
    await view.close();
  }
});

test("行尾 ＋：项目里开新对话走 startProjectChat，随手聊走 openQuickChat；点项目名只开合列表，团项目首行「主对话」进入主对话", async () => {
  const view = await renderTree();
  try {
    await view.act(async () => view.button("在「综述流程测试」里开新对话").click());
    const start = view.calls.find((c) => c[0] === "startProjectChat")!;
    assert.equal((start[1] as { path: string }).path, PROJECT.path);
    assert.equal(start.length, 2, "不再有 ⌘ 点先选 Agent 的参数：Agent 在输入框里选");
    await view.act(async () => view.button("开一段新的随手聊").click());
    assert.ok(view.calls.some((c) => c[0] === "openQuickChat"));
    // 点已展开项目名：收起列表，绝不触发打开/新建主对话
    await view.act(async () => view.button("综述流程测试").click());
    assert.equal(view.pages.length, 0, "点项目名只开合列表，不静默打开主对话");
    assert.equal(view.chatGroup("综述流程测试"), null);
    await view.act(async () => view.button("综述流程测试").click());
    assert.equal(view.pages.length, 0);
    assert.ok(view.chatGroup("综述流程测试"));
    // 点收起态团项目（coding）名字：仅展开列表并露出首行常驻「主对话」入口
    await view.act(async () => view.button("Ccode").click());
    assert.equal(view.pages.length, 0, "点项目名展开时不自动新开主对话");
    assert.ok(view.chatGroup("Ccode"));
    assert.equal(view.host.querySelector("[data-rail-entry-row]"), null);
    const mainEntry = view.host.querySelector<HTMLButtonElement>('[data-rail-main-entry="/work/code"]')!;
    assert.ok(mainEntry, "团项目展开首行常驻「主对话」入口");
    assert.equal(mainEntry.textContent?.trim(), "主对话");
    await view.act(async () => mainEntry.click());
    assert.ok(view.pages.includes("project:/work/code"), "点「主对话」入口才打开该项目主对话");
    await view.act(async () => view.button("收起「Ccode」的对话").click());
    assert.equal(view.chatGroup("Ccode"), null);
  } finally {
    await view.close();
  }
});

test("收起正在聊的项目：人手关过的不再自动展开", async () => {
  const view = await renderTree();
  try {
    await view.act(async () => view.button("收起「综述流程测试」的对话").click());
    assert.equal(view.chatGroup("综述流程测试"), null);
    assert.equal(
      JSON.parse(globalThis.localStorage.getItem("ccode.projectTreeChats") ?? "{}")[PROJECT.path],
      false,
    );
  } finally {
    await view.close();
  }
});

test("不再按科研 / 编程 / 工作分组：课题平铺成节，没在聊的收着；课题名前是文件夹图标（点它开合），课题名是小号灰字分组标题、对话不缩进", async () => {
  const view = await renderTree();
  try {
    const text = view.host.textContent ?? "";
    for (const group of ["科研", "编程", "工作", "未添加"]) {
      assert.ok(!text.includes(group), `不该有「${group}」分组头`);
    }
    // 没在聊的课题只剩节头；名字前的图标格就是开合钮（2026-10-24 用户：分不清项目和对话 → 课题带文件夹图标、对话缩进）
    assert.equal(view.chatGroup("Ccode"), null);
    const chevron = view.button("展开「Ccode」的对话");
    assert.ok(chevron.querySelector("svg"), "图标格里有文件夹图标");
    const head = chevron.parentElement!;
    assert.equal(head.children[0], chevron, "图标在名字前面");
    const chatRow = view.button("镁硫电池第5篇精读");
    assert.match(chatRow.className, /(?:^|\s)pl-2(?:\s|$)/, "对话按钮使用 pl-2，与父级项目/随手聊标题精确左对齐（14+4+8=26px）");
    const reviewGroup = view.chatGroup("综述流程测试")!;
    assert.equal(reviewGroup.getAttribute("data-rail-chat-group"), "1", "项目子对话组挂缩进标记");
    assert.match(reviewGroup.className, /\bml-3\.5\b/, "项目子对话组保持统一缩进");
    assert.match(reviewGroup.className, /(?:^|\s)pl-1(?:\s|$)/, "项目子对话组用 pl-1 补齐无竖线后的 26px 左对齐");
    assert.doesNotMatch(reviewGroup.className, /\bborder-l\b/, "项目子对话组左侧不画竖线");
    await view.act(async () => view.button("展开「随手聊」的对话").click());
    const scratchGroup = view.chatGroup("随手聊")!;
    assert.equal(scratchGroup.getAttribute("data-rail-chat-group"), "1", "随手聊子对话组同步挂缩进标记");
    assert.match(scratchGroup.className, /\bml-3\.5\b/, "随手聊子对话与项目子对话保持一致缩进");
    assert.match(scratchGroup.className, /(?:^|\s)pl-1(?:\s|$)/, "随手聊子对话文字起笔与父标题 26px 齐平");
    assert.doesNotMatch(scratchGroup.className, /\bborder-l\b/, "随手聊子对话组左侧不画竖线");
    assert.ok(view.button("Ccode").querySelector(".ccode-rail-text.font-medium"), "课题名与对话同字号（13px）、加粗分层");
    assert.ok(view.button("Ccode").classList.contains("text-l2"), "课题名用 l2，保证对照 Claude 客户端时读得清");
    // 名字右边的空白也能开合（2026-10-24 用户：点那里没反应）；点名字也只开合（附录 B）
    const blank = head.children[2] as HTMLElement;
    await view.act(async () => blank.click());
    assert.ok(view.chatGroup("Ccode"), "点空白展开");
    await view.act(async () => blank.click());
    assert.equal(view.chatGroup("Ccode"), null, "再点收起");
    await view.act(async () => chevron.click());
    assert.ok(view.chatGroup("Ccode"));
    assert.equal(view.chatGroup("Ccode")!.textContent?.trim(), "主对话");
  } finally {
    await view.close();
  }
});

test("每段对话行尾有 ⋯：和右键同一份精简菜单（不再重复项目内置顶、对话页、外部终端与客户端入口）", async () => {
  const view = await renderTree();
  try {
    await view.act(async () => view.button("「镁硫电池第3篇精读」的更多操作").click());
    for (const item of ["在右侧分屏打开", "分叉成新对话", "置顶", "重命名", "归档", "删除"]) view.button(item);
    for (const gone of ["在项目里置顶", "在对话页查看", "在外部终端继续"]) {
      assert.ok(!Array.from(view.host.querySelectorAll("button")).some((b) => b.textContent?.includes(gone)), `对话菜单不应再出现「${gone}」`);
    }
  } finally {
    await view.close();
  }
});

test("开着、列表里还没有的挂在文件夹最上面（新对话 / 终端），点了切过去，× 交给运行页关", async () => {
  const closed: string[] = [];
  const focused: string[] = [];
  const view = await renderTree({
    terminalRunInputs: [
      {
        tabId: "t1",
        title: "",
        agentId: "claude-code",
        model: "",
        cwd: PROJECT.path,
        running: true,
        shell: false,
        attention: "confirm",
        sessionId: "r5",
      },
      {
        tabId: "t-new",
        title: "综述流程测试",
        agentId: "codex",
        model: "",
        cwd: PROJECT.path,
        running: false,
        shell: false,
        attention: null,
        sessionId: null,
      },
      {
        tabId: "t-sh",
        title: "zsh",
        agentId: "",
        model: "",
        cwd: "/Users/u/elsewhere",
        running: false,
        shell: true,
        attention: null,
        sessionId: null,
      },
    ],
    terminalActiveTabId: "t-new",
    requestCloseTab: (id: string) => closed.push(id),
    focusTab: (id: string) => focused.push(id),
  });
  try {
    const group = view.chatGroup("综述流程测试")!;
    const labels = Array.from(group.querySelectorAll("button"))
      .map((b) => b.textContent?.trim())
      .filter(Boolean);
    assert.equal(labels[0], "新对话", "正看着的空白新对话排在这个项目最上面");
    assert.equal(view.button("新对话").getAttribute("aria-current"), "true");
    // 不在任何项目里的终端：单列「其他打开的」
    const orphan = view.host.querySelector('[aria-label="其他打开的"]');
    assert.ok(orphan?.textContent?.includes("zsh"));
    const orphanClose = view.button("关掉「zsh」");
    assert.ok(orphanClose.querySelector("svg.lucide-chat-stop circle"), "打开行关闭钮应使用圆圈停止图标");
    assert.ok(orphanClose.querySelector('svg.lucide-chat-stop rect[fill="currentColor"]'), "停止图标内部应为实心方块");
    await view.act(async () => orphanClose.click());
    assert.deepEqual(closed, ["t-sh"]);
    // 点开着的那行：切过去
    await view.act(async () => view.button("zsh").click());
    assert.deepEqual(focused, ["t-sh"]);
    assert.ok(view.pages.includes("terminal"));
  } finally {
    await view.close();
  }
});

test("对话 ⋯ 里能在右侧分屏打开；开着的悬停出 ×（在 ⋯ 左边）也能从 ⋯ 关掉，没开着的没有 ×；光标那一格悬停时换成 ⋯（2026-10-31 二改）", async () => {
  const closed: string[] = [];
  const view = await renderTree({ requestCloseTab: (id: string) => closed.push(id) });
  try {
    const close = view.button("关掉「镁硫电池第5篇精读」");
    assert.match(close.className, /hidden group-hover\/chat:flex/, "停止图标平时藏着，悬停才出");
    assert.ok(close.querySelector("svg.lucide-chat-stop circle"), "对话行关闭钮应使用圆圈停止图标");
    assert.ok(close.querySelector('svg.lucide-chat-stop rect[fill="currentColor"]'), "停止图标内部应为实心方块");
    assert.equal(close.nextElementSibling?.hasAttribute("data-run-slot"), true, "停止图标在光标 / ⋯ 那一格左边");
    assert.equal(view.host.querySelector('[aria-label="关掉「镁硫电池第2篇精读」"]'), null, "没开着的没有停止图标");
    const slot = view.button("镁硫电池第5篇精读").parentElement!.querySelector("[data-run-slot]")!;
    assert.match(slot.className, /group-hover\/chat:hidden/, "悬停时光标让出那一格");
    await view.act(async () => close.click());
    assert.deepEqual(closed, ["t1"]);
    await view.act(async () => view.button("「镁硫电池第5篇精读」的更多操作").click());
    const menuClose = view.button("关掉这段对话");
    assert.ok(menuClose.querySelector("svg.lucide-chat-stop"), "⋯ 菜单里的「关掉这段对话」应同步使用停止图标");
    await view.act(async () => menuClose.click());
    assert.deepEqual(closed, ["t1", "t1"]);
    await view.act(async () => view.button("「镁硫电池第2篇精读」的更多操作").click());
    assert.ok(
      !Array.from(view.host.ownerDocument.querySelectorAll("button")).some((b) => b.textContent?.trim() === "关掉这段对话"),
      "没开着的不给关",
    );
    await view.act(async () => view.button("在右侧分屏打开").click());
    const call = view.calls.find((c) => c[0] === "openConversation")!;
    assert.equal((call[1] as SessionMetaDto).sessionId, "r2");
    assert.deepEqual(call[2], { preferredProfileId: undefined, split: true });
  } finally {
    await view.close();
  }
});

test("Agent 已退出、标签还开着的行：没有光标，⋯ 里也不给关（Mesa 自己收）", async () => {
  const run = (tabId: string, sessionId: string, running: boolean) => ({
    tabId,
    title: "",
    agentId: "claude-code",
    model: "",
    cwd: PROJECT.path,
    running,
    shell: !running,
    attention: running ? ("done" as const) : null,
    sessionId,
  });
  const view = await renderTree({ terminalRunInputs: [run("t1", "r5", true), run("t2", "r2", false)] });
  try {
    assert.ok(view.button("镁硫电池第5篇精读").parentElement?.querySelector("[data-run-slot]"), "在跑的有光标");
    const row = view.button("镁硫电池第2篇精读");
    assert.equal(row.parentElement?.querySelector("[data-run-slot]"), null, "退出了的不留光标那一格");
    await view.act(async () => view.button("「镁硫电池第2篇精读」的更多操作").click());
    assert.ok(
      !Array.from(view.host.ownerDocument.querySelectorAll("button")).some((b) => b.textContent?.trim() === "关掉这段对话"),
    );
  } finally {
    await view.close();
  }
});

test("对话 ⋯ 置顶：挪到最上面「置顶」一节、原课题下不再列，记在本机；取消置顶放回去", async () => {
  const view = await renderTree();
  try {
    await view.act(async () => view.button("「镁硫电池第3篇精读」的更多操作").click());
    await view.act(async () => view.button("置顶").click());
    const pinned = view.host.querySelector('[aria-label="置顶的对话"]');
    assert.ok(pinned?.textContent?.includes("镁硫电池第3篇精读"), "置顶一节里有它");
    assert.ok(!view.chatGroup("综述流程测试")!.textContent!.includes("镁硫电池第3篇精读"), "原课题下不重复列");
    assert.deepEqual(JSON.parse(localStorage.getItem("ccode.sidebarChatPins")!), ["claude-code\nr3"]);
    await view.act(async () => view.button("「镁硫电池第3篇精读」的更多操作").click());
    await view.act(async () => view.button("取消置顶").click());
    assert.equal(view.host.querySelector('[aria-label="置顶的对话"]'), null);
    assert.ok(view.chatGroup("综述流程测试")!.textContent!.includes("镁硫电池第3篇精读"));
  } finally {
    await view.close();
  }
});

test("跑完没看的那段只靠行尾蓝光标报、悬停写明；字色不再变亮，收着的课题（随手聊）节头也挂蓝光标（2026-10-28）", async () => {
  const view = await renderTree({ unreadChats: ["claude-code\nr2", "claude-code\nsc1"] });
  try {
    const row = view.button("镁硫电池第2篇精读");
    assert.match(row.title, /做完了，还没看/);
    assert.ok(
      row.parentElement?.querySelector('[data-run-slot] .ccode-run-caret[data-state="unread"]'),
      "行尾状态格是「做完了，还没看」的蓝光标",
    );
    assert.equal(view.button("镁硫电池第1篇精读").parentElement?.querySelector(".ccode-run-caret"), null);
    // 2026-10-28 用户照 Claude 客户端：对话标题一律 l1，未读不靠变亮
    assert.match(row.className, /\btext-l1\b/);
    assert.match(view.button("镁硫电池第1篇精读").className, /\btext-l1\b/);
    const scratch = view.button("随手聊");
    assert.doesNotMatch(scratch.className, /(^|\s)text-l1\b/, "节头同分节标题 l2，不因未读变亮");
    assert.ok(
      scratch.parentElement?.querySelector('.ccode-run-caret[data-state="unread"]'),
      "随手聊收着、里面那段没看：节头行尾挂蓝光标",
    );
  } finally {
    await view.close();
  }
});

test("键盘：↓ 走到下一行，对话上 ← 回到课题名，课题名上 ← 收起、→ 展开", async () => {
  const view = await renderTree();
  try {
    const doc = view.host.ownerDocument;
    const press = (key: string) =>
      view.act(async () => {
        (doc.activeElement as HTMLElement).dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key, bubbles: true }));
      });
    view.button("镁硫电池第5篇精读").focus();
    await press("ArrowDown");
    assert.equal(doc.activeElement?.textContent?.trim(), "镁硫电池第4篇精读");
    await press("ArrowLeft");
    assert.equal(doc.activeElement?.textContent?.trim(), "综述流程测试", "回到它的课题名");
    await press("ArrowLeft");
    assert.equal(view.chatGroup("综述流程测试"), null, "收起");
    await press("ArrowRight");
    assert.ok(view.chatGroup("综述流程测试"), "展开");
  } finally {
    await view.close();
  }
});

test("开步刚建的工作副本：侧栏先不认识，开着的对话出现认不出的目录就重读工作区清单，挂回课题下面（2026-10-24）", async () => {
  const WT = "/Users/u/ccode/workspaces/review-step2";
  const view = await renderTree(
    {
      terminalRunInputs: [
        {
          tabId: "t-step",
          title: "综述流程测试 · 第二步",
          agentId: "claude-code",
          model: "",
          cwd: WT,
          running: false,
          shell: false,
          attention: null,
          sessionId: null,
        },
      ],
      terminalActiveTabId: "t-step",
    },
    // 挂上时拉到的清单里还没有这个工作副本（开步刚建），重读一次才有
    (call) => (call >= 2 ? [{ repoPath: PROJECT.path, repoName: "review", worktreePath: WT }] : []),
  );
  try {
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.equal(view.wsCalls(), 2, "认不出归属的目录触发了一次重读，之后不再反复读");
    assert.equal(view.host.querySelector('[aria-label="其他打开的"]'), null, "不再挂在「其他打开的」");
    const group = view.chatGroup("综述流程测试");
    assert.ok(group?.textContent?.includes("新对话"), "挂在这个课题下面");
  } finally {
    await view.close();
  }
});

test("弹出列表（liftCurrent）：正聊着的项目整块提到最上面（随手聊上面），换项目就换过去；展开的侧栏不动", async () => {
  const openIn = (cwd: string) => ({
    terminalRunInputs: [
      { tabId: "t1", title: "", agentId: "claude-code", model: "", cwd, running: true, shell: false, attention: "idle", sessionId: "x" },
    ],
  });
  const order = (view: Awaited<ReturnType<typeof renderTree>>) => {
    const text = view.host.textContent ?? "";
    return ["随手聊", "综述流程测试", "Ccode"].sort((a, b) => text.indexOf(a) - text.indexOf(b));
  };
  const lift = { liftCurrent: true };
  const onCode = await renderTree(openIn("/work/code"), undefined, lift);
  try {
    assert.deepEqual(order(onCode), ["Ccode", "随手聊", "综述流程测试"], "在 Ccode 里聊，Ccode 提到最上");
    assert.equal(onCode.host.querySelectorAll("[data-rail-folder]").length, 3, "两个项目 + 随手聊各一行，提上来的不重复列");
  } finally {
    await onCode.close();
  }
  const onReview = await renderTree(openIn("/work/review"), undefined, lift);
  try {
    assert.deepEqual(order(onReview), ["综述流程测试", "随手聊", "Ccode"], "在综述项目里聊，它提到随手聊上面");
  } finally {
    await onReview.close();
  }
  const onScratch = await renderTree(openIn("/Users/u/ccode/scratch"), undefined, lift);
  try {
    assert.deepEqual(order(onScratch), ["随手聊", "综述流程测试", "Ccode"], "在随手聊里聊，项目顺序不变");
  } finally {
    await onScratch.close();
  }
  const sidebar = await renderTree(openIn("/work/code"));
  try {
    assert.deepEqual(order(sidebar), ["随手聊", "综述流程测试", "Ccode"], "展开的侧栏不提：位置不跟着正聊的项目跳");
  } finally {
    await sidebar.close();
  }
});

test("「项目 N」标签在置顶的对话和随手聊下面、课题上面：它只管下面那排文件夹（2026-10-26）", async () => {
  const view = await renderTree();
  try {
    await view.act(async () => view.button("「镁硫电池第3篇精读」的更多操作").click());
    await view.act(async () => view.button("置顶").click());
    const doc = view.host.ownerDocument;
    const label = Array.from(view.host.querySelectorAll("span")).find((s) => s.textContent === "项目")!;
    assert.ok(label, "有「项目」标签");
    const before = (a: Element, b: Element) =>
      (a.compareDocumentPosition(b) & doc.defaultView!.Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    assert.ok(before(view.host.querySelector('[aria-label="置顶的对话"]')!, label), "置顶在「项目」上面");
    assert.ok(before(view.button("随手聊"), label), "随手聊在「项目」上面");
    assert.ok(before(label, view.button("综述流程测试")), "课题在「项目」下面");
    assert.ok(before(label, view.button("Ccode")), "课题在「项目」下面");
    // 2026-10-28 用户：置顶 / 项目后面不写数字（段数只留给读屏）
    assert.equal(label.parentElement?.textContent, "项目", "项目标签不带数字");
    assert.equal(view.button("收起「置顶」").textContent, "置顶", "置顶节头不带数字");
    // 2026-10-27：搜索入口挪到标题栏、添加挪到侧栏顶部「新项目」，树里两样都不再有
    assert.equal(view.host.querySelector('[aria-label="搜索对话和项目"]'), null);
    assert.equal(label.parentElement?.querySelector("button"), null, "项目标签行只报计数");
  } finally {
    await view.close();
  }
});

test("课题下的对话标题开头是课题名时省掉，悬停里还是完整标题；置顶一节不省（2026-10-26）", async () => {
  const step = session({
    sessionId: "step1",
    customTitle: "1026|研究|综述流程测试文献检索筛选任务书",
    updatedAt: "2026-10-26T00:00:00Z",
  });
  const view = await renderTree({ sessions: [...reviewChats, step] });
  try {
    const row = view.button("文献检索筛选任务书");
    assert.ok(view.chatGroup("综述流程测试")!.contains(row));
    assert.match(row.title, /综述流程测试文献检索筛选任务书/, "完整标题在悬停里");
    assert.ok(view.button("「文献检索筛选任务书」的更多操作"));
    await view.act(async () => view.button("「文献检索筛选任务书」的更多操作").click());
    await view.act(async () => view.button("置顶").click());
    const pinned = view.host.querySelector('[aria-label="置顶的对话"]')!;
    assert.ok(pinned.textContent?.includes("综述流程测试文献检索筛选任务书"), "置顶一节看不出属于谁，不省");
  } finally {
    await view.close();
  }
});

test("随手聊不列空对话；节头 ⋯ 能去对话页看全部随手聊、一键归档 7 天没动的（连空对话，开着的不动）（2026-10-26）", async () => {
  const SC = "/Users/u/ccode/scratch";
  const old = "2026-01-01T00:00:00Z";
  const view = await renderTree({
    sessions: [
      ...reviewChats,
      session({ sessionId: "sc-old", projectPath: SC, customTitle: "很早的随手聊", updatedAt: old }),
      session({ sessionId: "sc-empty", projectPath: SC, title: null, updatedAt: old }),
      session({ sessionId: "sc-new", projectPath: SC, customTitle: "刚聊的随手聊", updatedAt: new Date().toISOString() }),
    ],
  });
  try {
    await view.act(async () => view.button("随手聊").click());
    const group = view.chatGroup("随手聊")!;
    assert.ok(group.textContent?.includes("很早的随手聊"));
    assert.ok(!group.textContent?.includes("未命名对话"), "空对话不列");
    await view.act(async () => view.button("随手聊的更多操作").click());
    await view.act(async () => view.button("在对话页看全部随手聊").click());
    assert.equal(view.reqs.scratch, true);
    assert.equal(view.pages.at(-1), "sessions");
    await view.act(async () => view.button("随手聊的更多操作").click());
    await view.act(async () => view.button("归档 7 天没动的（2 段）").click());
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.ok(view.calls.some((c) => c[0] === "confirmDialog"), "先问一句");
    const archived = view.calls
      .filter((c) => c[0] === "set_session_meta")
      .map((c) => (c[1] as { sessionId: string; archived: boolean }));
    assert.deepEqual(archived.map((a) => a.sessionId).sort(), ["sc-empty", "sc-old"]);
    assert.ok(archived.every((a) => a.archived));
    // 本地镜像当场标归档（侧栏据此不再列），没归档的不动
    const store = (view.host.ownerDocument.defaultView as unknown as { __treeStore: { sessions: SessionMetaDto[] } })
      .__treeStore;
    const flag = (id: string) => store.sessions.find((x) => x.sessionId === id)?.archived;
    assert.equal(flag("sc-old"), true);
    assert.equal(flag("sc-empty"), true);
    assert.equal(flag("sc-new"), false);
  } finally {
    await view.close();
  }
});

test("置顶一节的对话行尾小字写它属于哪个课题（随手聊写「随手聊」），悬停时让位给 ⋯；课题下的行不写（2026-10-26）；全是同一个课题时不写（2026-10-30）", async () => {
  const view = await renderTree();
  try {
    assert.equal(view.host.querySelector("[data-chat-origin]"), null, "没置顶时不出");
    await view.act(async () => view.button("「镁硫电池第3篇精读」的更多操作").click());
    await view.act(async () => view.button("置顶").click());
    const pinned = view.host.querySelector('[aria-label="置顶的对话"]')!;
    assert.equal(pinned.querySelector("[data-chat-origin]"), null, "只有一个课题时行尾不写");
    assert.match(view.button("镁硫电池第3篇精读").title, /综述流程测试 · /, "悬停里照写");
    await view.act(async () => view.button("随手聊").click());
    await view.act(async () => view.button("「截图区块内容询问」的更多操作").click());
    await view.act(async () => view.button("置顶").click());
    const origins = Array.from(pinned.querySelectorAll("[data-chat-origin]")).map((e) => e.textContent);
    assert.deepEqual(origins.sort(), ["综述流程测试", "随手聊"].sort());
    const tag = pinned.querySelector("[data-chat-origin]")!;
    assert.match(tag.className, /group-hover\/chat:hidden/, "悬停时让位给 ⋯");
    assert.match(view.button("镁硫电池第3篇精读").title, /综述流程测试 · /, "悬停里也写");
    assert.equal(view.chatGroup("综述流程测试")!.querySelector("[data-chat-origin]"), null);
  } finally {
    await view.close();
  }
});

test("收着的课题一行挨一行（只隔 3px），展开的那节上下留白（2026-10-27，行距 2026-10-28 放松）", async () => {
  const view = await renderTree();
  try {
    const rows = () => Array.from(view.host.querySelectorAll("[data-tree-row]")) as HTMLElement[];
    const gaps = () => rows().map((r) => (/\bpt-3\b/.test(r.className) ? "gap" : /\bpt-\[3px\]/.test(r.className) ? "tight" : "first"));
    // 综述流程测试展开着：它后面那节留白
    assert.deepEqual(gaps(), ["first", "gap"]);
    await view.act(async () => view.button("收起「综述流程测试」的对话").click());
    assert.deepEqual(gaps(), ["first", "tight"]);
  } finally {
    await view.close();
  }
});

test("当前旧对话补进列表后，只计算实际未显示的对话数量", async () => {
  const view = await renderTree({
    terminalRunInputs: [{
      tabId: "t1", title: "", model: "", agentId: "claude-code", cwd: PROJECT.path,
      running: true, shell: false, attention: "done", sessionId: "r0",
    }],
  });
  try {
    const group = view.chatGroup(PROJECT.name)!;
    assert.equal(group.querySelectorAll("[data-chat-key]").length, 6);
    assert.ok(!group.textContent?.includes("显示更多"), "六段已全部显示，不再提示还有");
  } finally {
    await view.close();
  }
});

/** 鼠标关对话：行上没有 ×，走 ⋯ 菜单「关掉这段对话」 */
async function closeViaMenu(view: Awaited<ReturnType<typeof renderTree>>, title: string) {
  await view.act(async () => view.button(`「${title}」的更多操作`).click());
  await view.act(async () => view.button("关掉这段对话").click());
}

test("多选：⌘ / Ctrl 点只选不开，⇧ 点整段选上，树底一条能一起置顶 / 归档，右键选中的行是同一份，Esc 和普通点清掉（2026-10-27）", async () => {
  const view = await renderTree();
  try {
    const win = view.host.ownerDocument.defaultView!;
    const click = (label: string, init: MouseEventInit) =>
      view.act(async () => {
        view.button(label).dispatchEvent(new win.MouseEvent("click", { bubbles: true, detail: 1, ...init }));
      });
    const pickedTitles = () =>
      Array.from(view.host.querySelectorAll("[data-picked]")).map((b) => b.textContent?.trim());
    const opens = () => view.calls.filter((c) => c[0] === "openConversation").length;
    await click("镁硫电池第4篇精读", { metaKey: true, ctrlKey: true });
    await click("镁硫电池第2篇精读", { metaKey: true, ctrlKey: true });
    assert.deepEqual(pickedTitles(), ["镁硫电池第4篇精读", "镁硫电池第2篇精读"]);
    assert.equal(opens(), 0, "只选不开");
    assert.equal(view.host.querySelectorAll("[data-pick-mark]").length, 2);
    assert.match(view.button("镁硫电池第4篇精读").getAttribute("aria-description")!, /已选中/);
    assert.equal(view.host.querySelector('[role="status"]')?.textContent, "已选 2 段对话");
    const bar = () => view.host.querySelector('[aria-label="选中的对话"]');
    assert.match(bar()!.textContent!, /已选 2 段/);
    // ⇧ 点：从上回 ⌘ 点的那段整段选到这一段
    await click("镁硫电池第1篇精读", { shiftKey: true });
    assert.deepEqual(pickedTitles(), ["镁硫电池第2篇精读", "镁硫电池第1篇精读"]);
    // 右键选中的行：对这几段的菜单
    await view.act(async () => {
      view.button("镁硫电池第1篇精读").dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true }));
    });
    assert.ok(view.button("置顶这 2 段"));
    await view.act(async () => view.button("置顶这 2 段").click());
    assert.deepEqual(JSON.parse(localStorage.getItem("ccode.sidebarChatPins")!), ["claude-code\nr2", "codex\nr1"]);
    assert.equal(bar(), null, "做完清掉选择");
    // 再选两段，从树底那条归档：先问一句，逐条写归档
    await click("镁硫电池第4篇精读", { metaKey: true, ctrlKey: true });
    await click("镁硫电池第3篇精读", { metaKey: true, ctrlKey: true });
    const archive = Array.from(bar()!.querySelectorAll("button")).find((b) => b.textContent?.trim() === "归档")!;
    await view.act(async () => archive.click());
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.ok(view.calls.some((c) => c[0] === "confirmDialog"));
    const archived = view.calls
      .filter((c) => c[0] === "set_session_meta")
      .map((c) => (c[1] as { sessionId: string }).sessionId);
    assert.deepEqual(archived, ["r4", "r3"]);
    // Esc 清掉
    await click("镁硫电池第5篇精读", { metaKey: true, ctrlKey: true });
    assert.ok(bar());
    await view.act(async () => {
      view.button("镁硫电池第5篇精读").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(bar(), null);
    // 普通点下去：清掉选择并打开
    await click("镁硫电池第5篇精读", { metaKey: true, ctrlKey: true });
    await view.act(async () => {
      const b = view.button("镁硫电池第5篇精读");
      b.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      b.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    assert.equal(bar(), null);
    assert.equal(opens(), 1);
  } finally {
    await view.close();
  }
});

test("删除就地二次确认：⋯ 里点「删除」原地换成「确认删除？」，再点才删；树底选中条的垃圾桶同样两下，不弹屏幕中央的确认框（2026-10-31）", async () => {
  const view = await renderTree();
  try {
    const deletes = () => view.calls.filter((c) => c[0] === "delete_session").map((c) => (c[1] as { sessionId: string }).sessionId);
    await view.act(async () => view.button("「镁硫电池第3篇精读」的更多操作").click());
    await view.act(async () => view.button("删除").click());
    assert.deepEqual(deletes(), [], "第一下不删");
    assert.ok(view.host.querySelector('[role="menu"]'), "菜单不关");
    await view.act(async () => view.button("确认删除？").click());
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.deepEqual(deletes(), ["r3"]);
    assert.ok(!view.calls.some((c) => c[0] === "confirmDialog"), "不再弹中央确认框");

    const win = view.host.ownerDocument.defaultView!;
    for (const label of ["镁硫电池第4篇精读", "镁硫电池第2篇精读"]) {
      await view.act(async () => {
        view.button(label).dispatchEvent(new win.MouseEvent("click", { bubbles: true, detail: 1, metaKey: true, ctrlKey: true }));
      });
    }
    await view.act(async () => view.button("删除选中的对话").click());
    assert.deepEqual(deletes(), ["r3"], "第一下不删");
    await view.act(async () => view.button("确认删除 2 段？").click());
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.deepEqual(deletes(), ["r3", "r4", "r2"]);
    assert.ok(!view.calls.some((c) => c[0] === "confirmDialog"));
  } finally {
    await view.close();
  }
});

test("多选的气泡：一段段归档到第 2 次贴下一段提醒（B），「从这段开始选」后树底那条上面教怎么接着选（D），各只出一次（2026-10-27）", async () => {
  const view = await renderTree();
  try {
    const win = view.host.ownerDocument.defaultView!;
    const doc = view.host.ownerDocument;
    const archiveOne = async (label: string) => {
      await view.act(async () => {
        view.button(label).dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true }));
      });
      await view.act(async () => view.button("归档").click());
    };
    const nudge = () => doc.body.querySelector('[data-coach-tip][role="dialog"]');
    await archiveOne("镁硫电池第4篇精读");
    assert.equal(nudge(), null, "第 1 次不提醒");
    await archiveOne("镁硫电池第3篇精读");
    // 等侧栏重排完才贴上去
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.match(nudge()!.textContent!, /刚归档了 2 段/);
    assert.match(nudge()!.textContent!, /按住 .+ 点选它们/);
    assert.equal(localStorage.getItem("ccode.railPickNudgeSeen"), "1");
    // 「从这段开始选」：选上第 3 篇的下一段，气泡收起，树底那条上面出 D
    const start = Array.from(nudge()!.querySelectorAll("button")).find((b) => b.textContent === "从这段开始选")!;
    await view.act(async () => start.click());
    assert.equal(nudge(), null);
    const picked = () => Array.from(view.host.querySelectorAll("[data-picked]")).map((b) => b.textContent?.trim());
    assert.deepEqual(picked(), ["镁硫电池第2篇精读"]);
    const bar = () => view.host.querySelector('[aria-label="选中的对话"]')!;
    assert.match(bar().querySelector("[data-coach-tip]")!.textContent!, /再按住 .+ 点几段加进来/);
    // 选到第 2 段：D 收起
    await view.act(async () => {
      view.button("镁硫电池第1篇精读").dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, detail: 1, metaKey: true, ctrlKey: true }),
      );
    });
    assert.equal(bar().querySelector("[data-coach-tip]"), null);
    // 出过了：再选一段、再连着归档两段都不再出
    await view.act(async () => view.button("取消选择").click());
    await view.act(async () => {
      view.button("镁硫电池第5篇精读").dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, detail: 1, metaKey: true, ctrlKey: true }),
      );
    });
    assert.equal(bar().querySelector("[data-coach-tip]"), null);
    await view.act(async () => view.button("取消选择").click());
    await archiveOne("镁硫电池第2篇精读");
    await archiveOne("镁硫电池第1篇精读");
    assert.equal(nudge(), null);
  } finally {
    await view.close();
  }
});

test("多选的气泡：Esc 收起提醒，置顶同样计数（2026-10-27）", async () => {
  const view = await renderTree();
  try {
    const win = view.host.ownerDocument.defaultView!;
    const doc = view.host.ownerDocument;
    const pinOne = async (label: string) => {
      await view.act(async () => {
        view.button(label).dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true }));
      });
      await view.act(async () => view.button("置顶").click());
    };
    const nudge = () => doc.body.querySelector('[data-coach-tip][role="dialog"]');
    await pinOne("镁硫电池第4篇精读");
    await pinOne("镁硫电池第3篇精读");
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.match(nudge()!.textContent!, /刚置顶了 2 段/);
    await view.act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(nudge(), null);
  } finally {
    await view.close();
  }
});

test("来回看两段：侧栏 A → B → A → B 地点时提醒 Ctrl+Tab，「并排看」把刚离开的那段放右边；这次打开已出过一条就不再出别的（2026-10-27）", async () => {
  const view = await renderTree({ requestCloseTab: () => {} });
  try {
    const win = view.host.ownerDocument.defaultView!;
    const doc = view.host.ownerDocument;
    const open = (label: string) =>
      view.act(async () => {
        view.button(label).dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, button: 0 }));
      });
    const wait = () =>
      view.act(async () => {
        await new Promise((r) => setTimeout(r, 450));
      });
    const tip = () => doc.body.querySelector('[data-coach-tip][role="dialog"]');
    // 第 5 篇开着（标签 t1），⌃Tab 回得去
    await open("镁硫电池第5篇精读");
    await open("镁硫电池第4篇精读");
    await open("镁硫电池第5篇精读");
    await wait();
    assert.equal(tip(), null, "只回来一次还不算");
    await open("镁硫电池第4篇精读");
    await wait();
    assert.match(tip()!.textContent!, /在这两段之间来回看/);
    assert.match(tip()!.textContent!, /Tab/);
    assert.equal(localStorage.getItem("ccode.coachSwitchBackSeen"), "1");
    const side = Array.from(tip()!.querySelectorAll("button")).find((b) => b.textContent === "并排看")!;
    await view.act(async () => side.click());
    assert.equal(tip(), null);
    const last = view.calls.filter((c) => c[0] === "openConversation").at(-1)!;
    assert.equal((last[1] as { sessionId: string }).sessionId, "r5");
    assert.equal((last[2] as { split?: boolean }).split, true);
    // 名额用掉了：接着用鼠标关两段也不出 ⌘W 那条
    await closeViaMenu(view, "镁硫电池第5篇精读");
    await closeViaMenu(view, "镁硫电池第5篇精读");
    await wait();
    assert.equal(tip(), null);
    assert.equal(localStorage.getItem("ccode.coachCloseKeySeen"), null, "没出的不记");
  } finally {
    await view.close();
  }
});

test("来回看两段：离开的那段没开着（⌃Tab 回不去）就不提（2026-10-27）", async () => {
  const view = await renderTree();
  try {
    const win = view.host.ownerDocument.defaultView!;
    for (const label of ["镁硫电池第3篇精读", "镁硫电池第4篇精读", "镁硫电池第3篇精读", "镁硫电池第4篇精读"]) {
      await view.act(async () => {
        view.button(label).dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, button: 0 }));
      });
    }
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.equal(view.host.ownerDocument.body.querySelector("[data-coach-tip]"), null);
    assert.equal(localStorage.getItem("ccode.coachSwitchBackSeen"), null);
  } finally {
    await view.close();
  }
});

test("用鼠标关对话：关到第 2 段时在那一行旁边提醒 ⌘W（2026-10-27）", async () => {
  const closed: string[] = [];
  const view = await renderTree({ requestCloseTab: (id: string) => closed.push(id) });
  try {
    const doc = view.host.ownerDocument;
    const tip = () => doc.body.querySelector('[data-coach-tip][role="dialog"]');
    await closeViaMenu(view, "镁硫电池第5篇精读");
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.equal(tip(), null, "第 1 次不提");
    await closeViaMenu(view, "镁硫电池第5篇精读");
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.deepEqual(closed, ["t1", "t1"]);
    assert.match(tip()!.textContent!, /关掉对话有快捷键/);
    assert.match(tip()!.textContent!, /⌘W|Ctrl\+Shift\+W/);
    const ok = Array.from(tip()!.querySelectorAll("button")).find((b) => b.textContent === "知道了")!;
    await view.act(async () => ok.click());
    assert.equal(tip(), null);
  } finally {
    await view.close();
  }
});

test("多选键盘：对话上 ⇧↓ 从这一段整段选下去，⇧↑ 收回（2026-10-27）", async () => {
  const view = await renderTree();
  try {
    const win = view.host.ownerDocument.defaultView!;
    const key = (label: string, k: string) =>
      view.act(async () => {
        view.button(label).dispatchEvent(new win.KeyboardEvent("keydown", { key: k, shiftKey: true, bubbles: true }));
      });
    const picked = () => Array.from(view.host.querySelectorAll("[data-picked]")).map((b) => b.textContent?.trim());
    await key("镁硫电池第5篇精读", "ArrowDown");
    await key("镁硫电池第4篇精读", "ArrowDown");
    assert.deepEqual(picked(), ["镁硫电池第5篇精读", "镁硫电池第4篇精读", "镁硫电池第3篇精读"]);
    await key("镁硫电池第3篇精读", "ArrowUp");
    assert.deepEqual(picked(), ["镁硫电池第5篇精读", "镁硫电池第4篇精读"]);
  } finally {
    await view.close();
  }
});


test("侧栏搜索：焦点约束、结果语义、状态筛选、中文输入与 Esc 返回入口", async () => {
  const view = await renderTree();
  try {
    const doc = view.host.ownerDocument;
    const win = doc.defaultView!;
    Object.defineProperty(win, "matchMedia", { value: () => ({ matches: true }), configurable: true });
    // 入口在标题栏（App），这里替它在 store 留打开请求；焦点先放在一个树外的按钮上，关掉后应回到它
    const trigger = doc.createElement("button");
    doc.body.appendChild(trigger);
    trigger.focus();
    const treeStore = (win as unknown as { __treeStore: { railSearchReq: boolean } }).__treeStore;
    treeStore.railSearchReq = true;
    await view.rerender();
    await view.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.equal(treeStore.railSearchReq, false, "树领走请求即清，下次挂载不再自己弹出");
    const dialog = doc.querySelector('[role="dialog"]')!;
    assert.ok(dialog);
    assert.ok(!view.host.contains(dialog), "弹层挂 body，不受探出侧栏变换与裁切影响");
    const input = dialog.querySelector<HTMLInputElement>('[role="combobox"]')!;
    assert.equal(doc.activeElement, input);
    const key = async (el: Element, key: string, extra = {}) => {
      await view.act(async () => el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })));
    };
    const selected = () => dialog.querySelector('[role="option"][aria-selected="true"]')!;
    const before = selected().id;
    await key(input, "ArrowDown");
    assert.notEqual(selected().id, before);
    assert.equal(input.getAttribute("aria-activedescendant"), selected().id);
    await key(input, "Enter", { isComposing: true });
    assert.equal(view.calls.filter((c) => c[0] === "openConversation").length, 0);
    const filter = (name: string) => Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === name)!;
    await view.act(async () => filter("等确认").click());
    assert.equal(dialog.querySelectorAll('[role="option"]').length, 1);
    assert.match(selected().textContent!, /第5篇/);
    await view.act(async () => filter("运行中").click());
    assert.equal(dialog.querySelectorAll('[role="option"]').length, 0);
    assert.equal(input.getAttribute("aria-activedescendant"), null);
    assert.match(dialog.textContent!, /没有符合当前筛选/);
    const close = dialog.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!;
    close.focus();
    await key(close, "Tab", { shiftKey: true });
    assert.equal(doc.activeElement, filter("未读"));
    await key(filter("未读"), "Tab");
    assert.equal(doc.activeElement, close);
    await key(close, "Escape");
    assert.equal(doc.querySelector('[role="dialog"]'), null);
    assert.equal(doc.activeElement, trigger, "关闭后返回原入口");
    assert.equal(doc.body.style.overflow, "");
  } finally { await view.close(); }
});


test("侧栏收着时点放大镜：请求比探出层的树先到，树一挂上就打开搜索，不用再点一次（2026-10-30）", async () => {
  const view = await renderTree({ railSearchReq: true });
  try {
    const doc = view.host.ownerDocument;
    const win = doc.defaultView!;
    assert.ok(doc.querySelector('[role="dialog"]'), "挂载时就领到请求、打开弹层");
    assert.equal((win as unknown as { __treeStore: { railSearchReq: boolean } }).__treeStore.railSearchReq, false);
  } finally { await view.close(); }
});

test("侧栏收着时按 ⌘0：请求比探出层的树先到，树一挂上光标就落进侧栏，请求随即清掉（2026-10-30）", async () => {
  const view = await renderTree({ focusRailReq: true });
  try {
    const doc = view.host.ownerDocument;
    const win = doc.defaultView!;
    await view.act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
    assert.ok(doc.activeElement && doc.activeElement !== doc.body && view.host.contains(doc.activeElement), "挂载时就领到请求、光标落在树里的一行");
    assert.equal((win as unknown as { __treeStore: { focusRailReq: boolean } }).__treeStore.focusRailReq, false);
  } finally { await view.close(); }
});

test("置顶分节：默认展开、方向键开合、保留状态、隐藏行不多选，折叠记忆跨挂载恢复", async () => {
  const storage: Record<string, string> = { "ccode.sidebarChatPins": JSON.stringify(["claude-code\nr5"]) };
  const view = await renderTree({}, undefined, { storage });
  try {
    const win = view.host.ownerDocument.defaultView!;
    const chat = view.button("镁硫电池第5篇精读");
    await view.act(async () => chat.dispatchEvent(new win.MouseEvent("click", { bubbles: true, metaKey: true, ctrlKey: true })));
    assert.equal(view.host.querySelectorAll("[data-picked]").length, 1);
    const header = view.button("收起「置顶」");
    (win as any).__treeStore.focusRailReq = true;
    await view.act(async () => header.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    await view.act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
    assert.equal(view.host.querySelector('[aria-label="置顶的对话"]')?.querySelectorAll("[data-chat-key]").length, 0);
    assert.equal(view.host.querySelectorAll("[data-picked]").length, 0);
    assert.equal(Array.from(view.host.querySelectorAll("[data-chat-key]")).filter((el) => el.getAttribute("data-chat-key") === "claude-code\nr5").length, 0, "折起后不在原项目下重复列");
    assert.equal(view.button("展开「置顶」").getAttribute("aria-expanded"), "false");
    assert.match(view.button("展开「置顶」").getAttribute("aria-description")!, /等你确认/);
    assert.equal(view.host.ownerDocument.activeElement, view.button("展开「置顶」"), "定位当前对话时落到折起的节头，不自动展开");
    storage["ccode.railCollapsedSections"] = localStorage.getItem("ccode.railCollapsedSections")!;
    await view.act(async () => header.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    assert.equal(view.host.querySelector('[aria-label="置顶的对话"]')?.querySelectorAll("[data-chat-key]").length, 1);
    assert.equal(Array.from(view.host.querySelectorAll("[data-chat-key]")).filter((el) => el.getAttribute("data-chat-key") === "claude-code\nr5").length, 1);
  } finally { await view.close(); }
  const reopened = await renderTree({}, undefined, { storage });
  try {
    assert.equal(reopened.button("展开「置顶」").getAttribute("aria-expanded"), "false");
    assert.equal(reopened.host.querySelector('[aria-label="置顶的对话"]')?.querySelectorAll("[data-chat-key]").length, 0);
  } finally { await reopened.close(); }
});

test("其他打开的分节：能收起并恢复，非法偏好不影响打开", async () => {
  const store = { terminalActiveTabId: "outside", terminalRunInputs: [{
    tabId: "outside", title: "独立对话", model: "", agentId: "claude-code", cwd: "/outside",
    running: true, shell: false, attention: "confirm", sessionId: null,
  }] };
  const view = await renderTree(store, undefined, { storage: { "ccode.railCollapsedSections": "bad json" } });
  let saved = "";
  try {
    assert.equal(view.host.querySelectorAll("[data-open-tab]").length, 1);
    await view.act(async () => view.button("收起「其他打开的」").click());
    assert.equal(view.host.querySelectorAll("[data-open-tab]").length, 0);
    assert.match(view.button("展开「其他打开的」").getAttribute("aria-description")!, /等你确认/);
    saved = localStorage.getItem("ccode.railCollapsedSections")!;
  } finally { await view.close(); }
  const reopened = await renderTree(store, undefined, { storage: { "ccode.railCollapsedSections": saved } });
  try {
    assert.equal(reopened.host.querySelectorAll("[data-open-tab]").length, 0);
    await reopened.act(async () => reopened.button("展开「其他打开的」").click());
    assert.equal(reopened.host.querySelectorAll("[data-open-tab]").length, 1);
  } finally { await reopened.close(); }
});

test("分叉的对话挂在原对话下面、前面一道接线；原对话的箭头收起分叉并记在本机（2026-10-31）", async () => {
  const view = await renderTree({
    sessions: [
      ...reviewChats,
      // r5 之后从 r3 分出两段：一段 Mesa 分叉（同家接力），一段 CLI 真分叉
      session({ sessionId: "f1", handoffFromAgent: "claude-code", handoffFromSession: "r3", customTitle: "1031|研究|第3篇分叉甲", updatedAt: "2026-10-30T00:00:00Z" }),
      session({ sessionId: "f2", forkedFrom: "r3", customTitle: "1031|研究|第3篇分叉乙", updatedAt: "2026-10-29T00:00:00Z" }),
    ],
  });
  try {
    const titles = () =>
      Array.from(view.chatGroup("综述流程测试")!.querySelectorAll("[data-chat-key]")).map((b) => b.textContent?.trim());
    // 一家子排在最近动过的那段（f1）的位置，分叉紧跟原对话
    assert.deepEqual(titles().slice(0, 4), ["镁硫电池第3篇精读", "第3篇分叉甲", "第3篇分叉乙", "镁硫电池第5篇精读"]);
    assert.ok(view.button("第3篇分叉甲").querySelector("[data-fork-link]"), "分叉前面有接线");
    assert.equal(view.button("镁硫电池第3篇精读").querySelector("[data-fork-link]"), null);
    await view.act(async () => view.button("收起「镁硫电池第3篇精读」的 2 段分叉").click());
    assert.ok(!titles().includes("第3篇分叉甲"), "收起后分叉不列");
    assert.ok(titles().includes("镁硫电池第3篇精读"), "原对话照列");
    assert.match(localStorage.getItem("ccode.sidebarForkFolds") ?? "", /r3/);
    await view.act(async () => view.button("展开「镁硫电池第3篇精读」的 2 段分叉").click());
    assert.ok(titles().includes("第3篇分叉乙"));
  } finally {
    await view.close();
  }
});

test("对话 ⋯「分叉成新对话」：把这段交给运行页按会话记录分叉，并切到运行页（不必先开成标签）", async () => {
  const forks: SessionMetaDto[] = [];
  const view = await renderTree({ requestForkSession: (s: SessionMetaDto) => forks.push(s) });
  try {
    await view.act(async () => view.button("「镁硫电池第3篇精读」的更多操作").click());
    await view.act(async () => view.button("分叉成新对话").click());
    assert.deepEqual(forks.map((s) => s.sessionId), ["r3"]);
    assert.ok(view.pages.includes("terminal"));
  } finally {
    await view.close();
  }
});

test("分叉标签还没认出新会话时挂在原对话下面，标题去掉日期类型前缀（2026-10-31）", async () => {
  const view = await renderTree({
    terminalRunInputs: [
      { tabId: "t1", title: "", agentId: "claude-code", model: "", cwd: PROJECT.path, running: true, shell: false, attention: "confirm", sessionId: "r5" },
      { tabId: "tf", title: "0923|研究|镁硫电池第3篇精读", agentId: "claude-code", model: "", cwd: PROJECT.path, running: true, shell: false, attention: "done", sessionId: null, forkOf: "r3" },
    ],
  });
  try {
    const rows = Array.from(view.chatGroup("综述流程测试")!.querySelectorAll("[data-chat-key], [data-open-tab]"));
    const i = rows.findIndex((b) => b.getAttribute("data-chat-key") === "claude-code\nr3");
    const fork = rows[i + 1];
    assert.equal(fork?.getAttribute("data-open-tab"), "tf", "紧跟在原对话后面");
    assert.ok(fork.querySelector("[data-fork-link]"), "前面有接线");
    assert.equal(fork.textContent?.trim(), "镁硫电池第3篇精读");
  } finally {
    await view.close();
  }
});

test("项目内对话平铺，不再提供「在项目里置顶」重复入口", async () => {
  const view = await renderTree({
    sessions: [
      ...reviewChats,
      session({ sessionId: "st2", customTitle: "1101|研究|综述大纲", stepName: "综述大纲", stepIndex: 2, stepRole: "discuss", createdAt: "2026-10-02T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z" }),
      session({ sessionId: "st1", customTitle: "1101|研究|文献检索", stepName: "文献检索", stepIndex: 1, stepRole: "work", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-11-20T00:00:00Z" }),
    ],
  }, undefined, { storage: { "ccode.projectShowStepChats": JSON.stringify(["/work/review"]) } });
  try {
    const group = view.chatGroup("综述流程测试")!;
    assert.ok(Array.from(group.querySelectorAll("[data-chat-key]")).some((row) => row.getAttribute("data-chat-key") === "claude-code\nst1"));
    assert.equal(group.querySelector("[data-step-drop]"), null);
    await view.act(async () => view.button("「文献检索」的更多操作").click());
    assert.ok(!Array.from(view.host.querySelectorAll("button")).some((b) => b.textContent?.includes("在项目里置顶")));
  } finally {
    await view.close();
  }
});

test("课题下挂研讨：进行中的在最上面带光标，点了打开研讨页；节头 ⋯ 不再保留「请几家研讨…」", async () => {
  const now = Date.now();
  const consult = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id,
    projectRoot: PROJECT.path,
    title,
    members: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
    createdAt: new Date(now - 3600_000).toISOString(),
    updatedAt: new Date(now - 60_000).toISOString(),
    messageCount: 3,
    busy: false,
    ...extra,
  });
  const opened: unknown[] = [];
  const asked: unknown[] = [];
  const view = await renderTree(
    {
      consultOpen: null,
      showConsult: (root: string, id: string) => opened.push([root, id]),
      openConsult: (req: unknown) => asked.push(req),
    },
    undefined,
    {
      consults: [
        consult("c1", "1111|研究|先有鸡还是先有蛋", { busy: true, answering: 3 }),
        consult("c2", "1101|研究|很久以前的研讨", { updatedAt: new Date(now - 10 * 24 * 3600_000).toISOString() }),
      ],
    },
  );
  try {
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const group = view.chatGroup("综述流程测试")!;
    const first = Array.from(group.querySelectorAll("button")).find((b) => b.textContent?.trim())!;
    assert.equal(first.textContent?.trim(), "先有鸡还是先有蛋", "研讨挂在最上面，标题去掉日期类型前缀");
    assert.ok(first.firstElementChild?.classList.contains("ccode-rail-text"), "研讨标题顶格与对话行左对齐，前置人形图标已移入行尾");
    assert.equal(first.parentElement?.querySelector("[data-consult-mark]")?.getAttribute("aria-label"), "研讨 · 3 家");
    assert.match(first.title, /研讨 · 3 家 · 3 家在答/);
    assert.equal(first.parentElement?.querySelector("[data-run-slot] .ccode-run-caret")?.getAttribute("data-state"), "working");
    assert.ok(!group.textContent?.includes("很久以前的研讨"), "10 天前答完的不挂，去对话管理翻");
    await view.act(async () => first.click());
    assert.deepEqual(opened, [[PROJECT.path, "c1"]]);
    await view.act(async () => view.button("综述流程测试 的更多操作").click());
    assert.ok(!Array.from(view.host.querySelectorAll("button")).some((b) => b.textContent?.includes("请几家研讨…")));
  } finally {
    await view.close();
  }
});

test("不放项目的研讨挂在「随手聊」下面，课题下不出现（2026-11-24）", async () => {
  const now = Date.now();
  const opened: unknown[] = [];
  const view = await renderTree(
    { consultOpen: null, showConsult: (root: string, id: string) => opened.push([root, id]) },
    undefined,
    {
      consults: [
        {
          id: "s1",
          projectRoot: "/Users/u/ccode/scratch",
          title: "1124|研究|随手问几家",
          members: [{ id: "m1" }, { id: "m2" }],
          createdAt: new Date(now - 3600_000).toISOString(),
          updatedAt: new Date(now - 60_000).toISOString(),
          messageCount: 2,
          busy: false,
        },
      ],
    },
  );
  try {
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.ok(!view.chatGroup("综述流程测试")?.textContent?.includes("随手问几家"), "不挂到课题下");
    await view.act(async () => view.button("展开「随手聊」的对话").click());
    const row = Array.from(view.chatGroup("随手聊")!.querySelectorAll("button")).find((b) => b.textContent?.trim() === "随手问几家");
    assert.ok(row, "挂在随手聊下面");
    await view.act(async () => row!.click());
    assert.deepEqual(opened, [["/Users/u/ccode/scratch", "s1"]]);
  } finally {
    await view.close();
  }
});

test("步骤研讨与其他研讨同列在项目下", async () => {
  const now = Date.now();
  const consult = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id,
    projectRoot: PROJECT.path,
    title,
    members: [{ id: "m1" }, { id: "m2" }],
    createdAt: new Date(now - 3600_000).toISOString(),
    updatedAt: new Date(now - 60_000).toISOString(),
    messageCount: 2,
    busy: false,
    ...extra,
  });
  const view = await renderTree({ consultOpen: null }, undefined, {
    consults: [
      consult("c1", "1120|研究|第 1 步「文献检索」：照现在的检索式够不够", { busy: true, answering: 2, step: "文献检索" }),
      consult("c2", "1120|研究|随便问问"),
    ],
  });
  try {
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const group = view.chatGroup("综述流程测试")!;
    assert.equal(group.querySelector("[data-step-drop]"), null);
    assert.match(group.textContent ?? "", /照现在的检索式够不够/);
    assert.match(group.textContent ?? "", /随便问问/);
  } finally {
    await view.close();
  }
});

test("记出来的步骤归属可从 ⋯「移出」，接力对话各段一起移；工作区里的对话不给移", async () => {
  const view = await renderTree({
    sessions: [
      ...reviewChats,
      session({
        sessionId: "B",
        agent: "codex",
        customTitle: "1120|研究|商量检索式",
        stepName: "文献检索",
        stepIndex: 1,
        stepRole: "discuss",
        updatedAt: "2026-11-20T00:00:00Z",
        relayAgents: ["claude-code", "codex"],
        relaySegments: [
          { agent: "claude-code", sessionId: "A", title: "商量检索式", filePath: "/a.jsonl", updatedAt: "2026-11-19T00:00:00Z" },
          { agent: "codex", sessionId: "B", title: "商量检索式", filePath: "/b.jsonl", updatedAt: "2026-11-20T00:00:00Z" },
        ],
      }),
      session({ sessionId: "W", customTitle: "1120|研究|执行", stepName: "文献检索", stepIndex: 1, stepRole: "work", workspace: "lit-search", updatedAt: "2026-11-19T00:00:00Z" }),
    ],
  }, undefined, { storage: { "ccode.projectShowStepChats": JSON.stringify(["/work/review"]) } });
  try {
    await view.act(async () => view.button("「商量检索式」的更多操作").click());
    await view.act(async () => view.button("移出「文献检索」").click());
    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.deepEqual(
      view.calls.filter(([c]) => c === "set_session_step"),
      [
        ["set_session_step", { agent: "codex", sessionId: "B", stepName: null }],
        ["set_session_step", { agent: "claude-code", sessionId: "A", stepName: null }],
      ],
    );
    await view.act(async () => view.button("「执行」的更多操作").click());
    assert.ok(
      !Array.from(view.host.querySelectorAll("button")).some((b) => b.textContent?.trim().startsWith("移出「")),
      "工作区里的对话步骤由工作区定，不给移",
    );
  } finally {
    await view.close();
  }
});

test("侧栏行尾微标：接力对话、分支工作树与 PDF 沉浸精读均顶格左对齐，微标收在行尾并悬停让位给 ⋯", async () => {
  const relaySess = session({
    sessionId: "relay-1",
    agent: "claude-code",
    customTitle: "1115|功能|联网搜索Rust资料",
    updatedAt: "2026-11-15T03:00:00Z",
    relayAgents: ["claude-code", "codex"],
  });
  const worktreeSess = session({
    sessionId: "wt-1",
    agent: "codex",
    customTitle: "1115|功能|重构鉴权模块",
    updatedAt: "2026-11-15T02:00:00Z",
    workspace: "feat-auth",
    stepName: null,
  });
  const readerSess = session({
    sessionId: "reader-1",
    agent: "claude-code",
    customTitle: "1115|研究|精读 Smith 2024",
    updatedAt: "2026-11-15T01:00:00Z",
    reader: true,
    readerPdf: "/work/review/papers/smith2024.pdf",
  });
  const stepSess = session({
    sessionId: "step-wt",
    agent: "claude-code",
    customTitle: "1115|研究|文献检索执行",
    updatedAt: "2026-11-15T04:00:00Z",
    workspace: "step-1-worktree",
    stepName: "文献检索",
    stepIndex: 1,
    stepRole: "work",
  });
  const view = await renderTree(
    {
      sessions: [stepSess, relaySess, worktreeSess, readerSess, ...reviewChats],
    },
    undefined,
    {
      storage: {
        "ccode.projectShowReaderChats": JSON.stringify([PROJECT.path]),
        "ccode.projectShowStepChats": JSON.stringify([PROJECT.path]),
      },
    },
  );
  try {
    const group = view.chatGroup("综述流程测试")!;
    const findRow = (txt: string) =>
      Array.from(group.querySelectorAll<HTMLButtonElement>("button[data-chat-key]")).find((b) =>
        b.textContent?.includes(txt),
      )!;

    // 1. 接力对话
    const relayBtn = findRow("联网搜索Rust资料");
    assert.ok(relayBtn, "应渲染接力对话行");
    assert.ok(relayBtn.firstElementChild?.classList.contains("ccode-rail-text"), "标题 span 直接顶在行首");
    const relayRow = relayBtn.parentElement!;
    const relayBadge = relayRow.querySelector<HTMLElement>("[data-relay-agents]")!;
    assert.ok(relayBadge, "行尾应有接力官方图标簇");
    assert.equal(relayBadge.getAttribute("aria-label"), "接力对话：Codex → Claude Code", "当前接手那家排在最前（右侧）");
    assert.match(relayRow.querySelector<HTMLElement>("[data-chat-marks]")!.className, /group-hover\/chat:hidden/, "悬停时自动让位给 ⋯ 菜单");
    assert.equal(relayBadge.querySelectorAll("svg").length, 2, "仅叠放 2 枚官方图标 SVG，不带箭头");

    // 2. 编程分支工作树对话
    const wtBtn = findRow("重构鉴权模块");
    assert.ok(wtBtn, "应渲染工作树对话行");
    assert.ok(wtBtn.firstElementChild?.classList.contains("ccode-rail-text"), "工作树对话标题左缘同样顶格");
    const wtMark = wtBtn.parentElement!.querySelector<HTMLElement>("[data-worktree-mark]")!;
    assert.ok(wtMark, "行尾应有分支工作树微标");
    assert.equal(wtMark.textContent?.trim(), "feat-auth");
    assert.equal(wtMark.getAttribute("aria-label"), "工作树：feat-auth");
    assert.match(wtBtn.title, /工作树：feat-auth/);

    // 科研步骤自带的隔离工作区不应重复挂分支微标
    const stepBtn = view.button("文献检索执行");
    assert.equal(stepBtn.parentElement?.querySelector("[data-worktree-mark]"), null, "流程步骤对话不重复挂工作树微标");

    // 3. 科研 PDF 沉浸精读对话
    const readerBtn = findRow("精读 Smith 2024");
    assert.ok(readerBtn, "打开显示精读对话后应渲染精读对话行");
    assert.ok(readerBtn.firstElementChild?.classList.contains("ccode-rail-text"), "精读对话标题左缘同样顶格");
    const readerMark = readerBtn.parentElement!.querySelector<HTMLElement>("[data-reader-mark]")!;
    assert.ok(readerMark, "行尾应有书本精读微标");
    assert.equal(readerMark.getAttribute("aria-label"), "精读论文：smith2024.pdf");
    assert.match(readerBtn.title, /精读论文：smith2024\.pdf/);
  } finally {
    await view.close();
  }
});

test("侧栏项目行保持简洁：不再在右侧堆叠「专家团 / 工作 / 分支」等胶囊标签", async () => {
  const view = await renderTree(
    { terminalRunInputs: [], terminalActiveTabId: null },
    undefined,
    {
      invokeExtra: (cmd, args) => {
        if (cmd === "read_project_config" && (args as { path?: string })?.path === PROJECT.path) {
          return { config: { steps: [{ name: "检索", workspaceName: "step-1" }] } };
        }
        return undefined;
      },
    },
  );
  try {
    const badges = Array.from(view.host.querySelectorAll<HTMLElement>("[data-rail-project-badge]"));
    assert.equal(badges.length, 0, "项目文件夹行右侧不展示专家团/工作/分支胶囊标签");
  } finally {
    await view.close();
  }
});

test("收起项目文件夹时，已展开的随手聊保持默认 5 段不自动拉长乱跳", async () => {
  const scratchMany: SessionMetaDto[] = Array.from({ length: 10 }, (_, i) =>
    session({
      sessionId: `sc-${i}`,
      customTitle: `随手聊主题${i}`,
      projectPath: "/Users/u/ccode/scratch",
      updatedAt: `2026-12-04T10:${String(10 + i).padStart(2, "0")}:00Z`,
    }),
  );
  const view = await renderTree(
    {
      sessions: [...reviewChats, ...scratchMany],
    },
    undefined,
    {
      storage: {
        "ccode.projectTreeChats": JSON.stringify({ scratch: true }),
      },
    },
  );
  try {
    const scratchRows = () =>
      Array.from(view.chatGroup("随手聊")!.querySelectorAll<HTMLElement>("[data-chat-key]")).length;
    assert.equal(scratchRows(), 5, "展开的随手聊默认固定列 5 段");
    assert.ok(view.chatGroup("综述流程测试"), "当前项目处于展开态");

    // 收起当前项目文件夹
    await view.act(async () => view.button("收起「综述流程测试」的对话").click());
    assert.equal(view.chatGroup("综述流程测试"), null, "项目文件夹应已收起");
    assert.equal(scratchRows(), 5, "收起项目后随手聊仍保持 5 段，不按空位自动展开乱跳");
  } finally {
    await view.close();
  }
});

test("旧科研项目只列对话，省去项目群和负责人行", async () => {
  const stepChats = [
    session({
      sessionId: "st-1",
      stepName: "文献检索与筛选",
      workspace: "lit-search",
      customTitle: "1120|优化|检索筛选执行复盘",
      updatedAt: "2026-12-05T10:00:00Z",
    }),
    session({
      sessionId: "st-1b",
      stepName: "文献检索与筛选",
      workspace: "lit-search",
      customTitle: "1121|研究|检索清单补料",
      updatedAt: "2026-12-05T11:00:00Z",
    }),
    session({
      sessionId: "st-2",
      stepName: "文献精读与笔记",
      workspace: "lit-notes",
      customTitle: "1122|研究|补读24篇全文",
      updatedAt: "2026-12-05T12:00:00Z",
    }),
    session({
      sessionId: "loose-1",
      stepName: null,
      workspace: null,
      customTitle: "1123|探索|课题整体思路随手问",
      updatedAt: "2026-12-05T13:00:00Z",
    }),
  ];
  const view = await renderTree(
    {
      terminalRunInputs: [],
      terminalActiveTabId: null,
      sessions: stepChats,
    },
    () => [
      {
        repoPath: PROJECT.path,
        repoName: PROJECT.name,
        worktreePath: "/wt/lit-search",
        baseBranch: "main",
        name: "lit-search",
        status: "archived",
        mergedAt: "2026-12-04T00:00:00Z",
      },
    ],
    {
      storage: {
        "ccode.projectTreeChats": JSON.stringify({ [PROJECT.path]: true }),
      },
      invokeExtra: (cmd, args) => {
        if (cmd === "read_project_config" && (args as { path?: string })?.path === PROJECT.path) {
          return {
            config: {
              steps: [
                { name: "文献检索与筛选", workspaceName: "lit-search" },
                { name: "文献精读与笔记", workspaceName: "lit-notes" },
                { name: "综述大纲", workspaceName: "outline" },
              ],
            },
          };
        }
        return undefined;
      },
    },
  );
  try {
    const group = view.chatGroup("综述流程测试")!;
    assert.ok(group, "展开的专家团项目应可见");
    for (const selector of ["[data-rail-group-row]", "[data-rail-entry-row]", "[data-rail-owner-row]"]) {
      assert.equal(group.querySelector(selector), null);
    }
    const rows = Array.from(group.querySelectorAll("[data-chat-key]"));
    assert.equal(rows.length, 4);
    for (const title of ["课题整体思路随手问", "检索清单补料", "检索筛选执行复盘"]) {
      assert.equal(rows.filter((row) => row.textContent?.includes(title)).length, 1);
    }
  } finally {
    await view.close();
  }
});

test("侧栏长标题无省略号，悬停溢出时自然滚动展示全文并在移开后复位", async () => {
  const view = await renderTree();
  try {
    const btn = view.button("镁硫电池第5篇精读");
    const row = btn.closest<HTMLElement>("[data-rail-marquee-row='1']")!;
    assert.ok(row, "对话行挂悬停滚动宿主标记");
    const outer = btn.querySelector<HTMLElement>("[data-rail-marquee]")!;
    const inner = outer.querySelector<HTMLElement>(".ccode-rail-marquee-inner")!;
    assert.ok(outer && inner, "渲染 RailTitle 双层滚动容器");
    assert.equal(outer.getAttribute("data-rail-marquee"), "idle");

    // 模拟长标题横向溢出 60px
    Object.defineProperty(outer, "clientWidth", { configurable: true, value: 120 });
    Object.defineProperty(inner, "scrollWidth", { configurable: true, value: 180 });

    await view.act(async () => {
      row.dispatchEvent(new window.MouseEvent("mouseenter", { bubbles: false }));
      await new Promise((r) => setTimeout(r, 340));
    });
    assert.equal(outer.getAttribute("data-rail-overflow"), "1", "溢出标题标出 data-rail-overflow");
    assert.equal(outer.getAttribute("data-rail-marquee"), "moving", "悬停防抖后启动平顺向左滚动");
    assert.match(inner.style.transform, /translateX\(-68px\)/, "滚距包含 8px 尾字清晰安全余量");

    await view.act(async () => {
      row.dispatchEvent(new window.MouseEvent("mouseleave", { bubbles: false }));
    });
    assert.equal(outer.getAttribute("data-rail-marquee"), "returning", "移开鼠标平滑滑回起点");
    assert.equal(inner.style.transform, "translateX(0)");

    await view.act(async () => {
      await new Promise((r) => setTimeout(r, 310));
    });
    assert.equal(outer.getAttribute("data-rail-marquee"), "idle", "滑回完成后回到静止态");
  } finally {
    await view.close();
  }
});

test("选中项目下某条会话时仅高亮该会话，所属项目行不再同时铺成选中态；在项目页时才高亮项目行", async () => {
  const onChat = await renderTree(
    { page: "terminal" },
    undefined,
    { selectedRoot: PROJECT.path, active: true },
  );
  try {
    const chatBtn = onChat.button("镁硫电池第5篇精读");
    assert.equal(chatBtn.getAttribute("aria-current"), "true", "会话行处于选中态");
    assert.match(chatBtn.parentElement!.className, /\bbg-rail-sel\b/, "会话行铺选中底");

    const projectBtn = onChat.button(PROJECT.name);
    assert.equal(projectBtn.getAttribute("aria-current"), null, "看会话时项目行不标为选中页");
    assert.doesNotMatch(projectBtn.parentElement!.className, /\bbg-rail-sel\b/, "看会话时项目行不铺选中底");
  } finally {
    await onChat.close();
  }

  const onProject = await renderTree(
    { page: "workspaces" },
    undefined,
    { selectedRoot: PROJECT.path, active: true },
  );
  try {
    const projectBtn = onProject.button(PROJECT.name);
    assert.equal(projectBtn.getAttribute("aria-current"), "page", "项目页时项目行标为选中");
    assert.match(projectBtn.parentElement!.className, /\bbg-rail-sel\b/, "项目页时项目行正常铺选中底");
  } finally {
    await onProject.close();
  }
});

test("侧栏主对话入口按项目归类分层：普通对话文件夹不出主对话行，科研流程团首行常驻「主对话」且开着主对话标签时不重复", async () => {
  // 1. 有流程的科研项目（pipeline）尚无打开的主对话标签：首行常驻「主对话」入口，点项目名只开合，点「主对话」才进主对话
  const withPipeline = await renderTree(
    { terminalRunInputs: [], terminalActiveTabId: null, sessions: [] },
    undefined,
    {
      storage: { "ccode.projectTreeChats": JSON.stringify({ [PROJECT.path]: true, "/work/code": true }) },
      invokeExtra: (cmd, args) => {
        if (cmd === "read_project_config" && (args as { path?: string })?.path === PROJECT.path) {
          return { config: { steps: [{ name: "文献检索", workspaceName: "lit" }] } };
        }
        return undefined;
      },
    },
  );
  try {
    const entry = withPipeline.host.querySelector<HTMLButtonElement>(`[data-rail-main-entry="${PROJECT.path}"]`)!;
    assert.ok(entry, "有流程的科研项目展开后首行常驻「主对话」入口");
    assert.equal(withPipeline.chatGroup(PROJECT.name)!.textContent?.trim(), "主对话", "有主对话入口时不叠出「还没有对话」");
    // 点项目名只收起/展开，不触发 onSelect；点「主对话」才触发 onSelect
    await withPipeline.act(async () => withPipeline.button(PROJECT.name).click());
    assert.equal(withPipeline.pages.length, 0);
    assert.equal(withPipeline.chatGroup(PROJECT.name), null);
    await withPipeline.act(async () => withPipeline.button(PROJECT.name).click());
    assert.equal(withPipeline.pages.length, 0);
    await withPipeline.act(async () => {
      withPipeline.host.querySelector<HTMLButtonElement>(`[data-rail-main-entry="${PROJECT.path}"]`)!.click();
    });
    assert.deepEqual(withPipeline.pages, [`project:${PROJECT.path}`]);
  } finally {
    await withPipeline.close();
  }

  // 2. 科研项目无步骤且无目标（降为普通对话文件夹 chat）：展开后不出「主对话」入口，显示「还没有对话」
  const plainFolder = await renderTree(
    { terminalRunInputs: [], terminalActiveTabId: null, sessions: [] },
    undefined,
    {
      storage: { "ccode.projectTreeChats": JSON.stringify({ [PROJECT.path]: true }) },
      invokeExtra: (cmd) => (cmd === "read_project_config" ? { config: { steps: [] } } : cmd === "task_list" ? [] : undefined),
    },
  );
  try {
    assert.equal(plainFolder.host.querySelector(`[data-rail-main-entry="${PROJECT.path}"]`), null, "普通对话文件夹不出主对话入口");
    assert.equal(plainFolder.chatGroup(PROJECT.name)!.textContent?.trim(), "还没有对话");
  } finally {
    await plainFolder.close();
  }

  // 3. 团项目已开着 project-main: 标签时，复用打开中的主对话行，不重复画静态入口
  const openMain = await renderTree(
    {
      terminalRunInputs: [
        {
          tabId: "t-main",
          title: "主对话",
          agentId: "claude-code",
          model: "",
          cwd: PROJECT.path,
          running: false,
          shell: false,
          attention: null,
          sessionId: null,
          reuseKey: `project-main:${PROJECT.path}`,
        },
      ],
      terminalActiveTabId: "t-main",
      sessions: [],
    },
    undefined,
    {
      storage: { "ccode.projectTreeChats": JSON.stringify({ [PROJECT.path]: true }) },
      invokeExtra: (cmd, args) => {
        if (cmd === "read_project_config" && (args as { path?: string })?.path === PROJECT.path) {
          return { config: { steps: [{ name: "文献检索", workspaceName: "lit" }] } };
        }
        return undefined;
      },
    },
  );
  try {
    assert.equal(openMain.host.querySelector(`[data-rail-main-entry="${PROJECT.path}"]`), null, "已有打开中的主对话标签时不重复画静态入口");
    const group = openMain.chatGroup(PROJECT.name)!;
    assert.equal(group.querySelectorAll('[data-open-tab="t-main"]').length, 1, "仅保留唯一一条打开中的主对话行");
  } finally {
    await openMain.close();
  }
});
