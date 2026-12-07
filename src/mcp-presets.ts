import type { McpEnvPair } from "./types";

/** MCP 内置预设：只收官方/权威 server；密钥一律 ${VAR} 引用环境变量，不落明文。
 *  加预设 = 加一条（McpPage 页头「预设 ▾」自动列出，点击预填「添加 server」表单）。
 *  remote：填 url / headers。stdio：填 command / args；路径里的 `{home}` 打开表单时
 *  展开为家目录绝对路径（三平台统一走家目录，不用官方 Windows 示例的 C:\）。
 *  需要本机先装软件的 server 用 setup 列出安装步骤，Mesa 不代装。 */

export type McpSetupStepId =
  | "blender"
  | "addon"
  | "uv"
  | "repo"
  | "running"
  | "npx"
  | "chrome"
  | "google-chrome";

export type McpSetupProbeKind = "blender" | "browser" | "node";

export type McpNodeRequirement = "node20" | "chrome-devtools" | "node22_5";

export type McpSetupStepStatus = "todo" | "done" | "warn";

export interface McpPresetSetupStep {
  /** 本机探测键；无则不做检测 */
  id?: McpSetupStepId;
  /** Node/npx 步骤的精确最低版本要求（覆盖通用底线，避免误判已就绪） */
  nodeRequirement?: McpNodeRequirement;
  label: string;
  href?: string;
  /** 可复制命令，可含 `{home}` */
  command?: string;
  /** 默认 always */
  when?: "always" | "unix" | "windows";
}

export interface McpPresetSetup {
  intro: string;
  steps: McpPresetSetupStep[];
  after: string;
  /** 安全警告或高风险提醒（如 Blender 执行无沙箱代码），在弹窗中独立高亮呈现 */
  warning?: string;
}

export interface McpPreset {
  /** 「预设 ▾」菜单里的文案，如「Consensus（学术搜索）」 */
  label: string;
  /** 打开表单时顶部提示（密钥要求等）；有 setup 时作菜单悬浮说明 */
  note: string;
  name: string;
  kind: "stdio" | "remote";
  url?: string;
  headers?: McpEnvPair[];
  command?: string;
  args?: string[];
  env?: McpEnvPair[];
  /** 体检等待上限（毫秒）；慢启动（如首次 uv run / npx）才填 */
  startupTimeoutMs?: number;
  probeKind?: McpSetupProbeKind;
  setup?: McpPresetSetup;
}

export interface ResolvedMcpSetupStep {
  id?: McpSetupStepId;
  nodeRequirement?: McpNodeRequirement;
  label: string;
  href?: string;
  command?: string;
  status?: McpSetupStepStatus;
  detail?: string;
}

export interface ResolvedMcpSetup {
  intro: string;
  steps: ResolvedMcpSetupStep[];
  after: string;
  warning?: string;
  /** 探测摘要，如「已检测到 3/5 项就绪」 */
  progress?: string;
}

/** 弹窗中为已就绪的引导步骤生成简洁短标签，便于折叠摘要一行展示 */
export function mcpSetupStepShortName(step: Pick<ResolvedMcpSetupStep, "id" | "label">): string {
  switch (step.id) {
    case "blender":
      return "Blender";
    case "addon":
      return "官方插件";
    case "uv":
      return "uv";
    case "repo":
      return "本地仓库";
    case "running":
      return "Blender 服务";
    case "npx":
      return "Node / npx";
    case "chrome":
      return "浏览器";
    case "google-chrome":
      return "Google Chrome";
    default: {
      const head = step.label.split(/[（(：:]/)[0]?.trim() ?? step.label.trim();
      return head.length > 14 ? `${head.slice(0, 14)}…` : head;
    }
  }
}

export interface PartitionedMcpSetupSteps {
  done: Array<{ index: number; step: ResolvedMcpSetupStep; shortName: string }>;
  pending: Array<{ index: number; step: ResolvedMcpSetupStep; shortName: string }>;
}

/** 把安装步骤拆成已就绪与待处理两组，同时保留原始 1-based 步骤编号 */
export function partitionMcpSetupSteps(
  steps: readonly ResolvedMcpSetupStep[],
): PartitionedMcpSetupSteps {
  const done: PartitionedMcpSetupSteps["done"] = [];
  const pending: PartitionedMcpSetupSteps["pending"] = [];
  steps.forEach((step, idx) => {
    const entry = { index: idx + 1, step, shortName: mcpSetupStepShortName(step) };
    if (step.status === "done") done.push(entry);
    else pending.push(entry);
  });
  return { done, pending };
}

export interface AppliedMcpPreset {
  name: string;
  kind: "stdio" | "remote";
  command: string;
  args: string[];
  env: McpEnvPair[];
  url: string;
  headers: McpEnvPair[];
  startupTimeoutMs: number | null;
  note: string;
  setup: ResolvedMcpSetup | null;
}

/** 家目录下按 POSIX 段拼接（`blender_mcp/mcp` → 本机分隔符）。 */
export function joinUnderHome(
  homeDir: string,
  relPosix: string,
  isWindows: boolean,
): string {
  const home = homeDir.replace(/[\\/]+$/, "");
  const parts = relPosix.split("/").filter(Boolean);
  const sep = isWindows ? "\\" : "/";
  if (!home) return parts.join(sep);
  return parts.length ? `${home}${sep}${parts.join(sep)}` : home;
}

/** 展开 `{home}` 及紧随其后的路径，不改 URL 里的 `/`。 */
export function expandHomeToken(
  template: string,
  homeDir: string,
  isWindows: boolean,
): string {
  return template.replace(
    /\{home\}((?:[\\/][^\s"]*)?)/g,
    (_m, rest: string) =>
      joinUnderHome(
        homeDir,
        (rest ?? "").replace(/^[\\/]+/, "").replace(/\\/g, "/"),
        isWindows,
      ),
  );
}

function stepApplies(
  when: McpPresetSetupStep["when"],
  isWindows: boolean,
): boolean {
  if (!when || when === "always") return true;
  return when === "windows" ? isWindows : !isWindows;
}

export interface BlenderMcpProbeItem {
  status: "ok" | "missing" | "too_old" | "unknown";
  detail?: string | null;
}

export interface BlenderMcpProbe {
  blender: BlenderMcpProbeItem;
  addon: BlenderMcpProbeItem;
  uv: BlenderMcpProbeItem;
  repo: BlenderMcpProbeItem;
  running: BlenderMcpProbeItem;
}

export interface NodeMcpProbe {
  npx: BlenderMcpProbeItem;
  nodeVersion?: string | null;
}

export interface BrowserMcpProbe extends NodeMcpProbe {
  chrome: BlenderMcpProbeItem;
  systemChrome?: BlenderMcpProbeItem;
  outputDir: string;
}

export const BROWSER_CAPTURES_TOKEN = "{browser_captures}";

const BROWSER_MCP_NAME_RE = /(?:playwright|chrome[-_]?devtools|puppeteer)/i;

/** 判断一个 MCP 服务名是否属于浏览器验收/调试类工具（用于右侧预览「AI 验收」检测） */
export function isBrowserMcpName(name: string | null | undefined): boolean {
  return BROWSER_MCP_NAME_RE.test((name ?? "").trim());
}

/** 把环境变量列表里的 `{browser_captures}` 替换成后端返回的真实托管截图目录（支持含空格路径，如 macOS Application Support） */
export function replaceBrowserCapturesTokenInEnv(
  env: readonly McpEnvPair[],
  outputDir: string,
): McpEnvPair[] {
  const dir = outputDir.trim();
  if (!dir) return env.map((x) => ({ ...x }));
  return env.map((x) =>
    x.value.includes(BROWSER_CAPTURES_TOKEN)
      ? { ...x, value: x.value.split(BROWSER_CAPTURES_TOKEN).join(dir) }
      : { ...x },
  );
}

function probeToStep(
  item: BlenderMcpProbeItem | undefined,
): { status: McpSetupStepStatus; detail?: string } {
  if (!item) return { status: "todo" };
  if (item.status === "ok") {
    return { status: "done", detail: item.detail ?? undefined };
  }
  if (item.status === "too_old" || item.status === "unknown") {
    return { status: "warn", detail: item.detail ?? undefined };
  }
  return { status: "todo", detail: item.detail ?? undefined };
}

/** 从 `v22.14.0` 或 `Node v20.19.1 · /path/to/npx` 中提取 [major, minor, patch] */
export function parseNodeSemver(
  raw: string | null | undefined,
): [number, number, number] | null {
  if (!raw) return null;
  const m = raw.match(/\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

/** 按各预设上游包真实 engines.node 校验 Node 版本 */
export function checkNodeRequirement(
  rawVersion: string | null | undefined,
  req: McpNodeRequirement,
): { ok: boolean; reason?: string } | null {
  const ver = parseNodeSemver(rawVersion);
  if (!ver) return null;
  const [major, minor, patch] = ver;
  const label = `v${major}.${minor}.${patch}`;
  if (req === "node20") {
    return major >= 20
      ? { ok: true }
      : { ok: false, reason: `当前 Node ${label}，需 Node.js 20 或更新版本` };
  }
  if (req === "chrome-devtools") {
    const ok =
      (major === 20 && minor >= 19) ||
      (major === 22 && minor >= 12) ||
      major >= 23;
    return ok
      ? { ok: true }
      : {
          ok: false,
          reason: `当前 Node ${label}，Chrome DevTools MCP 需 Node.js 20.19+ / 22.12+ 或 23+`,
        };
  }
  const ok = major > 22 || (major === 22 && minor >= 5);
  return ok
    ? { ok: true }
    : { ok: false, reason: `当前 Node ${label}，DBHub 需 Node.js 22.5 或更新版本` };
}

function mapNpxStep(
  step: ResolvedMcpSetupStep,
  probe: NodeMcpProbe,
): { status: McpSetupStepStatus; detail?: string } {
  if (probe.npx.status === "missing") {
    return probeToStep(probe.npx);
  }
  if (step.nodeRequirement) {
    const checked = checkNodeRequirement(
      probe.nodeVersion ?? probe.npx.detail,
      step.nodeRequirement,
    );
    if (checked) {
      if (!checked.ok) {
        return { status: "warn", detail: checked.reason };
      }
      return { status: "done", detail: probe.npx.detail ?? undefined };
    }
  }
  return probeToStep(probe.npx);
}

/** 把本机探测结果标到 Blender 安装步骤上；查不到的保持未做。 */
export function applyBlenderMcpProbe(
  setup: ResolvedMcpSetup,
  probe: BlenderMcpProbe | null,
  checking = false,
): ResolvedMcpSetup {
  const steps = setup.steps.map((s) => {
    if (!s.id || !probe) return { ...s, status: s.status ?? "todo" };
    if (s.id === "npx" || s.id === "chrome" || s.id === "google-chrome") {
      return { ...s, status: s.status ?? "todo" };
    }
    const mapped = probeToStep(probe[s.id]);
    return { ...s, ...mapped };
  });
  const done = steps.filter((s) => s.status === "done").length;
  const total = steps.length;
  const progress = checking
    ? "正在检测本机…"
    : !probe
      ? undefined
      : done === 0
        ? undefined
        : done === total
          ? "本机这些步骤都已就绪，可以直接添加。新开的对话即可用。"
          : `已检测到 ${done}/${total} 项就绪。`;
  return { ...setup, steps, progress };
}

/** 把本机 Node/npx 探测结果标到纯 Node 类 MCP 预设步骤上（如 DBHub） */
export function applyNodeMcpProbe(
  setup: ResolvedMcpSetup,
  probe: NodeMcpProbe | null,
  checking = false,
): ResolvedMcpSetup {
  const steps = setup.steps.map((s) => {
    if (!s.id || !probe) return { ...s, status: s.status ?? "todo" };
    if (s.id !== "npx") return { ...s, status: s.status ?? "todo" };
    return { ...s, ...mapNpxStep(s, probe) };
  });
  const done = steps.filter((s) => s.status === "done").length;
  const total = steps.length;
  const progress = checking
    ? "正在检测本机环境…"
    : !probe
      ? undefined
      : done === 0
        ? undefined
        : done === total
          ? "本机环境已就绪，可以直接添加并启用。新开的对话即可用。"
          : `已检测到 ${done}/${total} 项就绪。`;
  return { ...setup, steps, progress };
}

/** 把本机 Node/npx 与浏览器探测结果标到浏览器 MCP 预设步骤上 */
export function applyBrowserMcpProbe(
  setup: ResolvedMcpSetup,
  probe: BrowserMcpProbe | null,
  checking = false,
): ResolvedMcpSetup {
  const steps = setup.steps.map((s) => {
    if (!s.id || !probe) return { ...s, status: s.status ?? "todo" };
    if (s.id === "npx") {
      return { ...s, ...mapNpxStep(s, probe) };
    }
    if (s.id === "chrome") {
      return { ...s, ...probeToStep(probe.chrome) };
    }
    if (s.id === "google-chrome") {
      return { ...s, ...probeToStep(probe.systemChrome ?? probe.chrome) };
    }
    return { ...s, status: s.status ?? "todo" };
  });
  const done = steps.filter((s) => s.status === "done").length;
  const total = steps.length;
  const progress = checking
    ? "正在检测本机环境…"
    : !probe
      ? undefined
      : done === 0
        ? undefined
        : done === total
          ? "本机环境已就绪，可以直接添加并启用。新开的对话即可用。"
          : `已检测到 ${done}/${total} 项就绪。`;
  return { ...setup, steps, progress };
}

/**
 * 从预设新建时自动启用的 Agent：只含 MCP 分发可写、且本机装了的家。caps 未到则空（不强开）。
 * installedIds 传本机检测到的 agent；没传或为空 = 检测未就位，不按安装过滤。
 * 没装的不写：写了会替人建出 ~/.cursor 这类目录，Cursor 的配置还和它的编辑器共用。
 */
export function writableMcpAgentIds(
  agentIds: string[],
  caps: Record<string, { mcpWrite: { supported: boolean } } | undefined>,
  installedIds?: string[],
): string[] {
  const installed = installedIds && installedIds.length > 0 ? new Set(installedIds) : null;
  return agentIds.filter(
    (id) => caps[id]?.mcpWrite.supported === true && (!installed || installed.has(id)),
  );
}

/** 预设 → 添加表单字段（`{home}` 已展开；键值对已克隆）。 */
export function applyMcpPreset(
  p: McpPreset,
  homeDir: string,
  isWindows: boolean,
): AppliedMcpPreset {
  const setup = p.setup
    ? {
        intro: expandHomeToken(p.setup.intro, homeDir, isWindows),
        after: expandHomeToken(p.setup.after, homeDir, isWindows),
        warning: p.setup.warning
          ? expandHomeToken(p.setup.warning, homeDir, isWindows)
          : undefined,
        steps: p.setup.steps
          .filter((s) => stepApplies(s.when, isWindows))
          .map((s) => ({
            id: s.id,
            nodeRequirement: s.nodeRequirement,
            label: expandHomeToken(s.label, homeDir, isWindows),
            href: s.href,
            command: s.command
              ? expandHomeToken(s.command, homeDir, isWindows)
              : undefined,
          })),
      }
    : null;
  return {
    name: p.name,
    kind: p.kind,
    command: p.command ? expandHomeToken(p.command, homeDir, isWindows) : "",
    args: (p.args ?? []).map((a) => expandHomeToken(a, homeDir, isWindows)),
    env: (p.env ?? []).map((x) => ({
      key: x.key,
      value: expandHomeToken(x.value, homeDir, isWindows),
    })),
    url: p.url ?? "",
    headers: (p.headers ?? []).map((x) => ({ ...x })),
    startupTimeoutMs: p.startupTimeoutMs ?? null,
    note: p.note,
    setup,
  };
}

const BLENDER_LAB = "https://www.blender.org/lab/mcp-server/";
const BLENDER_ADDON = `${BLENDER_LAB}#add-on`;
const BLENDER_REPO = "https://projects.blender.org/lab/blender_mcp.git";
const UV_INSTALL = "https://docs.astral.sh/uv/getting-started/installation/";
const NODE_INSTALL = "https://nodejs.org/";
const CHROME_INSTALL = "https://www.google.com/chrome/";

export const MCP_PRESETS: McpPreset[] = [
  // Playwright 官方 MCP（microsoft/playwright-mcp）：浏览器自动点验、填表、抓报错与截屏。
  // --isolated 保证每次跑在独立临时浏览器档案里，不碰个人 Chrome 登录态；
  // PLAYWRIGHT_MCP_OUTPUT_DIR 经 env 指向 Mesa 托管的 browser-captures 目录（避免 macOS Application Support 空格拆参），
  // 对话层自动展示验收截图并 7 天后清理。
  {
    label: "Playwright（浏览器自动验收）",
    note: "微软官方 Playwright MCP：让各家 CLI 自动打开网页、点击交互、读报错并截屏留证。默认隔离浏览器档案，不碰个人登录态。",
    name: "playwright",
    kind: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest", "--isolated"],
    env: [{ key: "PLAYWRIGHT_MCP_OUTPUT_DIR", value: BROWSER_CAPTURES_TOKEN }],
    startupTimeoutMs: 30_000,
    probeKind: "browser",
    setup: {
      intro:
        "让各家 CLI 直接操控本机浏览器完成网页点验与截屏。默认启用 --isolated 隔离档案（不碰日常浏览器登录态），截图自动落进 Mesa 托管目录并在对话里直接预览。",
      steps: [
        {
          id: "npx",
          nodeRequirement: "node20",
          label: "安装 Node.js 20 或更新版本（提供 npx 启动 @playwright/mcp）",
          href: NODE_INSTALL,
        },
        {
          id: "chrome",
          label:
            "本机已安装 Chrome，或装一次 Playwright Chromium（装好任一种即可）",
          href: CHROME_INSTALL,
          command: "npx playwright install chromium",
        },
      ],
      after:
        "首次启动 npx 下载依赖可能耗时十几秒；如需后台静默运行、不弹浏览器窗口，可在下方「高级配置」参数里补一行 --headless。",
    },
  },
  // Chrome DevTools 官方 MCP（ChromeDevTools/chrome-devtools-mcp）：网页调试、控制台报错、网络请求与性能分析。
  // 默认带 --isolated 隔离档案与 --no-usage-statistics（关闭上游默认开启的 Google 使用统计上报）。
  {
    label: "Chrome DevTools（网页调试与抓报错）",
    note: "Google Chrome DevTools 官方 MCP：侧重读控制台报错、失败网络请求、页面排版检查与性能分析。默认隔离档案并关闭使用统计上报。",
    name: "chrome-devtools",
    kind: "stdio",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp@latest", "--isolated", "--no-usage-statistics"],
    startupTimeoutMs: 30_000,
    probeKind: "browser",
    setup: {
      intro:
        "Google 官方 Chrome DevTools MCP，适合在改网页或排查前端问题时直接读取控制台报错、网络请求详情、DOM 结构与页面截图。",
      steps: [
        {
          id: "npx",
          nodeRequirement: "chrome-devtools",
          label:
            "安装 Node.js 20.19+ / 22.12+ 或 23+（提供 npx 启动 chrome-devtools-mcp）",
          href: NODE_INSTALL,
        },
        {
          id: "google-chrome",
          label: "安装 Google Chrome（官方仅保证支持 Chrome 稳定版）",
          href: CHROME_INSTALL,
        },
      ],
      after:
        "默认已启用 --isolated（不碰个人 Chrome 登录态）与 --no-usage-statistics（关闭使用统计上报）；如需后台静默运行，可在下方「高级配置」补一行 --headless。",
    },
  },
  // Context7 官方远程 MCP（upstash/context7）：写代码时实时查主流库与框架的最新官方文档，纯只读。
  {
    label: "Context7（查最新代码库文档）",
    note: "Upstash 官方 Context7 托管 MCP：让各家 CLI 写代码时实时查询各框架与库的最新官方文档，避免用过时 API。纯只读，不填密钥即可直接试用（有匿名频次上限）；高频使用时可在 context7.com 免费申请 API key，在下方请求头添加一行 Authorization = Bearer ${CONTEXT7_API_KEY} 提额。",
    name: "context7",
    kind: "remote",
    url: "https://mcp.context7.com/mcp",
  },
  // GitHub 官方托管 MCP（github/github-mcp-server）：直连 api.githubcopilot.com/mcp/，用 Fine-grained PAT 或 OAuth 授权。
  {
    label: "GitHub（查 PR 评论、Issue 与仓库）",
    note: "GitHub 官方托管 MCP：让各家 CLI 直接看 PR 评论、Issue 讨论、CI 失败日志与搜索代码。把 GitHub 个人访问令牌（Fine-grained PAT）填到下方密钥栏即可，密钥加密保存并一次分发给各家 CLI。若只想让 AI 只读、禁止发评论或改仓，请把上方 URL 改为 https://api.githubcopilot.com/mcp/readonly；想改用浏览器 OAuth 登录可删掉下方 Authorization 请求头。",
    name: "github",
    kind: "remote",
    url: "https://api.githubcopilot.com/mcp/",
    headers: [
      { key: "Authorization", value: "Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}" },
    ],
  },
  // Bytebase 开源 DBHub MCP（bytebase/dbhub）：统一连接 SQLite / PostgreSQL / MySQL / MariaDB / SQL Server / Oracle / ClickHouse。
  // 用同名环境变量 DSN=${DSN}，同时满足 Codex env_vars 同名转发校验与 Mesa 密钥不落明文红线。
  {
    label: "DBHub（数据库探查：SQLite / Postgres / MySQL）",
    note: "Bytebase 开源 DBHub MCP：一套接口查 SQLite、PostgreSQL、MySQL、MariaDB、SQL Server、Oracle、ClickHouse 表结构与抽样数据。把连接串（DSN）填进下方密钥栏，密钥不落各家 CLI 配置文件。强烈建议使用仅含 SELECT 权限的只读账号；Mesa 审批卡也会自动拦截写库和删表语句。",
    name: "dbhub",
    kind: "stdio",
    command: "npx",
    args: ["-y", "@bytebase/dbhub@latest"],
    env: [{ key: "DSN", value: "${DSN}" }],
    startupTimeoutMs: 30_000,
    probeKind: "node",
    setup: {
      intro:
        "通过本地 DBHub 进程连接 SQLite、PostgreSQL、MySQL、MariaDB、SQL Server、Oracle、ClickHouse 等数据库，让各家 CLI 查表结构和采样数据不必手写脚本。连接串会加密存在 Mesa 密钥库里，不以明文写进各家 CLI 配置。",
      steps: [
        {
          id: "npx",
          nodeRequirement: "node22_5",
          label: "安装 Node.js 22.5 或更新版本（提供 npx 启动 @bytebase/dbhub）",
          href: NODE_INSTALL,
        },
      ],
      after:
        "DSN 示例：SQLite 填 sqlite:///绝对路径/data.db，PostgreSQL 填 postgresql://只读账号:密码@localhost:5432/库名。强烈建议使用只读账号；Mesa 审批卡会自动拦截写库和删表语句。",
    },
  },
  // Consensus 官方 hosted MCP（lit-search 技能推荐）；支持 API key（Bearer）或个人账号 OAuth 登录。
  // Bearer 后用 ${VAR} 带括号写法：claude/codebuddy/cursor 只插值 ${VAR} 形式（matrix §10.3）
  {
    label: "Consensus（学术搜索）",
    note: "Consensus 官方 hosted MCP。把 API key 填到下面的密钥栏，Mesa 保存后注入给 Agent（请求头保持 Bearer ${CONSENSUS_API_KEY}，密钥不落清单）。如果使用个人账号且不想填密钥，也可以删掉下方 Authorization 请求头，保存分发后改走浏览器 OAuth 登录。",
    name: "consensus",
    kind: "remote",
    url: "https://mcp.consensus.app/mcp",
    headers: [
      { key: "Authorization", value: "Bearer ${CONSENSUS_API_KEY}" },
    ],
  },
  // Undermind 官方 hosted MCP（lit-search 技能推荐）。认证走 OAuth（无 API key）：
  // 官方端点实测 401 + WWW-Authenticate（RFC 9728），支持它的客户端会自动拉起浏览器授权
  {
    label: "Undermind（文献语义搜索）",
    note: "Undermind 官方 hosted MCP。认证走 OAuth（没有 API key）：保存分发后，在用到它的 CLI 里登录一次、浏览器授权即可（Codex：codex mcp login undermind；Claude Code：claude mcp login undermind；OpenCode：opencode mcp auth undermind；Cursor：cursor-agent mcp login undermind；Grok：grok mcp login undermind；Gemini / Qwen 在对话里输入 /mcp auth undermind）。Mesa 连通检测对 OAuth 会显示未登录，不代表条目坏了。登录成功后必须新开会话。",
    name: "undermind",
    kind: "remote",
    url: "https://mcp.undermind.ai/mcp",
  },
  // Blender 官方 MCP（blender.org/lab）：stdio 进程 + Blender 内插件，不是 hosted URL。
  // 命令口径来自官方 Setup wiki（uv --directory <repo>/mcp run blender-mcp）；保留 --with mcp<2 兼容早期克隆仓库。
  {
    label: "Blender（3D 场景）",
    note: "Blender 官方 MCP。按表单步骤装好后添加并启用，新开的对话即可用。需要 Blender 开着。",
    name: "blender",
    kind: "stdio",
    command: "uv",
    args: [
      "--directory",
      "{home}/blender_mcp/mcp",
      "run",
      "--with",
      "mcp<2",
      "blender-mcp",
    ],
    startupTimeoutMs: 30_000,
    probeKind: "blender",
    setup: {
      intro:
        "这不是填 URL 就能连的远程服务。Agent 通过本机 blender-mcp 进程连到正在运行的 Blender。按顺序做完下面几步，表单里的命令已经按你家目录填好，不用改路径。",
      steps: [
        {
          id: "blender",
          label: "安装 Blender 5.1 或更新（低于此版本没有对接能力）",
          href: "https://www.blender.org/download/",
        },
        {
          id: "addon",
          label:
            "安装官方 MCP 插件：把安装包拖进 Blender 两次（先加 Blender Lab 仓库，再装插件），然后启用",
          href: BLENDER_ADDON,
        },
        {
          id: "uv",
          label: "安装 uv（用来启动 blender-mcp）",
          href: UV_INSTALL,
          command: "curl -LsSf https://astral.sh/uv/install.sh | sh",
          when: "unix",
        },
        {
          id: "uv",
          label: "安装 uv（用来启动 blender-mcp）",
          href: UV_INSTALL,
          when: "windows",
        },
        {
          id: "repo",
          label:
            "把官方仓库克隆到家目录（与表单路径一致；目录已存在则跳过）",
          command: `git clone ${BLENDER_REPO} "{home}/blender_mcp"`,
        },
        {
          id: "running",
          label:
            "打开 Blender → 编辑 → 偏好设置（Mac：顶部菜单 Blender → 设置）→ 左侧「扩展」，搜索 MCP 并点开。勾选 Auto Start；若写着 Server is stopped，点 Start MCP Bridge Server。系统页还要允许联网，否则起不来。保持这个窗口开着。",
          href: BLENDER_ADDON,
        },
      ],
      after:
        "连通检测与日常使用都需要保持 Blender 打开；首次运行 uv 安装依赖可能耗时十几秒（命令保留 --with mcp<2 以兼容早先克隆的仓库）。",
      warning:
        "官方安全提醒：模型生成的代码会在 Blender 内无防护执行，请勿对着存有重要工程的本机开启。",
    },
  },
];
