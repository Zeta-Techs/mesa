import {
  AlertTriangle,
  BookOpen,
  BookOpenText,
  Box,
  Bug,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardPaste,
  Copy,
  Database,
  ExternalLink,
  GitBranch,
  Globe,
  LoaderCircle,
  MoreHorizontal,
  PackagePlus,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AGENTS } from "../types";
import { IS_WINDOWS } from "../hotkeys";
import { useAppStore } from "../store";
import type {
  AgentCapabilitiesDto,
  McpCommandFixCandidate,
  McpEnvPair,
  McpEnvSecretHintDto,
  McpHealthDto,
  McpOauthAgentDto,
  McpServerDto,
  ProjectDto,
} from "../types";
import { confirmDialog } from "../components/ConfirmDialog";
import ContextMenu from "../components/ContextMenu";
import { Modal } from "../components/Modal";
import { HoverTip, useHoverTip } from "../components/HoverTip";
import { mcpHealthLabel, shortenCommand } from "../mcp-display";
import type { McpHealthView } from "../mcp-display";
import {
  isAdoptedMcp,
  mcpCmdPathBadge,
  mcpDeleteImpact,
  mcpDistBadge,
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
} from "../mcp-display";
import {
  EmptyState,
  FoldMark,
  InlineNotice,
  LoadingRows,
  PageFrame,
  PageHeader,
  PageToolbar,
  PaneSearch,
  SegTabs,
  paneOutlineButtonClass,
  primaryActionClass,
  secondaryActionClass,
  quietActionClass,
  ghostActionClass,
  fieldClass,
  RowAction,
  Toggle,
  hoverRevealClass,
  dangerActionClass,
  NoticeBar,
} from "../components/PageFrame";
import AgentIcon from "../components/AgentIcon";
import {
  applyBlenderMcpProbe,
  applyBrowserMcpProbe,
  applyMcpPreset,
  applyNodeMcpProbe,
  BROWSER_CAPTURES_TOKEN,
  MCP_PRESETS,
  partitionMcpSetupSteps,
  replaceBrowserCapturesTokenInEnv,
  writableMcpAgentIds,
  type AppliedMcpPreset,
  type BlenderMcpProbe,
  type BrowserMcpProbe,
  type McpPreset,
  type McpSetupProbeKind,
  type NodeMcpProbe,
  type ResolvedMcpSetup,
} from "../mcp-presets";
import {
  buildMcpServerFromForm,
  cloneMcpArgs,
  formatMcpCommandPreview,
} from "../mcp-args";
import {
  McpArgsArrayEditor,
  McpConfigSafetyDrawer,
} from "../components/McpArgsAndSafetyPanel";
import { ToolImpactAndSelectiveActionModal } from "../components/ProjectToolBindingModal";
import ToolLibraryHeaderBar from "../components/ToolLibraryHeaderBar";
import {
  filterMcpsBySharedScope,
  getToolLibrarySharedFilter,
  registerToolLibraryPageNavigator,
  resetToolLibrarySharedFilter,
  subscribeToolLibraryFilter,
  updateToolLibrarySharedFilter,
} from "../tool-library";

/** 行首健康状态点（v3.93）：未检测不渲染（无状态不渲染状态点）；检测过 = 绿/红点 + 延迟，
 *  悬浮看 detail/error 全文，点击重新检测。↯ 行内测试与这里是同一触发。
 *  at 有值 = 展示的是清单里沉淀的上次结果（文案带「上次检测」前缀，与实时结果区分） */
function HealthDot({
  health,
  at,
  oauth,
  onCheck,
}: {
  health: McpHealthView | "checking" | undefined;
  at?: string | null;
  /** OAuth 条目各 Agent 的登录汇总：都登上了点就是绿的（401 是 Mesa 探测不带令牌） */
  oauth?: "all" | "some" | "none" | null;
  onCheck: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const { tip, show, hide } = useHoverTip(ref);
  const text = mcpHealthText(health, at, oauth);
  if (!health || !text) {
    return (
      <button
        ref={ref}
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onCheck();
        }}
        onMouseEnter={show}
        onMouseLeave={hide}
        aria-label="尚未检测，点击测试连通性"
        className="flex h-7 w-5 shrink-0 items-center justify-center rounded-md hover:bg-hover"
      >
        <span className="size-2 rounded-full border border-l4/60" aria-hidden="true" />
        <HoverTip tip={tip} text="尚未检测，点击测试连通性" />
      </button>
    );
  }
  const checking = health === "checking";
  const needsLogin = !checking && mcpHealthNeedsLogin(health);
  const ok = !checking && (health.ok || (needsLogin && oauth === "all"));
  return (
    <button
      ref={ref}
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onCheck();
      }}
      onMouseEnter={show}
      onMouseLeave={hide}
      aria-label={
        checking
          ? "正在检测"
          : ok
            ? needsLogin
              ? "已登录"
              : "连通正常"
            : needsLogin
              ? "需 OAuth 登录"
              : "未连通"
      }
      className="flex h-7 w-5 shrink-0 items-center justify-center rounded-md hover:bg-hover"
    >
      <span
        className={`size-2 rounded-full ${
          checking
            ? "animate-pulse bg-l4"
            : ok
              ? "bg-ok-text"
              : needsLogin
                ? "bg-warn-text"
                : "bg-err-text"
        }`}
      />
      <HoverTip tip={tip} text={text} />
    </button>
  );
}

/** 收编候选（后端 discover_mcp_servers） */
interface DiscoveredMcp {
  agent: string;
  name: string;
  summary: string;
  /** 命令是相对路径（./ ../ 开头）：来源 Agent 的运行语境下才解析得到，收编时后端会先尝试落绝对路径 */
  relativeCommand: boolean;
}

/** MCP 页（matrix §10 调研落地）：统一清单 + 一键分发到各 CLI 的用户级配置。
 *  分发只写用户级（项目级有审批闸），密钥用 $VAR 引用不落明文 */

// 「添加 MCP」菜单里预设也要有图标：菜单只要有一行带图标就给每行留图标位，预设空着一格看着像缩进没对齐
const PRESET_ICONS: Record<string, LucideIcon> = {
  playwright: Globe,
  "chrome-devtools": Bug,
  context7: BookOpen,
  github: GitBranch,
  dbhub: Database,
  consensus: Search,
  undermind: BookOpenText,
  blender: Box,
};

const EMPTY_FORM = {
  name: "",
  kind: "stdio" as "stdio" | "remote",
  command: "",
  args: [] as string[],
  cwd: "",
  env: [] as McpEnvPair[],
  url: "",
  headers: [] as McpEnvPair[],
  timeoutText: "", // 启动超时（秒），可空
  readonly: false,
  extraFields: {} as Record<string, unknown>,
};

type Form = typeof EMPTY_FORM;

function formFrom(s: McpServerDto): Form {
  return {
    name: s.name,
    kind: s.kind,
    command: s.command,
    args: cloneMcpArgs(s.args),
    cwd: s.cwd,
    env: s.env.map((p) => ({ ...p })),
    url: s.url,
    headers: s.headers.map((p) => ({ ...p })),
    timeoutText: s.startupTimeoutMs
      ? String(Math.round(s.startupTimeoutMs / 1000))
      : "",
    readonly: Boolean(s.readonly),
    extraFields: { ...(s.extraFields ?? {}) },
  };
}

/** 预设 → 添加表单（键值对克隆，避免编辑时改到预设常量） */
function formFromApplied(p: AppliedMcpPreset): Form {
  return {
    ...EMPTY_FORM,
    name: p.name,
    kind: p.kind,
    command: p.command,
    args: cloneMcpArgs(p.args),
    env: p.env.map((x) => ({ ...x })),
    url: p.url,
    headers: p.headers.map((x) => ({ ...x })),
    timeoutText:
      p.startupTimeoutMs != null
        ? String(Math.round(p.startupTimeoutMs / 1000))
        : "",
  };
}

/** 键值对编辑行组（env / headers 共用） */
function PairEditor({
  label,
  pairs,
  onChange,
}: {
  label: string;
  pairs: McpEnvPair[];
  onChange: (next: McpEnvPair[]) => void;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <span className="text-xs text-l3">{label}</span>
        <button
          type="button"
          className="text-xs text-l4 hover:text-l1"
          onClick={() => onChange([...pairs, { key: "", value: "" }])}
        >
          ＋ 添加
        </button>
      </div>
      <div className="space-y-1">
        {pairs.map((p, i) => (
          <div key={i} className="flex items-center gap-2">
            <input
              className={`${fieldClass} basis-40 shrink-0 grow-0`}
              placeholder="KEY"
              value={p.key}
              onChange={(e) => {
                const next = [...pairs];
                next[i] = { ...p, key: e.target.value };
                onChange(next);
              }}
            />
            <input
              className={`${fieldClass} min-w-0 flex-1 font-mono`}
              placeholder="值，或 $VAR 引用环境变量"
              value={p.value}
              onChange={(e) => {
                const next = [...pairs];
                next[i] = { ...p, value: e.target.value };
                onChange(next);
              }}
            />
            <button
              type="button"
              aria-label="删除该行"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-xs text-l4 hover:bg-hover hover:text-err-text"
              onClick={() => onChange(pairs.filter((_, j) => j !== i))}
            >
              ✕
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function McpSecretFields({
  names,
  drafts,
  hints,
  onChange,
  framed = false,
}: {
  names: string[];
  drafts: Record<string, string>;
  hints: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  /** 预设弹窗前置展示时用柔和卡片收拢，一眼聚焦必填项 */
  framed?: boolean;
}) {
  if (names.length === 0) return null;
  const body = (
    <div className="space-y-2.5">
      {names.map((name) => (
        <label key={name} className="block">
          <span className="mb-1 block text-xs font-medium text-l2">
            {mcpSecretFieldLabel(name)}
          </span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            className={`${fieldClass} font-mono`}
            placeholder={mcpSecretPlaceholder(hints[name])}
            value={drafts[name] ?? ""}
            onChange={(e) => onChange({ ...drafts, [name]: e.target.value })}
          />
          {name === "CONSENSUS_API_KEY" && (
            <p className="mt-1 text-micro text-l4">
              在 Consensus 账号复制 API key（ak_ 开头）贴到这里；Mesa 保存后安全注入，不写入 CLI 明文配置。
            </p>
          )}
        </label>
      ))}
    </div>
  );
  if (!framed) return body;
  return (
    <div className="ccode-well rounded-xl border border-hairline p-3.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-l2">必填凭证</span>
        <span className="text-micro text-l4">加密存本机，不落各 CLI 明文</span>
      </div>
      {body}
    </div>
  );
}

export default function McpPage({ visible }: { visible: boolean }) {
  const [servers, setServers] = useState<McpServerDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [modal, setModal] = useState<{
    id: string | null;
    form: Form;
    /** 从预设打开时的顶部提示（密钥要求等） */
    note?: string;
    setup?: ResolvedMcpSetup;
    probeKind?: McpSetupProbeKind;
    setupChecking?: boolean;
    /** 从「添加 MCP」菜单的预设打开：新建保存时自动分发到能写 MCP 的 Agent */
    fromPreset?: boolean;
    /** 预设标识与展示短名（用于标题图标与标题文案） */
    presetName?: string;
    presetTitle?: string;
    /** 引导卡中已就绪项是否展开查看明细（有待办或全就绪时默认收拢成一行摘要） */
    showDoneSteps?: boolean;
    /** 预设模式下底层预填参数是否展开编辑（默认折叠预览，减少弹窗压迫感） */
    showAdvanced?: boolean;
    /** 密钥栏草稿：空 = 不改已存值 */
    secretDrafts?: Record<string, string>;
  } | null>(null);
  const [secretHints, setSecretHints] = useState<Record<string, string>>({});
  const [homeDir, setHomeDir] = useState("");
  const [saving, setSaving] = useState(false);
  const [applying, setApplying] = useState<Record<string, boolean>>({});
  const applyingRef = useRef<Set<string>>(new Set());
  function beginApply(key: string): boolean {
    if (applyingRef.current.has(key)) return false;
    applyingRef.current.add(key);
    setApplying((prev) => ({ ...prev, [key]: true }));
    return true;
  }
  function endApply(key: string) {
    applyingRef.current.delete(key);
    setApplying((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }
  const [expanded, setExpanded] = useState<string | null>(null);
  // 分发五态缓存（server id → agent id → off|ok|modified|missing|disabled_externally）：
  // 探测要读各 CLI 的配置文件，不轮询；但缓存在三个时机主动作废——展开条目、
  // 回到本页（外部如 codex 客户端可能已改过配置）、分发写操作后（toggleApp 里删键）
  const [distStatus, setDistStatus] = useState<
    Record<string, Record<string, string>>
  >({});
  // 2026-10-17 起不只读展开那一条：收起的行也要能在「用于」列标出「N 处异常」，
  // 否则外部删掉的条目只有点开才看得见。每条只在缓存缺失时读一次（同一份作废时机）
  const distInflight = useRef(new Set<string>());
  useEffect(() => {
    if (!visible) return;
    for (const server of servers) {
      if (!server.enabled || distStatus[server.id] || distInflight.current.has(server.id))
        continue;
      const id = server.id;
      distInflight.current.add(id);
      invoke<Record<string, string>>("mcp_distribution_status", { id })
        .then((m) => setDistStatus((prev) => ({ ...prev, [id]: m })))
        .catch(() => {
          if (expanded === id) toast("MCP 分发状态读取失败，可重新展开重试");
        })
        .finally(() => distInflight.current.delete(id));
    }
  }, [servers, expanded, visible, distStatus]);
  // 回到本页时整体作废（展开中的条目会经上面的 effect 自动重读）
  useEffect(() => {
    if (visible) setDistStatus({});
  }, [visible]);
  // 能力表（agent_capabilities）：只读 Agent 的分发开关换「只读」+ 原因提示，与后端报错同源
  const [caps, setCaps] = useState<Record<string, AgentCapabilitiesDto>>({});
  useEffect(() => {
    if (!visible) return;
    invoke<AgentCapabilitiesDto[]>("agent_capabilities")
      .then((list) =>
        setCaps(Object.fromEntries(list.map((c) => [c.agent, c]))),
      )
      .catch((reason) =>
        setError(`读取 MCP 分发能力失败：${String(reason)}`),
      );
  }, [visible]);
  // 页头「添加 MCP」下拉：自己填写 / 内置预设（mcp-presets.ts，加预设 = 加一条）/ 收编现有配置 / 粘贴导入。
  // 原先预设与收编、粘贴分在「预设 ▾」和 ⋯ 两处，同一件事三个入口（2026-10-23 审查合并）
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number; server: McpServerDto } | null>(null);
  const [mcpImpactTarget, setMcpImpactTarget] = useState<{
    server: McpServerDto;
    action: "upgrade" | "delete";
  } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredMcp[]>([]);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  // 粘贴导入两阶段：先解析预览（命令清单可见才允许入库），确认后才写
  const [pastePreview, setPastePreview] = useState<{
    servers: McpServerDto[];
    skipped: string[];
    suspects: string[];
  } | null>(null);
  // 命令路径健康（mcp_command_path_status 只读探测）：server id → ok|relative|missing，
  // 只有 relative/missing 出告警徽标；随 load 刷新
  const [cmdPathStatus, setCmdPathStatus] = useState<Record<string, string>>({});
  // 「修复为绝对路径」多候选弹层：唯一命中走确认弹层，多命中在这里让用户选
  const [fixTarget, setFixTarget] = useState<{
    server: McpServerDto;
    candidates: McpCommandFixCandidate[];
  } | null>(null);
  const [fixing, setFixing] = useState(false);

  const load = useCallback(async () => {
    try {
      setServers(await invoke<McpServerDto[]>("list_mcp_servers"));
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
    invoke<McpEnvSecretHintDto[]>("list_mcp_env_secrets")
      .then((list) => {
        const next: Record<string, string> = {};
        for (const item of list) next[item.name] = item.hint;
        setSecretHints(next);
      })
      .catch(() => setSecretHints({}));
    // 命令路径健康探测（只读）：失败必须可见，避免把“检查失败”误认为路径正常
    invoke<Record<string, string>>("mcp_command_path_status")
      .then(setCmdPathStatus)
      .catch((reason) => {
        setCmdPathStatus({});
        setError(`MCP 命令路径检查失败：${String(reason)}`);
      });
  }, []);

  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);
  useEffect(() => {
    if (!visible || homeDir) return;
    void invoke<string>("home_dir")
      .then(setHomeDir)
      .catch(() => {});
  }, [visible, homeDir]);

  function toast(text: string) {
    setNotice(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimerRef.current = null;
    }, 4000);
  }
  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  async function refreshSetupProbe(kind: McpSetupProbeKind) {
    const markChecking = (setup: ResolvedMcpSetup) =>
      kind === "browser"
        ? applyBrowserMcpProbe(setup, null, true)
        : kind === "node"
          ? applyNodeMcpProbe(setup, null, true)
          : applyBlenderMcpProbe(setup, null, true);
    setModal((m) =>
      m?.setup && m.probeKind === kind
        ? {
            ...m,
            setupChecking: true,
            setup: markChecking(m.setup),
          }
        : m,
    );
    try {
      if (kind === "browser") {
        const probe = await invoke<BrowserMcpProbe>("probe_browser_mcp_setup");
        setModal((m) =>
          m?.setup && m.probeKind === "browser"
            ? {
                ...m,
                setupChecking: false,
                form: {
                  ...m.form,
                  env: replaceBrowserCapturesTokenInEnv(m.form.env, probe.outputDir),
                },
                setup: applyBrowserMcpProbe(m.setup, probe),
              }
            : m,
        );
      } else if (kind === "node") {
        const probe = await invoke<NodeMcpProbe>("probe_node_mcp_setup");
        setModal((m) =>
          m?.setup && m.probeKind === "node"
            ? {
                ...m,
                setupChecking: false,
                setup: applyNodeMcpProbe(m.setup, probe),
              }
            : m,
        );
      } else {
        const probe = await invoke<BlenderMcpProbe>("probe_blender_mcp_setup");
        setModal((m) =>
          m?.setup && m.probeKind === "blender"
            ? {
                ...m,
                setupChecking: false,
                setup: applyBlenderMcpProbe(m.setup, probe),
              }
            : m,
        );
      }
    } catch (e) {
      setModal((m) =>
        m && m.probeKind === kind
          ? {
              ...m,
              setupChecking: false,
              setup: m.setup
                ? { ...m.setup, progress: `检测失败：${String(e)}` }
                : m.setup,
            }
          : m,
      );
    }
  }

  async function openPreset(p: McpPreset) {
    let home = homeDir;
    if (!home) {
      try {
        home = await invoke<string>("home_dir");
        setHomeDir(home);
      } catch {
        home = "";
      }
    }
    const applied = applyMcpPreset(p, home, IS_WINDOWS);
    const probeKind: McpSetupProbeKind | undefined =
      p.probeKind ?? (applied.setup?.steps.some((s) => s.id) ? "blender" : undefined);
    const presetTitle = p.label.split(/[（(]/)[0]?.trim() || p.name;
    setModal({
      id: null,
      form: formFromApplied(applied),
      note: applied.setup ? undefined : applied.note,
      setup:
        applied.setup && probeKind
          ? probeKind === "browser"
            ? applyBrowserMcpProbe(applied.setup, null, true)
            : probeKind === "node"
              ? applyNodeMcpProbe(applied.setup, null, true)
              : applyBlenderMcpProbe(applied.setup, null, true)
          : applied.setup ?? undefined,
      probeKind,
      setupChecking: Boolean(applied.setup && probeKind),
      fromPreset: true,
      presetName: p.name,
      presetTitle,
      showDoneSteps: false,
      showAdvanced: false,
    });
    if (applied.setup && probeKind) void refreshSetupProbe(probeKind);
  }

  const pendingMcpPreset = useAppStore((s) => s.pendingMcpPreset);
  // 本机检测结果：分发格里未安装的 CLI 降权（写进去也没人读）；检测未就位时不降权
  const detectedAgents = useAppStore((s) => s.agents);
  const installedAgentIds = detectedAgents.filter((a) => a.binaryPath).map((a) => a.id);
  const presetTargets = writableMcpAgentIds(
    AGENTS.map((a) => a.id),
    caps,
    installedAgentIds,
  );
  const agentLabel = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;
  const setPendingMcpPreset = useAppStore((s) => s.setPendingMcpPreset);
  useEffect(() => {
    if (!visible || !pendingMcpPreset) return;
    const preset = MCP_PRESETS.find((item) => item.name === pendingMcpPreset);
    setPendingMcpPreset(null);
    if (preset) void openPreset(preset);
  }, [visible, pendingMcpPreset, setPendingMcpPreset]);

  // $VAR 引用分发预检（只读 command，非阻断警告）：同一组缺失变量同一会话只提示一次，
  // 只在用户确认后记签名——拒绝=动作没发生，下次照旧问
  const envWarnedRef = useRef<Set<string>>(new Set());
  async function confirmMissingEnv(
    pairs: McpEnvPair[],
    action: "保存" | "分发",
    pendingSecrets?: Record<string, string>,
  ): Promise<boolean> {
    const missing = await invoke<string[]>("mcp_missing_env_refs", {
      pairs,
      pendingSecrets: pendingSecrets ?? {},
    }).catch(
      () => [] as string[], // 预检失败不阻断主动作（宁可少提示）
    );
    if (missing.length === 0) return true;
    const sig = missingEnvSignature(missing);
    if (envWarnedRef.current.has(sig)) return true;
    const ok = await confirmDialog(missingEnvWarnText(missing, action));
    if (ok) envWarnedRef.current.add(sig);
    return ok;
  }

  async function save() {
    if (!modal) return;
    setSaving(true);
    setError(null);
    const f = modal.form;
    try {
      let envPairs = f.env.filter((p) => p.key.trim());
      if (envPairs.some((p) => p.value.includes(BROWSER_CAPTURES_TOKEN))) {
        try {
          const probe = await invoke<BrowserMcpProbe>("probe_browser_mcp_setup");
          envPairs = replaceBrowserCapturesTokenInEnv(envPairs, probe.outputDir);
        } catch {
          // 探测失败则去掉未展开的占位变量，避免写入字面量目录名
        }
        envPairs = envPairs.filter((p) => !p.value.includes(BROWSER_CAPTURES_TOKEN));
      }
      const existing = modal.id ? servers.find((x) => x.id === modal.id) ?? null : null;
      const server: McpServerDto = buildMcpServerFromForm(
        existing ? { ...existing, id: modal.id! } : null,
        f,
        envPairs,
      );
      const envSecrets: Record<string, string> = {};
      for (const [name, value] of Object.entries(modal.secretDrafts ?? {})) {
        const trimmed = value.trim();
        if (trimmed) envSecrets[name] = trimmed;
      }
      // $VAR 引用预检：保存前先问（分发后 MCP 可能起不来），非阻断
      if (
        !(await confirmMissingEnv(
          [...server.env, ...server.headers],
          "保存",
          envSecrets,
        ))
      ) {
        setSaving(false);
        return;
      }
      let list = await invoke<McpServerDto[]>("save_mcp_server", {
        server,
        // 参数已废弃（后端对明文密钥一律拒绝，不再确认放行），保留仅为兼容命令签名
        allowPlaintext: false,
        envSecrets,
      });
      const isNewPreset = !modal.id && modal.fromPreset;
      const saved = list.find((s) => s.name === server.name);
      if (isNewPreset && saved) {
        const targets = presetTargets;
        const failed: { id: string; reason: string }[] = [];
        for (const agent of targets) {
          try {
            list = await invoke<McpServerDto[]>("set_mcp_server_app", {
              id: saved.id,
              agent,
              enabled: true,
              force: false,
            });
          } catch (e) {
            failed.push({ id: agent, reason: String(e) });
          }
        }
        setDistStatus((prev) => {
          const next = { ...prev };
          delete next[saved.id];
          return next;
        });
        toast(
          targets.length === 0
            ? "已保存。到列表里打开要用的 Agent 开关。"
            : failed.length === 0
              ? `已添加并启用到 ${targets.map(agentLabel).join("、")}。新开的对话即可用。`
              : `已添加；未写入：${failed
                  .map((f) => `${agentLabel(f.id)}（${f.reason}）`)
                  .join("；")}。其余已启用。`,
        );
      } else {
        toast("已保存");
      }
      setServers(list);
      setModal(null);
      invoke<McpEnvSecretHintDto[]>("list_mcp_env_secrets")
        .then((items) => {
          const next: Record<string, string> = {};
          for (const item of items) next[item.name] = item.hint;
          setSecretHints(next);
        })
        .catch(() => {});
    } catch (e) {
      // 明文密钥已由后端一律拒绝（报文里含改引用引导），直接展示
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  // 连通性检测结果缓存（server id → 结果 | 检测中）：仅手动触发（行内 ↯ / 状态点点按），
  // 不进页面自动全量跑——拉起 N 个 stdio 进程的代价不该由打开页面承担
  const [health, setHealth] = useState<Record<string, McpHealthDto | "checking">>(
    {},
  );
  /** 实时结果优先；没测过实时就回落清单里沉淀的上次结果 */
  const shownHealthOf = (s: McpServerDto): McpHealthView | "checking" | undefined =>
    health[s.id] ??
    (s.lastCheck
      ? {
          ok: s.lastCheck.ok,
          latencyMs: s.lastCheck.latencyMs,
          error: s.lastCheck.error,
          detail: null,
        }
      : undefined);

  // OAuth 登录态（server id → 各已分发 Agent 的登录态）：令牌在各 CLI 手里，Mesa 探测永远 401，
  // 登没登上只能问 CLI。只查体检判为「要登录」的条目；回到本页整体作废（多半刚去终端登过）
  const [oauth, setOauth] = useState<Record<string, McpOauthAgentDto[] | "checking">>({});
  const oauthInflight = useRef(new Set<string>());
  const checkOauth = useCallback(async (s: McpServerDto) => {
    const agents = AGENTS.filter((a) => s.apps[a.id]).map((a) => a.id);
    if (oauthInflight.current.has(s.id)) return;
    oauthInflight.current.add(s.id);
    setOauth((prev) => ({ ...prev, [s.id]: "checking" }));
    try {
      const rows = await invoke<McpOauthAgentDto[]>("mcp_oauth_status", {
        name: s.name,
        agents,
      });
      setOauth((prev) => ({ ...prev, [s.id]: rows }));
    } catch {
      // 记空表而不是删键：删了 effect 会立刻重查，查不动的机器上原地打转
      setOauth((prev) => ({ ...prev, [s.id]: [] }));
    } finally {
      oauthInflight.current.delete(s.id);
    }
  }, []);
  useEffect(() => {
    if (visible) setOauth({});
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    for (const s of servers) {
      if (!s.enabled || s.kind !== "remote" || oauth[s.id]) continue;
      if (!mcpHealthNeedsLogin(shownHealthOf(s))) continue;
      void checkOauth(s);
    }
  }, [visible, servers, health, oauth, checkOauth]);

  /** 「登录」：开一个 shell 标签执行这家的登录命令（同连接页「官方登录」），回到本页自动重查 */
  function startOauthLogin(s: McpServerDto, agentId: string, command: string) {
    const label = AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
    const store = useAppStore.getState();
    store.setPendingTerminal({
      cwd: "~",
      extraEnv: {},
      title: `登录 ${s.name}（${label}）`,
      prefillCommand: command,
      shellOnly: true,
      reuseKey: `mcp-login:${s.name}:${agentId}`,
    });
    store.setPage("terminal");
  }

  /** 现场连通性检测：stdio = 拉起进程握手 initialize；remote = POST 探活（8s 上限） */
  async function checkHealth(s: McpServerDto) {
    setHealth((prev) => ({ ...prev, [s.id]: "checking" }));
    try {
      const h = await invoke<McpHealthDto>("check_mcp_server", { id: s.id });
      setHealth((prev) => ({ ...prev, [s.id]: h }));
    } catch (e) {
      setHealth((prev) => ({
        ...prev,
        [s.id]: {
          ok: false,
          latencyMs: 0,
          error: String(e),
          detail: null,
          status: "error",
        },
      }));
    }
  }

  // 批量检测（页头「全部检测」）：后端分波并发（每波 4 个）跑完所有启用的 server 后
  // 一次性回填——不做渐进式事件，实现简单且一次「全部检测」本来就要等到最后一条才敢报喜
  const [checkingAll, setCheckingAll] = useState(false);
  async function checkAllHealth() {
    if (checkingAll) return;
    setCheckingAll(true);
    setError(null);
    try {
      const results =
        await invoke<Record<string, McpHealthDto>>("check_all_mcp_servers");
      setHealth((prev) => ({ ...prev, ...results }));
      const total = Object.keys(results).length;
      const okCount = Object.values(results).filter((h) => h.ok).length;
      // 后端已把结果沉淀进清单 last_check，重读让行内状态与落盘一致
      await load();
      toast(
        total === 0
          ? "没有已启用的 MCP 需要检测"
          : `全部检测完成：${okCount}/${total} 正常`,
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setCheckingAll(false);
    }
  }

  /** 全局启用/停用：停用从各 Agent 移除条目但保留分发映射（重开按原样重投） */
  async function setEnabled(s: McpServerDto, enabled: boolean) {
    const key = `${s.id}:__global__`;
    if (!beginApply(key)) return;
    setError(null);
    try {
      setServers(
        await invoke<McpServerDto[]>("set_mcp_server_enabled", {
          id: s.id,
          enabled,
          force: false,
        }),
      );
      setDistStatus((prev) => {
        const next = { ...prev };
        delete next[s.id];
        return next;
      });
      toast(
        enabled
          ? `已启用「${s.name}」并按映射重新分发`
          : `已停用「${s.name}」（分发映射保留，重新启用时恢复）`,
      );
    } catch (e) {
      const msg = String(e);
      if (msg.startsWith("EXTMOD:")) {
        const agents = msg.slice("EXTMOD:".length);
        if (
          await confirmDialog(
            `仍要停用「${s.name}」？\n\n${agents} 里它被改过，停用会把这一项移除。`,
            { danger: true },
          )
        ) {
          try {
            setServers(
              await invoke<McpServerDto[]>("set_mcp_server_enabled", {
                id: s.id,
                enabled,
                force: true,
              }),
            );
            setDistStatus((prev) => {
              const next = { ...prev };
              delete next[s.id];
              return next;
            });
            toast(
              enabled
                ? `已启用「${s.name}」并按映射重新分发`
                : `已停用「${s.name}」（分发映射保留，重新启用时恢复）`,
            );
          } catch (retry) {
            setError(String(retry));
          }
        }
      } else {
        setError(msg);
      }
    } finally {
      endApply(key);
    }
  }

  async function toggleApp(
    server: McpServerDto,
    agent: string,
    on: boolean,
    force = false,
  ) {
    const key = `${server.id}:${agent}`;
    if (applyingRef.current.has(key)) return;
    // $VAR 引用预检：拨开前先问（GUI 应用读不到 shell rc 的变量，分发后可能起不来），非阻断
    if (
      on &&
      !(await confirmMissingEnv([...server.env, ...server.headers], "分发"))
    )
      return;
    // 条目已被外部从该 Agent 配置删除：拨开 = 重新写入，先点明再执行
    if (on && !force && distStatus[server.id]?.[agent] === "missing") {
      const label = AGENTS.find((a) => a.id === agent)?.label ?? agent;
      if (
        !(await confirmDialog(
          `重新给 ${label} 加上「${server.name}」？\n\n它在 ${label} 的配置里已经被删掉了。`,
        ))
      )
        return;
    }
    // 收编条目（含旧数据空 origin，isAdoptedMcp 判定）关闭分发 = 从该 Agent 配置移除条目，
    // 先确认影响面；ccode 自建条目不加——开关语义本身就符合预期
    if (!on && !force && isAdoptedMcp(server.origin)) {
      const label = AGENTS.find((a) => a.id === agent)?.label ?? agent;
      if (
        !(await confirmDialog(
          `从 ${label} 移除「${server.name}」？\n\nMCP 清单里还留着，随时能再打开。`,
          { danger: true },
        ))
      )
        return;
    }
    if (!beginApply(key)) return;
    setError(null);
    try {
      setServers(
        await invoke<McpServerDto[]>("set_mcp_server_app", {
          id: server.id,
          agent,
          enabled: on,
          force,
        }),
      );
      // 分发状态缓存失效：刚写过，三态点必须按新结果重算
      setDistStatus((prev) => {
        const next = { ...prev };
        delete next[server.id];
        return next;
      });
      // 成功不报：这一家的开关当场翻过去就是结果（2026-11-01 用户：多余的提示删去）
    } catch (e) {
      const msg = String(e);
      // 该 Agent 里的条目被外部改过：确认后才强删（保护手调版本）
      if (msg.startsWith("EXTMOD:") && !force) {
        const label = AGENTS.find((a) => a.id === agent)?.label ?? agent;
        if (
          await confirmDialog(
            `仍要从 ${label} 移除「${server.name}」？\n\n它在那边被改过，改动会一起丢掉。`,
            { danger: true },
          )
        ) {
          try {
            setServers(
              await invoke<McpServerDto[]>("set_mcp_server_app", {
                id: server.id,
                agent,
                enabled: on,
                force: true,
              }),
            );
            setDistStatus((prev) => {
              const next = { ...prev };
              delete next[server.id];
              return next;
            });
          } catch (retry) {
            setError(String(retry));
          }
        }
      } else {
        setError(msg);
      }
    } finally {
      endApply(key);
    }
  }

  // 删除确认：收编条目（含旧数据空 origin，isAdoptedMcp 判定）走双选弹层——
  // 主选「仅从清单移除」不动 Agent 侧原有配置；ccode 自建条目维持单确认流。
  // 两条路径的确认弹层都明示影响面（apps 为 true 的 Agent 显示名列表）
  const [deleteTarget, setDeleteTarget] = useState<McpServerDto | null>(null);

  async function onDelete(server: McpServerDto) {
    if (isAdoptedMcp(server.origin)) {
      setDeleteTarget(server);
      return;
    }
    const impact = mcpDeleteImpact(server.apps, AGENTS);
    if (
      !(await confirmDialog(
        impact.length
          ? `删除 MCP「${server.name}」？\n\n${impact.join("、")} 里的这一项也会一起删掉。`
          : `删除 MCP「${server.name}」？`,
        { danger: true },
      ))
    )
      return;
    await doDelete(server, false, false);
  }

  /** 执行删除：keepAgentConfigs=true 只从清单移除，不碰任何 Agent 配置文件 */
  async function doDelete(
    server: McpServerDto,
    keepAgentConfigs: boolean,
    force: boolean,
  ) {
    try {
      setServers(
        await invoke<McpServerDto[]>("delete_mcp_server", {
          id: server.id,
          force,
          keepAgentConfigs,
        }),
      );
      setDeleteTarget(null);
      // 整条删掉的不报（行当场没了）；只从清单移除时说一句各家配置还留着
      if (keepAgentConfigs) toast("已从清单移除（各 Agent 配置中的该条目保留）");
    } catch (e) {
      const msg = String(e);
      // keepAgentConfigs=true 后端跳过 EXTMOD 预检，这里只有连同删除路径会命中
      if (msg.startsWith("EXTMOD:") && !force) {
        const agents = msg.slice("EXTMOD:".length);
        if (
          await confirmDialog(
            `仍要删除「${server.name}」？\n\n${agents} 里它被改过，改动会一起丢掉。`,
            { danger: true },
          )
        ) {
          return doDelete(server, keepAgentConfigs, true);
        }
      } else {
        setError(msg);
      }
    }
  }

  // 收编：扫描八家用户级配置里不在清单中的 server
  async function onDiscover() {
    setError(null);
    try {
      setDiscovered(await invoke<DiscoveredMcp[]>("discover_mcp_servers"));
      setDiscoverOpen(true);
    } catch (e) {
      setError(String(e));
    }
  }

  async function onAdopt(item: DiscoveredMcp) {
    setError(null);
    try {
      const outcome = await invoke<{
        servers: McpServerDto[];
        resolved: number;
        unresolved: number;
      }>("import_mcp_from_agent", {
        agent: item.agent,
        name: item.name,
      });
      setServers(outcome.servers);
      setDiscovered((prev) =>
        prev.filter((d) => !(d.agent === item.agent && d.name === item.name)),
      );
      // 相对路径命令的收编解析结果（后端 resolver）：随 toast 附注一句
      const note = mcpPathResolveNote(outcome.resolved, outcome.unresolved);
      toast(
        `已收编「${item.name}」（标记为已分发到来源 Agent）${note ? `；${note}` : ""}`,
      );
      await load(); // 重读命令路径探测，徽标立即反映收编结果
    } catch (e) {
      setError(String(e));
    }
  }

  async function onPasteParse() {
    setSaving(true);
    setError(null);
    try {
      const [servers, skipped, suspects] = await invoke<
        [McpServerDto[], string[], string[]]
      >("parse_mcp_json", { text: pasteText });
      setPastePreview({ servers, skipped, suspects });
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  async function onPasteConfirm() {
    if (!pastePreview) return;
    // 明文密钥不再支持确认放行（后端一律拒收）：预览阶段直接提示改引用
    if (pastePreview.suspects.length > 0) {
      setError(
        `检测到疑似明文密钥：${pastePreview.suspects.join("、")}。为防密钥落盘泄露，只接受 $VAR / \${VAR} 环境变量引用形式，请改用引用后重试`,
      );
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const [added, skipped, resolved, unresolved] = await invoke<
        [string[], string[], number, number]
      >("import_mcp_json", {
        text: pasteText,
        // 参数已废弃（后端对明文密钥一律拒绝），保留仅为兼容命令签名
        allowPlaintext: false,
      });
      setPasteOpen(false);
      setPasteText("");
      setPastePreview(null);
      await load();
      // 相对路径命令的解析结果附注（粘贴无来源 Agent，只按条目自己的 cwd 解）
      const note = mcpPathResolveNote(resolved, unresolved);
      toast(
        `已导入 ${added.length} 个${skipped.length ? `，跳过同名 ${skipped.length} 个（${skipped.join("、")}）` : ""}${note ? `；${note}` : ""}`,
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  // 「修复为绝对路径」（仅 relative 态）：后端 resolver（与收编同一套）出候选——
  // 唯一命中确认弹层、多命中弹层选、无命中提示手工编辑
  async function onFixCommand(s: McpServerDto) {
    setError(null);
    try {
      const candidates = await invoke<McpCommandFixCandidate[]>(
        "resolve_mcp_command_fix",
        { id: s.id },
      );
      if (candidates.length === 0) {
        setError(
          `「${s.name}」的相对路径未能解析（已试条目的工作目录与来源 Agent 的配置/插件目录），请点行内「编辑」手工改为绝对路径`,
        );
        return;
      }
      if (candidates.length === 1) {
        const c = candidates[0];
        const ok = await confirmDialog(
          `把「${s.name}」的命令改成下面这样？\n\n命令：${c.command}${c.cwd ? `\n工作目录：${c.cwd}` : ""}\n\n已分发到的 Agent 一起更新。`,
        );
        if (ok) await applyCommandFix(s, c);
        return;
      }
      setFixTarget({ server: s, candidates });
    } catch (e) {
      setError(String(e));
    }
  }

  /** 应用修复：走现有保存链路（origin/apps/last_check 由后端保留），保存即重投已分发 Agent */
  async function applyCommandFix(s: McpServerDto, fix: McpCommandFixCandidate) {
    setFixing(true);
    setError(null);
    try {
      setServers(
        await invoke<McpServerDto[]>("save_mcp_server", {
          server: { ...s, command: fix.command, cwd: fix.cwd },
          allowPlaintext: false, // 已废弃参数，见 save()
        }),
      );
      setFixTarget(null);
      await load();
      toast(`「${s.name}」的命令已修复为绝对路径`);
    } catch (e) {
      // 明文密钥已由后端一律拒绝（报文里含改引用引导），直接展示
      setError(String(e));
    } finally {
      setFixing(false);
    }
  }

  const setPage = useAppStore((s) => s.setPage);
  const [sharedFilter, setSharedFilter] = useState(getToolLibrarySharedFilter);
  const [toolProjects, setToolProjects] = useState<ProjectDto[]>([]);
  useEffect(() => subscribeToolLibraryFilter(setSharedFilter), []);
  useEffect(() => {
    if (!visible) return;
    registerToolLibraryPageNavigator((p) => setPage(p));
    void invoke<ProjectDto[]>("list_projects").then(setToolProjects).catch(() => {});
  }, [visible, setPage]);
  const [statusFilter, setStatusFilter] = useState<"all" | "enabled" | "attention">("all");
  const searchQuery = sharedFilter.query;

  function serverHasAttention(s: McpServerDto): boolean {
    if (!s.enabled) return false;
    const shownHealth = shownHealthOf(s);
    const oauthRows = oauth[s.id];
    const oauthAgents = Array.isArray(oauthRows) ? oauthRows : undefined;
    const oauthSum = mcpOauthSummary(oauthAgents);
    const hLabel = mcpHealthLabel(shownHealth, oauthSum);
    if (hLabel && (hLabel.tone === "warn" || hLabel.tone === "err")) return true;
    if (mcpCmdPathBadge(cmdPathStatus[s.id]) !== null) return true;
    if (AGENTS.some((a) => s.apps[a.id] && mcpDistBadge(distStatus[s.id]?.[a.id]) !== null)) return true;
    if (mcpEnvRefNames([...s.env, ...s.headers]).some((name) => !secretHints[name])) return true;
    return false;
  }

  const enabledCount = servers.filter((s) => s.enabled).length;
  const attentionCount = servers.filter(serverHasAttention).length;
  const hasActiveScopeFilter =
    Boolean(searchQuery.trim()) ||
    statusFilter !== "all" ||
    sharedFilter.targetAgent !== "all" ||
    sharedFilter.sourceFilter !== "all";
  const filteredServers = filterMcpsBySharedScope(
    servers,
    { ...sharedFilter, attentionOnly: sharedFilter.attentionOnly || statusFilter === "attention" },
    { needsAttention: serverHasAttention },
  ).filter((s) => statusFilter !== "enabled" || s.enabled);

  const anyModalOpen = Boolean(modal || deleteTarget || fixTarget || discoverOpen || pasteOpen);

  return (
    <PageFrame width="wide">
      <PageHeader
        title="MCP"
        meta={`${servers.length} 个服务 · ${enabledCount} 个启用`}
        actions={
          <>
            <button
              type="button"
              className={`${primaryActionClass} inline-flex items-center gap-1`}
              aria-haspopup="menu"
              aria-expanded={!!addMenu}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setAddMenu({ x: rect.right, y: rect.bottom + 4 });
              }}
            >
              <Plus size={13} strokeWidth={2.2} aria-hidden="true" />
              <span>添加 MCP</span>
              <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
            <button
              type="button"
              title="对清单里所有已启用的 MCP 逐条检测连通性"
              className={`${secondaryActionClass} inline-flex items-center gap-1`}
              disabled={checkingAll || servers.length === 0}
              onClick={() => void checkAllHealth()}
            >
              {checkingAll && (
                <LoaderCircle size={13} strokeWidth={1.8} className="animate-spin" aria-hidden="true" />
              )}
              {checkingAll ? "检测中…" : "全部检测"}
            </button>
          </>
        }
      />
      <ToolLibraryHeaderBar
        activeTab="mcp"
        projects={toolProjects}
        onSwitchTab={(t) => setPage(t === "skills" ? "skills" : "mcp")}
      />
      {servers.length > 0 && (
        <PageToolbar>
          <SegTabs
            variant="boxed"
            size="sm"
            value={statusFilter}
            onChange={setStatusFilter}
            items={[
              { id: "all", label: `全部 ${servers.length}` },
              { id: "enabled", label: `已启用 ${enabledCount}` },
              {
                id: "attention",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    {attentionCount > 0 && (
                      <span className="size-1.5 rounded-full bg-warn-text" aria-hidden="true" />
                    )}
                    待处理 {attentionCount}
                  </span>
                ),
              },
            ]}
          />
          <div className="ml-auto flex items-center gap-2">
            {hasActiveScopeFilter && (
              <span className="shrink-0 text-micro tabular-nums text-l4">
                {filteredServers.length} / {servers.length}
              </span>
            )}
            <PaneSearch
              value={searchQuery}
              onChange={(v) => updateToolLibrarySharedFilter({ query: v })}
              placeholder="搜索 MCP 名称或命令…"
              label="搜索 MCP"
              className="w-60 max-w-full"
            />
          </div>
        </PageToolbar>
      )}
      {error && !anyModalOpen && <NoticeBar tone="err" className="mb-3" onDismiss={() => setError(null)}>{error}</NoticeBar>}
      {notice && <NoticeBar className="mb-3" onDismiss={() => setNotice(null)}>{notice}</NoticeBar>}
      {loading ? (
        <LoadingRows />
      ) : servers.length === 0 ? (
        <EmptyState
          title="还没有 MCP"
          detail="可以从内置预设一键添加常用工具（浏览器、文献库、数据库等），也可以导入已有配置或手动填写。"
          action={
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={`${primaryActionClass} inline-flex items-center gap-1`}
                aria-haspopup="menu"
                aria-expanded={!!addMenu}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setAddMenu({ x: rect.right, y: rect.bottom + 4 });
                }}
              >
                <Plus size={13} strokeWidth={2.2} aria-hidden="true" />
                <span>添加 MCP</span>
                <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={secondaryActionClass}
                onClick={() => void onDiscover()}
              >
                导入已有配置
              </button>
            </div>
          }
        />
      ) : filteredServers.length === 0 ? (
        <EmptyState
          title="没有匹配的 MCP 服务"
          detail="换个筛选条件或清空搜索关键词试试。"
          action={
            <button
              type="button"
              className={secondaryActionClass}
              onClick={() => {
                setStatusFilter("all");
                resetToolLibrarySharedFilter();
              }}
            >
              显示全部
            </button>
          }
        />
      ) : (
        <ul className="@container/rows flex flex-col gap-2">
          {filteredServers.map((s) => {
            const enabledAgents = AGENTS.filter((a) => s.apps[a.id]);
            const onCount = enabledAgents.length;
            const open = expanded === s.id;
            const shownHealth = s.enabled ? shownHealthOf(s) : health[s.id];
            const oauthRows = oauth[s.id];
            const oauthAgents = Array.isArray(oauthRows) ? oauthRows : undefined;
            const oauthByAgent = new Map((oauthAgents ?? []).map((r) => [r.agentId, r]));
            const oauthSum = mcpOauthSummary(oauthAgents);
            const needsLogin = mcpHealthNeedsLogin(shownHealth);
            const healthLabel = mcpHealthLabel(shownHealth, oauthSum);
            const toggleOpen = () => {
              if (!open)
                setDistStatus((prev) => {
                  const next = { ...prev };
                  delete next[s.id];
                  return next;
                });
              setExpanded(open ? null : s.id);
            };
            const pathBadge = mcpCmdPathBadge(cmdPathStatus[s.id]);
            const issues = s.enabled
              ? AGENTS.filter(
                  (a) => s.apps[a.id] && mcpDistBadge(distStatus[s.id]?.[a.id]) !== null,
                )
              : [];
            const envRefs = mcpEnvRefNames([...s.env, ...s.headers]);
            return (
              <li
                key={s.id}
                className={`ccode-well group overflow-hidden rounded-xl border border-hairline transition-colors ${
                  open ? "ring-1 ring-field" : ""
                }`}
              >
                <div
                  className={`grid grid-cols-[14px_20px_minmax(0,1fr)_auto_auto_auto] items-center gap-x-2.5 px-3.5 py-2.5 @min-[60rem]/rows:grid-cols-[14px_20px_minmax(0,19rem)_minmax(0,1fr)_auto_auto_auto] @min-[60rem]/rows:gap-x-3 ${
                    open ? "bg-strip/35" : "hover:bg-hover/60"
                  }`}
                >
                  <button
                    type="button"
                    className="flex h-7 items-center justify-center text-l4 hover:text-l2"
                    title={open ? "收起" : "展开完整配置与分发管理"}
                    aria-label={open ? `收起 ${s.name}` : `展开 ${s.name}`}
                    aria-expanded={open}
                    onClick={toggleOpen}
                  >
                    <FoldMark open={open} />
                  </button>
                  <span className="flex justify-center">
                    <HealthDot
                      health={shownHealth}
                      at={health[s.id] ? null : (s.lastCheck?.at ?? null)}
                      oauth={oauthSum}
                      onCheck={() => void checkHealth(s)}
                    />
                  </span>
                  <button
                    type="button"
                    className="flex min-w-0 items-center gap-2 text-left"
                    title={open ? "收起" : "展开完整配置与分发管理"}
                    onClick={toggleOpen}
                  >
                    <span
                      className={`truncate text-sm ${s.enabled ? "font-semibold text-l1" : "font-medium text-l4"}`}
                    >
                      {s.name}
                    </span>
                    <span className="shrink-0 rounded-sm bg-inset px-1.5 py-0.5 font-mono text-micro text-l3">
                      {s.kind === "stdio" ? "stdio" : "HTTP"}
                    </span>
                    {healthLabel && (
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-micro font-medium ${
                          healthLabel.tone === "ok"
                            ? "bg-ok text-ok-text"
                            : healthLabel.tone === "warn"
                              ? "bg-warn text-warn-text"
                              : "bg-err text-err-text"
                        }`}
                        title={needsLogin && !open ? "点击展开，看各 Agent 的登录状态" : undefined}
                      >
                        {healthLabel.text}
                      </span>
                    )}
                    {!s.enabled && (
                      <span className="shrink-0 rounded-sm bg-inset px-1.5 py-0.5 text-micro text-l4">
                        已停用
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={toggleOpen}
                    title={
                      onCount > 0
                        ? `${s.enabled ? "已分发到" : "已停用，启用后会写入"}：${enabledAgents.map((a) => a.label).join("、")}\n点击展开分发管理`
                        : "还没分发给任何 Agent；点击展开分发管理"
                    }
                    className={`flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs ${
                      s.enabled ? "text-l3" : "text-l4"
                    } hover:bg-hover hover:text-l1`}
                  >
                    <span>{onCount > 0 ? `${onCount} 个 Agent` : "未分发"}</span>
                    {issues.length > 0 && (
                      <span
                        className="inline-flex items-center gap-1 rounded-full bg-warn px-1.5 py-0.5 text-micro text-warn-text"
                        title={`${issues.map((a) => `${a.label}：${mcpDistBadge(distStatus[s.id]?.[a.id])?.label}`).join("\n")}\n点击展开处理`}
                      >
                        {issues.length} 处异常
                      </span>
                    )}
                  </button>
                  <span
                    className={`flex items-center ${open ? "" : hoverRevealClass} focus-within:opacity-100`}
                  >
                    <RowAction
                      icon={<PlugZap size={14} strokeWidth={1.8} aria-hidden="true" />}
                      tip="测试连通性（stdio 本地启动 / HTTP 远端探活）"
                      label={`测试 ${s.name} 连通性`}
                      onClick={() => void checkHealth(s)}
                    />
                    <RowAction
                      icon={<Pencil size={14} strokeWidth={1.8} aria-hidden="true" />}
                      tip="编辑"
                      label={`编辑 ${s.name}`}
                      onClick={() => {
                        setError(null);
                        setModal({ id: s.id, form: formFrom(s) });
                      }}
                    />
                    <RowAction
                      icon={<MoreHorizontal size={14} strokeWidth={1.8} aria-hidden="true" />}
                      tip="更多操作"
                      label={`${s.name} 更多操作`}
                      onClick={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        setRowMenu({ x: rect.right, y: rect.bottom + 4, server: s });
                      }}
                    />
                  </span>
                  <span
                    className="flex pl-1"
                    title={
                      s.enabled
                        ? "停用：从各 Agent 移除条目，分发映射保留"
                        : "启用：按分发映射重新写入各 agent"
                    }
                  >
                    <Toggle
                      label={`${s.name} 启用开关`}
                      checked={s.enabled}
                      onChange={(v) =>
                        !applying[`${s.id}:__global__`] &&
                        void setEnabled(s, v)
                      }
                    />
                  </span>
                  <span className="col-span-2 col-start-3 row-start-2 flex min-w-0 items-center gap-1.5 pt-0.5 text-xs text-l3 @min-[60rem]/rows:col-span-1 @min-[60rem]/rows:col-start-4 @min-[60rem]/rows:row-start-1 @min-[60rem]/rows:pt-0">
                    {pathBadge && (
                      <span
                        className={`shrink-0 rounded-sm px-1.5 py-0.5 text-micro font-medium ${
                          cmdPathStatus[s.id] === "missing"
                            ? "bg-err text-err-text"
                            : "bg-warn text-warn-text"
                        }`}
                        title={pathBadge.tip}
                      >
                        {pathBadge.label}
                      </span>
                    )}
                    <span
                      className="min-w-0 truncate font-mono text-l3"
                      title={
                        s.kind === "stdio"
                          ? `${s.command} ${s.args.join(" ")}`.trim()
                          : s.url
                      }
                    >
                      {s.kind === "stdio"
                        ? shortenCommand(s.command, s.args)
                        : s.url}
                    </span>
                  </span>
                </div>
                {open && (
                  <div className="space-y-3.5 border-t border-hairline px-4 py-3.5">
                    {/* 区块 ①：启动命令 / 端点与环境密钥 */}
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-l2">
                          {s.kind === "stdio" ? "启动命令与环境" : "服务端点与请求头"}
                        </h3>
                        {isAdoptedMcp(s.origin) && (
                          <span className="rounded-md bg-inset px-1.5 py-0.5 text-micro text-l4">
                            来自 {mcpOriginLabel(s.origin, AGENTS)}
                          </span>
                        )}
                      </div>
                      <div className="mt-2 break-all rounded-lg bg-inset/75 px-3 py-2 font-mono text-xs leading-5 text-l1">
                        {s.kind === "stdio"
                          ? formatMcpCommandPreview(s.command, s.args)
                          : s.url}
                      </div>
                      {cmdPathStatus[s.id] === "relative" && (
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md bg-warn/50 px-2.5 py-1.5">
                          <span className="text-xs text-warn-text">
                            相对路径命令：换个工作目录启动可能找不到
                          </span>
                          <button
                            type="button"
                            className={paneOutlineButtonClass}
                            disabled={fixing}
                            onClick={() => void onFixCommand(s)}
                          >
                            {fixing ? "解析中…" : "修复为绝对路径"}
                          </button>
                        </div>
                      )}
                      {cmdPathStatus[s.id] === "missing" && (
                        <p className="mt-2 rounded-md bg-err/50 px-2.5 py-1.5 text-xs text-err-text">
                          命令路径在磁盘上不存在（应用卸载或升级后路径失效），请点行内「编辑」修正
                        </p>
                      )}
                      {s.env.length > 0 && (
                        <div className="mt-2.5">
                          <div className="mb-1 text-micro text-l4">环境变量</div>
                          <div className="flex flex-wrap gap-1.5">
                            {s.env.map((p) => (
                              <span
                                key={p.key}
                                className="max-w-full truncate rounded-md bg-inset px-2 py-0.5 font-mono text-micro text-l2"
                                title={`${p.key}=${p.value}`}
                              >
                                {p.key}={p.value}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {s.headers.length > 0 && (
                        <div className="mt-2.5">
                          <div className="mb-1 text-micro text-l4">请求头</div>
                          <div className="flex flex-wrap gap-1.5">
                            {s.headers.map((p) => (
                              <span
                                key={p.key}
                                className="max-w-full truncate rounded-md bg-inset px-2 py-0.5 font-mono text-micro text-l2"
                                title={`${p.key}=${p.value}`}
                              >
                                {p.key}={p.value}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {envRefs.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {envRefs.map((name) =>
                            secretHints[name] ? (
                              <span
                                key={name}
                                className="inline-flex items-center gap-1 rounded-full bg-ok px-2 py-0.5 text-micro text-ok-text"
                              >
                                {mcpSecretFieldLabel(name)}已填 {secretHints[name]}
                              </span>
                            ) : (
                              <span
                                key={name}
                                className="inline-flex items-center gap-1 rounded-full bg-warn px-2 py-0.5 text-micro text-warn-text"
                              >
                                {mcpSecretFieldLabel(name)}未填
                              </span>
                            ),
                          )}
                        </div>
                      )}
                    </div>

                    {/* 区块 ②：分发到各 Agent（融合五态落盘状态与 OAuth 登录） */}
                    <div className="border-t border-hairline pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <h3 className="text-xs font-semibold text-l2">分发到各 Agent</h3>
                          <span className="text-micro tabular-nums text-l4">
                            已启用 {onCount} / {AGENTS.length}
                          </span>
                        </div>
                        {s.kind === "remote" && needsLogin && s.enabled && onCount > 0 && (
                          <div className="flex items-center gap-2 text-micro">
                            <span className="text-warn-text">需逐家账号登录，登完新开对话生效</span>
                            <button
                              type="button"
                              className="rounded-md border border-hairline bg-inset px-2 py-0.5 text-micro text-l3 hover:text-l1 disabled:opacity-50"
                              disabled={oauthRows === "checking"}
                              onClick={() => void checkOauth(s)}
                            >
                              {oauthRows === "checking" ? "查询中…" : "重新查询"}
                            </button>
                          </div>
                        )}
                      </div>
                      {s.kind === "remote" && needsLogin && oauthRows === "checking" && !oauthAgents && (
                        <p className="mt-1.5 text-micro text-l4">正在查询各 Agent 登录状态…</p>
                      )}
                      <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-1.5">
                        {AGENTS.map((agent) => {
                          const on = !!s.apps[agent.id];
                          const key = `${s.id}:${agent.id}`;
                          const notInstalled =
                            detectedAgents.length > 0 &&
                            !detectedAgents.some((a) => a.id === agent.id && a.binaryPath);
                          const state = on && s.enabled ? distStatus[s.id]?.[agent.id] : undefined;
                          const badge = mcpDistBadge(state);
                          const oauthRow =
                            s.kind === "remote" && needsLogin && s.enabled && on
                              ? oauthByAgent.get(agent.id)
                              : undefined;
                          const badgeTone =
                            state === "missing"
                              ? "bg-err text-err-text"
                              : state === "modified"
                                ? "bg-warn text-warn-text"
                                : "bg-inset text-l3";
                          return (
                            <div
                              key={agent.id}
                              className={`flex min-h-9 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 transition-colors ${
                                on
                                  ? "bg-inset/65"
                                  : "bg-inset/25"
                              }`}
                              title={
                                notInstalled
                                  ? `本机未安装 ${agent.label}：分发会写进它的配置目录，但现在没有 CLI 读取`
                                  : undefined
                              }
                            >
                              <span
                                className={`flex min-w-0 items-center gap-1.5 text-xs ${
                                  notInstalled && !on ? "text-l4" : on ? "font-medium text-l1" : "text-l3"
                                }`}
                              >
                                <AgentIcon
                                  agent={agent.id}
                                  label={agent.label}
                                  size={14}
                                  className={on ? "" : "opacity-60"}
                                />
                                <span className="shrink-0 truncate">{agent.label}</span>
                                {on && s.enabled && (
                                  <span
                                    className={`size-1.5 shrink-0 rounded-full ${
                                      state === "modified"
                                        ? "bg-warn-text"
                                        : state === "missing"
                                          ? "bg-err-text"
                                          : state === "disabled_externally"
                                            ? "bg-l4"
                                            : "bg-ok-text"
                                    }`}
                                    title={badge?.tip ?? "已写入该 Agent 的用户级配置"}
                                  />
                                )}
                                {badge && (
                                  <button
                                    type="button"
                                    className={`min-w-0 truncate rounded-md px-1.5 py-0.5 text-micro hover:brightness-110 disabled:opacity-50 ${badgeTone}`}
                                    title={`${badge.tip}\n点击按 Mesa 清单重新写入 ${agent.label}`}
                                    disabled={!!applying[key]}
                                    onClick={() => void toggleApp(s, agent.id, true, true)}
                                  >
                                    {badge.label} · 重写
                                  </button>
                                )}
                                {notInstalled && (
                                  <span className="shrink-0 text-micro font-normal text-l4">未装</span>
                                )}
                              </span>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {oauthRow && (
                                  oauthRow.state === "logged_in" ? (
                                    <span className="text-micro text-ok-text">已登录</span>
                                  ) : oauthRow.loginCommand ? (
                                    <button
                                      type="button"
                                      className="h-6 rounded-md border border-field bg-strip px-2 text-micro text-l2 hover:bg-hover hover:text-l1"
                                      title={`${oauthRow.state === "unknown" ? "查不到登录状态。" : ""}在终端执行 ${oauthRow.loginCommand}，${oauthRow.how}；登完回到这里会自动重新查询`}
                                      onClick={() =>
                                        startOauthLogin(s, oauthRow.agentId, oauthRow.loginCommand!)
                                      }
                                    >
                                      登录
                                    </button>
                                  ) : (
                                    <span
                                      className={`max-w-[5.5rem] truncate text-micro ${
                                        oauthRow.state === "logged_out" ? "text-warn-text" : "text-l4"
                                      }`}
                                      title={`${oauthRow.state === "logged_out" ? "未登录。" : "查不到登录状态。"}${oauthRow.how}`}
                                    >
                                      {oauthRow.state === "logged_out" ? "未登录" : oauthRow.how}
                                    </span>
                                  )
                                )}
                                {caps[agent.id] && !caps[agent.id].mcpWrite.supported ? (
                                  <span
                                    className="rounded-md bg-inset px-1.5 py-0.5 text-micro text-l4"
                                    title={
                                      caps[agent.id].mcpWrite.reason ??
                                      "该 CLI 的 MCP 配置只读，暂不支持分发"
                                    }
                                  >
                                    只读
                                  </span>
                                ) : (
                                  <Toggle
                                    label={`${s.name} · ${agent.label}`}
                                    checked={on}
                                    onChange={(v) =>
                                      !applying[key] && void toggleApp(s, agent.id, v)
                                    }
                                  />
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    <McpConfigSafetyDrawer
                      server={s}
                      onAfterRestore={(msg) => {
                        toast(msg);
                        void load();
                      }}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {modal && (() => {
        const isPresetCreate = Boolean(modal.fromPreset && !modal.id);
        const PresetIcon = modal.presetName ? PRESET_ICONS[modal.presetName] ?? PlugZap : null;
        const secretNames = mcpEnvRefNames([...modal.form.env, ...modal.form.headers]);
        const formPreview =
          modal.form.kind === "stdio"
            ? shortenCommand(modal.form.command.trim(), modal.form.args)
            : modal.form.url.trim();
        const formFullCommand =
          modal.form.kind === "stdio"
            ? formatMcpCommandPreview(modal.form.command.trim(), modal.form.args)
            : modal.form.url.trim();
        const partitioned = modal.setup ? partitionMcpSetupSteps(modal.setup.steps) : null;
        const totalSteps = modal.setup?.steps.length ?? 0;
        const doneCount = partitioned?.done.length ?? 0;
        const pendingCount = partitioned?.pending.length ?? 0;
        const allStepsReady = totalSteps > 0 && pendingCount === 0 && !modal.setupChecking;
        const showFormFields = !isPresetCreate || Boolean(modal.showAdvanced);
        const targetNames = presetTargets.map(agentLabel).join("、");

        function copyStepCommand(cmd: string) {
          void navigator.clipboard.writeText(cmd).then(
            () => {
              setCopiedCmd(cmd);
              setTimeout(() => {
                setCopiedCmd((cur) => (cur === cmd ? null : cur));
              }, 1600);
            },
            () => toast("复制失败"),
          );
        }

        const formFields = (
          <div className="space-y-3">
            <div className="flex items-end gap-2">
              <label className="min-w-0 flex-1">
                <span className="mb-1 block text-xs text-l3">名称</span>
                <input
                  className={`${fieldClass} min-w-0`}
                  placeholder="字母/数字/连字符，如 fs-tools"
                  value={modal.form.name}
                  onChange={(e) =>
                    setModal({
                      ...modal,
                      form: { ...modal.form, name: e.target.value },
                    })
                  }
                />
              </label>
              <div
                className="shrink-0"
                title="stdio：在本机启动一个程序；HTTP：连接远程服务网址"
              >
                <SegTabs<"stdio" | "remote">
                  variant="boxed"
                  size="sm"
                  value={modal.form.kind}
                  onChange={(k) =>
                    setModal({
                      ...modal,
                      form: { ...modal.form, kind: k },
                    })
                  }
                  items={[
                    { id: "stdio", label: "stdio" },
                    { id: "remote", label: "HTTP" },
                  ]}
                />
              </div>
            </div>
            {modal.form.kind === "stdio" ? (
              <>
                <div className="flex items-end gap-2">
                  <label className="min-w-0 flex-1">
                    <span className="mb-1 block text-xs text-l3">命令</span>
                    <input
                      className={`${fieldClass} font-mono`}
                      placeholder="如 npx、uv"
                      value={modal.form.command}
                      onChange={(e) =>
                        setModal({
                          ...modal,
                          form: { ...modal.form, command: e.target.value },
                        })
                      }
                    />
                  </label>
                  <label className="w-36 shrink-0">
                    <span
                      className="mb-1 block text-xs text-l3"
                      title="检测连通性时等待服务启动的最长时间：默认 8 秒，启动较慢的可填 8–30 秒"
                    >
                      启动超时（秒）
                    </span>
                    <input
                      className={`${fieldClass} font-mono`}
                      placeholder="默认 8"
                      title="启动较慢的服务才需要填（8–30 秒生效）"
                      value={modal.form.timeoutText}
                      onChange={(e) =>
                        setModal({
                          ...modal,
                          form: { ...modal.form, timeoutText: e.target.value },
                        })
                      }
                    />
                  </label>
                </div>
                <McpArgsArrayEditor
                  args={modal.form.args}
                  readonly={modal.form.readonly}
                  extraFields={modal.form.extraFields}
                  onChangeArgs={(args) =>
                    setModal({ ...modal, form: { ...modal.form, args } })
                  }
                  onChangeReadonly={(readonly) =>
                    setModal({ ...modal, form: { ...modal.form, readonly } })
                  }
                />
                <label className="block">
                  <span className="mb-1 block text-xs text-l3">工作目录（可空）</span>
                  <input
                    className={`${fieldClass} font-mono`}
                    placeholder="Claude Code / CodeBuddy / Cursor 不写这一项"
                    value={modal.form.cwd}
                    onChange={(e) =>
                      setModal({
                        ...modal,
                        form: { ...modal.form, cwd: e.target.value },
                      })
                    }
                  />
                </label>
                <PairEditor
                  label="环境变量"
                  pairs={modal.form.env}
                  onChange={(env) =>
                    setModal({ ...modal, form: { ...modal.form, env } })
                  }
                />
              </>
            ) : (
              <>
                <label className="flex items-center gap-2 rounded-lg border border-hairline bg-inset/40 px-2.5 py-1.5 text-xs text-l2">
                  <input
                    type="checkbox"
                    checked={modal.form.readonly}
                    onChange={(e) =>
                      setModal({
                        ...modal,
                        form: { ...modal.form, readonly: e.target.checked },
                      })
                    }
                  />
                  <span>允许在只读讨论与独立会审会话中启用（只读安全属性）</span>
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-l3">URL</span>
                  <input
                    className={`${fieldClass} font-mono`}
                    placeholder="如 https://example.com/mcp"
                    value={modal.form.url}
                    onChange={(e) =>
                      setModal({
                        ...modal,
                        form: { ...modal.form, url: e.target.value },
                      })
                    }
                  />
                </label>
                <PairEditor
                  label="请求头"
                  pairs={modal.form.headers}
                  onChange={(headers) =>
                    setModal({ ...modal, form: { ...modal.form, headers } })
                  }
                />
              </>
            )}
          </div>
        );

        return (
          <Modal
            open
            title={
              modal.id ? (
                "编辑 MCP"
              ) : isPresetCreate && modal.presetTitle ? (
                <span className="inline-flex items-center gap-2">
                  {PresetIcon && (
                    <PresetIcon
                      size={16}
                      strokeWidth={1.8}
                      className="shrink-0 text-l3"
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate">添加 {modal.presetTitle}</span>
                </span>
              ) : (
                "添加 MCP"
              )
            }
            description={modal.setup ? modal.setup.intro : undefined}
            onClose={() => {
              if (!saving) {
                setError(null);
                setModal(null);
              }
            }}
            dismissOnBackdrop={!saving}
            size={modal.setup ? "lg" : "md"}
            overflow="hidden"
            contentClassName="flex-1 overflow-y-auto pr-1 -mr-1"
            footer={
              <div className="flex w-full items-center justify-between gap-3">
                {isPresetCreate ? (
                  <p
                    className="min-w-0 flex-1 truncate text-xs text-l4"
                    title={
                      presetTargets.length > 0
                        ? `将自动启用到${installedAgentIds.length > 0 ? "本机已装的" : ""}：${targetNames}`
                        : "本机没有检测到可写入的 Agent，只保存不启用"
                    }
                  >
                    {presetTargets.length > 0
                      ? `将启用到 ${presetTargets.length} 个${installedAgentIds.length > 0 ? "已装 " : ""}Agent`
                      : "未检测到可写入的 Agent，仅保存"}
                  </p>
                ) : (
                  <span />
                )}
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    className={`${quietActionClass} shrink-0 whitespace-nowrap`}
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className={`${primaryActionClass} shrink-0 whitespace-nowrap`}
                    disabled={saving}
                    onClick={() => void save()}
                  >
                    {saving
                      ? "保存中…"
                      : isPresetCreate
                        ? "添加并启用"
                        : "保存"}
                  </button>
                </div>
              </div>
            }
          >
            <div className="space-y-3.5">
              {modal.setup && partitioned && (
                <div className="ccode-well overflow-hidden rounded-xl border border-hairline">
                  {/* 卡片顶栏：环境检测进度 + 重新检测 */}
                  <div className="flex items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      {modal.setupChecking ? (
                        <LoaderCircle
                          size={14}
                          className="shrink-0 animate-spin text-l3"
                          aria-hidden="true"
                        />
                      ) : allStepsReady ? (
                        <CheckCircle2
                          size={14}
                          className="shrink-0 text-ok-text"
                          aria-hidden="true"
                        />
                      ) : (
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            partitioned.pending.some((x) => x.step.status === "warn")
                              ? "bg-warn-text"
                              : doneCount > 0
                                ? "bg-ok-text"
                                : "bg-l4"
                          }`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate text-xs font-medium text-l1">
                        {modal.setupChecking
                          ? "正在检测本机环境…"
                          : allStepsReady
                            ? `本机环境已就绪（${doneCount}/${totalSteps}）`
                            : doneCount > 0
                              ? `已就绪 ${doneCount}/${totalSteps} 项，还差 ${pendingCount} 项`
                              : `准备步骤（共 ${totalSteps} 项）`}
                      </span>
                    </div>
                    {modal.setup.steps.some((s) => s.id) && modal.probeKind && (
                      <button
                        type="button"
                        className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                        disabled={modal.setupChecking}
                        onClick={() => void refreshSetupProbe(modal.probeKind!)}
                      >
                        <RefreshCw
                          size={12}
                          className={modal.setupChecking ? "animate-spin" : undefined}
                          aria-hidden="true"
                        />
                        <span>{modal.setupChecking ? "检测中" : "重新检测"}</span>
                      </button>
                    )}
                  </div>

                  {/* 已就绪项折叠摘要：有绿勾就收拢成一行，避免把待做步骤挤出首屏 */}
                  {doneCount > 0 && (
                    <div className={pendingCount > 0 ? "border-b border-hairline" : undefined}>
                      <button
                        type="button"
                        aria-expanded={Boolean(modal.showDoneSteps)}
                        className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left transition-colors hover:bg-hover"
                        onClick={() =>
                          setModal((m) =>
                            m ? { ...m, showDoneSteps: !m.showDoneSteps } : m,
                          )
                        }
                      >
                        <div className="flex min-w-0 items-center gap-2 text-xs">
                          <Check
                            size={13}
                            strokeWidth={2.2}
                            className="shrink-0 text-ok-text"
                            aria-hidden="true"
                          />
                          <span className="shrink-0 text-l2">已完成 {doneCount} 项</span>
                          <span className="min-w-0 truncate text-l4">
                            {partitioned.done.map((x) => x.shortName).join(" · ")}
                          </span>
                        </div>
                        <ChevronDown
                          size={14}
                          className={`shrink-0 text-l4 transition-transform ${
                            modal.showDoneSteps ? "rotate-180" : ""
                          }`}
                          aria-hidden="true"
                        />
                      </button>
                      {modal.showDoneSteps && (
                        <ul className="space-y-2 border-t border-hairline px-3.5 py-2.5">
                          {partitioned.done.map(({ index, step }) => (
                            <li key={index} className="flex items-start gap-2 text-xs leading-5">
                              <Check
                                size={13}
                                strokeWidth={2.2}
                                className="mt-0.5 shrink-0 text-ok-text"
                                aria-hidden="true"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="text-l3">{step.label}</div>
                                {step.detail && (
                                  <div className="mt-0.5 break-all font-mono text-micro text-l4">
                                    {step.detail}
                                  </div>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {/* 待处理 / 警告项：始终展开聚焦 */}
                  {pendingCount > 0 && (
                    <ol className="divide-y divide-hairline">
                      {partitioned.pending.map(({ index, step }) => {
                        const warn = step.status === "warn";
                        const isCopied = Boolean(step.command && copiedCmd === step.command);
                        return (
                          <li
                            key={index}
                            className="flex items-start gap-2.5 px-3.5 py-3 text-xs leading-5"
                          >
                            {warn ? (
                              <span
                                className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-warn text-warn-text"
                                aria-hidden="true"
                              >
                                <AlertTriangle size={12} strokeWidth={2} />
                              </span>
                            ) : (
                              <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-field text-micro font-medium text-l2">
                                {index}
                              </span>
                            )}
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className={warn ? "text-warn-text" : "text-l1"}>
                                {step.label}
                              </div>
                              {step.detail && (
                                <div
                                  className={`break-all font-mono text-micro ${
                                    warn ? "text-warn-text/90" : "text-l4"
                                  }`}
                                >
                                  {step.detail}
                                </div>
                              )}
                              {(step.command || step.href) && (
                                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                                  {step.command && (
                                    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-hairline bg-canvas px-2.5 py-1.5">
                                      <code className="min-w-0 flex-1 break-all font-mono text-micro text-l2">
                                        {step.command}
                                      </code>
                                      <button
                                        type="button"
                                        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                                        onClick={() => copyStepCommand(step.command!)}
                                      >
                                        {isCopied ? (
                                          <>
                                            <Check size={11} className="text-ok-text" aria-hidden="true" />
                                            <span className="text-ok-text">已复制</span>
                                          </>
                                        ) : (
                                          <>
                                            <Copy size={11} aria-hidden="true" />
                                            <span>复制</span>
                                          </>
                                        )}
                                      </button>
                                    </div>
                                  )}
                                  {step.href && (
                                    <button
                                      type="button"
                                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-field px-2.5 py-1 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                                      onClick={() => void openUrl(step.href!)}
                                    >
                                      <span>打开官方说明</span>
                                      <ExternalLink size={11} aria-hidden="true" />
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  )}

                  {/* 运行附注：紧凑单行留在卡底 */}
                  {modal.setup.after && (
                    <div className="border-t border-hairline px-3.5 py-2 text-micro leading-5 text-l4">
                      {modal.setup.after}
                    </div>
                  )}
                </div>
              )}

              {/* 安全提醒独立高亮条（如 Blender 无防护执行代码） */}
              {modal.setup?.warning && (
                <div className="flex items-start gap-2 rounded-lg bg-warn px-3 py-2 text-xs leading-5 text-warn-text">
                  <AlertTriangle
                    size={14}
                    strokeWidth={2}
                    className="mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{modal.setup.warning}</span>
                </div>
              )}

              {/* 无 setup 步骤的远程预设说明（Consensus / Undermind / Context7 / GitHub） */}
              {modal.note && (
                <div className="ccode-well rounded-xl border border-hairline px-3.5 py-2.5 text-xs leading-5 text-l3">
                  {modal.note}
                </div>
              )}

              {/* 预设模式下把必填密钥栏前置，打开直接填完点启用 */}
              {isPresetCreate && secretNames.length > 0 && (
                <McpSecretFields
                  framed
                  names={secretNames}
                  drafts={modal.secretDrafts ?? {}}
                  hints={secretHints}
                  onChange={(secretDrafts) => setModal({ ...modal, secretDrafts })}
                />
              )}

              {/* 预设模式：已预填的底层参数默认收拢为一行预览卡，需要微调再展开；手动填写/编辑直接展开 */}
              {isPresetCreate ? (
                <div className="ccode-well overflow-hidden rounded-xl border border-hairline">
                  <button
                    type="button"
                    aria-expanded={showFormFields}
                    className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-hover"
                    onClick={() =>
                      setModal((m) =>
                        m ? { ...m, showAdvanced: !m.showAdvanced } : m,
                      )
                    }
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <SlidersHorizontal
                        size={13}
                        className="shrink-0 text-l4"
                        aria-hidden="true"
                      />
                      <span className="shrink-0 text-xs font-medium text-l2">
                        高级配置
                      </span>
                      <span className="shrink-0 rounded-sm bg-inset px-1.5 py-0.5 font-mono text-micro text-l3">
                        {modal.form.kind === "stdio" ? "stdio" : "HTTP"}
                      </span>
                      {formPreview && (
                        <span
                          className="min-w-0 truncate font-mono text-micro text-l4"
                          title={formFullCommand}
                        >
                          {formPreview}
                        </span>
                      )}
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1 text-micro text-l4">
                      <span>{showFormFields ? "收起" : "修改"}</span>
                      <ChevronDown
                        size={13}
                        className={`transition-transform ${
                          showFormFields ? "rotate-180" : ""
                        }`}
                        aria-hidden="true"
                      />
                    </span>
                  </button>
                  {showFormFields && (
                    <div className="border-t border-hairline px-3.5 py-3.5">
                      {formFields}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {formFields}
                  <McpSecretFields
                    names={secretNames}
                    drafts={modal.secretDrafts ?? {}}
                    hints={secretHints}
                    onChange={(secretDrafts) => setModal({ ...modal, secretDrafts })}
                  />
                </>
              )}
              {error && (
                <InlineNotice tone="err" onDismiss={() => setError(null)}>
                  {error}
                </InlineNotice>
              )}
            </div>
          </Modal>
        );
      })()}
      {/* 导入条目删除双选弹层：主选「仅从清单移除」不动 Agent 侧原有配置 */}
      {deleteTarget && (
        <Modal
          open
          title={`删除 MCP「${deleteTarget.name}」？`}
          onClose={() => {
            setError(null);
            setDeleteTarget(null);
          }}
          size="md"
          footer={
            <>
              <button
                type="button"
                className={quietActionClass}
                onClick={() => {
                  setError(null);
                  setDeleteTarget(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className={dangerActionClass}
                onClick={() => void doDelete(deleteTarget, false, false)}
              >
                连同 Agent 配置一起删除
              </button>
              <button
                type="button"
                className={primaryActionClass}
                autoFocus
                onClick={() => void doDelete(deleteTarget, true, true)}
              >
                仅从清单移除
              </button>
            </>
          }
        >
            <p className="text-xs leading-5 text-l3">
              该条目来自 {mcpOriginLabel(deleteTarget.origin, AGENTS)}，原本就在 Agent 的配置里。
            </p>
            {mcpDeleteImpact(deleteTarget.apps, AGENTS).length > 0 && (
              <p className="mt-1.5 text-xs leading-5 text-l3">
                选「连同 Agent 配置一起删除」将从以下 Agent 的配置中删除：
                {mcpDeleteImpact(deleteTarget.apps, AGENTS).join("、")}。
              </p>
            )}
            <p className="mt-2 text-micro text-l4">
              推荐「仅从清单移除」：保留各 Agent 原本的这份配置。
            </p>
            {error && (
              <InlineNotice tone="err" className="mt-3" onDismiss={() => setError(null)}>
                {error}
              </InlineNotice>
            )}
        </Modal>
      )}
      {/* 「修复为绝对路径」多候选弹层 */}
      {fixTarget && (
        <Modal
          open
          title={`修复「${fixTarget.server.name}」为绝对路径`}
          onClose={() => {
            if (!fixing) {
              setError(null);
              setFixTarget(null);
            }
          }}
          dismissOnBackdrop={!fixing}
          size="md"
          footer={
            <button
              type="button"
              className={secondaryActionClass}
              disabled={fixing}
              onClick={() => {
                setError(null);
                setFixTarget(null);
              }}
            >
              取消
            </button>
          }
        >
            <p className="mb-3 text-xs leading-5 text-l3">
              该相对路径在多个目录下都找到了同名文件，请选择要使用的那个：
            </p>
            <ul className="max-h-72 space-y-1.5 overflow-auto">
              {fixTarget.candidates.map((c) => (
                <li
                  key={c.command}
                  className="rounded-lg ccode-well px-3 py-2"
                >
                  <div className="break-all font-mono text-xs text-l2">
                    {c.command}
                  </div>
                  {c.cwd && (
                    <div className="mt-0.5 break-all font-mono text-micro text-l4">
                      工作目录：{c.cwd}
                    </div>
                  )}
                  <div className="mt-1.5 flex justify-end">
                    <button
                      type="button"
                      className={secondaryActionClass}
                      disabled={fixing}
                      onClick={() => void applyCommandFix(fixTarget.server, c)}
                    >
                      {fixing ? "保存中…" : "用这个"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            {error && (
              <InlineNotice tone="err" className="mt-3" onDismiss={() => setError(null)}>
                {error}
              </InlineNotice>
            )}
        </Modal>
      )}
      {addMenu && (
        <ContextMenu
          x={addMenu.x}
          y={addMenu.y}
          alignRight
          onClose={() => setAddMenu(null)}
          items={[
            {
              icon: SquarePen,
              label: "自己填写…",
              onSelect: () => {
                setError(null);
                setModal({ id: null, form: { ...EMPTY_FORM } });
              },
            },
            { header: "预设" },
            ...MCP_PRESETS.map((p) => ({
              icon: PRESET_ICONS[p.name] ?? PlugZap,
              label: p.label,
              title: p.note,
              onSelect: () => void openPreset(p),
            })),
            { header: "从别处导入" },
            {
              icon: PackagePlus,
              label: "导入已有配置",
              title: "各 Agent 里已有、但不在 Mesa 清单中的 MCP",
              onSelect: () => void onDiscover(),
            },
            {
              icon: ClipboardPaste,
              label: "粘贴导入",
              onSelect: () => {
                setError(null);
                setPasteOpen(true);
              },
            },
          ]}
        />
      )}
      {mcpImpactTarget && (
        <ToolImpactAndSelectiveActionModal
          toolKind="mcp"
          toolName={mcpImpactTarget.server.name}
          action={mcpImpactTarget.action}
          onClose={() => setMcpImpactTarget(null)}
          onCompleted={(msg) => {
            toast(msg);
            setMcpImpactTarget(null);
            void load();
          }}
        />
      )}
      {rowMenu && (
        <ContextMenu
          x={rowMenu.x}
          y={rowMenu.y}
          alignRight
          onClose={() => setRowMenu(null)}
          items={[
            {
              icon: PlugZap,
              label: "测试连通性",
              onSelect: () => void checkHealth(rowMenu.server),
            },
            {
              icon: Pencil,
              label: "编辑配置",
              onSelect: () => {
                setError(null);
                setModal({ id: rowMenu.server.id, form: formFrom(rowMenu.server) });
              },
            },
            {
              icon: GitBranch,
              label: "项目依赖与解绑",
              onSelect: () => {
                setError(null);
                setMcpImpactTarget({ server: rowMenu.server, action: "delete" });
              },
            },
            { separator: true },
            {
              icon: Trash2,
              label: "删除",
              danger: true,
              onSelect: () => {
                setError(null);
                void onDelete(rowMenu.server);
              },
            },
          ]}
        />
      )}
      {/* 导入已有配置：各 Agent 里不在 Mesa 清单中的 MCP */}
      {discoverOpen && (
        <Modal
          open
          title="导入已有配置"
          onClose={() => {
            setError(null);
            setDiscoverOpen(false);
          }}
          size="md"
          footer={
            <button
              type="button"
              className={secondaryActionClass}
              onClick={() => {
                setError(null);
                setDiscoverOpen(false);
              }}
            >
              关闭
            </button>
          }
        >
            <p className="mb-3 text-xs leading-5 text-l3">
              这些 MCP 在各 Agent 配置里已有、但还没加进 Mesa 清单，导入后可统一管理。
            </p>
            {discovered.length === 0 ? (
              <p className="py-4 text-center text-sm text-l4">
                没有可导入的 MCP 配置
              </p>
            ) : (
              <ul className="max-h-72 space-y-1.5 overflow-auto">
                {discovered.map((d) => (
                  <li
                    key={`${d.agent}:${d.name}`}
                    className="flex items-center gap-2 rounded-lg ccode-well px-2.5 py-2"
                  >
                    <span className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3">
                      {AGENTS.find((a) => a.id === d.agent)?.label ?? d.agent}
                    </span>
                    {d.relativeCommand &&
                      (() => {
                        const badge = mcpCmdPathBadge("relative");
                        return badge ? (
                          <span
                            className="shrink-0 rounded-md bg-warn px-1.5 py-0.5 text-micro text-warn-text"
                            title={badge.tip}
                          >
                            {badge.label}
                          </span>
                        ) : null;
                      })()}
                    <span className="min-w-0 flex-1 truncate text-xs text-l1">
                      {d.name}
                      <span className="ml-2 font-mono text-micro text-l4">
                        {d.summary}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={ghostActionClass}
                      onClick={() => void onAdopt(d)}
                    >
                      导入
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {error && (
              <InlineNotice tone="err" className="mt-3" onDismiss={() => setError(null)}>
                {error}
              </InlineNotice>
            )}
        </Modal>
      )}

      {/* 粘贴导入：README/市场页的标准 mcpServers JSON 片段 */}
      {pasteOpen && (
        <Modal
          open
          title="粘贴导入"
          onClose={() => {
            if (!saving) {
              setError(null);
              setPasteOpen(false);
              setPastePreview(null);
            }
          }}
          dismissOnBackdrop={!saving}
          size="md"
          footer={
            <>
              <button
                type="button"
                className={quietActionClass}
                disabled={saving}
                onClick={() => {
                  setError(null);
                  setPasteOpen(false);
                  setPastePreview(null);
                }}
              >
                取消
              </button>
              {pastePreview ? (
                <button
                  type="button"
                  className={primaryActionClass}
                  disabled={saving || pastePreview.servers.length === 0}
                  onClick={() => void onPasteConfirm()}
                >
                  {saving ? "导入中…" : "确认导入"}
                </button>
              ) : (
                <button
                  type="button"
                  className={primaryActionClass}
                  disabled={saving || !pasteText.trim()}
                  onClick={() => void onPasteParse()}
                >
                  {saving ? "解析中…" : "解析"}
                </button>
              )}
            </>
          }
        >
            <p className="mb-3 text-xs leading-5 text-l3">
              粘贴 MCP 文档里的标准 JSON 片段（形如{" "}
              <span className="font-mono">{'{"mcpServers": {"名称": {...}}}'}</span>
              ），解析后逐条入库；与清单同名自动跳过。
            </p>
            <textarea
              className={`${fieldClass} h-36 font-mono text-xs`}
              placeholder='{"mcpServers": {"fs": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]}}}'
              value={pasteText}
              onChange={(e) => {
                setPasteText(e.target.value);
                setPastePreview(null);
              }}
            />
            {pastePreview && (
              <div className="mt-2.5 rounded-lg ccode-well p-2.5">
                <p className="mb-1 text-xs text-l3">
                  将导入 {pastePreview.servers.length} 个（stdio
                  命令会被各 Agent 直接执行，请确认来源可信）：
                </p>
                <ul className="max-h-36 space-y-0.5 overflow-auto">
                  {pastePreview.servers.map((s) => (
                    <li key={s.id} className="font-mono text-micro text-l2">
                      {s.name}
                      <span className="ml-2 text-l4">
                        {s.kind === "stdio"
                          ? `${s.command} ${s.args.join(" ")}`
                          : s.url}
                      </span>
                    </li>
                  ))}
                </ul>
                {pastePreview.skipped.length > 0 && (
                  <p className="mt-1 text-micro text-l4">
                    同名跳过：{pastePreview.skipped.join("、")}
                  </p>
                )}
                {pastePreview.suspects.length > 0 && (
                  <p className="mt-1 text-micro text-warn-text">
                    疑似明文密钥：{pastePreview.suspects.join("、")}
                    （明文不可导入，请改用 $VAR 引用后再试）
                  </p>
                )}
              </div>
            )}
            {error && (
              <InlineNotice tone="err" className="mt-3" onDismiss={() => setError(null)}>
                {error}
              </InlineNotice>
            )}
        </Modal>
      )}
    </PageFrame>
  );
}
