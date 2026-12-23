import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  clearComposerDraft,
  readComposerDraft,
  writeComposerDraft,
} from "../src/composer-drafts.ts";
import type { McpServerDto, ProjectDto, SkillDto } from "../src/types.ts";

interface InvokeRecord {
  cmd: string;
  args: Record<string, unknown>;
}

async function bundleToolLibraryHarness(
  invokeImpl: (cmd: string, args: Record<string, unknown>) => unknown,
) {
  const calls: InvokeRecord[] = [];
  const bundle = await build({
    stdin: {
      contents: `
        export * from "./src/tool-library";
        export { default as ToolLibraryHeaderBar } from "./src/components/ToolLibraryHeaderBar";
        export { default as InsertMenuItems } from "./src/components/InsertMenuItems";
      `,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    loader: { ".svg": "text" },
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
    plugins: [
      {
        name: "stub-tauri-core",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
            path: "tauri-core",
            namespace: "stub",
          }));
          b.onLoad({ filter: /^tauri-core$/, namespace: "stub" }, () => ({
            contents: `module.exports = { invoke: globalThis.__TEST_TOOL_LIB_INVOKE__ };`,
            loader: "js",
          }));
        },
      },
    ],
  });

  (globalThis as Record<string, unknown>).__TEST_TOOL_LIB_INVOKE__ = async (
    cmd: string,
    args: Record<string, unknown> = {},
  ) => {
    calls.push({ cmd, args });
    return invokeImpl(cmd, args);
  };

  const mod = { exports: {} as Record<string, any> };
  const req = createRequire(import.meta.url);
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(
    req,
    mod,
    mod.exports,
  );
  return { exports: mod.exports, calls };
}

function makeSkill(
  name: string,
  apps: Record<string, boolean>,
  extra: Partial<SkillDto> = {},
): SkillDto {
  return {
    id: `sk-${name}`,
    name,
    description: `${name} 描述`,
    source: "builtin",
    apps,
    appModes: { "claude-code": "symlink" },
    staleCopies: [],
    ...extra,
  } as unknown as SkillDto;
}

function makeMcp(
  name: string,
  enabled: boolean,
  apps: Record<string, boolean>,
  extra: Partial<McpServerDto> = {},
): McpServerDto {
  return {
    id: `mcp-${name}`,
    name,
    enabled,
    origin: "ccode",
    kind: "stdio",
    command: "/usr/local/bin/npx",
    args: ["-y", `@modelcontextprotocol/server-${name}`],
    cwd: "",
    env: [],
    url: "",
    headers: [],
    apps,
    lastCheck: {
      ok: true,
      at: new Date(1_760_000_000_000 - 60_000).toISOString(),
      latencyMs: 42,
      error: null,
    },
    readonly: false,
    ...extra,
  } as unknown as McpServerDto;
}

test("R18 (V18A)：修好依赖回原输入位置并保留草稿，运行中会话凭加载回执显示可用", async () => {
  const nowMs = 1_760_000_000_000;
  let mcpEnabled = true;
  let missingPath = true;
  let waitingForCatalog: Promise<SkillDto[]> | null = null;

  const catalogSkills = [makeSkill("lit-review", { "claude-code": true })];
  const getCatalogMcps = () => [
    makeMcp("zotero-bridge", mcpEnabled, { "claude-code": true }),
    makeMcp("consensus-search", true, { "claude-code": true }),
  ];

  const { exports: lib } = await bundleToolLibraryHarness((cmd) => {
    if (cmd === "list_skills") return waitingForCatalog ?? catalogSkills;
    if (cmd === "list_mcp_servers") return getCatalogMcps();
    if (cmd === "mcp_distribution_status") {
      return {
        "mcp-zotero-bridge": { "claude-code": "ok" },
        "mcp-consensus-search": { "claude-code": "ok" },
      };
    }
    if (cmd === "mcp_command_path_status") {
      return {
        "mcp-zotero-bridge": "ok",
        "mcp-consensus-search": missingPath ? "missing" : "ok",
      };
    }
    return null;
  });

  lib.resetToolLibrarySharedFilter();
  lib.setToolFixReturnContext(null);

  // 1) 关闭总开关前 zotero-bridge 在可调用列表；关闭后（即使 apps["claude-code"] 仍为 true）立即退出可调用列表
  const loadedAtSessionStart = { skillIds: [], mcpIds: ["mcp-zotero-bridge", "mcp-consensus-search"] };
  const beforeOff = lib.classifySessionTools({
    agentId: "claude-code",
    sessionRunning: true,
    skills: catalogSkills,
    mcps: getCatalogMcps(),
    loadedAtSessionStart,
    nowMs,
  });
  assert.deepEqual(
    beforeOff.callableMcps.map((m: any) => m.mcp.name),
    ["zotero-bridge", "consensus-search"],
  );

  mcpEnabled = false;
  const afterOff = lib.classifySessionTools({
    agentId: "claude-code",
    sessionRunning: true,
    skills: catalogSkills,
    mcps: getCatalogMcps(),
    loadedAtSessionStart,
    nowMs,
  });
  assert.deepEqual(
    afterOff.callableMcps.map((m: any) => m.mcp.name),
    ["consensus-search"],
    "关闭服务总开关后必须立即从可调用项移除",
  );

  // 2) JSDOM 端到端验证：聊天运行中会话 -> 发现 consensus-search 缺命令路径 -> 点「去修复」跳工具库 ->
  //    保留输入框文字、光标选区与附件 -> 修好后点「返回刚才的对话」回到原处 -> 无回执时仍显示未核实。
  mcpEnabled = true;
  missingPath = true;

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevCustomEvent = globalThis.CustomEvent;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const draftKey = "session:r18-v18a-chat";
  const initialDraftText = "请检索近三年 HER 催化剂稳定性对比数据";
  const initialAttachments = ["C:/proj/figures/fig1.png", "C:/proj/tables/summary.csv"];
  writeComposerDraft(draftKey, {
    text: initialDraftText,
    paths: initialAttachments,
    selection: { start: 6, end: 13 },
  });

  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    let currentPage: "terminal" | "skills" | "mcp" = "terminal";
    lib.registerToolLibraryPageNavigator((p: "terminal" | "skills" | "mcp") => {
      currentPage = p;
    });

    let returnedEventDetail: any = null;
    dom.window.addEventListener("ccode:tool-fix-returned", (ev: Event) => {
      returnedEventDetail = (ev as CustomEvent).detail;
    });
    const sampleProjects: ProjectDto[] = [
      { name: "HER 综述", path: "C:/proj" } as ProjectDto,
    ];

    const liveContext = {
      agentId: "claude-code",
      cwd: "C:/proj",
      running: true,
      isReadOnly: false,
      draftKey,
      getSnapshot: () => ({
        text: initialDraftText,
        selectionStart: 6,
        selectionEnd: 13,
        attachmentPaths: initialAttachments,
      }),
    };

    const firstCatalog = Promise.withResolvers<SkillDto[]>();
    waitingForCatalog = firstCatalog.promise;
    await act(async () => {
      root.render(
        React.createElement(
          "ul",
          null,
          React.createElement(lib.InsertMenuItems, {
            skills: catalogSkills,
            mcps: getCatalogMcps(),
            liveContext,
            onSkill: () => {},
            onMcp: () => {},
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.match(container.textContent ?? "", /正在核对会话工具/);
    assert.equal(container.querySelector("[data-callable-skill],[data-callable-mcp]"), null);
    await act(async () => firstCatalog.resolve(catalogSkills));
    waitingForCatalog = null;

    assert.equal(
      container.querySelector('[data-callable-mcp="zotero-bridge"]'),
      null,
      "配置正常但缺少会话回执时不能显示为当前可用",
    );
    assert.match(container.querySelector('[data-unverified-session-tools="1"]')?.textContent ?? "", /zotero-bridge/);
    const mcpReceipt = lib.classifySessionTools({
      agentId: "claude-code",
      sessionRunning: true,
      skills: catalogSkills,
      mcps: getCatalogMcps(),
      mcpStartup: { "zotero-bridge": "ready", "consensus-search": "failed" },
    });
    assert.deepEqual(mcpReceipt.callableMcps.map((item: any) => item.mcp.name), ["zotero-bridge"]);
    assert.deepEqual(mcpReceipt.unavailableItems.map((item: any) => item.reasonKind), ["runtime_start_failed"]);
    assert.equal(mcpReceipt.callableSkills.length, 0);
    assert.equal(
      container.querySelector('[data-callable-mcp="consensus-search"]'),
      null,
      "缺路径的 consensus-search 不得列在可调用项",
    );
    const unavailableSection = container.querySelector('[data-unavailable-tools="1"]');
    assert.ok(unavailableSection);
    assert.match(unavailableSection.textContent ?? "", /consensus-search.*启动命令路径不存在/);

    // 点击「去修复」跳到工具库 MCP 页
    const fixBtn = Array.from(unavailableSection.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("去修复"),
    );
    assert.ok(fixBtn, "缺项工具应提供「去修复」直达按钮");
    await act(async () => {
      fixBtn.click();
    });

    assert.equal(currentPage, "mcp", "点「去修复」应切到工具库 MCP 页");
    assert.equal(
      lib.getToolLibrarySharedFilter().query,
      "consensus-search",
      "工具库共用搜索词应自动定位到待修工具",
    );

    // 渲染工具库顶栏：展示返回横幅（注明保留原文字、光标与 2 个附件）并支持技能/MCP 页签互切
    await act(async () => {
      root.render(
        React.createElement(lib.ToolLibraryHeaderBar, {
          activeTab: "mcp",
          projects: sampleProjects,
          onSwitchTab: (tab: "skills" | "mcp") => {
            currentPage = tab;
          },
        }),
      );
    });

    const banner = container.querySelector('[data-tool-fix-return-banner="1"]');
    assert.ok(banner, "工具库顶栏应展示返回刚才对话的横幅");
    assert.match(banner.textContent ?? "", /consensus-search/);
    assert.match(banner.textContent ?? "", /2 个附件已完整保留/);

    // 在工具库修好命令路径，并点击「返回刚才的对话」
    missingPath = false;
    const returnBtn = Array.from(banner.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("返回刚才的对话"),
    );
    assert.ok(returnBtn);
    await act(async () => {
      returnBtn.click();
    });

    assert.equal(currentPage, "terminal", "点击返回刚才的对话应回到聊天页");
    assert.ok(returnedEventDetail, "应派发回到原输入选区的事件");
    assert.equal(returnedEventDetail.draftKey, draftKey);
    assert.equal(returnedEventDetail.selectionStart, 6);
    assert.equal(returnedEventDetail.selectionEnd, 13);

    const restoredDraft = readComposerDraft(draftKey);
    assert.ok(restoredDraft, "原对话草稿不得丢失");
    assert.equal(restoredDraft.text, initialDraftText);
    assert.deepEqual(restoredDraft.selection, { start: 6, end: 13 });
    assert.deepEqual(restoredDraft.paths, initialAttachments);

    // 回到运行中的会话再次打开菜单：刚修好的 consensus-search 必须先列在「待重新加载会话后生效」，不得提前冒充可用！
    await act(async () => {
      root.render(
        React.createElement(
          "ul",
          null,
          React.createElement(lib.InsertMenuItems, {
            skills: [],
            mcps: [],
            liveContext,
            onSkill: () => {},
            onMcp: () => {},
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(
      container.querySelector('[data-callable-mcp="consensus-search"]'),
      null,
      "会话尚未重新加载前，刚修好的 MCP 不得提前显示为可用",
    );
    const unknownBox = container.querySelector('[data-unverified-session-tools="1"]');
    assert.ok(unknownBox, "应展示加载未核实分组");
    assert.match(unknownBox.textContent ?? "", /consensus-search.*未返回加载回执/);
    const confirmReloadBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("确认重新加载"),
    );
    assert.equal(confirmReloadBtn, undefined, "配置面板不可代替会话确认加载");
  } finally {
    await act(async () => {
      root.unmount();
    });
    clearComposerDraft(draftKey);
    lib.registerToolLibraryPageNavigator(null);
    lib.resetToolLibrarySharedFilter();
    lib.setToolFixReturnContext(null);
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.assign(globalThis, { window: prevWin });
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else Object.assign(globalThis, { document: prevDoc });
    if (prevStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else Object.assign(globalThis, { localStorage: prevStorage });
    if (prevCustomEvent === undefined) delete (globalThis as Record<string, unknown>).CustomEvent;
    else Object.assign(globalThis, { CustomEvent: prevCustomEvent });
    if (prevAct === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    else Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: prevAct });
    dom.window.close();
  }
});

test("R18 (V18B)：全局关闭但目标仍被勾选、项目只推荐未安装、检测过期/未检测、外部删除及 CLI 不支持会话级强制隔离时绝不误示可用或已隔离", async () => {
  const nowMs = 1_760_000_000_000;
  const staleIso = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString(); // 48h 前（超过 24h 新鲜窗口）

  const { exports: lib } = await bundleToolLibraryHarness(() => null);

  const skills: SkillDto[] = [
    makeSkill("installed-skill", { "claude-code": true, gemini: true }),
    makeSkill("project-only-skill", { "claude-code": false, gemini: false }),
    makeSkill("missing-python-skill", { "claude-code": true, gemini: true }),
  ];

  const mcps: McpServerDto[] = [
    // 1. 全局关闭，但 apps[agent] 仍保留勾选意图
    makeMcp("global-off-target-on", false, { "claude-code": true, gemini: true }),
    // 2. 启用且已分发（只读安全），但上次检测在 48 小时前（检测已过期）
    makeMcp(
      "stale-health-mcp",
      true,
      { "claude-code": true, gemini: true },
      { readonly: true, lastCheck: { ok: true, at: staleIso, latencyMs: 55, error: null } },
    ),
    // 3. 启用且已分发（只读安全），但从未做过连通性检测
    makeMcp(
      "unverified-mcp",
      true,
      { "claude-code": true, gemini: true },
      { readonly: true, lastCheck: null },
    ),
    // 4. 目标配置文件里的条目被外部手动删掉
    makeMcp("externally-deleted-mcp", true, { "claude-code": true, gemini: true }),
    // 5. 非只读全局写权限 MCP（readonly: false），用于检验只读讨论会话隔离诚实性
    makeMcp(
      "fs-writer-mcp",
      true,
      { "claude-code": true, gemini: true },
      { readonly: false },
    ),
  ];

  // 场景 A：支持会话级屏蔽的 CLI（claude-code）在只读会话下：fs-writer-mcp 被屏蔽进 unavailable
  const claudeReadOnly = lib.classifySessionTools({
    agentId: "claude-code",
    sessionRunning: false,
    isReadOnlySession: true,
    skills,
    mcps,
    mcpDistStatus: {
      "mcp-externally-deleted-mcp": { "claude-code": "missing", gemini: "missing" },
    },
    skillMissingDepsById: {
      "sk-missing-python-skill": ["Python 3.10+"],
    },
    projectRecommendedSkills: ["project-only-skill"],
    nowMs,
  });

  assert.deepEqual(
    claudeReadOnly.callableSkills.map((x: any) => x.skill.name),
    ["installed-skill"],
    "仅项目推荐未分发或缺少依赖的技能绝不误示为可用",
  );
  assert.deepEqual(
    claudeReadOnly.callableMcps.map((x: any) => x.mcp.name),
    ["stale-health-mcp", "unverified-mcp"],
    "全局关闭、外部被删及只读已屏蔽的 MCP 绝不列入可调用项",
  );

  const staleEntry = claudeReadOnly.callableMcps.find(
    (x: any) => x.mcp.name === "stale-health-mcp",
  );
  assert.equal(staleEntry.healthFreshness, "stale_check");
  assert.equal(staleEntry.healthBadge, "检测已过期");

  const unverifiedEntry = claudeReadOnly.callableMcps.find(
    (x: any) => x.mcp.name === "unverified-mcp",
  );
  assert.equal(unverifiedEntry.healthFreshness, "unverified");
  assert.equal(unverifiedEntry.healthBadge, "检测未确认");

  const reasonKinds = Object.fromEntries(
    claudeReadOnly.unavailableItems.map((u: any) => [u.name, u.reasonKind]),
  );
  assert.equal(reasonKinds["global-off-target-on"], "target_only_checked_global_off");
  assert.equal(reasonKinds["project-only-skill"], "project_recommended_only");
  assert.equal(reasonKinds["missing-python-skill"], "missing_dependency");
  assert.equal(reasonKinds["externally-deleted-mcp"], "target_missing_or_disabled");
  assert.equal(reasonKinds["fs-writer-mcp"], "readonly_blocked");
  assert.equal(claudeReadOnly.unisolatableGlobalNotices.length, 0);

  // 场景 B：不支持会话级强制屏蔽全局用户级 MCP 的 CLI（如 gemini）在只读会话下：
  // 绝不伪称 fs-writer-mcp 已被会话强隔离，必须给出 unisolatableGlobalNotices 诚实告警！
  const geminiReadOnly = lib.classifySessionTools({
    agentId: "gemini",
    sessionRunning: false,
    isReadOnlySession: true,
    skills,
    mcps,
    mcpDistStatus: {
      "mcp-externally-deleted-mcp": { "claude-code": "missing", gemini: "missing" },
    },
    skillMissingDepsById: {
      "sk-missing-python-skill": ["Python 3.10+"],
    },
    projectRecommendedSkills: ["project-only-skill"],
    nowMs,
  });

  assert.equal(geminiReadOnly.unisolatableGlobalNotices.length, 1);
  assert.match(
    geminiReadOnly.unisolatableGlobalNotices[0].notice,
    /fs-writer-mcp.*不支持会话级强制屏蔽.*不能承诺已在只读会话强隔离/,
  );

  // 场景 C：工具库共用范围筛选（技能与 MCP 共享关键词、目标 Agent、来源与项目范围）+ 0 可用工具仍保留工具库入口
  lib.resetToolLibrarySharedFilter();
  lib.updateToolLibrarySharedFilter({
    targetAgent: "claude-code",
    sourceFilter: "adopted",
    query: "adopted",
  });
  const shared = lib.getToolLibrarySharedFilter();
  const filteredSk = lib.filterSkillsBySharedScope(
    [
      makeSkill("adopted-helper", { "claude-code": true }, { source: "discovered" }),
      makeSkill("builtin-adopted-word", { "claude-code": true }, { source: "builtin" }),
    ],
    shared,
  );
  assert.deepEqual(filteredSk.map((s: SkillDto) => s.name), ["adopted-helper"]);

  const filteredMcp = lib.filterMcpsBySharedScope(
    [
      makeMcp("adopted-db", true, { "claude-code": true }, { origin: "imported:claude-code" }),
      makeMcp("adopted-ccode", true, { "claude-code": true }, { origin: "ccode" }),
    ],
    shared,
  );
  assert.deepEqual(filteredMcp.map((m: McpServerDto) => m.name), ["adopted-db"]);
  lib.resetToolLibrarySharedFilter();

  // 0 可用工具时 JSDOM 渲染验证：明确提示无可用工具，且底部仍提供打开工具库管理入口
  const dom = new JSDOM("<!doctype html><html><body><ul id='menu'></ul></body></html>");
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  try {
    const ul = dom.window.document.getElementById("menu")!;
    const root = createRoot(ul);
    const emptyClass = lib.classifySessionTools({
      agentId: "gemini",
      sessionRunning: false,
      skills: [],
      mcps: [],
      nowMs,
    });
    let openedSkills = 0;
    let openedMcp = 0;
    await act(async () => {
      root.render(
        React.createElement(lib.InsertMenuItems, {
          skills: [],
          mcps: [],
          classification: emptyClass,
          onSkill: () => {},
          onMcp: () => {},
          onManageSkills: () => {
            openedSkills += 1;
          },
          onManageMcp: () => {
            openedMcp += 1;
          },
        }),
      );
    });

    assert.match(ul.textContent ?? "", /当前会话没有可调用的技能或 MCP 服务/);
    const buttons = Array.from(ul.querySelectorAll("button"));
    const skillManageBtn = buttons.find((b) =>
      (b.textContent ?? "").includes("打开工具库（技能）"),
    );
    const mcpManageBtn = buttons.find((b) =>
      (b.textContent ?? "").includes("管理 MCP 分发"),
    );
    assert.ok(skillManageBtn, "0 可用工具时仍应保留技能工具库入口");
    assert.ok(mcpManageBtn, "0 可用工具时仍应保留 MCP 管理入口");

    await act(async () => {
      skillManageBtn.click();
      mcpManageBtn.click();
    });
    assert.equal(openedSkills, 1);
    assert.equal(openedMcp, 1);

    await act(async () => {
      root.unmount();
    });
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.assign(globalThis, { window: prevWin });
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else Object.assign(globalThis, { document: prevDoc });
    if (prevAct === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    else Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: prevAct });
    dom.window.close();
  }
});
