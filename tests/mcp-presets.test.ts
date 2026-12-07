import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBlenderMcpProbe,
  applyBrowserMcpProbe,
  applyMcpPreset,
  applyNodeMcpProbe,
  BROWSER_CAPTURES_TOKEN,
  checkNodeRequirement,
  expandHomeToken,
  isBrowserMcpName,
  joinUnderHome,
  MCP_PRESETS,
  mcpSetupStepShortName,
  partitionMcpSetupSteps,
  replaceBrowserCapturesTokenInEnv,
  writableMcpAgentIds,
} from "../src/mcp-presets.ts";

function preset(name: string) {
  const p = MCP_PRESETS.find((x) => x.name === name);
  assert.ok(p, `缺少预设 ${name}`);
  return p;
}

test("内置预设含 Playwright / Chrome DevTools / Consensus / Undermind / Blender", () => {
  assert.equal(preset("playwright").kind, "stdio");
  assert.equal(preset("playwright").command, "npx");
  assert.equal(preset("playwright").probeKind, "browser");
  assert.equal(preset("chrome-devtools").kind, "stdio");
  assert.equal(preset("chrome-devtools").command, "npx");
  assert.equal(preset("chrome-devtools").probeKind, "browser");
  assert.equal(preset("consensus").kind, "remote");
  assert.equal(preset("undermind").kind, "remote");
  assert.equal(preset("blender").kind, "stdio");
  assert.equal(preset("blender").command, "uv");
  assert.ok(preset("blender").setup);
  assert.equal(preset("dbhub").probeKind, "node");
  assert.ok(preset("chrome-devtools").args?.includes("--no-usage-statistics"));
  assert.ok(
    preset("blender").setup?.steps.some((s) => s.href?.endsWith("#add-on")),
  );
  assert.match(preset("consensus").note, /OAuth/);
});

test("joinUnderHome 三平台分隔符", () => {
  assert.equal(
    joinUnderHome("/Users/alice", "blender_mcp/mcp", false),
    "/Users/alice/blender_mcp/mcp",
  );
  assert.equal(
    joinUnderHome("C:\\Users\\alice", "blender_mcp/mcp", true),
    "C:\\Users\\alice\\blender_mcp\\mcp",
  );
});

test("expandHomeToken 只替换 {home} 路径、不改 URL 斜杠", () => {
  const cmd =
    'git clone https://projects.blender.org/lab/blender_mcp.git "{home}/blender_mcp"';
  assert.equal(
    expandHomeToken(cmd, "/Users/alice", false),
    'git clone https://projects.blender.org/lab/blender_mcp.git "/Users/alice/blender_mcp"',
  );
  assert.equal(
    expandHomeToken(cmd, "C:\\Users\\alice", true),
    'git clone https://projects.blender.org/lab/blender_mcp.git "C:\\Users\\alice\\blender_mcp"',
  );
});

test("Blender 预设展开后命令指向家目录仓库", () => {
  const applied = applyMcpPreset(preset("blender"), "/Users/alice", false);
  assert.equal(applied.command, "uv");
  assert.deepEqual(applied.args, [
    "--directory",
    "/Users/alice/blender_mcp/mcp",
    "run",
    "--with",
    "mcp<2",
    "blender-mcp",
  ]);
  assert.equal(applied.startupTimeoutMs, 30_000);
  assert.ok(applied.setup);
  const clone = applied.setup.steps.find((s) => s.command?.includes("git clone"));
  assert.ok(clone?.command?.includes("/Users/alice/blender_mcp"));
  assert.ok(clone.command?.includes("https://projects.blender.org/lab/blender_mcp.git"));
});

test("Blender 预设 Windows 走反斜杠家目录，不用 C:\\blender_mcp", () => {
  const applied = applyMcpPreset(preset("blender"), "C:\\Users\\bob", true);
  assert.equal(applied.args[1], "C:\\Users\\bob\\blender_mcp\\mcp");
  assert.ok(!applied.args.some((a) => /^C:\\blender_mcp/i.test(a)));
  assert.ok(applied.setup);
  assert.ok(!applied.setup.steps.some((s) => s.command?.includes("curl")));
  assert.ok(applied.setup.steps.some((s) => s.href?.includes("astral.sh")));
});

test("Blender 探测把已完成步骤打勾，查不到的保持未做", () => {
  const applied = applyMcpPreset(preset("blender"), "/Users/alice", false);
  assert.ok(applied.setup);
  const marked = applyBlenderMcpProbe(applied.setup, {
    blender: { status: "ok", detail: "5.1 · /Applications/Blender.app" },
    addon: { status: "missing" },
    uv: { status: "ok", detail: "/opt/homebrew/bin/uv" },
    repo: { status: "missing" },
    running: { status: "missing", detail: "默认端口 9876 未在听" },
  });
  assert.equal(marked.steps.find((s) => s.id === "blender")?.status, "done");
  assert.equal(marked.steps.find((s) => s.id === "uv")?.status, "done");
  assert.equal(marked.steps.find((s) => s.id === "addon")?.status, "todo");
  assert.equal(marked.steps.find((s) => s.id === "repo")?.status, "todo");
  assert.equal(marked.steps.find((s) => s.id === "running")?.status, "todo");
  assert.ok(marked.steps.find((s) => s.id === "blender")?.status === "done");
  const grouped = partitionMcpSetupSteps(marked.steps);
  assert.deepEqual(
    grouped.done.map((x) => [x.index, x.shortName]),
    [
      [1, "Blender"],
      [3, "uv"],
    ],
  );
  assert.deepEqual(
    grouped.pending.map((x) => [x.index, x.shortName]),
    [
      [2, "官方插件"],
      [4, "本地仓库"],
      [5, "Blender 服务"],
    ],
  );
  assert.ok(applied.setup.warning?.includes("无防护执行"));
  assert.equal(
    mcpSetupStepShortName({ id: "google-chrome", label: "安装 Google Chrome" }),
    "Google Chrome",
  );
  assert.equal(marked.progress, "已检测到 2/5 项就绪。");
});

test("Blender 过旧标警告，不全就绪不说可以直接保存", () => {
  const applied = applyMcpPreset(preset("blender"), "/Users/alice", false);
  assert.ok(applied.setup);
  const marked = applyBlenderMcpProbe(applied.setup, {
    blender: { status: "too_old", detail: "找到 Blender 4.5" },
    addon: { status: "ok" },
    uv: { status: "ok" },
    repo: { status: "ok" },
    running: { status: "ok" },
  });
  assert.equal(marked.steps.find((s) => s.id === "blender")?.status, "warn");
  assert.match(marked.progress ?? "", /4\/5/);
});

test("从预设启用只开 MCP 可写的 agent", () => {
  const ids = writableMcpAgentIds(
    ["claude", "codex", "grok"],
    {
      claude: { mcpWrite: { supported: true } },
      grok: { mcpWrite: { supported: false } },
    },
  );
  assert.deepEqual(ids, ["claude"]);
});

test("浏览器 MCP 预设：隔离档案、环境变量承载含空格截图目录、探测步骤与名称识别", () => {
  const pw = applyMcpPreset(preset("playwright"), "/Users/alice", false);
  assert.equal(pw.command, "npx");
  assert.ok(pw.args.includes("--isolated"));
  assert.deepEqual(pw.env, [{ key: "PLAYWRIGHT_MCP_OUTPUT_DIR", value: BROWSER_CAPTURES_TOKEN }]);
  const macCaptures = "/Users/alice/Library/Application Support/ccode/browser-captures";
  const resolvedEnv = replaceBrowserCapturesTokenInEnv(pw.env, macCaptures);
  assert.deepEqual(resolvedEnv, [{ key: "PLAYWRIGHT_MCP_OUTPUT_DIR", value: macCaptures }]);

  assert.ok(pw.setup);
  const marked = applyBrowserMcpProbe(pw.setup, {
    npx: { status: "ok", detail: "Node v22.14.0 · /opt/homebrew/bin/npx" },
    chrome: { status: "ok", detail: "Google Chrome" },
    outputDir: macCaptures,
  });
  assert.equal(marked.steps.find((s) => s.id === "npx")?.status, "done");
  assert.equal(marked.steps.find((s) => s.id === "chrome")?.status, "done");
  assert.match(marked.progress ?? "", /已就绪/);

  const warnMarked = applyBrowserMcpProbe(pw.setup, {
    npx: { status: "too_old", detail: "Node v16.0.0" },
    chrome: { status: "missing" },
    outputDir: macCaptures,
  });
  assert.equal(warnMarked.steps.find((s) => s.id === "npx")?.status, "warn");
  assert.equal(warnMarked.steps.find((s) => s.id === "chrome")?.status, "todo");

  assert.equal(isBrowserMcpName("playwright"), true);
  assert.equal(isBrowserMcpName("chrome-devtools"), true);
  assert.equal(isBrowserMcpName("my_puppeteer"), true);
  assert.equal(isBrowserMcpName("consensus"), false);

  // Chrome DevTools：默认关遥测、严格校验 Node 20.19+/22.12+/23+ 与本机 Google Chrome
  const cdt = applyMcpPreset(preset("chrome-devtools"), "/Users/alice", false);
  assert.ok(cdt.args.includes("--isolated"));
  assert.ok(cdt.args.includes("--no-usage-statistics"));
  assert.ok(cdt.setup);
  const cdtOldNode = applyBrowserMcpProbe(cdt.setup, {
    npx: { status: "ok", detail: "Node v20.10.0 · /usr/local/bin/npx" },
    nodeVersion: "v20.10.0",
    chrome: { status: "ok", detail: "Playwright Chromium" },
    systemChrome: { status: "missing", detail: "未检测到本机 Google Chrome" },
    outputDir: macCaptures,
  });
  assert.equal(cdtOldNode.steps.find((s) => s.id === "npx")?.status, "warn");
  assert.equal(
    cdtOldNode.steps.find((s) => s.id === "google-chrome")?.status,
    "todo",
  );
  const cdtReady = applyBrowserMcpProbe(cdt.setup, {
    npx: { status: "ok", detail: "Node v22.14.0 · /opt/homebrew/bin/npx" },
    nodeVersion: "v22.14.0",
    chrome: { status: "ok", detail: "Google Chrome" },
    systemChrome: { status: "ok", detail: "Google Chrome" },
    outputDir: macCaptures,
  });
  assert.equal(cdtReady.steps.find((s) => s.id === "npx")?.status, "done");
  assert.equal(
    cdtReady.steps.find((s) => s.id === "google-chrome")?.status,
    "done",
  );
  assert.match(cdtReady.progress ?? "", /已就绪/);
});

test("checkNodeRequirement 精确区分三套预设的最低 Node 版本门槛", () => {
  assert.equal(checkNodeRequirement("v18.20.0", "node20")?.ok, false);
  assert.equal(checkNodeRequirement("v20.0.0", "node20")?.ok, true);

  assert.equal(checkNodeRequirement("v20.18.1", "chrome-devtools")?.ok, false);
  assert.equal(checkNodeRequirement("v20.19.0", "chrome-devtools")?.ok, true);
  assert.equal(checkNodeRequirement("v21.7.3", "chrome-devtools")?.ok, false);
  assert.equal(checkNodeRequirement("v22.11.0", "chrome-devtools")?.ok, false);
  assert.equal(checkNodeRequirement("v22.12.0", "chrome-devtools")?.ok, true);
  assert.equal(checkNodeRequirement("v23.0.0", "chrome-devtools")?.ok, true);

  assert.equal(checkNodeRequirement("v20.19.0", "node22_5")?.ok, false);
  assert.equal(checkNodeRequirement("v22.4.0", "node22_5")?.ok, false);
  assert.equal(checkNodeRequirement("v22.5.0", "node22_5")?.ok, true);
});

test("从预设启用跳过本机没装的 agent；检测未就位时不过滤", () => {
  const caps = {
    claude: { mcpWrite: { supported: true } },
    cursor: { mcpWrite: { supported: true } },
  };
  assert.deepEqual(writableMcpAgentIds(["claude", "cursor"], caps, ["claude"]), ["claude"]);
  assert.deepEqual(writableMcpAgentIds(["claude", "cursor"], caps, []), ["claude", "cursor"]);
});

test("高频官方外挂预设：Context7 免密钥只读、GitHub PAT 密钥引用、DBHub 同名 DSN 与单步 npx 探测", () => {
  const ctx7 = applyMcpPreset(preset("context7"), "/Users/alice", false);
  assert.equal(ctx7.kind, "remote");
  assert.equal(ctx7.url, "https://mcp.context7.com/mcp");
  assert.deepEqual(ctx7.headers, []);

  const gh = applyMcpPreset(preset("github"), "/Users/alice", false);
  assert.equal(gh.kind, "remote");
  assert.equal(gh.url, "https://api.githubcopilot.com/mcp/");
  assert.deepEqual(gh.headers, [
    { key: "Authorization", value: "Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}" },
  ]);

  const db = applyMcpPreset(preset("dbhub"), "/Users/alice", false);
  assert.equal(db.kind, "stdio");
  assert.equal(db.command, "npx");
  assert.ok(db.args.includes("@bytebase/dbhub@latest"));
  // 同名 DSN=${DSN} 兼容 Codex env_vars 白名单转发且不落明文连接串
  assert.deepEqual(db.env, [{ key: "DSN", value: "${DSN}" }]);
  assert.ok(db.setup);
  const dbTooOld = applyNodeMcpProbe(db.setup, {
    npx: { status: "ok", detail: "Node v20.19.0 · /opt/homebrew/bin/npx" },
    nodeVersion: "v20.19.0",
  });
  assert.equal(dbTooOld.steps.length, 1);
  assert.equal(dbTooOld.steps[0]?.status, "warn");
  assert.match(dbTooOld.steps[0]?.detail ?? "", /22\.5/);

  const dbReady = applyNodeMcpProbe(db.setup, {
    npx: { status: "ok", detail: "Node v22.14.0" },
    nodeVersion: "v22.14.0",
  });
  assert.equal(dbReady.steps.length, 1);
  assert.equal(dbReady.steps[0]?.status, "done");
  assert.match(dbReady.progress ?? "", /已就绪/);
});

test("remote 预设不依赖家目录、不带 stdio 命令", () => {
  const applied = applyMcpPreset(preset("consensus"), "", false);
  assert.equal(applied.kind, "remote");
  assert.equal(applied.command, "");
  assert.equal(applied.args.length, 0);
  assert.equal(applied.url, "https://mcp.consensus.app/mcp");
  assert.equal(applied.setup, null);
});
