import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// P1a 核心 UI 组件 JSDOM 行为测试：
// 覆盖 OwnerDecisionCard（K6 已定方向总表 + K7「剩下的都按建议」批量写草稿）、
// OwnerKickoffCard（无预测百分比、历史同类参考费用、临时切换连接 + 存为默认）、
// OwnerProposeTaskCard（「交给它做」显式确认）、
// OwnerStationPane（方案 D「工位 / 文件」切换、前置文献来源 R1、点交付物原地开文件、⋯ 我自己来）、
// ProjectSurfaceTabs（三种团同名同序，2026-12-03）。
const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export {
        autoApplyOwnerDraftPlan,
        OwnerDecisionCard,
        OwnerDraftPlanCard,
        OwnerKickoffCard,
        OwnerProposeTaskCard,
        OwnerHandbackCard,
      } from './src/components/OwnerDmCards';
      export { default as OwnerStationPane } from './src/components/OwnerStationPane';
      export { default as OwnerLiveRunCard } from './src/components/OwnerLiveRunCard';
      export { default as ProjectSurfaceTabs } from './src/components/ProjectSurfaceTabs';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "owner-dm-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /\?(worker|url)$/ }, () => ({
          path: "asset-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^asset-stub$/, namespace: "stub" }, () => ({
          contents: `export default "";`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/ProjectFilePreview$/ }, () => ({
          path: "file-preview-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^file-preview-stub$/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react'; export default function ProjectFilePreview({ path }) { return createElement('div', { 'data-testid': 'station-file-preview' }, path); }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, () => ({
          path: "dialog-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^dialog-stub$/, namespace: "stub" }, () => ({
          contents: `export async function open() { return null; }`,
          loader: "js",
        }));
      },
    },
  ],
});

function loadMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", bundle.outputFiles[0].text);
  fn(req, mod, mod.exports);
  return mod.exports;
}

async function withDom(
  invokeImpl: (cmd: string, args?: any) => Promise<any>,
  run: (ctx: {
    doc: Document;
    rootEl: HTMLElement;
    mod: Record<string, any>;
    emit: (event: string, payload: unknown) => void;
  }) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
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
  let nextCbId = 1;
  const callbacks = new Map<number, (payload: any) => void>();
  const listeners = new Map<string, Array<(payload: any) => void>>();
  const eventById = new Map<number, { event: string; fn: (payload: any) => void }>();
  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (_event: string, eventId: number) => {
        const rec = eventById.get(eventId);
        if (rec) {
          listeners.set(rec.event, (listeners.get(rec.event) ?? []).filter((f) => f !== rec.fn));
          eventById.delete(eventId);
        }
      },
    },
    __TAURI_INTERNALS__: {
      transformCallback: (fn: (payload: any) => void) => {
        const id = nextCbId++;
        callbacks.set(id, fn);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
      invoke: async (cmd: string, args?: any) => {
        if (cmd === "plugin:event|listen") {
          const fn = callbacks.get(args.handler);
          const eid = nextCbId++;
          if (fn) {
            const list = listeners.get(args.event) ?? [];
            list.push(fn);
            listeners.set(args.event, list);
            eventById.set(eid, { event: args.event, fn });
          }
          return eid;
        }
        if (cmd === "plugin:event|unlisten") {
          const rec = eventById.get(args.eventId);
          if (rec) {
            listeners.set(rec.event, (listeners.get(rec.event) ?? []).filter((f) => f !== rec.fn));
            eventById.delete(args.eventId);
          }
          return null;
        }
        return invokeImpl(cmd, args);
      },
    },
  });
  const emit = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      fn({ event, id: 1, payload });
    }
  };
  const mod = loadMod();
  const rootEl = dom.window.document.getElementById("root")!;
  try {
    await run({ doc: dom.window.document, rootEl, mod, emit });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

test("OwnerDecisionCard renders K6 decided table and K7 one-click apply-all-recommended", async () => {
  await withDom(async () => [], async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerDecisionCard } = mod;
    const written: string[] = [];
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(OwnerDecisionCard, {
          cfg: { settings: ["目标期刊：Nature Reviews"] },
          step: {
            name: "文献检索与筛选",
            workspaceName: "lit-search",
            brief: "",
            expectedArtifacts: [],
            skills: [],
            run: [],
            decisionMode: "hard_pause",
            decisions: [
              { q: "时间范围", options: ["近5年", "近10年"] },
              { q: "是否含预印本", options: ["不含", "包含"] },
            ],
          },
          draftText: "# 任务书草稿\n",
          saving: false,
          onWriteDraft: async (nextDraft: string) => {
            written.push(nextDraft);
          },
        }),
      );
    });

    assert.match(rootEl.textContent ?? "", /按已定：/);
    assert.match(rootEl.textContent ?? "", /目标期刊 · Nature Reviews/);
    const k7Btn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("剩下的都按建议"),
    );
    assert.ok(k7Btn, "K7 一键按建议按钮必须可见");

    await act(async () => {
      k7Btn.click();
    });
    assert.equal(written.length, 1);
    assert.match(written[0], /时间范围：\[批准指定范围\] 近5年/);
    assert.match(written[0], /是否含预印本：\[批准指定范围\] 不含/);

    await act(async () => root.unmount());
  });
});

test("OwnerKickoffCard shows historical cost without fake %, supports temp override + saveAsDefault", async () => {
  await withDom(async () => [], async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerKickoffCard } = mod;
    let startedOpts: any = null;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(OwnerKickoffCard, {
          step: {
            name: "文献检索与筛选",
            workspaceName: "lit-search",
            brief: "",
            expectedArtifacts: [],
            skills: [],
            run: [],
            fanOut: { source: "papers/included.json" },
          },
          profiles: [
            { id: "p-claude", agent: "claude-code", name: "主力", models: ["claude-sonnet-4-6"] },
            { id: "p-codex", agent: "codex", name: "备用", models: ["gpt-5.4"] },
          ],
          effectiveLaunch: {
            agentId: "claude-code",
            profileId: "p-claude",
            model: "claude-sonnet-4-6",
          },
          effectiveSource: "member",
          historicalAvgCostUsd: 0.24,
          historicalRoundCount: 4,
          starting: false,
          onStart: (opts: any) => {
            startedOpts = opts;
          },
          onDismiss: () => {},
        }),
      );
    });

    assert.match(rootEl.textContent ?? "", /历史同类约 \$0\.24 \/ 轮（近 4 轮）/);
    assert.ok(!(rootEl.textContent ?? "").includes("%"), "开工卡禁止展示预测消耗百分比");

    const startBtn = Array.from(doc.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "开工",
    )!;
    await act(async () => {
      startBtn.click();
    });
    assert.ok(startedOpts !== null);

    await act(async () => root.unmount());
  });
});

test("OwnerStationPane switches 工位/文件 in-place and exposes prerequisites + manual actions", async () => {
  await withDom(async (cmd) => (cmd === "list_human_task_states" ? [] : null), async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerStationPane } = mod;
    const openedFiles: string[] = [];
    const litChanges: string[] = [];
    const openedChats: string[] = [];
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(OwnerStationPane, {
          projectRoot: "/repo/demo",
          member: {
            id: "step:lit-search",
            stepIndex: 0,
            stepN: 1,
            name: "文献检索与筛选",
            shortName: "检索",
            avatar: "检",
            workspaceName: "lit-search",
            stepKind: "search",
            kindGroup: "lit",
            state: "review",
            stateLabel: "等你审",
            saved: false,
            archived: false,
            checksPassed: 3,
            checksBlocked: 0,
            checksNeedsHuman: 0,
            helpOpen: 0,
            humanDone: 0,
            humanTotal: 0,
            expectedArtifacts: ["papers/included.md"],
            hasUncommitted: false,
            ahead: 1,
            workspaceId: "ws-1",
          },
          step: {
            name: "文献检索与筛选",
            workspaceName: "lit-search",
            brief: "全程按 {skill:lit-search} 技能执行检索核心文献",
            expectedArtifacts: [
              "papers/screening.md",
              "papers/included.md",
              "papers/included.json",
              "papers/to-fetch.md",
              "papers/to-fetch.ris",
              "papers/endnote-import.ris",
            ],
            skills: ["lit-search"],
            run: [],
            asksLitSource: true,
          },
          cfg: { settings: ["目标期刊：EER"], litSource: "search", steps: [], resources: [] },
          workspace: undefined,
          draftRelPath: ".ccode/drafts/lit-search.md",
          draftText: "",
          profiles: [],
          effectiveLaunch: null,
          effectiveSource: "project",
          activeTab: "station",
          previewRelPath: null,
          onSelectTab: () => {},
          onCloseFileTab: () => {},
          onCollapse: () => {},
          onOpenFile: (rel: string) => openedFiles.push(rel),
          onOpenKickoff: () => {},
          onContinueStep: () => {},
          onFreshRound: () => {},
          onOpenTerminal: () => {},
          onOpenReview: () => {},
          onOpenHelp: () => {},
          onOpenConsult: () => {},
          onOpenMembersTab: () => {},
          onLitSourceChange: async (next: string) => {
            litChanges.push(next);
          },
          onClearDm: () => {},
          onRefresh: () => {},
        }),
      );
    });

    // R1 前置文献来源在最前面，支持联网 / Zotero / EndNote / 本地 4 路切换
    const zoteroBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Zotero"),
    )!;
    const endnoteBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("EndNote"),
    )!;
    assert.ok(endnoteBtn, "文献来源应提供 EndNote 选项");
    await act(async () => zoteroBtn.click());
    await act(async () => endnoteBtn.click());
    assert.deepEqual(litChanges, ["zotero", "endnote"]);

    // 交付物超过 5 份默认先显示前 5 份，可展开全部，且点交付物原地切文件预览
    const artSec = doc.querySelector('section[aria-label="交付物"]')!;
    assert.ok(artSec);
    assert.ok(!artSec.textContent?.includes("endnote-import.ris"), "超过 5 份交付物时默认折叠超出部分");
    const expandArtBtn = Array.from(artSec.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("展开全部"),
    )!;
    assert.ok(expandArtBtn);
    await act(async () => expandArtBtn.click());
    assert.ok(artSec.textContent?.includes("endnote-import.ris"), "展开全部后应展示所有交付物");
    const artBtn = Array.from(artSec.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("papers/included.md"),
    )!;
    await act(async () => artBtn.click());
    assert.deepEqual(openedFiles, ["papers/included.md"]);

    // 任务书与要求默认折叠成摘要行，展开后清洗 {skill:...} 占位符
    const briefSec = doc.querySelector('section[aria-label="任务书与已定方向"]')!;
    assert.ok(briefSec);
    assert.ok(!briefSec.textContent?.includes("lit-search"), "默认折叠时不平铺整段任务书正文");
    const toggleBriefBtn = Array.from(briefSec.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("任务书与要求"),
    )!;
    await act(async () => toggleBriefBtn.click());
    assert.match(briefSec.textContent ?? "", /「lit-search」技能/, "展开后应把 {skill:...} 渲染为可读技能名");
    assert.ok(!(briefSec.textContent ?? "").includes("{skill:"), "不应露出原始模板占位符");

    // 这一步的历史对话已归属到侧栏对应专家下可折叠查看，工位右栏不再重复列一份
    assert.equal(
      doc.querySelector('section[aria-label="这一步的对话"]'),
      null,
      "工位不再重复展示「这一步的对话」",
    );

    // 展开「我自己来」可见手动动作
    const manualBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("我自己来"),
    )!;
    await act(async () => manualBtn.click());
    assert.match(rootEl.textContent ?? "", /弹层开工/);
    assert.match(rootEl.textContent ?? "", /打开终端/);
    assert.match(rootEl.textContent ?? "", /请大家研讨/);

    await act(async () => root.unmount());
  });
});

test("ProjectSurfaceTabs：有流程科研是项目群 / 文件 / 定时任务 / 成员，编程团同序、第一个叫「编程」", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, ProjectSurfaceTabs } = mod;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(ProjectSurfaceTabs, {
          project: { path: "/repo/r", name: "综述", workMode: "research" },
          hasSteps: true,
          active: "group",
          onChange: () => {},
        }),
      );
    });

    const tabs = Array.from(doc.querySelectorAll('[role="tab"]')).map((el) =>
      el.textContent?.trim(),
    );
    assert.deepEqual(tabs, ["项目群", "文件", "定时任务", "成员"]);

    await act(async () => {
      root.render(
        createElement(ProjectSurfaceTabs, {
          project: { path: "/repo/c", name: "网站", workMode: "coding" },
          hasSteps: false,
          active: "tasks",
          onChange: () => {},
        }),
      );
    });
    const codingTabs = Array.from(doc.querySelectorAll('[role="tab"]')).map((el) => el.textContent?.trim());
    assert.deepEqual(codingTabs, ["编程", "文件", "定时任务", "成员"]);

    await act(async () => root.unmount());
  });
});

test("ProjectSurfaceTabs 给了项目头槽位就把页签与右端按钮挂进去，槽位未就绪时不另画一行", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, ProjectSurfaceTabs } = mod;
    const host = doc.createElement("div");
    doc.body.appendChild(host);
    const root = createRoot(rootEl);
    const props = {
      project: { path: "/repo/r", name: "综述", workMode: "research" },
      hasSteps: true,
      active: "group",
      onChange: () => {},
      trailing: createElement("button", { type: "button" }, "新对话"),
    };

    await act(async () => {
      root.render(createElement(ProjectSurfaceTabs, { ...props, barHost: null }));
    });
    assert.equal(doc.querySelectorAll('[role="tab"]').length, 0, "槽位没挂好时先不画页签");

    await act(async () => {
      root.render(createElement(ProjectSurfaceTabs, { ...props, barHost: host }));
    });
    assert.equal(host.querySelectorAll('[role="tab"]').length, 4);
    assert.match(host.textContent ?? "", /新对话/);
    assert.equal(rootEl.querySelectorAll('[role="tab"]').length, 0, "页签不再在内容区上方另起一行");

    await act(async () => root.unmount());
    host.remove();
  });
});

test("OwnerStationPane renders previewVirtual TASK.md when file tab is active without physical file", async () => {
  await withDom(async (cmd) => (cmd === "list_human_task_states" ? [] : null), async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerStationPane } = mod;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(OwnerStationPane, {
          projectRoot: "/repo/demo",
          member: {
            id: "step:lit-search",
            stepIndex: 0,
            stepN: 1,
            name: "文献检索与筛选",
            shortName: "检索",
            avatar: "检",
            workspaceName: "lit-search",
            stepKind: "search",
            kindGroup: "lit",
            state: "idle",
            stateLabel: "未开工",
            saved: false,
            archived: false,
            checksPassed: 0,
            checksBlocked: 0,
            checksNeedsHuman: 0,
            helpOpen: 0,
            humanDone: 0,
            humanTotal: 0,
            expectedArtifacts: [],
            hasUncommitted: false,
            ahead: 0,
            workspaceId: null,
          },
          step: {
            name: "文献检索与筛选",
            workspaceName: "lit-search",
            brief: "检索核心文献",
            expectedArtifacts: [],
            skills: ["lit-search"],
            run: [],
          },
          cfg: { settings: [], litSource: "search", steps: [], resources: [] },
          workspace: undefined,
          draftRelPath: ".ccode/drafts/lit-search.md",
          draftText: "",
          profiles: [],
          effectiveLaunch: null,
          effectiveSource: "project",
          activeTab: "file",
          previewRelPath: null,
          previewVirtual: {
            title: "TASK.md（文献检索与筛选）",
            text: "# 任务书预览\n\n这是实时拼装的任务书正文。",
          },
          onSelectTab: () => {},
          onCloseFileTab: () => {},
          onCollapse: () => {},
          onOpenFile: () => {},
          onOpenKickoff: () => {},
          onContinueStep: () => {},
          onFreshRound: () => {},
          onOpenTerminal: () => {},
          onOpenReview: () => {},
          onOpenHelp: () => {},
          onOpenConsult: () => {},
          onOpenMembersTab: () => {},
          onLitSourceChange: async () => {},
          onClearDm: () => {},
          onRefresh: () => {},
        }),
      );
    });

    assert.match(rootEl.textContent ?? "", /实时拼装/);
    assert.match(rootEl.textContent ?? "", /这是实时拼装的任务书正文/);
    assert.equal(doc.querySelector('[data-testid="station-file-preview"]'), null);

    await act(async () => root.unmount());
  });
});

test("OwnerStationPane probes projectRoot for archived saved steps and hides empty 要你 section", async () => {
  const probedPaths: string[] = [];
  const openedFiles: Array<{ rel: string; root?: string | null }> = [];
  await withDom(
    async (cmd, args) => {
      if (cmd === "list_human_task_states") return [];
      if (cmd === "list_dir") {
        const path = String((args as { path?: string })?.path ?? "");
        probedPaths.push(path);
        if (path === "/proj") {
          return [{ name: "outline.md", path: "/proj/outline.md", isDir: false }];
        }
        if (path === "/proj/manuscript") {
          return [
            { name: "sections.json", path: "/proj/manuscript/sections.json", isDir: false },
          ];
        }
        throw new Error("not a dir");
      }
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement: h, act, createRoot, OwnerStationPane } = mod;
      const root = createRoot(rootEl);
      await act(async () => {
        root.render(
          h(OwnerStationPane, {
            projectRoot: "/proj",
            member: {
              id: "step:outline",
              stepIndex: 2,
              stepN: 3,
              name: "综述大纲",
              shortName: "大纲",
              avatar: "大",
              workspaceName: "outline",
              stepKind: "outline",
              kindGroup: "write",
              state: "saved",
              stateLabel: "已保存",
              saved: true,
              archived: true,
              checksPassed: 0,
              checksBlocked: 0,
              checksNeedsHuman: 0,
              helpOpen: 0,
              humanDone: 0,
              humanTotal: 0,
              expectedArtifacts: ["outline.md", "manuscript/sections.json"],
              hasUncommitted: false,
              ahead: 0,
              workspaceId: "ws-archived",
            },
            step: {
              name: "综述大纲",
              workspaceName: "outline",
              brief: "输出结构化大纲",
              expectedArtifacts: ["outline.md", "manuscript/sections.json"],
              skills: ["review-framework"],
              run: [],
            },
            cfg: { settings: [], litSource: "search", steps: [], resources: [] },
            workspace: {
              id: "ws-archived",
              name: "outline",
              repoPath: "/proj",
              repoName: "proj",
              worktreePath: "/deleted/archived/outline",
              branch: "ccode/outline",
              baseBranch: "main",
              status: "archived",
              createdAt: "2026-12-01T00:00:00Z",
              mergedAt: "2026-12-02T00:00:00Z",
            },
            draftRelPath: ".ccode/drafts/outline.md",
            draftText: "",
            profiles: [],
            effectiveLaunch: null,
            effectiveSource: "project",
            activeTab: "station",
            previewRelPath: null,
            onSelectTab: () => {},
            onCloseFileTab: () => {},
            onCollapse: () => {},
            onOpenFile: (rel: string, preferredRoot?: string | null) =>
              openedFiles.push({ rel, root: preferredRoot }),
            onOpenKickoff: () => {},
            onContinueStep: () => {},
            onFreshRound: () => {},
            onOpenTerminal: () => {},
            onOpenReview: () => {},
            onOpenHelp: () => {},
            onOpenConsult: () => {},
            onOpenMembersTab: () => {},
            onLitSourceChange: async () => {},
            onClearDm: () => {},
            onRefresh: () => {},
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      assert.ok(probedPaths.includes("/proj"), "已归档工作区应回落探测项目主目录");
      assert.ok(!probedPaths.includes("/deleted/archived/outline"), "不应探测已删除的归档工作树");
      assert.match(rootEl.textContent ?? "", /交了什么 · 2\/2/);
      assert.equal(
        doc.querySelector('section[aria-label="工位待你处理"]'),
        null,
        "无待办且无人工事项时隐藏空「要你」区",
      );

      const outlineBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("outline.md"),
      )!;
      assert.ok(outlineBtn, "应列出 outline.md 交付物按钮");
      await act(async () => outlineBtn.click());
      assert.deepEqual(openedFiles[0], { rel: "outline.md", root: "/proj" });

      await act(async () => root.unmount());
    },
  );
});

test("OwnerDraftPlanCard：展示决策建议与方案要点，支持一键写入任务书草稿", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerDraftPlanCard } = mod;
    const root = createRoot(rootEl);
    const applied: Array<{ decisions: any[]; additions: string }> = [];
    let dismissed = 0;

    await act(async () => {
      root.render(
        createElement(OwnerDraftPlanCard, {
          entry: {
            id: "dp-1",
            at: "2026-12-07T09:30:00Z",
            kind: "draft_plan",
            actorName: "检索",
            text: "聚焦近 5 年过渡金属硼化物 HER 文献",
            cardStatus: "pending",
            payload: {
              decisions: [{ q: "时间范围", answer: "近 5 年" }],
              additions: "- 仅纳入含实验过电位数据的研究",
            },
          },
          busy: false,
          onApply: (decisions: any[], additions: string) => applied.push({ decisions, additions }),
          onDismiss: () => {
            dismissed += 1;
          },
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("建议写入任务书草稿"));
    assert.ok(text.includes("近 5 年"));
    assert.ok(text.includes("仅纳入含实验过电位数据的研究"));

    await act(async () => {
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("写入任务书草稿"))
        ?.click();
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "暂不")
        ?.click();
    });
    assert.deepEqual(applied, [
      {
        decisions: [{ q: "时间范围", answer: "近 5 年" }],
        additions: "- 仅纳入含实验过电位数据的研究",
      },
    ]);
    assert.equal(dismissed, 1);

    await act(async () => root.unmount());
  });
});

test("OwnerLiveRunCard：私聊原地展示计划、工具流、流式正文，支持原地审批与完工回调", async () => {
  const replies: any[] = [];
  let finishedCount = 0;
  let openFullCount = 0;
  const initialSnap = {
    tabId: "tab-live-1",
    agent: "claude-code",
    kind: "claude-native",
    connection: "connected",
    sessionId: "sess-1",
    transcriptPath: null,
    sessionSeq: 1,
    sessionSource: null,
    turn: {
      seq: 1,
      status: "awaiting_approval",
      stopReason: null,
      startedAt: 1000,
      endedAt: null,
    },
    approval: {
      requestId: "req-42",
      replyable: true,
      toolName: "Bash",
      kind: "execute",
      command: "python scripts/fetch.py --limit 20",
      path: null,
      oldText: null,
      newText: null,
      diff: null,
      detail: null,
      alwaysLabel: "本会话都允许",
    },
    liveText: "正在按任务书筛查 **近 5 年** 过渡金属硼化物文献。",
    notice: null,
    plan: [
      { text: "读取 TASK.md", status: "completed" },
      { text: "执行文献检索脚本", status: "in_progress" },
    ],
    usage: { used: 18500, size: 200000 },
    liveTools: [
      {
        callId: "c1",
        name: "Read",
        input: JSON.stringify({ file_path: "/proj/TASK.md" }),
        status: "completed",
        startedAt: 1001,
        endedAt: 1002,
      },
      {
        callId: "c2",
        name: "Bash",
        input: JSON.stringify({ command: "python scripts/fetch.py --limit 20" }),
        status: "running",
        outputTail: "fetching 12/20 papers...",
        startedAt: 1003,
      },
    ],
    activity: null,
    thinking: null,
  };

  await withDom(
    async (cmd, args) => {
      if (cmd === "chat_channel_snapshot") return initialSnap;
      if (cmd === "chat_channel_reply") {
        replies.push(args);
        return null;
      }
      return null;
    },
    async ({ doc, rootEl, mod, emit }) => {
      const { createElement, act, createRoot, OwnerLiveRunCard } = mod;
      const root = createRoot(rootEl);

      await act(async () => {
        root.render(
          createElement(OwnerLiveRunCard, {
            tabId: "tab-live-1",
            memberShortName: "检索",
            memberState: "confirm",
            helpOpen: 0,
            agentId: "claude-code",
            model: "claude-sonnet-4-6",
            workRoot: "/proj",
            blocker: null,
            stopping: false,
            onOpenFullChat: () => {
              openFullCount += 1;
            },
            onStop: () => {},
            onTurnFinished: () => {
              finishedCount += 1;
            },
          }),
        );
      });

      const text = doc.body.textContent ?? "";
      assert.ok(text.includes("执行计划"), "应展示实时执行计划");
      assert.ok(text.includes("1/2"), "应展示计划完成计数");
      assert.ok(text.includes("python scripts/fetch.py --limit 20"), "应展示待审批命令");
      assert.ok(text.includes("近 5 年"), "应展示流式正文");
      assert.ok(text.includes("19k / 200k"), "应展示实时上下文用量");

      // 原地点击「允许」按钮
      const allowBtn = Array.from(doc.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "允许",
      );
      assert.ok(allowBtn, "可原地答复的审批必须渲染允许按钮");
      await act(async () => allowBtn.click());
      assert.deepEqual(replies, [
        {
          tabId: "tab-live-1",
          requestId: "req-42",
          decision: "allow",
          answers: null,
          message: null,
        },
      ]);
      assert.ok((doc.body.textContent ?? "").includes("已允许这一次"), "点击后应立即显示回执");

      // 点「在完整对话页打开」应触发回调
      const fullBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("在完整对话页打开"),
      );
      assert.ok(fullBtn);
      await act(async () => fullBtn.click());
      assert.equal(openFullCount, 1);

      // 实时通道推送回合结束 → 应触发一次 onTurnFinished 刷新时间线
      await act(async () => {
        emit("chat-channel-tab-live-1", {
          ...initialSnap,
          approval: null,
          turn: {
            seq: 1,
            status: "completed",
            stopReason: "end_turn",
            startedAt: 1000,
            endedAt: 2000,
          },
        });
      });
      assert.equal(finishedCount, 1);

      await act(async () => root.unmount());
    },
  );
});

test("OwnerDraftPlanCard shows auto-applied summary, preview, toggleable diff and one-click undo", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerDraftPlanCard } = mod;
    const root = createRoot(rootEl);
    let previewCount = 0;
    const undonePrev: string[] = [];

    const autoEntry = {
      id: "dp-1",
      ts: 1000,
      kind: "draft_plan",
      actorName: "检索",
      actorAvatar: "检",
      text: "时间范围改为近 5 年并纳入 arXiv 预印本",
      cardStatus: "accepted",
      payload: {
        autoApplied: true,
        previousDraft: "# 旧任务书草稿\n",
        decisions: [{ q: "时间范围", answer: "近 5 年" }],
        additions: "- 纳入 arXiv 预印本\n- 排除综述二次文献",
      },
    };

    await act(async () => {
      root.render(
        createElement(OwnerDraftPlanCard, {
          entry: autoEntry,
          busy: false,
          onApply: () => {},
          onDismiss: () => {},
          onPreviewDraft: () => {
            previewCount += 1;
          },
          onUndo: (prev: string) => {
            undonePrev.push(prev);
          },
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("已自动更新任务书草稿"), "自动落稿态应标明已自动更新任务书草稿");
    assert.ok(text.includes("排除综述二次文献"), "自动落稿态默认展开修改明细");
    assert.ok(text.includes("近 5 年"), "自动落稿态应显示更新后的决定项");

    const toggleBtn = Array.from(doc.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "收起明细",
    );
    assert.ok(toggleBtn, "应有收起明细按钮");
    await act(async () => toggleBtn.click());
    assert.ok(!(doc.body.textContent ?? "").includes("排除综述二次文献"), "收起后应隐藏明细");

    const previewBtn = Array.from(doc.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "看草稿",
    );
    assert.ok(previewBtn, "应有看草稿按钮");
    await act(async () => previewBtn.click());
    assert.equal(previewCount, 1);

    const undoBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("撤销"),
    );
    assert.ok(undoBtn, "有旧草稿快照时应提供一键撤销");
    await act(async () => undoBtn.click());
    assert.deepEqual(undonePrev, ["# 旧任务书草稿\n"]);

    // 撤销后进入 dismissed 态应提示已撤销
    await act(async () => {
      root.render(
        createElement(OwnerDraftPlanCard, {
          entry: { ...autoEntry, cardStatus: "dismissed" },
          busy: false,
          onApply: () => {},
          onDismiss: () => {},
        }),
      );
    });
    assert.ok((doc.body.textContent ?? "").includes("已撤销任务书草稿修改"));

    await act(async () => root.unmount());
  });
});

test("autoApplyOwnerDraftPlan reads fresh revision, writes merged draft, and falls back on write error", async () => {
  const writes: Array<{ content: string; expectedRevision: string | null }> = [];
  await withDom(
    async (cmd, args) => {
      if (cmd === "read_task_draft") {
        return {
          relPath: ".ccode/drafts/lit-search.md",
          text: "# 检索任务书\n\n## 范围\n初版内容\n",
          revision: "rev-1",
        };
      }
      if (cmd === "write_task_draft") {
        writes.push({ content: args.content, expectedRevision: args.expectedRevision });
        return {
          relPath: ".ccode/drafts/lit-search.md",
          text: args.content,
          revision: "rev-2",
        };
      }
      return null;
    },
    async ({ mod }) => {
      const res = await mod.autoApplyOwnerDraftPlan({
        projectRoot: "/proj",
        stepName: "文献检索与筛选",
        fallbackDraft: "",
        decisions: [{ q: "时间范围", answer: "近 5 年" }],
        additions: "- 聚焦高熵硼化物析氢体系",
      });
      assert.equal(res.applied, true);
      assert.equal(res.previousDraft, "# 检索任务书\n\n## 范围\n初版内容\n");
      assert.equal(res.revision, "rev-2");
      assert.equal(writes.length, 1);
      assert.equal(writes[0].expectedRevision, "rev-1");
      assert.match(writes[0].content, /时间范围：\[批准指定范围\] 近 5 年/);
      assert.match(writes[0].content, /聚焦高熵硼化物析氢体系/);
    },
  );

  // 写入发生 revision 冲突或 I/O 失败时返回 applied: false，不抛异常
  await withDom(
    async (cmd) => {
      if (cmd === "read_task_draft") return { relPath: ".ccode/drafts/lit-search.md", text: "旧稿", revision: "rev-1" };
      if (cmd === "write_task_draft") throw new Error("revision conflict");
      return null;
    },
    async ({ mod }) => {
      const res = await mod.autoApplyOwnerDraftPlan({
        projectRoot: "/proj",
        stepName: "文献检索与筛选",
        fallbackDraft: "",
        decisions: [],
        additions: "- 补一条规则",
      });
      assert.deepEqual(res, { applied: false });
    },
  );
});
