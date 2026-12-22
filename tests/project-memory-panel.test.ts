import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { readTurnOnlyProjectRules, sendWithTurnOnlyProjectRules, turnOnlyProjectRuleKey, writeTurnOnlyProjectRules } from "../src/project-memory-lifecycle.ts";

test("本轮例外在两段对话间隔离，失败可重试且并发发送只附带一次", async () => {
  const dom = new JSDOM("", { url: "http://localhost" });
  const restore = ["window", "localStorage", "Event"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.window.localStorage });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: dom.window.Event });
  try {
    const a = turnOnlyProjectRuleKey("/research/project", "codex", "session-a", false);
    const b = turnOnlyProjectRuleKey("/research/project", "codex", "session-b", false);
    const otherProject = turnOnlyProjectRuleKey("/research/copy/project", "codex", "session-a", false);
    const rule = { id: "scope-1", text: "只使用已经核对的日期" };
    writeTurnOnlyProjectRules(a, [rule]);
    const sent: string[] = [];
    const send = async (text: string) => { sent.push(text); return null; };
    await sendWithTurnOnlyProjectRules(b, "B", false, send);
    await sendWithTurnOnlyProjectRules(otherProject, "其他项目", false, send);
    assert.equal(await sendWithTurnOnlyProjectRules(a, "失败后重试", false, async () => "连接断开"), "连接断开");
    assert.deepEqual(readTurnOnlyProjectRules(a), [rule]);

    const waiting = Promise.withResolvers<string | null>();
    const first = sendWithTurnOnlyProjectRules(a, "A 首次成功", false, (text) => { sent.push(text); return waiting.promise; });
    assert.match((await sendWithTurnOnlyProjectRules(a, "同会话并发送", false, send))!, /当前请求/);
    waiting.resolve(null);
    assert.equal(await first, null);
    await sendWithTurnOnlyProjectRules(a, "A 再发", false, send);
    assert.deepEqual(sent, ["B", "其他项目", `【仅本轮项目规则】\n- ${rule.text}\n\nA 首次成功`, "A 再发"]);
    assert.deepEqual(readTurnOnlyProjectRules(a), []);
  } finally {
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test("项目知识：人工修订传版本，作废确认，保存失败不丢编辑", async () => {
  const compiled = await build({ stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/ProjectMemoryPanel'; export {ConfirmDialogHost} from './src/components/ConfirmDialog';`, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"] });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (fn: () => void) => { fn(); return 0; }, cancelAnimationFrame: () => {} })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]); Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const entry = { meta: { id: "m1", createdAt: "t1", goalName: "实验", sourceVersion: "run:1", state: "active", replaces: null, reason: "人工确认" }, text: "旧结论", stalePaths: ["data.csv"] };
  let disk: any = { revision: "v1", legacyText: "旧笔记", entries: [entry], unrecordedSaves: 2, outdatedSavesTruncated: false,
    outdatedSaves: [{ paths: ["manuscript/draft.md"], decidedAt: "2026-12-01T00:00:00Z", versionId: "", changes: [{ before: "只收 2015 年后", now: "只收 2018 年后" }, { before: "不收会议论文", now: null }] }] };
  const calls: any[] = []; let fail = true;
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "project_memory_read") return disk;
    assert.equal(command, "project_memory_update"); calls.push(args);
    assert.equal(args.path, "/project");
    if (fail) throw new Error("项目知识已被修改，请重新读取后再确认");
    if (args.action === "replace") disk = { ...disk, revision: "v2", entries: [{ ...entry, meta: { ...entry.meta, state: "superseded" } }, { ...entry, meta: { ...entry.meta, id: "m2", replaces: "m1" }, text: args.text, stalePaths: [] }] };
    else disk = { ...disk, revision: "v3", entries: disk.entries.map((e: any) => e.meta.id === args.id ? { ...e, meta: { ...e.meta, state: "revoked" } } : e) };
    return disk;
  } } });
  const mod = { exports: {} as Record<string, any> }; new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Panel, ConfirmDialogHost } = mod.exports;
  const host = dom.window.document.getElementById("root")!; const root = createRoot(host);
  const button = (name: string) => [...dom.window.document.querySelectorAll("button")].find((b) => b.textContent === name)!;
  const input = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    const proto = element.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value); element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(h("div", null, h(Panel, { projectPath: "/project" }), h(ConfirmDialogHost))));
    // 面板默认折叠（摘要给有效条数），先点开再进条目操作
    await act(async () => [...dom.window.document.querySelectorAll("button")].find((b) => b.textContent!.includes("项目长期知识"))!.click());
    assert.match(host.textContent!, /来源已变化/);
    assert.match(host.textContent!, /保存时用的是旧规则.*manuscript\/draft\.md · 2026-12-01 保存/);
    assert.match(host.textContent!, /当时：只收 2015 年后 → 现在：只收 2018 年后/);
    assert.match(host.textContent!, /当时：不收会议论文 → 现在：已撤回/);
    assert.match(host.textContent!, /另有 2 份成果保存时没有记录规则，无法判断/);
    await act(async () => button("修订 / 重新确认").click());
    await input(host.querySelector("textarea")!, "新结论"); await input(host.querySelector("input")!, "复算后确认");
    await act(async () => button("确认替代旧结论").click());
    assert.match(host.textContent!, /已被修改/); assert.equal(host.querySelector("textarea")!.value, "新结论");
    assert.equal(calls[0].expectedRevision, "v1"); assert.equal(calls[0].id, "m1");
    fail = false; await act(async () => button("确认替代旧结论").click());
    await input(host.querySelector("input")!, "结论不再适用");
    await act(async () => button("作废").click());
    const before = calls.length; await act(async () => button("取消").click()); assert.equal(calls.length, before);
    await act(async () => button("作废").click());
    const confirm = [...dom.window.document.querySelectorAll("button")].find((b) => b.textContent === "确定" || b.textContent === "确认");
    assert.ok(confirm); await act(async () => confirm.click());
    assert.equal(calls.at(-1).action, "revoke"); assert.equal(calls.at(-1).expectedRevision, "v2");
  } finally { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of restore) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } }
});

test("项目知识：新增时依据选填默认人工直接录入；非科研模式隐藏提升到研究档案", async () => {
  const compiled = await build({ stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/ProjectMemoryPanel';`, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"] });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]); Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const entry = { meta: { id: "m1", createdAt: "t1", goalName: "架构", sourceVersion: null, state: "active", replaces: null, reason: "人工直接录入" }, text: "只用 Postgres", stalePaths: [] };
  let disk = { revision: "v1", legacyText: "", entries: [entry] };
  const calls: any[] = [];
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "project_memory_read") return disk;
    if (command === "project_memory_for_ai") return { included: disk.entries.length, omitted: 0, stale: 0, omittedIds: [], lines: disk.entries.map((e: any) => e.text) };
    if (command === "project_memory_update") {
      calls.push(args);
      disk = { ...disk, revision: "v2", entries: [...disk.entries, { ...entry, meta: { ...entry.meta, id: "m2", reason: args.reason }, text: args.text }] };
      return disk;
    }
    throw new Error(`Unexpected IPC: ${command}`);
  } } });
  const mod = { exports: {} as Record<string, any> }; new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Panel } = mod.exports;
  const host = dom.window.document.getElementById("root")!; const root = createRoot(host);
  try {
    await act(async () => root.render(h(Panel, { projectPath: "/repo", workMode: "coding" })));
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent!.includes("项目长期知识"))!.click());
    assert.ok(!host.textContent!.includes("提升到研究档案"), "编程模式不展示研究档案提升按钮");

    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "API 统一走 v2");
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const addBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "确认新增")!;
    assert.equal(addBtn.disabled, false, "新增结论无需强填依据即可提交");
    await act(async () => addBtn.click());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, "add");
    assert.equal(calls[0].reason, "人工直接录入");
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const [key, descriptor] of restore) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});

test("R10 (V10A/V10B)：待确认提议、冲突并排三选一、6000 字省略明细与撤回影响提示", async () => {
  const compiled = await build({
    stdin: {
      contents: `
        export {createElement, act} from 'react';
        export {createRoot} from 'react-dom/client';
        export {default as Panel} from './src/components/ProjectMemoryPanel';
        export {default as ProjectInjectionPanel} from './src/components/ProjectInjectionPanel';
        export * as lifecycle from './src/project-memory-lifecycle';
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
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  let disk: any = {
    revision: "abcdef1234567890",
    legacyText: "",
    historyBackupsCount: 2,
    entries: [
      {
        meta: {
          id: "m-keep",
          createdAt: "2026-12-16T10:00:00Z",
          goalName: "已定",
          sourceVersion: "chat:turn-3",
          state: "active",
          replaces: null,
          reason: "人工确认",
        },
        text: "测试时长口径 → 至少 24 小时",
        stalePaths: [],
      },
      {
        meta: {
          id: "m-omitted",
          createdAt: "2026-12-16T09:00:00Z",
          goalName: "人工维护",
          sourceVersion: null,
          state: "active",
          replaces: null,
          reason: "早期备注",
        },
        text: "补充记录：低温电解液黏度实验仅作附录对照",
        stalePaths: [],
      },
    ],
    candidates: [
      {
        id: "mc-conflict",
        createdAt: "2026-12-16T11:00:00Z",
        updatedAt: "2026-12-16T11:00:00Z",
        text: "测试时长口径 → 放宽至 10 小时",
        goalName: "已定",
        scope: "project",
        sourceLabel: "当前对话",
        sourceVersion: "chat:turn-8",
        status: "pending",
        conflict: {
          targetKind: "memory",
          targetId: "m-keep",
          existingText: "测试时长口径 → 至少 24 小时",
          existingSource: "项目长期知识（已定 · chat:turn-3）",
        },
        affectedArtifacts: ["papers/included.json"],
      },
    ],
  };

  const resolvedCalls: any[] = [];
  let savedInjection: { mode: string; template: string } | null = null;
  let backupTpl: string | null = "旧自定义背景模板：{{课题主题}}";
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: any) => {
        if (command === "project_memory_read") return disk;
        if (command === "project_memory_for_ai") {
          return {
            revision: disk.revision,
            included: 1,
            omitted: 1,
            stale: 0,
            omittedIds: ["m-omitted"],
            omittedItems: [
              {
                id: "m-omitted",
                goalName: "人工维护",
                preview: "补充记录：低温电解液黏度实验仅作附录对照",
              },
            ],
            lines: ["已定：测试时长口径 → 至少 24 小时（来源版本：chat:turn-3）"],
          };
        }
        if (command === "project_memory_resolve_candidate") {
          resolvedCalls.push(args.input);
          disk = { ...disk, revision: "fedcba0987654321", candidates: [] };
          return {
            document: disk,
            candidate: { id: args.input.candidateId, status: "turn_only" },
            turnOnlyText:
              args.input.resolution === "this_turn_only" ? args.input.editedText : null,
            updatedRules: null,
            affectedArtifacts: ["papers/included.json"],
          };
        }
        if (command === "read_project_config") {
          return {
            config: {
              topic: "HER",
              settings: ["只写中文"],
              sessionInjectionMode: savedInjection?.mode ?? "auto",
              sessionInjectionTemplate: savedInjection?.template ?? "",
            },
            warnings: [],
          };
        }
        if (command === "project_get_session_injection_backup") return backupTpl;
        if (command === "project_set_session_injection") {
          savedInjection = { mode: args.mode, template: args.template };
          return null;
        }
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, Panel, ProjectInjectionPanel, lifecycle } =
    mod.exports;

  // 纯逻辑核验：off 模式下六类对话通道均不自动附带项目记忆，显式定时步骤目标不受影响
  for (const ch of [
    "normal_session",
    "main_chat",
    "aside_chat",
    "relay_handoff",
    "independent_review",
    "project_assistant",
  ] as const) {
    assert.equal(lifecycle.channelAutoAttachesProjectMemory(ch, "off"), false, ch);
  }
  assert.equal(lifecycle.channelAutoAttachesProjectMemory("scheduled_goal", "off"), true);
  assert.equal(
    lifecycle.evaluateLockedRulesBudget(["规则".repeat(2400)]).overBudget,
    true,
  );

  let turnOnlyReceived = "";
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(
          "div",
          null,
          h(Panel, {
            projectPath: "/project-a",
            defaultOpen: true,
            onTurnOnlyDecision: (txt: string) => {
              turnOnlyReceived = txt;
            },
          }),
          h(ProjectInjectionPanel, {
            projectPath: "/project-a",
            projectName: "HER综述",
            defaultOpen: true,
          }),
        ),
      ),
    );

    const text = host.textContent!;
    assert.match(text, /v-abcdef12/, "显示当前知识短版本号");
    assert.match(text, /chat:turn-3/, "显示已确认条目来源版本");
    assert.match(text, /已省略条目：补充记录：低温电解液黏度实验仅作附录对照/, "6000 字截取列出被省略的具体条目");
    assert.match(text, /新提议（存在冲突）/, "冲突候选并排展示现有决定与新提议");
    assert.match(text, /papers\/included\.json/, "提示可能受影响的已验收成果位置");

    const turnOnlyBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "仅本轮例外",
    )!;
    await act(async () => turnOnlyBtn.click());
    assert.equal(resolvedCalls.length, 1);
    assert.equal(resolvedCalls[0].resolution, "this_turn_only");
    assert.equal(resolvedCalls[0].expectedRevision, "abcdef1234567890");
    assert.equal(turnOnlyReceived, "测试时长口径 → 放宽至 10 小时");

    // 验证自定义模板备份可一键恢复，且明确区分三类附带来源边界
    assert.match(host.textContent!, /CLI 自行读取目录规则/);
    const restoreBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "恢复上次自定义模板",
    )!;
    await act(async () => restoreBtn.click());
    assert.deepEqual(savedInjection, {
      mode: "custom",
      template: "旧自定义背景模板：{{课题主题}}",
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
