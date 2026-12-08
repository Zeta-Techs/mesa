import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export {
        AppliedSettingsCard,
        RememberBundleCard,
        GroupLiveActivityStrip,
        MemberVoicesBlock,
      } from './src/components/GroupCoordinatorCards';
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
      name: "group-coordinator-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /\?(worker|url)$/ }, () => ({
          path: "asset-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export default '';",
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
  run: (ctx: { doc: Document; rootEl: HTMLElement; mod: Record<string, any> }) => Promise<void>,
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
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: invokeImpl,
    },
  });
  const mod = loadMod();
  const rootEl = dom.window.document.getElementById("root")!;
  try {
    await run({ doc: dom.window.document, rootEl, mod });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

test("AppliedSettingsCard shows auto-applied settings and restores previous settings on undo", async () => {
  const writtenConfigs: any[] = [];
  let changed = 0;
  await withDom(
    async (cmd, args) => {
      if (cmd === "read_project_config") {
        return { config: { settings: ["去向：投期刊", "目标篇幅：6000-8000 词"], steps: [] } };
      }
      if (cmd === "write_project_config") {
        writtenConfigs.push(args.config);
        return null;
      }
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, AppliedSettingsCard } = mod;
      const root = createRoot(rootEl);

      await act(async () => {
        root.render(
          createElement(AppliedSettingsCard, {
            projectPath: "/proj/demo",
            applied: {
              items: [
                { key: "去向", value: "投期刊" },
                { key: "目标篇幅", value: "6000-8000 词" },
              ],
              previousSettings: ["去向：待定（投期刊 / 毕业论文一章）"],
            },
            onChanged: () => {
              changed += 1;
            },
          }),
        );
      });

      const text = doc.body.textContent ?? "";
      assert.ok(text.includes("已自动更新 2 项项目全局设定"));
      assert.ok(text.includes("投期刊"));
      assert.ok(text.includes("6000-8000 词"));

      const undoBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("撤销"),
      );
      assert.ok(undoBtn, "应有撤销按钮");
      await act(async () => undoBtn.click());

      assert.equal(writtenConfigs.length, 1);
      assert.deepEqual(writtenConfigs[0].settings, ["去向：待定（投期刊 / 毕业论文一章）"]);
      assert.equal(changed, 1);
      assert.ok((doc.body.textContent ?? "").includes("已撤销 2 项项目全局设定修改"));

      await act(async () => root.unmount());
    },
  );
});

test("RememberBundleCard merges multiple rules into one card, saves checked ones, and revokes on undo", async () => {
  const entries: Array<{ meta: { id: string; state: string }; text: string }> = [];
  let rev = 1;
  await withDom(
    async (cmd, args) => {
      if (cmd === "project_memory_read") {
        return { revision: `rev-${rev}`, entries: entries.map((e) => ({ ...e, meta: { ...e.meta } })) };
      }
      if (cmd === "project_memory_update") {
        if (args.action === "add") {
          rev += 1;
          entries.push({ meta: { id: `m-${rev}`, state: "active" }, text: args.text });
        } else if (args.action === "revoke") {
          rev += 1;
          const hit = entries.find((e) => e.meta.id === args.id);
          if (hit) hit.meta.state = "revoked";
        }
        return { revision: `rev-${rev}`, entries: entries.map((e) => ({ ...e, meta: { ...e.meta } })) };
      }
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, RememberBundleCard } = mod;
      const root = createRoot(rootEl);

      await act(async () => {
        root.render(
          createElement(RememberBundleCard, {
            projectPath: "/proj/demo",
            items: [
              { text: "电位统一换算 vs RHE" },
              { text: "表征图表全用英文标注" },
              { text: "正文缩写首次展开全称" },
            ],
          }),
        );
      });

      assert.equal(doc.querySelectorAll('section[aria-label="记进项目知识"]').length, 1, "多条知识必须合并成单张卡片");
      assert.ok((doc.body.textContent ?? "").includes("全部记进项目知识（3 条）"));

      // 取消勾选第 2 条
      const checkboxes = Array.from(doc.querySelectorAll('[role="checkbox"]')) as HTMLButtonElement[];
      assert.equal(checkboxes.length, 3);
      await act(async () => checkboxes[1].click());
      assert.ok((doc.body.textContent ?? "").includes("全部记进项目知识（2 条）"));

      // 一键保存
      const saveBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("全部记进项目知识（2 条）"),
      )!;
      await act(async () => saveBtn.click());
      assert.equal(entries.filter((e) => e.meta.state === "active").length, 2);
      assert.ok((doc.body.textContent ?? "").includes("已记进项目知识"));

      // 一键撤销
      const undoBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("撤销"),
      )!;
      await act(async () => undoBtn.click());
      assert.equal(entries.filter((e) => e.meta.state === "active").length, 0);
      assert.ok((doc.body.textContent ?? "").includes("已撤销本次记进项目知识"));

      await act(async () => root.unmount());
    },
  );
});

test("GroupLiveActivityStrip renders live working, handoff review, and direct kickoff actions in stream", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, GroupLiveActivityStrip } = mod;
    const root = createRoot(rootEl);
    const reviewed: string[] = [];
    const kickedOff: string[] = [];

    const overview = {
      projectRoot: "/proj/demo",
      members: [
        {
          id: "step:lit-search",
          stepIndex: 0,
          stepN: 1,
          name: "文献检索与筛选",
          shortName: "检索",
          avatar: "检",
          workspaceName: "lit-search",
          workspaceId: "ws-1",
          stepKind: "search",
          kindGroup: "lit",
          state: "review",
          stateLabel: "待评审",
          saved: false,
          archived: false,
          checksPassed: 6,
          checksBlocked: 0,
          checksNeedsHuman: 0,
          helpOpen: 0,
          humanDone: 0,
          humanTotal: 0,
          expectedArtifacts: [],
          hasUncommitted: false,
          ahead: 2,
          handbackSummary: {
            did: "完成初筛并纳入 48 篇硼化物文献",
            needsDecision: "",
            downstreamImpact: "",
            reviewOnDesktop: true,
          },
        },
        {
          id: "step:lit-notes",
          stepIndex: 1,
          stepN: 2,
          name: "文献精读与笔记",
          shortName: "精读",
          avatar: "精",
          workspaceName: "lit-notes",
          stepKind: "notes",
          kindGroup: "lit",
          state: "idle",
          stateLabel: "待开始",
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
          inboxPendingCount: 2,
        },
      ],
      activeThreads: [],
    };

    await act(async () => {
      root.render(
        createElement(GroupLiveActivityStrip, {
          overview,
          launchingStepIndex: null,
          onOpenStep: () => {},
          onReviewStep: (m: any) => reviewed.push(m.shortName),
          onKickoffStep: (m: any) => kickedOff.push(m.shortName),
          onOpenThread: () => {},
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("团队实况与交接"));
    assert.ok(text.includes("已交差"));
    assert.ok(text.includes("下一棒：精读"));
    assert.ok(text.includes("完成初筛并纳入 48 篇硼化物文献"));

    const reviewBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("审阅并交棒「精读」"),
    )!;
    await act(async () => reviewBtn.click());
    assert.deepEqual(reviewed, ["检索"]);

    const kickoffBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("直接开工"),
    )!;
    await act(async () => kickoffBtn.click());
    assert.deepEqual(kickedOff, ["精读"]);

    await act(async () => root.unmount());
  });
});

test("MemberVoicesBlock renders expert real bubbles with open-owner and direct-kickoff actions", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, MemberVoicesBlock } = mod;
    const root = createRoot(rootEl);
    const opened: number[] = [];
    const kicked: number[] = [];

    await act(async () => {
      root.render(
        createElement(MemberVoicesBlock, {
          projectPath: "/proj/demo",
          voices: [
            {
              stepIndex: 0,
              name: "文献检索与筛选",
              shortName: "检索",
              avatar: "检",
              question: "范围是否需要放宽？",
              reply: "建议把 2020–2026 年酸性 HER 过渡金属硼化物一起纳入。",
              modelLabel: "直连网关 · claude-sonnet",
            },
            {
              expertId: "stat-adv",
              name: "统计顾问",
              shortName: "统计顾问",
              avatar: "统",
              question: "过电位怎么汇总？",
              reply: "统一按 10 mA/cm² 报中位数与四分位距。",
              modelLabel: "直连网关 · gpt-4o",
            },
          ],
          onOpenOwner: (idx: number) => opened.push(idx),
          onKickoffOwner: (idx: number) => kicked.push(idx),
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("检索"));
    assert.ok(text.includes("受邀发言 · 直连网关 · claude-sonnet"));
    assert.ok(text.includes("过渡金属硼化物"));
    assert.ok(text.includes("统计顾问"));

    const enterBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("进工位"),
    )!;
    await act(async () => enterBtn.click());
    assert.deepEqual(opened, [0]);

    const kickoffBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("直接开工"),
    )!;
    await act(async () => kickoffBtn.click());
    assert.deepEqual(kicked, [0]);

    await act(async () => root.unmount());
  });
});
