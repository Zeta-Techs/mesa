import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  appendMcpArg,
  buildMcpServerFromForm,
  formatMcpCommandPreview,
  moveMcpArg,
  parsePastedMcpArgsInput,
  removeMcpArgAt,
  updateMcpArgAt,
} from "../src/mcp-args.ts";
import {
  isAdoptedMcp,
  mcpCheckAtLabel,
  mcpCmdPathBadge,
  mcpDeleteImpact,
  mcpDistBadge,
  mcpHealthLabel,
  mcpHealthNeedsLogin,
  mcpHealthText,
  mcpOauthSummary,
  mcpOriginLabel,
  mcpPathResolveNote,
  missingEnvSignature,
  missingEnvWarnText,
  mcpEnvRefNames,
  mcpSecretFieldLabel,
  mcpSecretPlaceholder,
  shortenCommand,
  shortenPathToken,
} from "../src/mcp-display.ts";

test("家目录前缀三形态折叠为 ~", () => {
  assert.equal(shortenPathToken("/Users/alice/bin/tool"), "~/bin/tool");
  assert.equal(shortenPathToken("/home/bob/bin/tool"), "~/bin/tool");
  assert.equal(
    shortenPathToken("C:\\Users\\carol\\AppData\\tool.exe"),
    "~/AppData/tool.exe",
  );
});

test("超过 3 段砍中段留首尾，3 段以内原样", () => {
  assert.equal(
    shortenPathToken(
      "/Users/alice/Library/Application Support/SkyComputerUseClient",
    ),
    "~/…/SkyComputerUseClient",
  );
  assert.equal(shortenPathToken("/opt/homebrew/bin/node"), "/opt/homebrew/bin/node");
  assert.equal(
    shortenPathToken("/very/long/path/with/many/segments/tool"),
    "/very/…/tool",
  );
});

test("非路径 token 与 URL 原样保留", () => {
  assert.equal(shortenPathToken("npx"), "npx");
  assert.equal(shortenPathToken("--port"), "--port");
  assert.equal(shortenPathToken("https://api.example.com/v1"), "https://api.example.com/v1");
});

test("shortenCommand 逐 token 缩略后拼接，短路径原样", () => {
  assert.equal(
    shortenCommand("/Users/alice/.bun/bin/bun", [
      "x",
      "/Users/alice/Library/Application Support/SkyComputerUseClient/index.js",
      "--stdio",
    ]),
    "~/.bun/bin/bun x ~/…/index.js --stdio",
  );
});

test("行内异常短语：需登录 / 连不上，正常与未检测不写", () => {
  const base = { latencyMs: 30, detail: null };
  assert.equal(mcpHealthLabel(undefined), null);
  assert.equal(mcpHealthLabel("checking"), null);
  assert.equal(mcpHealthLabel({ ...base, ok: true, error: null }), null);
  assert.deepEqual(
    mcpHealthLabel({ ...base, ok: false, error: "需要 OAuth 登录（HTTP 401 Unauthorized）", status: "auth" }),
    { text: "需登录", tone: "warn" },
  );
  assert.deepEqual(
    mcpHealthLabel({ ...base, ok: false, error: "连接超时" }),
    { text: "连不上", tone: "err" },
  );
  // OAuth 条目登没登上看各 CLI：401 不变，标签随登录汇总走
  const needsLogin = { ...base, ok: false, error: "需要 OAuth 登录（HTTP 401）", status: "auth" as const };
  assert.deepEqual(mcpHealthLabel(needsLogin, "all"), { text: "已登录", tone: "ok" });
  assert.deepEqual(mcpHealthLabel(needsLogin, "some"), { text: "部分已登录", tone: "warn" });
  assert.deepEqual(mcpHealthLabel(needsLogin, "none"), { text: "需登录", tone: "warn" });
  // 连不上不被登录态盖掉
  assert.deepEqual(mcpHealthLabel({ ...base, ok: false, error: "连接超时" }, "all"), {
    text: "连不上",
    tone: "err",
  });
});

test("OAuth 登录汇总：查不到的家不拉低「都已登录」，一家没登上就是 none", () => {
  assert.equal(mcpOauthSummary(undefined), null);
  assert.equal(mcpOauthSummary([]), null);
  assert.equal(mcpOauthSummary([{ state: "logged_in" }, { state: "unknown" }]), "all");
  assert.equal(mcpOauthSummary([{ state: "logged_in" }, { state: "logged_out" }]), "some");
  assert.equal(mcpOauthSummary([{ state: "logged_out" }, { state: "unknown" }]), "none");
  assert.equal(mcpOauthSummary([{ state: "unknown" }]), "none");
});

const AGENTS_FIXTURE = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "kimi", label: "Kimi Code" },
] as const;

test("收编判定：仅 ccode 算自建，收编/粘贴/旧数据空串都按收编对待", () => {
  assert.equal(isAdoptedMcp("ccode"), false);
  assert.equal(isAdoptedMcp("imported:codex"), true);
  assert.equal(isAdoptedMcp("imported:json"), true);
  assert.equal(isAdoptedMcp(""), true); // 旧数据来源未知：宁可少删不可错删
});

test("删除影响面：取 apps 为 true 的 Agent 显示名，按 agents 表序", () => {
  assert.deepEqual(
    mcpDeleteImpact(
      { codex: true, kimi: false, "claude-code": true },
      AGENTS_FIXTURE,
    ),
    ["Claude Code", "Codex"],
  );
  assert.deepEqual(mcpDeleteImpact({}, AGENTS_FIXTURE), []);
  assert.deepEqual(
    mcpDeleteImpact({ unknown: true }, AGENTS_FIXTURE),
    [],
    "未知 Agent id 不进影响面（显示名无处查）",
  );
});

test("收编来源展示名：agent 名 / 粘贴 JSON / 未知来源", () => {
  assert.equal(mcpOriginLabel("imported:codex", AGENTS_FIXTURE), "Codex");
  assert.equal(
    mcpOriginLabel("imported:grok", AGENTS_FIXTURE),
    "grok",
    "agents 表查不到时回退原始 id",
  );
  assert.equal(mcpOriginLabel("imported:json", AGENTS_FIXTURE), "粘贴的 JSON");
  assert.equal(mcpOriginLabel("", AGENTS_FIXTURE), "未知来源");
  assert.equal(mcpOriginLabel("ccode", AGENTS_FIXTURE), "未知来源");
});

test("分发状态徽标：仅异常三态有徽标，文案说人话", () => {
  assert.equal(mcpDistBadge("ok"), null, "一致不标");
  assert.equal(mcpDistBadge("off"), null, "未分发不标");
  assert.equal(mcpDistBadge(undefined), null, "未探测不标");
  assert.equal(mcpDistBadge("bogus"), null, "未知值不标（防后端新增态炸前端）");
  const modified = mcpDistBadge("modified");
  assert.equal(modified?.label, "外部已修改");
  const missing = mcpDistBadge("missing");
  assert.equal(missing?.label, "外部已删除");
  assert.match(missing?.tip ?? "", /重新写入/, "missing 必须点明拨开=重写");
  const disabled = mcpDistBadge("disabled_externally");
  assert.equal(disabled?.label, "外部已禁用");
  assert.match(disabled?.tip ?? "", /清单不受影响/);
  // 三态识别色互不相同且与协议徽章同口径（color-mix 自适应主题）
  const hexes = [modified, missing, disabled].map((b) =>
    b?.color.match(/#[0-9a-f]{6}/i)?.[0],
  );
  assert.equal(new Set(hexes).size, 3);
  assert.match(missing?.background ?? "", /color-mix/);
});

test("体检时间标签：ISO → MM-DD HH:mm，认不出原样返回", () => {
  assert.equal(mcpCheckAtLabel("2026-09-03T08:05:11Z"), "09-03 08:05");
  assert.equal(mcpCheckAtLabel("不是时间"), "不是时间");
});

test("体检行文案：检测中 / 正常带耗时与 detail / 失败给原因 / 沉淀结果带时间前缀", () => {
  assert.equal(mcpHealthText(undefined), null, "未检测过不显示");
  assert.equal(mcpHealthText("checking"), "正在检测连通性…");
  const ok = mcpHealthText({
    ok: true,
    latencyMs: 123,
    error: null,
    detail: "fs@1.0",
    status: "handshake",
  });
  assert.equal(ok, "连通正常 · fs@1.0 · 123ms\n点击重新检测");
  // reachable 细分：地址可达但握手未确认，不说「连通正常」
  const reachable = mcpHealthText({
    ok: true,
    latencyMs: 45,
    error: null,
    detail: "HTTP 405",
    status: "reachable",
  });
  assert.match(reachable ?? "", /^地址可达，握手未确认 · HTTP 405 · 45ms/);
  // 认证失败 / 路径错误：ok=false，error 文案直出
  const auth = mcpHealthText({
    ok: false,
    latencyMs: 30,
    error: "认证失败（HTTP 401）：密钥未设置、未注入或被服务端拒绝",
    detail: null,
    status: "auth",
  });
  assert.match(auth ?? "", /认证失败/);
  const oauth = mcpHealthText({
    ok: false,
    latencyMs: 40,
    error:
      "需要 OAuth 登录（HTTP 401 Unauthorized）：在对应 CLI 执行 mcp login（Codex：codex mcp login <名>）",
    detail: null,
    status: "auth",
  });
  assert.equal(
    mcpHealthNeedsLogin({
      ok: false,
      latencyMs: 40,
      error: "需要 OAuth 登录（HTTP 401 Unauthorized）",
      detail: null,
      status: "auth",
    }),
    true,
  );
  assert.match(oauth ?? "", /展开这一行/);
  const oauthAll = mcpHealthText(
    {
      ok: false,
      latencyMs: 40,
      error: "需要 OAuth 登录（HTTP 401 Unauthorized）",
      detail: null,
      status: "auth",
    },
    null,
    "all",
  );
  assert.match(oauthAll ?? "", /都已登录/);
  assert.equal(
    mcpHealthNeedsLogin({
      ok: false,
      latencyMs: 30,
      error: "认证失败（HTTP 401）：密钥未设置、未注入或被服务端拒绝",
      detail: null,
      status: "auth",
    }),
    false,
  );
  const fail = mcpHealthText({
    ok: false,
    latencyMs: 8123,
    error: "8 秒未响应 initialize（超时）",
    detail: null,
    status: "error",
  });
  assert.match(fail ?? "", /8 秒未响应/);
  assert.match(fail ?? "", /点击重新检测/);
  // 沉淀结果没有 status 字段（lastCheck 不落它）：维持 ok/error 两层文案，不虚构细分
  const persisted = mcpHealthText(
    { ok: false, latencyMs: 8123, error: "超时", detail: null },
    "2026-09-03T08:05:11Z",
  );
  assert.match(persisted ?? "", /^上次检测（09-03 08:05）：/, "沉淀结果必须与实时结果可区分");
  const persistedOk = mcpHealthText(
    { ok: true, latencyMs: 50, error: null, detail: "HTTP 200 OK" },
    "2026-09-03T08:05:11Z",
  );
  assert.match(persistedOk ?? "", /连通正常 · HTTP 200 OK/, "无 status 时按原口径");
});

test("缺失变量签名：去重 + 排序，同组变量任意顺序同签名", () => {
  assert.equal(missingEnvSignature(["B", "A", "A"]), "A,B");
  assert.equal(missingEnvSignature(["A", "B"]), missingEnvSignature(["B", "A"]));
  assert.notEqual(missingEnvSignature(["A"]), missingEnvSignature(["A", "B"]));
});

test("缺失变量警告文案：列变量、讲原因、给选择，保存/分发两动作", () => {
  const save = missingEnvWarnText(["CONSENSUS_API_KEY"], "保存");
  assert.match(save, /CONSENSUS_API_KEY/);
  assert.match(save, /密钥栏/);
  assert.match(save, /仍要保存吗？/);
  const dist = missingEnvWarnText(["A", "B"], "分发");
  assert.match(dist, /A、B/);
  assert.match(dist, /仍要分发吗？/);
});

test("命令路径告警徽标：relative/missing 两异常态有徽标，ok 与未知值不标", () => {
  assert.equal(mcpCmdPathBadge("ok"), null, "正常态不标");
  assert.equal(mcpCmdPathBadge(undefined), null, "未探测不标");
  assert.equal(mcpCmdPathBadge("bogus"), null, "未知值不标（防后端新增态炸前端）");
  const rel = mcpCmdPathBadge("relative");
  assert.equal(rel?.label, "相对路径命令");
  assert.match(rel?.tip ?? "", /内嵌终端拉起会启动失败/, "悬浮必须讲后果");
  assert.match(rel?.tip ?? "", /修复为绝对路径/, "悬浮必须指出路");
  const miss = mcpCmdPathBadge("missing");
  assert.equal(miss?.label, "命令路径不存在");
  assert.match(miss?.tip ?? "", /版本升级|已卸载/, "missing 讲清高危成因");
  // 与分发异常态同口径的识别色体系，且 relative≠missing 色相
  assert.notEqual(rel?.color, miss?.color);
  assert.match(rel?.background ?? "", /color-mix/);
});

test("收编/导入解析附注：解析数与未解析数自由组合，全零不附注", () => {
  assert.equal(mcpPathResolveNote(0, 0), null);
  assert.equal(
    mcpPathResolveNote(1, 0),
    "其中 1 条的相对路径已解析为绝对路径",
  );
  assert.equal(
    mcpPathResolveNote(0, 2),
    "2 条的相对路径未能解析，请在列表里修复",
  );
  const both = mcpPathResolveNote(1, 1);
  assert.match(both ?? "", /已解析为绝对路径/);
  assert.match(both ?? "", /未能解析/);
});

test("MCP 引用名：Bearer 内嵌与整值，去重保序", () => {
  assert.deepEqual(
    mcpEnvRefNames([
      { value: "Bearer ${CONSENSUS_API_KEY}" },
      { value: "$FOO" },
      { value: "Bearer ${CONSENSUS_API_KEY}" },
    ]),
    ["CONSENSUS_API_KEY", "FOO"],
  );
  assert.deepEqual(mcpEnvRefNames([{ value: "plain" }]), []);
  assert.equal(mcpSecretFieldLabel("CONSENSUS_API_KEY"), "Consensus API 密钥");
  assert.equal(mcpSecretFieldLabel("MY_TOKEN"), "MY_TOKEN");
  assert.match(mcpSecretPlaceholder("···Y41"), /已保存 ···Y41/);
  assert.match(mcpSecretPlaceholder(), /粘贴密钥/);
});

test("R17 (V17A)：参数按数组编辑与重命名保存——Windows 空格路径、中文空格、空参数、引号、只读属性与未知扩展字段往返一致", () => {
  const complexArgs = [
    "C:\\Program Files\\Mesa MCP\\server.exe",
    "--title=电催化 综述",
    "",
    '--filter="alpha beta"',
  ];

  // JSON 数组与带引号命令行粘贴均保留 Windows 反斜杠、空格与空串
  assert.deepEqual(
    parsePastedMcpArgsInput(JSON.stringify(complexArgs)),
    complexArgs,
  );
  assert.deepEqual(
    parsePastedMcpArgsInput(`"C:\\Program Files\\Mesa MCP\\server.exe" "--title=电催化 综述" ""`),
    ["C:\\Program Files\\Mesa MCP\\server.exe", "--title=电催化 综述", ""],
  );

  // 数组增删改排保持元素无损
  let edited = appendMcpArg(complexArgs, "--extra");
  edited = updateMcpArgAt(edited, 4, "--extra=1");
  edited = moveMcpArg(edited, 4, -1);
  edited = removeMcpArgAt(edited, 3);
  assert.deepEqual(edited, complexArgs);
  assert.match(formatMcpCommandPreview("node", complexArgs), /""/);

  // 只改名称后，args 数组、readonly 与 extraFields 未知字段 100% 原样保留
  const existing = {
    id: "mcp-1",
    name: "paper-tools",
    kind: "stdio" as const,
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: complexArgs,
    cwd: "D:\\Projects\\综述 课题",
    env: [{ key: "API_TOKEN", value: "${API_TOKEN}" }],
    url: "",
    headers: [],
    apps: { "claude-code": true, gemini: true },
    enabled: true,
    origin: "imported:gemini",
    readonly: true,
    startupTimeoutMs: 15_000,
    lastCheck: { at: "2026-12-16T00:00:00Z", ok: true, latencyMs: 42, error: null },
    extraFields: { alwaysAllow: ["search_papers"], trust: true },
  };

  const saved = buildMcpServerFromForm(existing, {
    name: "paper-tools-v2",
    kind: existing.kind,
    command: existing.command,
    args: existing.args,
    cwd: existing.cwd,
    env: existing.env,
    url: existing.url,
    headers: existing.headers,
    timeoutText: "15",
    readonly: Boolean(existing.readonly),
    extraFields: existing.extraFields,
  });

  assert.equal(saved.name, "paper-tools-v2");
  assert.deepEqual(saved.args, complexArgs);
  assert.equal(saved.readonly, true);
  assert.deepEqual(saved.extraFields, { alwaysAllow: ["search_papers"], trust: true });
  assert.deepEqual(saved.apps, { "claude-code": true, gemini: true });
});

test("R17 UI (V17A / V17B)：参数数组编辑器、目标脱敏差异预览、同名配置同秒独立备份还原（外部修改先拦截）与零秘密模板导出", async () => {
  const targetFiles: Record<string, string> = {
    gemini: '{"theme":"external-user-edit"}',
    qwen: '{"theme":"qwen-after-write"}',
  };
  let geminiExternalBlocked = true;

  const prevHost = (globalThis as Record<string, unknown>).__r17McpHost;
  (globalThis as Record<string, unknown>).__r17McpHost = {
    invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "preview_mcp_target_diff") {
        return {
          agent: String(args.agent),
          targetPath: "/tmp/.claude.json",
          existsOnDisk: true,
          currentSha256: "sha-1",
          externallyModified: false,
          managedBlockedReason: null,
          beforeRedacted: '{\n  "mcpServers": {}\n}',
          afterRedacted: '{\n  "mcpServers": {\n    "lit": { "env": { "API_KEY": "${API_KEY}" } }\n  }\n}',
          changed: true,
        };
      }
      if (cmd === "list_mcp_config_backups") {
        return [
          {
            versionId: "gemini-2026-12-17T02-00-00Z-0001-aaaa1111",
            agent: "gemini",
            fileName: "settings.json",
            targetPath: "/tmp/.gemini/settings.json",
            backupFile: "gemini__settings.json.2026-12-17T02-00-00Z-0001.bak",
            createdAt: "2026-12-17T02:00:00Z",
            preWriteSha256: "g-pre",
            postWriteSha256: "g-post",
          },
          {
            versionId: "qwen-2026-12-17T02-00-00Z-0002-bbbb2222",
            agent: "qwen",
            fileName: "settings.json",
            targetPath: "/tmp/.qwen/settings.json",
            backupFile: "qwen__settings.json.2026-12-17T02-00-00Z-0002.bak",
            createdAt: "2026-12-17T02:00:00Z",
            preWriteSha256: "q-pre",
            postWriteSha256: "q-post",
          },
        ];
      }
      if (cmd === "restore_mcp_config_backup") {
        const vid = String(args.versionId);
        const force = Boolean(args.forceOverwriteExternal);
        if (vid.startsWith("gemini-") && geminiExternalBlocked && !force) {
          throw new Error("EXTMOD_RESTORE:gemini 的配置文件在备份后已被外部修改，已保留当前配置未覆盖");
        }
        if (vid.startsWith("qwen-")) {
          targetFiles.qwen = '{"theme":"qwen-original"}';
          return {
            versionId: vid,
            agent: "qwen",
            fileName: "settings.json",
            targetPath: "/tmp/.qwen/settings.json",
            backupFile: "qwen__settings.json.bak",
            createdAt: "2026-12-17T02:00:00Z",
            preWriteSha256: "q-pre",
            postWriteSha256: "q-post",
          };
        }
        targetFiles.gemini = '{"theme":"gemini-original"}';
        return {
          versionId: vid,
          agent: "gemini",
          fileName: "settings.json",
          targetPath: "/tmp/.gemini/settings.json",
          backupFile: "gemini__settings.json.bak",
          createdAt: "2026-12-17T02:00:00Z",
          preWriteSha256: "g-pre",
          postWriteSha256: "g-post",
        };
      }
      if (cmd === "export_mcp_server_template") {
        return JSON.stringify(
          {
            mcpServers: {
              "paper-tools": {
                command: "node",
                args: ["C:\\Program Files\\Mesa MCP\\srv.js", ""],
                env: { API_KEY: "${API_KEY}" },
                readonly: true,
                alwaysAllow: ["search"],
              },
            },
          },
          null,
          2,
        );
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    },
  };

  const bundle = await build({
    stdin: {
      contents: `
        export { McpArgsArrayEditor, McpConfigSafetyDrawer } from "./src/components/McpArgsAndSafetyPanel";
      `,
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
        name: "r17-stub",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, (args) => ({
            path: args.path,
            namespace: "r17-stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "r17-stub" }, () => ({
            contents: `export const invoke = (cmd, args) => globalThis.__r17McpHost.invoke(cmd, args);`,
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
    const { McpArgsArrayEditor, McpConfigSafetyDrawer } = mod.exports as {
      McpArgsArrayEditor: React.ComponentType<Record<string, unknown>>;
      McpConfigSafetyDrawer: React.ComponentType<Record<string, unknown>>;
    };

    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    // 1. 参数数组编辑器：空参数、Windows 空格路径与未知字段保留展示
    await act(async () => {
      root.render(
        React.createElement(McpArgsArrayEditor, {
          args: ["C:\\Program Files\\Mesa MCP\\srv.js", ""],
          readonly: true,
          extraFields: { alwaysAllow: ["search"] },
          onChangeArgs: () => {},
          onChangeReadonly: () => {},
        }),
      );
    });
    assert.match(container.textContent ?? "", /空参数/);
    assert.match(container.textContent ?? "", /alwaysAllow/);

    // 2. 备份与还原：同名同秒两份 settings.json 备份可独立还原，外部修改默认拦截保留原配置
    const serverFixture = {
      id: "mcp-1",
      name: "paper-tools",
      kind: "stdio",
      command: "node",
      args: ["C:\\Program Files\\Mesa MCP\\srv.js", ""],
      cwd: "",
      env: [{ key: "API_KEY", value: "${API_KEY}" }],
      url: "",
      headers: [],
      apps: { gemini: true, qwen: true },
      enabled: true,
      readonly: true,
      origin: "imported:gemini",
    };
    let lastNotice = "";
    await act(async () => {
      root.render(
        React.createElement(McpConfigSafetyDrawer, {
          server: serverFixture,
          onAfterRestore: (m: string) => {
            lastNotice = m;
          },
        }),
      );
    });

    const bakBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("配置备份与还原"),
    )!;
    await act(async () => {
      bakBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const qwenRow = container.querySelector(
      '[data-mcp-backup-version="qwen-2026-12-17T02-00-00Z-0002-bbbb2222"]',
    )!;
    await act(async () => {
      (qwenRow.querySelector("button") as HTMLButtonElement).click();
    });
    assert.equal(targetFiles.qwen, '{"theme":"qwen-original"}');
    assert.equal(targetFiles.gemini, '{"theme":"external-user-edit"}', "还原 Qwen 不影响同名 Gemini");
    assert.match(lastNotice, /已还原 Qwen Code/);

    // 点击已被外部修改的 Gemini 备份：先拦截并保留 external-user-edit
    const geminiRow = container.querySelector(
      '[data-mcp-backup-version="gemini-2026-12-17T02-00-00Z-0001-aaaa1111"]',
    )!;
    await act(async () => {
      (geminiRow.querySelector("button") as HTMLButtonElement).click();
    });
    assert.equal(targetFiles.gemini, '{"theme":"external-user-edit"}', "外部改动未确认前保持不变");
    assert.match(container.textContent ?? "", /已被外部修改/);

    // 3. 导出无密钥模板：零秘密值泄露
    const tplBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("导出无密钥模板"),
    )!;
    await act(async () => {
      tplBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const tplText = container.querySelector('[data-mcp-redacted-template="1"]')?.textContent ?? "";
    assert.match(tplText, /\$\{API_KEY\}/);
    assert.doesNotMatch(tplText, /sk-live/);
    geminiExternalBlocked = false;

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
    (globalThis as Record<string, unknown>).__r17McpHost = prevHost;
    dom.window.close();
  }
});
