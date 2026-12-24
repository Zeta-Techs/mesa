import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import {
  applyBackgroundTasksRefreshResult,
  beginBackgroundTasksRefresh,
  canShowBackgroundEmptyState,
  createBackgroundTasksSnapshot,
  filterRunsForScope,
  normalizeBackgroundScopeKey,
  summarizeBackgroundTasksError,
  syncBackgroundTasksScope,
} from "../src/background-tasks-state.ts";

test("后台任务：展示当前执行并投递停止，不自动再次运行", async () => {
  const built = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/BackgroundTasksPanel'; export {default as RightPaneTasks} from './src/components/RightPaneTasks';`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"], define: { "process.env.NODE_ENV": '"development"' },
    plugins: [{ name: "conversation-stub", setup(b) {
      b.onResolve({ filter: /\/ConversationView$/ }, (args) => ({ path: args.path, namespace: "conv" }));
      b.onLoad({ filter: /.*/, namespace: "conv" }, () => ({ contents: `export default ({ messages }) => messages.flatMap((m) => m.blocks.map((x) => x.text)).join(" ");`, loader: "js" }));
    } },],
  });
  const dom = new JSDOM('<div id="root"></div>', {url:"http://localhost/"});
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,IS_REACT_ACT_ENVIRONMENT:true})) {
    restore.push([key,Object.getOwnPropertyDescriptor(globalThis,key)]);
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const calls: Array<[string, unknown]> = [];
  let failRuns = false;
  Object.assign(dom.window,{__TAURI_INTERNALS__:{invoke:async (command:string,args:unknown) => {
    calls.push([command,args]);
    if(command === "active_background_runs") {
      if (failRuns) throw new Error("IPC 查询超时");
      return [{id:"run-test",agent:"codex",taskRef:"摘要"}];
    }
    if(command === "run_cancel") return;
    if(command === "chat_channel_stop_task") { if ((args as {taskId:string}).taskId === "gone") throw "这个任务已经不在了"; return; }
    if(command === "list_projects") return [];
    if(command === "get_subagent_conversation") return (args as {callId:string}).callId === "a1" ? [{role:"assistant",blocks:[{kind:"text",text:"先看目录结构",isError:false}]}] : null;
    throw new Error(command);
  }}});
  const compiled = {exports:{} as Record<string,any>};
  new Function("require","module","exports",built.outputFiles[0].text)(createRequire(import.meta.url),compiled,compiled.exports);
  const {createElement:h,act,createRoot,Panel,RightPaneTasks}=compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const root=createRoot(host);
  try {
    await act(async()=>root.render(h(Panel)));
    assert.match(host.textContent!,/Codex · 摘要/);
    await act(async()=>host.querySelector("button")!.click());
    assert.deepEqual(calls.filter(([command])=>command==="run_cancel"),[["run_cancel",{id:"run-test"}]]);
    assert.ok(!calls.some(([command])=>command.includes("spawn")));

    // R04 V04A/V04B：后续后台任务查询失败时保留上次成功结果与报错提示，点「重试」可恢复，绝不显示「没有在后台跑的任务」
    failRuns = true;
    await act(async()=>root.unmount());
    const root2 = createRoot(host);
    failRuns = false;
    await act(async()=>root2.render(h(Panel)));
    assert.match(host.textContent!, /Codex · 摘要/);
    failRuns = true;
    // 触发停止后刷新或手动重试路径前先模拟单路失败渲染到 RightPaneTasks
    let refreshCount = 0;
    await act(async()=>root2.render(h(RightPaneTasks, {
      runs: [{ id: "run-keep", agent: "codex", taskRef: "文献雷达", status: "running", runtime: "headless", projectRoot: "/proj/a", cwd: "/proj/a", startedAt: "2026-12-16T00:00:00Z" }],
      ports: [{ port: 5173, pid: 1001, process: "vite", ownerKind: "mesa", ownerLabel: "Mesa" }],
      runsState: { items: [{ id: "run-keep", agent: "codex", taskRef: "文献雷达", status: "running", runtime: "headless", projectRoot: "/proj/a", cwd: "/proj/a", startedAt: "2026-12-16T00:00:00Z" }], hasSucceeded: true, lastSuccessAt: 1765800000000, error: "任务通道繁忙" },
      portsState: { items: [{ port: 5173, pid: 1001, process: "vite", ownerKind: "mesa", ownerLabel: "Mesa" }], hasSucceeded: true, lastSuccessAt: 1765800005000, error: null },
      loading: false,
      error: null,
      onRefresh: () => { refreshCount += 1; },
      onOpenPreviewUrl: () => {},
    })));
    assert.ok(host.textContent?.includes("文献雷达"), "单路失败保留上次成功任务列表");
    assert.ok(host.textContent?.includes(":5173"), "端口侧照常可用");
    assert.ok(host.textContent?.includes("后台任务查询失败"), "标记失败来源");
    assert.equal(host.textContent?.includes("当前没有运行中的子 Agent、后台任务或本地端口"), false, "绝不误显零任务");
    const retryBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "重试");
    assert.ok(retryBtn, "提供明确重试按钮");
    await act(async () => retryBtn!.click());
    assert.equal(refreshCount, 1);

    // 双路均失败且此前无缓存时：仅显示错误与重试，绝不显示「当前没有运行中的…」
    await act(async()=>root2.render(h(RightPaneTasks, {
      runs: [],
      ports: [],
      runsState: { items: [], hasSucceeded: false, lastSuccessAt: null, error: "db busy" },
      portsState: { items: [], hasSucceeded: false, lastSuccessAt: null, error: "netstat failed" },
      loading: false,
      error: null,
      onRefresh: () => { refreshCount += 1; },
      onOpenPreviewUrl: () => {},
    })));
    assert.ok(host.textContent?.includes("后台任务与监听端口查询均失败"));
    assert.equal(host.textContent?.includes("当前没有运行中的子 Agent、后台任务或本地端口"), false);
    assert.ok(!calls.some(([command]) => command.includes("spawn")));

    // 对话后台任务：有任务号才给「停止」，点它只停这一个，停不掉就把原因写出来
    const idle = { runs: [], ports: [], loading: false, error: null, onRefresh: () => {}, onOpenPreviewUrl: () => {} };
    const row = { detail: null, status: "running", isDaemon: false, output: null };
    await act(async()=>root2.render(h(RightPaneTasks, { ...idle, tabId: "tab-1",
      subagents: [{ id: "a1", title: "查代码", detail: null, status: "running", output: null, childStepCount: 0, stopId: "gone" }],
      sessionTasks: [{ ...row, id: "t1", title: "起服务", stopId: "b1" }, { ...row, id: "t2", title: "推断出来的" }],
    })));
    const stop = (title: string) => host.querySelector(`button[aria-label="停止「${title}」"]`) as HTMLButtonElement | null;
    assert.equal(stop("推断出来的"), null);
    await act(async () => stop("起服务")!.click());
    assert.deepEqual(calls.filter(([command]) => command === "chat_channel_stop_task"), [["chat_channel_stop_task", { tabId: "tab-1", taskId: "b1" }]]);
    await act(async () => stop("查代码")!.click());
    assert.ok(host.textContent?.includes("这个任务已经不在了"));

    // 子 Agent 展开看它自己的过程：按派出它的那次调用去读；没有单独记录的家不给展开
    const done = { detail: null, status: "completed", output: null, childStepCount: 0 };
    const subagents = [{ ...done, id: "a1", title: "查代码" }, { ...done, id: "a2", title: "跑测试" }];
    const rowButton = (title: string) => host.querySelector(`[title="${title}"]`)!.closest("button") as HTMLButtonElement;
    await act(async()=>root2.render(h(RightPaneTasks, { ...idle, tabId: "tab-1", subagents, session: { agent: "codex", file: "/s/main.jsonl" } })));
    await act(async () => rowButton("查代码").click());
    assert.ok(host.textContent?.includes("先看目录结构"));
    await act(async () => rowButton("跑测试").click());
    assert.ok(host.textContent?.includes("没有找到它的完整记录"));
    assert.deepEqual(calls.find(([command]) => command === "get_subagent_conversation"), ["get_subagent_conversation", { agent: "codex", filePath: "/s/main.jsonl", callId: "a1" }]);
    await act(async()=>root2.render(h(RightPaneTasks, { ...idle, tabId: "tab-1", subagents, session: { agent: "kimi", file: "/s/main.jsonl" } })));
    assert.equal(rowButton("查代码").disabled, true);
    await act(async()=>root2.unmount());
  } finally {
    dom.window.close();
    for(const [key,descriptor] of restore) { if(descriptor) Object.defineProperty(globalThis,key,descriptor); else Reflect.deleteProperty(globalThis,key); }
  }
});

test("R04 V04A/V04B：分源状态机保留 lastGood、切项目清空旧数据、乱序慢响应自动丢弃", () => {
  const scopeA = normalizeBackgroundScopeKey(["C:/Work/ProjA/.ccode/workspaces/step-1"], ["C:/Work/ProjA", "C:/Work/ProjB"], true);
  const scopeB = normalizeBackgroundScopeKey(["C:/Work/ProjB"], ["C:/Work/ProjA", "C:/Work/ProjB"], true);
  assert.notEqual(scopeA, scopeB);

  let st = createBackgroundTasksSnapshot<{ id: string; projectRoot?: string }, { port: number }>(scopeA);
  const r1 = beginBackgroundTasksRefresh(st, scopeA);
  st = applyBackgroundTasksRefreshResult(r1.next, {
    scopeKey: r1.scopeKey,
    reqSeq: r1.reqSeq,
    now: 1000,
    runsResult: { ok: true, items: [{ id: "run-a1", projectRoot: "C:/Work/ProjA" }] },
    portsResult: { ok: true, items: [{ port: 3000 }] },
  });
  assert.equal(st.runs.items.length, 1);
  assert.equal(st.ports.items.length, 1);

  // 单路任务失败、端口更新：任务保留 lastGood 与时间 1000，端口正常更新为 3001
  const r2 = beginBackgroundTasksRefresh(st, scopeA);
  st = applyBackgroundTasksRefreshResult(r2.next, {
    scopeKey: r2.scopeKey,
    reqSeq: r2.reqSeq,
    now: 2000,
    runsResult: { ok: false, error: "timeout" },
    portsResult: { ok: true, items: [{ port: 3001 }] },
  });
  assert.deepEqual(st.runs.items, [{ id: "run-a1", projectRoot: "C:/Work/ProjA" }]);
  assert.equal(st.runs.lastSuccessAt, 1000);
  assert.equal(st.runs.error, "timeout");
  assert.deepEqual(st.ports.items, [{ port: 3001 }]);
  assert.equal(st.ports.error, null);
  assert.match(summarizeBackgroundTasksError(st.runs, st.ports, "all") ?? "", /后台任务查询失败/);
  assert.equal(
    canShowBackgroundEmptyState({ filter: "tasks", hasVisibleItems: false, loading: false, runs: st.runs, ports: st.ports }),
    false,
    "失败来源即使无可见项也不得判为空列表",
  );

  // 切到项目 B：旧项目 A 缓存立即清空，项目 A 的乱序慢响应不得混入项目 B
  st = syncBackgroundTasksScope(st, scopeB);
  assert.deepEqual(st.runs.items, []);
  assert.deepEqual(st.ports.items, []);
  const afterLateA = applyBackgroundTasksRefreshResult(st, {
    scopeKey: scopeA,
    reqSeq: r2.reqSeq,
    now: 3000,
    runsResult: { ok: true, items: [{ id: "stale-a" }] },
    portsResult: { ok: true, items: [{ port: 9999 }] },
  });
  assert.deepEqual(afterLateA.runs.items, []);

  // 同一项目内 reqSeq 乱序：新请求 #5 已发出，旧请求 #4 迟到响应必须被丢弃
  const bReq1 = beginBackgroundTasksRefresh(st, scopeB);
  const bReq2 = beginBackgroundTasksRefresh(bReq1.next, scopeB);
  st = applyBackgroundTasksRefreshResult(bReq2.next, {
    scopeKey: scopeB,
    reqSeq: bReq2.reqSeq,
    now: 4000,
    runsResult: { ok: true, items: [] },
    portsResult: { ok: true, items: [] },
  });
  assert.equal(
    canShowBackgroundEmptyState({ filter: "all", hasVisibleItems: false, loading: false, runs: st.runs, ports: st.ports }),
    true,
    "仅在双路均真实成功且返回空集时才可显示空态",
  );
  const afterOutOfOrder = applyBackgroundTasksRefreshResult(st, {
    scopeKey: scopeB,
    reqSeq: bReq1.reqSeq,
    now: 4500,
    runsResult: { ok: true, items: [{ id: "old-seq" }] },
    portsResult: { ok: true, items: [] },
  });
  assert.deepEqual(afterOutOfOrder.runs.items, [], "旧 reqSeq 慢响应必须丢弃");

  // filterRunsForScope 不把项目 A 的后台运行混入项目 B
  const scopedRuns = filterRunsForScope(
    [
      { id: "a", projectRoot: "C:/Work/ProjA", cwd: "C:/Work/ProjA" },
      { id: "b", projectRoot: "C:/Work/ProjB", cwd: "C:/Work/ProjB/.ccode/workspaces/s1" },
    ],
    ["C:/Work/ProjB/.ccode/workspaces/s1"],
    true,
  );
  assert.deepEqual(scopedRuns.map((r) => r.id), ["b"]);
});
