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
            export const Row = ({ label, children, extra }) => h("div", null, label, children, extra);`,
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

    // 初始加载只读一次本地指令文件，零额外请求
    assert.deepEqual(invokeCalls, ["get_agent_instructions"]);

    // 编辑 Codex 草稿并切换路径预览：全程零网络/模型调用（V13A），且显示未保存草稿标签
    const agentArea = host.querySelector<HTMLTextAreaElement>("[data-agent-instruction-input]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(
        agentArea,
        "修改分析脚本前先列出输入数据表",
      );
      agentArea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual(invokeCalls, ["get_agent_instructions"], "本地实时预览不发任何后端或模型请求");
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

test("连接页 activePane 与窄屏下拉均接纳 instructions 面板（防止点击「Agent 指令 / 指令」回落首项无响应）", () => {
  const profilesSrc = readFileSync("src/pages/ProfilesPage.tsx", "utf8");
  assert.match(
    profilesSrc,
    /const activePane =\s*pane === "all" \|\| pane === "image" \|\| pane === "instructions" \|\| shownIds\.includes\(pane\)/,
  );
  assert.match(profilesSrc, /\{\s*value:\s*"instructions",\s*label:\s*"Agent 指令"\s*\}/);
});
