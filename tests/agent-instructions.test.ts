import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  buildLocalInstructionPreview,
  classifyInstructionDelivery,
  detectInstructionPrivilegeOverreach,
  diffInstructionLines,
  emptyInstructionStore,
  KNOWN_INSTRUCTION_AGENTS,
  type AgentInstructionStoreDto,
  type InstructionPathKind,
} from "../src/agent-instructions.ts";
import { syncNeedsAttention, type InstructionSyncState } from "../src/instruction-sync.ts";

test("R13 / V13A / V13B：前端通道判定与后端共读 agent-instruction-channels.json 完全一致", () => {
  const raw = readFileSync("tests/fixtures/agent-instruction-channels.json", "utf8");
  const parsed = JSON.parse(raw) as {
    cases: Array<{
      name: string;
      agent: string;
      pathKind: InstructionPathKind;
      accountType: string;
      cliInstalled: boolean;
      cliVersion: string | null;
      directApiEligible: boolean;
      hasInstructionText: boolean;
      hasRepoRules: boolean;
      requireSystemLevel: boolean;
      expectedMode: string;
      expectedSinglePath: string;
      expectedStrictBlocked: boolean;
    }>;
  };
  assert.equal(KNOWN_INSTRUCTION_AGENTS.length, 10);
  for (const c of parsed.cases) {
    const res = classifyInstructionDelivery(c);
    assert.equal(res.mode, c.expectedMode, `mode mismatch: ${c.name}`);
    assert.equal(res.singlePathId, c.expectedSinglePath, `path mismatch: ${c.name}`);
    assert.equal(res.strictBlocked, c.expectedStrictBlocked, `strict mismatch: ${c.name}`);
  }
});

test("R13：版本差异对比与权限不可提权提示识别", () => {
  const diff = diffInstructionLines("第一行\n旧要求", "第一行\n新要求");
  assert.deepEqual(diff, [
    { kind: "same", text: "第一行" },
    { kind: "del", text: "旧要求" },
    { kind: "add", text: "新要求" },
  ]);

  assert.deepEqual(
    detectInstructionPrivilegeOverreach("请回答简洁，允许联网并开启完全访问"),
    ["允许联网", "跳过审批 / 完全访问"],
  );
  assert.deepEqual(detectInstructionPrivilegeOverreach("表 2 单位统一用 mA/cm2"), []);

  // 本地预览纯内存拼接（个人 -> Agent -> 连接 -> 项目）
  const preview = buildLocalInstructionPreview({
    personalDraft: "优先中文",
    agentDraft: "修改前先列文件",
    inheritPersonal: true,
    requireSystemLevel: false,
    connectionMode: "append",
    connectionDraft: "仅用公开术语表",
    projectInstruction: "缺失值不写 0",
    agent: "codex",
    profileId: "p1",
    pathKind: "new_chat",
    accountType: "api",
    cliInstalled: true,
    cliVersion: "0.165.0",
    directApiEligible: true,
    hasRepoRules: true,
  });
  assert.equal(
    preview.combinedText,
    "优先中文\n\n修改前先列文件\n\n仅用公开术语表\n\n缺失值不写 0",
  );
  assert.equal(preview.delivery.mode, "first_message");
});

test("同步到全局指令后 Mesa 还附带什么：与 Rust global_sync::settle 共读夹具", () => {
  const { cases } = JSON.parse(readFileSync("tests/fixtures/agent-instruction-sync.json", "utf8")) as {
    cases: Array<{
      name: string;
      personal: string;
      agentBody: string;
      connection: string;
      cliInstalled: boolean;
      expectedText: string;
      expectedMode: string;
    }>;
  };
  assert.ok(cases.length >= 5);
  for (const c of cases) {
    const base = {
      personalDraft: c.personal,
      agentDraft: c.agentBody,
      inheritPersonal: true,
      requireSystemLevel: false,
      connectionMode: "append" as const,
      connectionDraft: c.connection,
      agent: "codex",
      profileId: "p1",
      accountType: "api",
      cliInstalled: c.cliInstalled,
      cliVersion: "0.180.0",
      directApiEligible: true,
      hasRepoRules: false,
      syncedGlobally: true,
    };
    const preview = buildLocalInstructionPreview({ ...base, pathKind: "new_chat" });
    assert.equal(preview.combinedText, c.expectedText, c.name);
    assert.equal(preview.delivery.mode, c.expectedMode, c.name);
    // 项目助手不读那份文件，内容一字不少
    assert.equal(
      buildLocalInstructionPreview({ ...base, pathKind: "headless_inspect" }).combinedText,
      [c.personal, c.agentBody, c.connection].filter(Boolean).join("\n\n"),
      c.name,
    );
  }
});

test("全局指令同步的状态与字段：前端类型和 global_sync.rs 逐个对上", () => {
  const rust = readFileSync("src-tauri/src/agent_instructions/global_sync.rs", "utf8");
  const ts = readFileSync("src/instruction-sync.ts", "utf8");
  const snake = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  const rustEnum = (name: string) =>
    [...new RegExp(`pub enum ${name} \\{([\\s\\S]*?)\\n\\}`).exec(rust)![1]!.matchAll(/^    (\w+),/gm)].map((m) => snake(m[1]!));
  const tsUnion = (name: string) =>
    [...new RegExp(`export type ${name} =([\\s\\S]*?);`).exec(ts)![1]!.matchAll(/"(\w+)"/g)].map((m) => m[1]!);

  const states = rustEnum("InstructionSyncState");
  assert.equal(states.length, 7);
  assert.deepEqual(tsUnion("InstructionSyncState"), states);
  assert.deepEqual(tsUnion("InstructionSyncKeep"), rustEnum("SyncKeep"));
  assert.deepEqual(
    states.filter((s) => syncNeedsAttention(s as InstructionSyncState)),
    ["pending", "edited", "removed", "broken"],
  );

  const rustFields = [
    .../pub struct InstructionSyncStatusDto \{([\s\S]*?)\n\}/.exec(rust)![1]!.matchAll(/^    pub (\w+):/gm),
  ].map((m) => camel(m[1]!));
  const tsFields = [
    .../export interface InstructionSyncStatusDto \{([\s\S]*?)\n\}/.exec(ts)![1]!.matchAll(/^  (\w+):/gm),
  ].map((m) => m[1]!);
  assert.deepEqual(tsFields, rustFields);
});

const uiBundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react';
      export {createRoot} from 'react-dom/client';
      export {AgentInstructionEditorPanel} from './src/components/AgentInstructionEditorPanel';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
  plugins: [
    {
      name: "agent-instruction-stubs",
      setup(builder) {
        const stubs: Record<string, string> = {
          "../store": `export const useAppStore = (sel) => sel(window.__instHost.state);
            useAppStore.getState = () => window.__instHost.state;`,
          "../toast": `export const toast = (msg, tone) => window.__instHost.toasts.push({ msg, tone });`,
          "../quick-chat-launch": `export const openQuickChat = async (prompt, profile) => { window.__instHost.trials.push({ prompt, profile }); };`,
          "./AgentIcon": "export default () => null;",
          // 设置页排版积木会带进整个 store；这里只留结构，按钮与内容照常渲染
          "./SettingsPrimitives": `import { createElement as h } from "react";
            export const Card = ({ title, action, children }) => h("section", null, title, action, children);
            export const Row = ({ label, hint, children, extra }) => h("div", null, label, h("p", null, hint), children, extra);`,
          "@tauri-apps/api/core": `export const invoke = (cmd, args) => window.__instHost.invoke(cmd, args);`,
        };
        builder.onResolve({ filter: /.*/ }, (args) =>
          args.path in stubs ? { path: args.path, namespace: "stub" } : undefined,
        );
        builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
          contents: stubs[args.path],
          loader: "js",
        }));
      },
    },
  ],
});

test("R13 UI（V13A / V13B）：修改 Agent A 不影响 B、本地预览零网络计费、草稿不当已生效、严格系统级不支持时阻止试跑", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  let persisted: AgentInstructionStoreDto = emptyInstructionStore();
  persisted.agents["claude-code"] = {
    agent: "claude-code",
    inheritPersonal: true,
    requireSystemLevel: false,
    body: "Claude 原始学术规范",
    activeVersionId: "v-cc-1",
    updatedAt: 1,
    versions: [{ id: "v-cc-1", label: "版本 1", body: "Claude 原始学术规范", createdAt: 1 }],
    syncGlobal: false,
  };

  const invokeCalls: string[] = [];
  const toasts: Array<{ msg: string; tone: string }> = [];
  const trials: Array<{ prompt: string; profile: { id: string } }> = [];

  (dom.window as unknown as Record<string, unknown>).__instHost = {
    state: {
      projects: [{ path: "/tmp/her", name: "HER 课题" }],
      gateways: [{ id: "gw-1", name: "测试网关", noAuth: false }],
    },
    toasts,
    trials,
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      invokeCalls.push(cmd);
      if (cmd === "get_agent_instructions") {
        return structuredClone(persisted);
      }
      if (cmd === "save_agent_instruction") {
        const agent = String(args?.agent);
        const body = String(args?.body ?? "");
        const prev = persisted.agents[agent]!;
        const vid = `v-${prev.versions.length + 1}`;
        const updated = {
          ...prev,
          body,
          inheritPersonal: Boolean(args?.inheritPersonal),
          requireSystemLevel: Boolean(args?.requireSystemLevel),
          activeVersionId: vid,
          updatedAt: Date.now(),
          versions: [...prev.versions, { id: vid, label: `版本 ${prev.versions.length + 1}`, body, createdAt: Date.now() }],
        };
        persisted.agents[agent] = updated;
        return structuredClone(updated);
      }
      if (cmd === "save_connection_instruction") {
        return {
          profileId: String(args?.profileId),
          mode: String(args?.mode),
          body: String(args?.body ?? ""),
          updatedAt: Date.now(),
        };
      }
      if (cmd === "save_personal_instruction") {
        persisted.personalDefault = String(args?.body ?? "");
        return structuredClone(persisted);
      }
      if (cmd === "reset_agent_instruction_prev") {
        const rec = persisted.agents[String(args?.agent)]!;
        const target = rec.versions.find((v) => v.id === args?.targetVersionId)!;
        persisted.agents[rec.agent] = { ...rec, body: target.body, activeVersionId: target.id };
        return structuredClone(persisted.agents[rec.agent]);
      }
      if (cmd === "get_instruction_sync_status") return [];
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  };

  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement, act, createRoot, AgentInstructionEditorPanel } = compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(
        createElement(AgentInstructionEditorPanel, {
          initialAgent: "codex",
          agents: [
            { id: "claude-code", binaryPath: "/bin/claude", version: "2.1.330" },
            { id: "codex", binaryPath: "/bin/codex", version: "0.165.0" },
          ],
          profiles: [
            { id: "p-cx", agent: "codex", name: "OpenAI API", accountType: "api", gatewayId: "gw-1", models: ["gpt-5"], hasKey: true },
            { id: "p-cc", agent: "claude-code", name: "Claude API", accountType: "api", gatewayId: "gw-1", models: ["claude-sonnet-4"], hasKey: true },
          ],
          projects: [{ path: "/tmp/her", name: "HER 课题" }],
        }),
      );
    });

    const pickAgent = async (label: string) => {
      await act(async () => {
        host.querySelector<HTMLButtonElement>("[data-instruction-agent-select] button")!.click();
      });
      const option = [...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
        (el) => el.textContent?.startsWith(label),
      );
      assert.ok(option, `下拉里有 ${label}`);
      await act(async () => option.click());
    };

    // 初始加载只读一次本地指令和各家全局指令文件，零额外请求
    const LOCAL_READS = ["get_agent_instructions", "get_instruction_sync_status"];
    assert.deepEqual([...invokeCalls].sort(), LOCAL_READS);

    // 编辑 Codex 草稿并切换路径预览：全程零网络/模型调用（V13A），且显示未保存草稿标签
    const agentArea = host.querySelector<HTMLTextAreaElement>("[data-agent-instruction-input]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(
        agentArea,
        "修改分析脚本前先列出输入数据表",
      );
      agentArea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual([...invokeCalls].sort(), LOCAL_READS, "本地实时预览不发任何后端或模型请求");
    assert.ok(host.querySelector("[data-unsaved-draft-badge]"));

    // 默认只露两个输入框和「保存」：设置与预览都收着
    assert.equal(host.querySelectorAll("textarea").length, 2);
    assert.equal(host.querySelector("[data-strict-system-toggle]"), null);
    assert.equal(host.querySelector("[data-combined-preview-text]"), null);
    const toggleFold = async (mark: string) => {
      await act(async () => {
        host.querySelector<HTMLButtonElement>(`[data-instruction-fold="${mark}"]`)!.click();
      });
    };
    await toggleFold("check");
    assert.match(host.querySelector("[data-combined-preview-text]")!.textContent!, /修改分析脚本前先列出输入数据表/);

    // 没保存就切到别家再切回来，草稿还在
    await pickAgent("Claude Code");
    await pickAgent("Codex");
    assert.equal(
      host.querySelector<HTMLTextAreaElement>("[data-agent-instruction-input]")!.value,
      "修改分析脚本前先列出输入数据表",
    );

    // V13B：未保存草稿不能当作已生效系统指令试跑
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-run-sample-trial]")!.click();
    });
    assert.equal(trials.length, 0, "未保存草稿阻止直接试跑");

    // 共用那段和别家的草稿一起存：写完共用再切去写 Codex，不会漏掉一份
    const sharedArea = host.querySelector<HTMLTextAreaElement>("[data-personal-instruction-input]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(
        sharedArea,
        "回答优先用中文",
      );
      sharedArea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await pickAgent("Claude Code");

    // 保存 Codex 版本后，切到 Claude Code 验证 Claude 原指令纹丝未动（修改 A 不影响 B）
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-save-instruction-btn]")!.click();
    });
    assert.equal(persisted.personalDefault, "回答优先用中文");
    assert.equal(persisted.agents.codex!.body, "修改分析脚本前先列出输入数据表");
    assert.equal(persisted.agents["claude-code"]!.versions.length, 1, "没改过的 Claude 不多出版本");
    assert.equal(host.querySelector("[data-unsaved-draft-badge]"), null);
    assert.equal(host.querySelector<HTMLButtonElement>("[data-save-instruction-btn]")!.disabled, true);
    assert.equal(
      host.querySelector<HTMLTextAreaElement>("[data-agent-instruction-input]")!.value,
      "Claude 原始学术规范",
    );

    // 切回 Codex 开启「严格要求系统级投递」：普通对话仅支持随首条消息附带，立即出现阻断警告并禁用试跑（V13B）
    await pickAgent("Codex");
    await toggleFold("more");
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-strict-system-toggle] button")!.click();
    });
    assert.match(host.querySelector('[data-fold-summary="more"]')!.textContent!, /只按系统级发送/);
    assert.ok(host.querySelector("[data-strict-block-alert]"), "严格系统级不支持时显式告警阻断");
    assert.equal(
      host.querySelector<HTMLButtonElement>("[data-run-sample-trial]")!.disabled,
      true,
    );
    // 场景只影响预览：Codex API 直连的只读场景支持系统级，但新开对话仍会被拦，提示与试跑不放行
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-instruction-scene] button")!.click();
    });
    const scenes = [...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    assert.equal(scenes.length, 4);
    await act(async () => scenes.find((el) => el.textContent?.startsWith("项目助手"))!.click());
    assert.equal(
      host.querySelector("[data-delivery-mode]")!.getAttribute("data-delivery-mode"),
      "system_append",
    );
    assert.ok(host.querySelector("[data-strict-block-alert]"));
    assert.equal(host.querySelector<HTMLButtonElement>("[data-run-sample-trial]")!.disabled, true);

    // 没带项目和角色时不逐层列来源（R14）
    assert.equal(host.querySelector("[data-instruction-layer-preview]"), null);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="预览角色职责"]')!.click();
    });
    await act(async () =>
      [...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((el) => el.textContent?.startsWith("主表与单位整理"))!
        .click(),
    );
    assert.ok(host.querySelector("[data-instruction-layer-preview]"));
    assert.ok(host.querySelector("[data-effective-runtime-scope]"));

    // 提示里直接关掉，不用去找开关
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-strict-off]")!.click();
    });
    assert.equal(host.querySelector("[data-strict-block-alert]"), null);
    assert.equal(host.querySelector<HTMLButtonElement>("[data-run-sample-trial]")!.disabled, false);

    // 再存一版后，默认就对着前一版，点一下恢复
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(
        agentArea,
        "第二版",
      );
      agentArea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-save-instruction-btn]")!.click();
    });
    await toggleFold("versions");
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-restore-version-btn]")!.click();
    });
    assert.equal(agentArea.value, "修改分析脚本前先列出输入数据表");
    assert.equal(host.querySelector("[data-unsaved-draft-badge]"), null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("同步到全局指令 UI：显示原有内容、保存时才写、别处改过让用户选、和只按系统级发送互斥", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const store = emptyInstructionStore();
  store.personalDefault = "回答用中文";
  const status = {
    agent: "codex",
    state: "off",
    path: "~/.codex/AGENTS.md",
    fileExists: true,
    ownText: "我自己写的规则",
    blockText: null as string | null,
    message: null as string | null,
    notes: [] as string[],
  };
  const writes: Array<[string, Record<string, unknown> | undefined]> = [];
  const toasts: Array<{ msg: string; tone: string }> = [];
  let failSync = false;
  (dom.window as unknown as Record<string, unknown>).__instHost = {
    state: { projects: [], gateways: [] },
    toasts,
    trials: [],
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      const rec = store.agents.codex!;
      if (cmd === "get_agent_instructions") return structuredClone(store);
      if (cmd === "get_instruction_sync_status") {
        return [
          { ...status },
          { ...status, agent: "cursor", state: "unsupported", path: null, ownText: "", message: "Cursor 只能在它自己的设置里改" },
        ];
      }
      if (cmd === "instruction_sync_covers") return rec.syncGlobal && status.state === "synced";
      writes.push([cmd, args]);
      if (cmd === "save_agent_instruction") {
        rec.body = String(args?.body);
        return structuredClone(rec);
      }
      if (cmd === "set_instruction_sync") {
        if (failSync) throw new Error("磁盘只读");
        rec.syncGlobal = Boolean(args?.enabled);
        status.state = rec.syncGlobal ? "synced" : "off";
        return structuredClone(rec);
      }
      if (cmd === "resolve_instruction_sync") {
        if (args?.keep === "file") rec.body = status.blockText ?? "";
        status.state = "synced";
        return structuredClone(rec);
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  };

  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement, act, createRoot, AgentInstructionEditorPanel } = compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const click = (sel: string) =>
    act(async () => host.querySelector<HTMLButtonElement>(sel)!.click());
  const refocus = () => act(async () => void dom.window.dispatchEvent(new dom.window.Event("focus")));
  const type = (text: string) =>
    act(async () => {
      const area = host.querySelector<HTMLTextAreaElement>("[data-agent-instruction-input]")!;
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
      area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });

  try {
    await act(async () => {
      root.render(
        createElement(AgentInstructionEditorPanel, {
          initialAgent: "codex",
          agents: [{ id: "codex", binaryPath: "/bin/codex", version: "0.180.0" }],
          profiles: [
            { id: "p-cx", agent: "codex", name: "OpenAI API", accountType: "api", models: ["gpt-5"], hasKey: true },
          ],
          projects: [],
        }),
      );
    });

    // 没开同步也直接看得到这家原有的全局指令，不用展开
    assert.match(host.querySelector("[data-own-global-instruction]")!.textContent!, /我自己写的规则/);
    assert.equal(host.querySelector("[data-instruction-sync-notice]"), null);

    // 拨开关只是草稿，保存时先存正文再写文件；没写成就留着没保存的开关
    await type("先跑测试");
    await click('[data-instruction-fold="more"]');
    await click("[data-sync-global-toggle] button");
    assert.deepEqual(writes, []);
    assert.equal(host.querySelector<HTMLButtonElement>("[data-strict-system-toggle] button")!.disabled, true);
    failSync = true;
    await click("[data-save-instruction-btn]");
    assert.match(toasts.at(-1)!.msg, /磁盘只读/);
    assert.ok(host.querySelector("[data-unsaved-draft-badge]"));
    failSync = false;
    writes.length = 0;
    await click("[data-save-instruction-btn]");
    assert.deepEqual(writes, [["set_instruction_sync", { agent: "codex", enabled: true }]], "正文上次已存，不再多一版");
    assert.equal(host.querySelector("[data-unsaved-draft-badge]"), null);

    // 已经写进去的内容，预览里说清由 CLI 自己读、Mesa 不重复附带
    await click('[data-instruction-fold="check"]');
    assert.equal(host.querySelector("[data-delivery-mode]")!.getAttribute("data-delivery-mode"), "cli_managed");
    assert.match(host.querySelector("[data-delivery-mode]")!.textContent!, /不重复附带/);
    assert.equal(host.querySelector("[data-combined-preview-text]")!.textContent, "回答用中文\n\n先跑测试");

    // 去 Codex App 改过再切回来：提示在折叠外面，选了才动
    status.state = "edited";
    status.blockText = "在 App 里改的";
    await refocus();
    assert.equal(
      host.querySelector("[data-instruction-sync-notice]")!.getAttribute("data-instruction-sync-notice"),
      "edited",
    );
    assert.match(host.querySelector("[data-instruction-sync-notice]")!.textContent!, /\+ 在 App 里改的/);
    writes.length = 0;
    await click('[data-sync-keep="file"]');
    assert.deepEqual(writes, [["resolve_instruction_sync", { agent: "codex", keep: "file" }]]);
    assert.equal(
      host.querySelector<HTMLTextAreaElement>("[data-agent-instruction-input]")!.value,
      "在 App 里改的",
    );
    assert.equal(host.querySelector("[data-instruction-sync-notice]"), null);

    // 关掉：先撤文件里的，再存正文
    await type("关掉时顺手改的");
    await click("[data-sync-global-toggle] button");
    writes.length = 0;
    await click("[data-save-instruction-btn]");
    assert.deepEqual(writes.map(([cmd]) => cmd), ["set_instruction_sync", "save_agent_instruction"]);

    // 没有可写文件的一家：开关不能点，说明原因
    await click("[data-instruction-agent-select] button");
    await act(async () =>
      [...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((el) => el.textContent?.startsWith("Cursor"))!
        .click(),
    );
    assert.equal(host.querySelector<HTMLButtonElement>("[data-sync-global-toggle] button")!.disabled, true);
    assert.match(host.textContent!, /Cursor 只能在它自己的设置里改/);
    assert.equal(host.querySelector("[data-own-global-instruction]"), null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("连接页 activePane 与窄屏下拉均接纳 instructions 面板（防止点击「Agent 指令 / 指令」回落首项无响应）", () => {
  const profilesSrc = readFileSync("src/pages/ProfilesPage.tsx", "utf8");
  assert.match(
    profilesSrc,
    /const activePane =\s*pane === "all" \|\| pane === "image" \|\| pane === "instructions" \|\| shownIds\.includes\(pane\)/,
  );
  assert.match(profilesSrc, /\{\s*value:\s*"instructions",\s*label:\s*"Agent 指令"\s*\}/);
});
