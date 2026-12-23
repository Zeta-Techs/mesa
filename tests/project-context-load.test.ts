import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import type { MainChatRuntimeCapabilityDto } from "../src/main-chat-capability.ts";
import {
  renderProjectContextPack,
  renderSessionInjection,
} from "../src/project-context.ts";

/** 三态分派是「对话注入」的行为中枢（off→空串 / custom→模板 / 空模板回落自动 /
 *  config 读失败回落自动 / goal 包免疫）。真实链路经 @tauri-apps invoke，
 * 这里照 pipeline-start.test.ts 的口径用 esbuild 桩替换 invoke 逐分支钉住——
 * 纯函数测试替代不了这层（改丢一个 !isGoal 会让 off 连开工任务书一起杀掉且全绿上线）。 */

interface HostState {
  config: Record<string, unknown>;
  failConfig: boolean;
  failMemory: boolean;
  profile: string;
  pinnedSkillsText: string;
  pinnedSkillsError: string | null;
  staleCount: number;
  projects: Record<string, unknown>[];
  workspaces: Record<string, unknown>[];
  calls: { cmd: string; args: Record<string, unknown> }[];
}

const state: HostState = {
  config: {},
  failConfig: false,
  failMemory: false,
  profile: "",
  pinnedSkillsText: "",
  pinnedSkillsError: null,
  staleCount: 0,
  projects: [],
  workspaces: [],
  calls: [],
};

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    topic: "镁硫电池",
    settings: ["只写中文"],
    rulesOwned: true,
    workMode: "research",
    steps: [],
    protectedPaths: [],
    skills: [],
    ...overrides,
  };
}

async function bundleLoader(): Promise<{
  loadProjectContextPack: (input: Record<string, unknown>) => Promise<string>;
  loadProjectContextPackDetailed: (input: Record<string, unknown>) => Promise<{
    text: string;
    memoryLoadError: string | null;
    lockedRulesWarning: string | null;
    crossProjectBlocked?: boolean;
    crossProjectBlockReason?: string | null;
    staleMemoryCount?: number;
  }>;
  loadLaunchPackForTurn: (input: Record<string, unknown>) => Promise<string>;
  createMainChatSessionBinding: typeof import("../src/main-chat-capability.ts").createMainChatSessionBinding;
  explainAgentSwitchCapabilityDiff: typeof import("../src/main-chat-capability.ts").explainAgentSwitchCapabilityDiff;
  transitionMainChatLifecycle: typeof import("../src/main-chat-capability.ts").transitionMainChatLifecycle;
}> {
  const bundle = await build({
    stdin: {
      contents: `
        export {loadProjectContextPack, loadProjectContextPackDetailed, loadLaunchPackForTurn} from './src/project-context-load';
        export {createMainChatSessionBinding, explainAgentSwitchCapabilityDiff, transitionMainChatLifecycle} from './src/main-chat-capability';
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    plugins: [
      {
        name: "injection-load-host",
        setup(b) {
          const stubs: Record<string, string> = {
            "@tauri-apps/api/core":
              "export const invoke = async (cmd, args) => globalThis.__injectionLoadHost.invoke(cmd, args);",
          };
          b.onResolve({ filter: /.*/ }, (args) =>
            args.path in stubs
              ? { path: args.path, namespace: "injection-load-stub" }
              : undefined,
          );
          b.onLoad(
            { filter: /.*/, namespace: "injection-load-stub" },
            (args) => ({
              contents: stubs[args.path],
              loader: "js",
            }),
          );
        },
      },
    ],
  });
  const compiled = { exports: {} as Record<string, unknown> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  return compiled.exports as unknown as Awaited<ReturnType<typeof bundleLoader>>;
}

const host = {
  invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
    state.calls.push({ cmd, args });
    switch (cmd) {
      case "read_project_config": {
        if (state.failConfig) throw new Error("读不到档案卡");
        return { config: state.config, warnings: [] };
      }
      case "list_dir":
        return [
          { name: "papers", isDir: true },
          { name: "README.md", isDir: false },
        ];
      case "read_project_memory":
        if (state.failMemory) throw new Error("项目知识条目损坏");
        return "记忆内容";
      case "project_memory_for_ai":
        return { text: "记忆内容", included: 1, stale: state.staleCount, omitted: 0 };
      case "research_profile_context":
        return state.profile;
      case "project_pinned_skills_context":
        if (state.pinnedSkillsError) throw new Error(state.pinnedSkillsError);
        return state.pinnedSkillsText;
      case "read_project_status":
        return { accepted: [] };
      case "task_list":
        return [];
      case "list_projects":
        return state.projects;
      case "list_workspaces":
        return state.workspaces;
      case "get_agent_instructions":
        return null;
      default:
        throw new Error(`桩未覆盖的命令：${cmd}`);
    }
  },
};
(globalThis as Record<string, unknown>).__injectionLoadHost = host;

const LOAD_INPUT = {
  name: "综述流程测试",
  path: "/tmp/综述流程测试",
  workMode: "research",
};

test("off mode returns empty pack for sessions", async () => {
  const { loadProjectContextPack } = await bundleLoader();
  state.failConfig = false;
  state.config = baseConfig({ sessionInjectionMode: "off" });
  assert.equal(
    await loadProjectContextPack({ ...LOAD_INPUT, kind: "session" }),
    "",
  );
});

test("off mode never silences goal packs", async () => {
  const { loadProjectContextPack } = await bundleLoader();
  state.config = baseConfig({ sessionInjectionMode: "off" });
  const goalPack = await loadProjectContextPack({
    ...LOAD_INPUT,
    kind: "goal",
    goal: "写综述",
    writeReview: true,
  });
  assert.match(goalPack, /当前目标：/);
  assert.match(goalPack, /验收再写回/);
});

// 加载器按 hotkeys.IS_WINDOWS 决定要不要补「本机 Python（Windows）」一节；期望值照同一判定算，Windows CI 上才对得上
const LOADER_IS_WINDOWS =
  typeof navigator !== "undefined" && (navigator.platform || "").startsWith("Win");

test("custom mode renders the template with live data", async () => {
  const { loadProjectContextPack } = await bundleLoader();
  const template = "{{课题主题}}\n\n{{项目规则}}\n\n先给结论。";
  state.config = baseConfig({
    sessionInjectionMode: "custom",
    sessionInjectionTemplate: template,
  });
  const pack = await loadProjectContextPack({
    ...LOAD_INPUT,
    kind: "session",
  });
  assert.equal(
    pack,
    renderSessionInjection(template, {
      name: LOAD_INPUT.name,
      path: LOAD_INPUT.path,
      workMode: "research",
      topic: "镁硫电池",
      settings: ["只写中文"],
      rulesOwned: true,
      topLevel: [
        { name: "papers", isDir: true },
        { name: "README.md", isDir: false },
      ],
      kind: "session",
      memory: "记忆内容",
      isWindows: LOADER_IS_WINDOWS,
    }),
  );
  assert.match(pack, /先给结论。/);
});

test("custom mode with empty template falls open to the auto pack", async () => {
  const { loadProjectContextPack } = await bundleLoader();
  state.config = baseConfig({
    sessionInjectionMode: "custom",
    sessionInjectionTemplate: "   ",
  });
  const pack = await loadProjectContextPack({
    ...LOAD_INPUT,
    kind: "session",
  });
  assert.equal(
    pack,
    renderProjectContextPack({
      name: LOAD_INPUT.name,
      path: LOAD_INPUT.path,
      workMode: "research",
      topic: "镁硫电池",
      settings: ["只写中文"],
      rulesOwned: true,
      topLevel: [
        { name: "papers", isDir: true },
        { name: "README.md", isDir: false },
      ],
      kind: "session",
      memory: "记忆内容",
      isWindows: LOADER_IS_WINDOWS,
    }),
  );
});

test("config read failure keeps the auto pack for sessions", async () => {
  const { loadProjectContextPack } = await bundleLoader();
  state.failConfig = true;
  const pack = await loadProjectContextPack({
    ...LOAD_INPUT,
    kind: "session",
  });
  state.failConfig = false;
  // 读不到档案卡：三态未知，按 auto 走现状（短包），不能变成不注入
  assert.match(pack, /你正在项目「综述流程测试」中工作/);
});

test("research profile reaches session and goal packs as its own section after project knowledge", async () => {
  const { loadProjectContextPack } = await bundleLoader();
  state.config = baseConfig();
  state.profile = "研究者档案（跨项目，人工确认；是这位研究者的偏好与历史，不是本项目的事实依据）：\n- 写作偏好：段首先给结论";
  try {
    for (const kind of ["session", "goal"] as const) {
      const pack = await loadProjectContextPack({ ...LOAD_INPUT, kind, goal: kind === "goal" ? "写综述" : undefined });
      assert.match(pack, /项目长期知识（[^\n]*）：\n记忆内容\n\n研究者档案（跨项目/, kind);
    }
    // 设置里关掉（后端给空串）：不出现
    state.profile = "";
    assert.doesNotMatch(await loadProjectContextPack({ ...LOAD_INPUT, kind: "session" }), /研究者档案/);
  } finally {
    state.profile = "";
  }
});

test("R10 (V10B)：项目知识读取失败绝不静默伪装为空记忆，超长锁定规则提前给出预算警告", async () => {
  const { loadProjectContextPackDetailed } = await bundleLoader();
  state.config = baseConfig({ settings: ["硬性规则".repeat(1200)] });
  state.failMemory = true;
  try {
    const detailed = await loadProjectContextPackDetailed({
      ...LOAD_INPUT,
      kind: "session",
    });
    assert.match(detailed.memoryLoadError ?? "", /项目知识条目损坏/);
    assert.match(detailed.text, /项目长期知识读取失败（未按「无记忆」处理/);
    assert.match(detailed.lockedRulesWarning ?? "", /已超出单次建议预算/);
  } finally {
    state.failMemory = false;
  }
});

function sampleCap(
  overrides: Partial<MainChatRuntimeCapabilityDto> & {
    mode?: "system_append" | "first_message" | "cli_managed" | "unverified";
    modeLabel?: string;
    singlePathId?: string;
    wireAcceptedAs?: string;
  } = {},
): MainChatRuntimeCapabilityDto {
  const mode = overrides.mode ?? "system_append";
  const modeLabel =
    overrides.modeLabel ??
    (mode === "system_append"
      ? "系统级追加"
      : mode === "first_message"
        ? "随首条消息附带"
        : mode === "cli_managed"
          ? "由 CLI 管理"
          : "尚未验证");
  return {
    agentId: overrides.agentId ?? "claude-code",
    profileId: overrides.profileId ?? "p-claude-api",
    accountType: overrides.accountType ?? "api",
    cliInstalled: overrides.cliInstalled ?? true,
    cliVersion: overrides.cliVersion ?? "2.1.330",
    projectIdentity:
      overrides.projectIdentity !== undefined
        ? overrides.projectIdentity
        : {
            projectId: "proj-her-001",
            canonicalRoot: "/tmp/综述流程测试",
            projectName: "综述流程测试",
          },
    instructionDelivery: overrides.instructionDelivery ?? {
      agent: overrides.agentId ?? "claude-code",
      pathKind: "new_chat",
      mode,
      modeLabel,
      singlePathId: overrides.singlePathId ?? "claude_native_stream_json",
      cliManagedFiles: [],
      requiresTerminalNotice: null,
      mesaSentLayer: mode === "system_append" ? "CLI --append-system-prompt" : "首条用户消息前缀",
      wireAcceptedAs:
        overrides.wireAcceptedAs ??
        (mode === "system_append" ? "system 角色追加段" : "user 首轮消息"),
      complianceNote: "按通道核实",
      strictBlocked: false,
      strictBlockReason: null,
    },
    builtinToolState: overrides.builtinToolState ?? "loaded_mcp",
    builtinToolLabel: overrides.builtinToolLabel ?? "已加载内置只读与提议工具",
    builtinToolDetail: overrides.builtinToolDetail ?? "经临时 0600 --mcp-config 零污染挂载",
    backgroundFreshness: overrides.backgroundFreshness ?? "fresh",
    backgroundDetail: overrides.backgroundDetail ?? "项目规则与有效长期知识（2 条）处于最新状态",
    staleMemoryCount: overrides.staleMemoryCount ?? 0,
    notProvidedItems: overrides.notProvidedItems ?? ["未点名论文全文默认不上传"],
    classifierModelCalls: 0,
  };
}

test("R47 (V47A)：换 Agent 可解释材料与指令层级变化；新建、恢复与失败重试保留相同项目身份且零隐形分类模型", async () => {
  const {
    createMainChatSessionBinding,
    explainAgentSwitchCapabilityDiff,
    transitionMainChatLifecycle,
  } = await bundleLoader();
  const claudeCap = sampleCap();
  const codexCap = sampleCap({
    agentId: "codex",
    profileId: "p-codex",
    accountType: "official",
    mode: "first_message",
    singlePathId: "codex_app_server",
    wireAcceptedAs: "Codex 首轮 turn 用户输入（保留内建 base_instructions）",
    builtinToolDetail: "经 -c mcp_servers.mesa 零污染挂载",
  });

  const diff = explainAgentSwitchCapabilityDiff(claudeCap, codexCap);
  assert.equal(diff.sameProjectIdentity, true);
  assert.equal(diff.instructionChanged, true);
  assert.match(diff.instructionLayerExplanation, /系统级追加.*变为.*随首条消息附带/);
  assert.equal(diff.requiresResendOrHandoff, true);
  assert.equal(diff.classifierModelCalls, 0);

  // 新建 → 首问失败 → 重试 → 成功 → 恢复：全程锁定同一 projectIdentity 且 0 隐形分类调用
  let binding = createMainChatSessionBinding({
    projectIdentity: claudeCap.projectIdentity,
    agentId: "claude-code",
    profileId: "p-claude-api",
    phase: "new",
  });
  assert.equal(binding.firstTurnDeliveryState, "pending");
  assert.equal(binding.backgroundClaimedEffective, false);
  assert.equal(binding.classifierModelCalls, 0);

  binding = transitionMainChatLifecycle(binding, {
    type: "first_turn_failed",
    reason: "网关连接超时",
  });
  assert.equal(binding.phase, "first_turn_failed");
  assert.equal(binding.firstTurnDeliveryState, "failed");
  assert.equal(binding.backgroundClaimedEffective, false);
  assert.equal(binding.toolsClaimedEffective, false);
  assert.deepEqual(binding.projectIdentity, claudeCap.projectIdentity);

  binding = transitionMainChatLifecycle(binding, { type: "retry_first_turn" });
  assert.equal(binding.phase, "new");
  assert.equal(binding.firstTurnDeliveryState, "pending");
  assert.deepEqual(binding.projectIdentity, claudeCap.projectIdentity);
  assert.equal(binding.classifierModelCalls, 0);

  binding = transitionMainChatLifecycle(binding, {
    type: "first_turn_succeeded",
    capability: claudeCap,
  });
  assert.equal(binding.firstTurnDeliveryState, "confirmed");
  assert.equal(binding.backgroundClaimedEffective, true);
  assert.equal(binding.toolsClaimedEffective, true);

  const resumed = transitionMainChatLifecycle(binding, {
    type: "resume",
    capability: codexCap,
  });
  assert.equal(resumed.phase, "resumed");
  assert.deepEqual(resumed.projectIdentity, claudeCap.projectIdentity);
  assert.equal(resumed.classifierModelCalls, 0);
});

test("R47 (V47B)：缺工具、未知通道、过期背景、首问失败或换连接绝不虚报生效，跨项目切换绝不串带原项目背景", async () => {
  const {
    loadProjectContextPackDetailed,
    createMainChatSessionBinding,
    transitionMainChatLifecycle,
  } = await bundleLoader();
  state.config = baseConfig();

  // 1. 缺 mesa_helper 工具：即使首问发送成功，toolsClaimedEffective 也必须保持 false
  const missingHelperCap = sampleCap({
    builtinToolState: "missing_helper",
    builtinToolLabel: "缺少内置工具程序（已回落纯文本）",
    builtinToolDetail: "未检测到随包 mesa_helper",
  });
  let s = createMainChatSessionBinding({
    projectIdentity: missingHelperCap.projectIdentity,
    agentId: "claude-code",
    profileId: "p-claude-api",
  });
  s = transitionMainChatLifecycle(s, {
    type: "first_turn_succeeded",
    capability: missingHelperCap,
  });
  assert.equal(s.toolsClaimedEffective, false);

  // 2. 未知通道 + 过期记忆：instructionClaimedEffective 与 toolsClaimedEffective 均为 false，且记录被排除的过期记忆数
  const unknownStaleCap = sampleCap({
    agentId: "kimi",
    mode: "unverified",
    builtinToolState: "unknown_channel",
    builtinToolLabel: "通道未验证（未加载内置工具）",
    backgroundFreshness: "stale_items_excluded",
    staleMemoryCount: 2,
  });
  s = transitionMainChatLifecycle(s, {
    type: "first_turn_succeeded",
    capability: unknownStaleCap,
  });
  assert.equal(s.instructionClaimedEffective, false);
  assert.equal(s.toolsClaimedEffective, false);
  assert.equal(s.excludedStaleMemoryCount, 2);

  // 3. 换连接：前一条连接的生效标记立即失效，绝不冒充新连接已生效
  const activeBinding = transitionMainChatLifecycle(
    createMainChatSessionBinding({
      projectIdentity: sampleCap().projectIdentity,
      agentId: "claude-code",
      profileId: "p-claude-api",
    }),
    { type: "first_turn_succeeded", capability: sampleCap() },
  );
  assert.equal(activeBinding.backgroundClaimedEffective, true);
  assert.equal(activeBinding.toolsClaimedEffective, true);

  const switched = transitionMainChatLifecycle(activeBinding, {
    type: "switch_connection",
    agentId: "codex",
    profileId: "p-codex",
  });
  assert.equal(switched.firstTurnDeliveryState, "pending");
  assert.equal(switched.backgroundClaimedEffective, false);
  assert.equal(switched.toolsClaimedEffective, false);
  assert.equal(switched.instructionClaimedEffective, false);

  // 4. 跨项目切换隔离：会话绑定项目 A 时向项目 B 请求上下文包，0 读取项目 B 且返回空串与阻断标记
  state.calls.length = 0;
  const blocked = await loadProjectContextPackDetailed({
    name: "别的课题B",
    path: "/tmp/别的课题B",
    workMode: "research",
    kind: "session",
    expectedProjectRoot: "/tmp/综述流程测试",
    reuseKey: "project-main:/tmp/综述流程测试",
  });
  assert.equal(blocked.crossProjectBlocked, true);
  assert.equal(blocked.text, "");
  assert.equal(state.calls.length, 0, "跨项目守卫应在读取任何项目配置前直接阻断");

  // 同项目正常加载并如实携带过期记忆条数
  state.staleCount = 3;
  try {
    const sameProj = await loadProjectContextPackDetailed({
      ...LOAD_INPUT,
      kind: "session",
      expectedProjectRoot: "/tmp/综述流程测试",
    });
    assert.equal(sameProj.crossProjectBlocked, false);
    assert.equal(sameProj.staleMemoryCount, 3);
  } finally {
    state.staleCount = 0;
  }
});

test("R47 UI (V47A / V47B)：发送前预览展示真实指令落点、内置工具状态、未提供项与 0 隐形分类调用，换 Agent 后即时刷新", async () => {
  const capByAgent: Record<string, MainChatRuntimeCapabilityDto> = {
    "claude-code": sampleCap(),
    codex: sampleCap({
      agentId: "codex",
      mode: "first_message",
      builtinToolState: "missing_helper",
      builtinToolLabel: "缺少内置工具程序（已回落纯文本）",
      builtinToolDetail: "未检测到随包 mesa_helper，已回落精简文本说明",
      backgroundFreshness: "stale_items_excluded",
      backgroundDetail: "已纳入有效知识 1 条；另有 2 条因来源文件变更已移出有效结论",
      staleMemoryCount: 2,
      notProvidedItems: ["2 条来源变更的过期记忆未作为有效结论注入", "内置实时 MCP 工具未提供"],
    }),
  };

  const prevHost = (globalThis as Record<string, unknown>).__r47PreviewHost;
  (globalThis as Record<string, unknown>).__r47PreviewHost = {
    invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "inspect_main_chat_runtime_capability") {
        const input = (args.input ?? {}) as { agentId?: string };
        return capByAgent[input.agentId ?? "claude-code"] ?? capByAgent["claude-code"];
      }
      if (cmd === "get_agent_instructions") {
        return { personalDefault: "回答用中文", personalUpdatedAt: 1, agents: {}, connections: {} };
      }
      if (cmd === "read_project_config") {
        return { config: baseConfig(), warnings: [] };
      }
      if (cmd === "list_dir") return [];
      if (cmd === "read_project_memory") return "有效知识";
      if (cmd === "project_memory_for_ai") {
        return { text: "有效知识", included: 1, stale: 0, omitted: 0 };
      }
      if (cmd === "research_profile_context") return "";
      if (cmd === "read_project_status") return { accepted: [] };
      if (cmd === "run_list") return [];
      return null;
    },
  };

  const bundle = await build({
    stdin: {
      contents: `export { default as PreSendContextPreview } from "./src/components/PreSendContextPreview";`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
    plugins: [
      {
        name: "r47-preview-stub",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, (args) => ({
            path: args.path,
            namespace: "r47-stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "r47-stub" }, () => ({
            contents: `export const invoke = (cmd, args) => globalThis.__r47PreviewHost.invoke(cmd, args);`,
            loader: "js",
          }));
        },
      },
    ],
  });

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    navigator: g.navigator,
    HTMLElement: g.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.window = dom.window;
  g.document = dom.window.document;
  Object.defineProperty(g, "navigator", { value: dom.window.navigator, configurable: true });
  g.HTMLElement = dom.window.HTMLElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const mod = { exports: {} as Record<string, unknown> };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(
      createRequire(import.meta.url),
      mod,
      mod.exports,
    );
    const PreSendContextPreview = mod.exports.PreSendContextPreview as React.ComponentType<
      Record<string, unknown>
    >;
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    const baseProps = {
      open: true,
      onClose: () => {},
      recipientLabel: "Claude Code",
      projectRoot: "/tmp/综述流程测试",
      cwd: "/tmp/综述流程测试",
      agentId: "claude-code",
      tone: "discuss",
      isFirstTurn: true,
      draftText: "总结今天进展",
      annotations: [],
      linkedSessions: [],
      attachments: [],
      hasStashedDraft: false,
      quarantinedCrossProjectItems: [],
      enabledSkillsCount: 0,
      enabledMcpsCount: 0,
    };

    await act(async () => {
      root.render(React.createElement(PreSendContextPreview, baseProps));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const strip1 = container.querySelector('[data-main-chat-capability-strip="1"]');
    assert.ok(strip1, "应渲染真实运行能力条");
    assert.match(strip1!.textContent ?? "", /指令落点：系统级追加/);
    assert.match(strip1!.textContent ?? "", /已加载内置只读与提议工具/);
    assert.match(strip1!.textContent ?? "", /隐形分类模型请求：0/);

    await act(async () => {
      root.render(
        React.createElement(PreSendContextPreview, {
          ...baseProps,
          recipientLabel: "Codex",
          agentId: "codex",
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const strip2 = container.querySelector('[data-main-chat-capability-strip="1"]');
    assert.match(strip2!.textContent ?? "", /指令落点：随首条消息附带/);
    assert.match(strip2!.textContent ?? "", /缺少内置工具程序（已回落纯文本）/);
    assert.match(strip2!.textContent ?? "", /2 条来源变更的过期记忆未作为有效结论注入/);
    assert.match(strip2!.textContent ?? "", /换 Agent 变化：.*系统级追加.*变为.*随首条消息附带/);

    await act(async () => {
      root.unmount();
    });
  } finally {
    g.window = saved.window;
    g.document = saved.document;
    if (saved.navigator !== undefined) {
      Object.defineProperty(g, "navigator", { value: saved.navigator, configurable: true });
    }
    g.HTMLElement = saved.HTMLElement;
    g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
    (globalThis as Record<string, unknown>).__r47PreviewHost = prevHost;
    dom.window.close();
  }
});

test("A15 普通项目会话与目标包接入已核验的项目固定技能，快照损坏时阻断目标并告警禁止回退全局技能", async () => {
  const { loadProjectContextPackDetailed } = await bundleLoader();
  state.failConfig = false;
  state.failMemory = false;
  state.config = baseConfig({ sessionInjectionMode: "auto" });
  state.pinnedSkillsError = null;
  state.pinnedSkillsText =
    "## 本次执行的项目固定技能\n\n- 技能 `weekly-audit`，版本 `abc123`，路径 \".ccode/local/pinned-skills/weekly-audit/SKILL.md\"";
  try {
    const ok = await loadProjectContextPackDetailed({ ...LOAD_INPUT, kind: "session" });
    assert.match(ok.text, /本次执行的项目固定技能/);
    assert.match(ok.text, /\.ccode\/local\/pinned-skills\/weekly-audit\/SKILL\.md/);
    assert.equal(ok.lockedRulesWarning, null);

    // 快照损坏：目标包直接抛错阻断；普通会话显式告警且明确禁止回退同名全局技能
    state.pinnedSkillsText = "";
    state.pinnedSkillsError = "固定技能「weekly-audit」：项目锁定的技能快照已变化，请到技能页重新核对版本";
    await assert.rejects(
      () => loadProjectContextPackDetailed({ ...LOAD_INPUT, kind: "goal", goal: "巡检" }),
      /项目锁定的技能快照已变化/,
    );
    const blocked = await loadProjectContextPackDetailed({ ...LOAD_INPUT, kind: "session" });
    assert.match(blocked.text, /项目固定技能校验受阻/);
    assert.match(blocked.text, /禁止回退同名全局技能/);
    assert.match(blocked.lockedRulesWarning ?? "", /项目锁定的技能快照已变化/);
  } finally {
    state.pinnedSkillsText = "";
    state.pinnedSkillsError = null;
  }
});

test("开了同步且全局指令里确实是当前内容才不附带；问不到或对不上照旧附带", async () => {
  const { loadLaunchPackForTurn } = await bundleLoader();
  const original = host.invoke;
  let covers: boolean | Error = true;
  let syncGlobal = true;
  const asked: Record<string, unknown>[] = [];
  host.invoke = async (cmd, args = {}) => {
    if (cmd === "get_agent_instructions") {
      return {
        personalDefault: "回答用中文",
        personalUpdatedAt: 1,
        agents: {
          codex: { agent: "codex", inheritPersonal: true, requireSystemLevel: false, body: "先跑测试", activeVersionId: null, updatedAt: 1, versions: [], syncGlobal },
        },
        connections: { "p-add": { profileId: "p-add", mode: "append", body: "只用公开术语", updatedAt: 1 } },
      };
    }
    if (cmd === "instruction_sync_covers") {
      asked.push(args);
      if (covers instanceof Error) throw covers;
      return covers;
    }
    return original(cmd, args);
  };
  const pack = (profileId: string) =>
    loadLaunchPackForTurn({ cwd: "/not/a/project", agentId: "codex", profileId, native: true, cliVersion: "0.180.0" });
  try {
    assert.doesNotMatch(await pack("p1"), /回答用中文|先跑测试/);
    assert.deepEqual(asked, [{ agent: "codex", profileId: "p1" }]);
    const appended = await pack("p-add");
    assert.match(appended, /只用公开术语/);
    assert.doesNotMatch(appended, /回答用中文/);

    covers = false;
    assert.match(await pack("p1"), /回答用中文\n\n先跑测试/);
    covers = new Error("读不到");
    assert.match(await pack("p1"), /回答用中文/);

    syncGlobal = false;
    asked.length = 0;
    assert.match(await pack("p1"), /回答用中文/);
    assert.deepEqual(asked, [], "没开同步不多问一次");
  } finally {
    host.invoke = original;
  }
});

test("B09 从项目子目录、嵌套独立子项目与已登记工作树打开普通会话仍加载所属项目固定技能，兄弟前缀目录绝不误匹配", async () => {
  const { loadLaunchPackForTurn } = await bundleLoader();
  state.failConfig = false;
  state.failMemory = false;
  state.config = baseConfig({ sessionInjectionMode: "off" });
  state.pinnedSkillsError = null;
  state.pinnedSkillsText = "## 本次执行的项目固定技能\n\n- 技能 `pinned-b09`";
  state.projects = [
    { id: "p-outer", name: "外层项目", path: "/demo/project", workMode: "research" },
    { id: "p-inner", name: "内层独立项目", path: "/demo/project/nested-proj", workMode: "research" },
  ];
  state.workspaces = [
    { id: "ws-1", name: "draft", repoPath: "/demo/project", worktreePath: "/work/demo", status: "active" },
  ];
  try {
    // 1. 项目子目录 /demo/project/sub -> 归属 /demo/project，workDir 保持项目根
    state.calls.length = 0;
    const subPack = await loadLaunchPackForTurn({ cwd: "/demo/project/sub", agentId: "codex", native: true });
    assert.match(subPack, /pinned-b09/);
    assert.deepEqual(
      state.calls.find((c) => c.cmd === "project_pinned_skills_context")?.args,
      { projectRoot: "/demo/project", workDir: "/demo/project" },
    );

    // 2. 嵌套独立子项目的子目录 -> 取最深祖先 /demo/project/nested-proj
    state.calls.length = 0;
    const nestedPack = await loadLaunchPackForTurn({ cwd: "/demo/project/nested-proj/src", agentId: "codex", native: true });
    assert.match(nestedPack, /pinned-b09/);
    assert.deepEqual(
      state.calls.find((c) => c.cmd === "project_pinned_skills_context")?.args,
      { projectRoot: "/demo/project/nested-proj", workDir: "/demo/project/nested-proj" },
    );

    // 3. 已登记工作树及其子目录 -> 归属 /demo/project，workDir 指向工作树根 /work/demo
    state.calls.length = 0;
    const wtPack = await loadLaunchPackForTurn({ cwd: "/work/demo/manuscript", agentId: "codex", native: true });
    assert.match(wtPack, /pinned-b09/);
    assert.deepEqual(
      state.calls.find((c) => c.cmd === "project_pinned_skills_context")?.args,
      { projectRoot: "/demo/project", workDir: "/work/demo" },
    );

    // 4. 兄弟前缀目录 /demo/project2 -> 绝不误命中 /demo/project
    state.calls.length = 0;
    const siblingPack = await loadLaunchPackForTurn({ cwd: "/demo/project2", agentId: "codex", native: true });
    assert.equal(siblingPack, "");
    assert.equal(state.calls.filter((c) => c.cmd === "project_pinned_skills_context").length, 0);
  } finally {
    state.pinnedSkillsText = "";
    state.projects = [];
    state.workspaces = [];
  }
});
