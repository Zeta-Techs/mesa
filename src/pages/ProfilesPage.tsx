import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { contextLabel } from "../model-caps-label";
import { isImageGenModel, modelKind, nonChatReason, splitChatModels } from "../model-kinds";
import ImageGenPanel, { setImageGenModel } from "../components/ImageGenPanel";
import { invoke } from "@tauri-apps/api/core";
import { scheduleWarnText, usageWarnText, type UnbindRefs } from "../unbind-impact";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Activity,
  Copy,
  CopyPlus,
  Database,
  Eye,
  EyeOff,
  FileCode,
  FileDown,
  ArrowDown,
  ArrowUp,
  Globe,
  GripVertical,
  Image as ImageIcon,
  Import,
  Info,
  LayoutList,
  LogIn,
  MoreHorizontal,
  RefreshCw,
  Search,
  RotateCcw,
  ShieldCheck,
  SquareArrowOutUpRight,
  Star,
  Terminal,
  Trash2,
  Undo2,
  Check,
  CircleCheck,
  CircleX,
  Plus,
  X,
} from "lucide-react";
import { useAppStore } from "../store";
import { NAV_ICONS } from "../navigation-icons";
import { openChatWithProfile } from "../quick-chat-launch";
import {
  AGENTS,
  AGENT_PROTOCOLS,
  type CreateOfficialAccountResult,
  type OfficialBindingStatusDto,
  type ScheduleDto,
} from "../types";
import {
  hasOfficialQuotaCard,
  isolatedEnvVarOf,
  officialAccountModeOf,
  supportsMultiOfficial,
} from "../official-accounts";
import { OfficialLoginModal, type OfficialLoginTarget } from "../components/OfficialLoginModal";
import { formatCheckedAgo, formatOfficialIdentity } from "../official-login";
import {
  configDirMetaFor,
  countRuntimeOverrides,
  formatCliArgs,
  normalizeRuntimeOverrides,
  parseCliArgs,
  runtimeOverridesSummary,
} from "../runtime-overrides";
import { presetsForAgent, NO_PRESET_REASON, type ProviderPreset } from "../presets";
import {
  extraBindTargets,
  gatewayDraftSlots,
  intersectCatalog,
  sameModelList,
} from "../preset-flow";
import { upstreamNoteText, upstreamCommand } from "../upstream-note";
import { copyTargets } from "../profile-copy";
import { channelLabel } from "../combo-field";
import { canOneClickInstall } from "../dep-check";
import { DepInstallLog, useDepInstall } from "../dep-install";
import { MODEL_SWITCH } from "../model-switch";
import { explicitClaudeRoles, normalizeRoleModels, rolesFor } from "../role-models";
import { ClaudeModelMapping } from "../components/ClaudeModelMapping";
import { gatewayHealth, gatewayMissingSlot, probeHint, saveBlocker } from "../connection-form";
import { EffectPreview } from "../components/EffectPreview";
import { groupModelsByVendor, vendorOf } from "../model-vendors";
import { interactiveUpdatePrefill } from "../update-routing";
import { absTime } from "../rel-time";
import { toast } from "../toast";
import { slotForAgent } from "../gateway-slot";
import { applyFieldsToForm, fieldsFromForm, gatewayOwnedChanges, snippetFileTag, type SnippetDto, type SnippetFields } from "../connection-snippet";
import { catalogCapabilityNote, zhipuOpenAiSlotBillingHint } from "../gateway-draft";
import {
  CONNECTION_STATUS_CAPTION,
  agentConflictState,
  canProbeProfile,
  codexContinuityHelperBlocked,
  secretLikeEnvKeys,
  duplicateNameIds,
  unsyncedModels,
  profileStatusCell,
  showCatalogSyncAction,
  effectiveGlobalProfileId,
  suggestConnectionName,
  type ProfileStatus,
  type ProfileStatusTone,
} from "../profile-connection-ui";
import { addConnectionDefaults, endpointHost, gatewayHostLine, gatewayPickerRows } from "../gateway-option";
import ContextMenu from "../components/ContextMenu";
import GatewayLibrary from "../components/GatewayLibrary";
import VendorIcon from "../components/VendorIcon";
import AgentIcon from "../components/AgentIcon";
import { PROFILES_PANE_REQ_KEY } from "../profiles-pane";
import { officialModelLabel, type OfficialAliasTable } from "../official-model-names";
import { vendorForGateway, vendorForModel, vendorForOfficialAgent, vendorForProfile, vendorForSlots } from "../vendor-icon";
import {
  loadAgentGroupOrder,
  loadProfileOrder,
  moveWithinVisible,
  orderAgentIds,
  saveAgentGroupOrder,
  saveProfileOrder,
} from "../agent-group-order";
import {
  clampTabDragDx,
  rubberbandTabDx,
  tabDragSettleDx,
  tabDragShift,
  tabDragTarget,
} from "../tab-drag";
import { HoverTip, useHoverTip } from "../components/HoverTip";
import { alertDialog, confirmDialog } from "../components/ConfirmDialog";
import {
  ExternalTerminalDialog,
  type ExternalTerminalTarget,
} from "../components/ExternalTerminalDialog";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { Modal } from "../components/Modal";
import PagePanel, { PAGE_PANEL_SLIDE_MS } from "../components/PagePanel";
// 编辑配置文件弹层带 Monaco，打开时才加载
const ConfigFileEditorDialog = lazy(() => import("../components/ConfigFileEditorDialog"));
// 编辑连接的「配置」视图同理：切过去才加载 Monaco
const MonacoField = lazy(() => import("../components/MonacoField"));
import { collapseCarriageReturns } from "../stream-text";
import { diagnose, installToolHelp, type AgentCmdResult } from "../agent-install";
import {
  agentCardHeadline,
  agentHeaderUpdateState,
  agentNavUpdateState,
  checkSaysOutdated,
  formatCliVersion,
} from "../agent-update-ui";
import UpdateProgressBar from "../components/UpdateProgressBar";
import { installNotes } from "../agent-install-notes";

const IS_WINDOWS_UA = /Windows/i.test(navigator.userAgent);
import {
  Collapse,
  EmptyState,
  hoverRevealClass,
  NoticeBar,
  PageFrame,
  PageHeader,
  PaneNav,
  PaneNavGroup,
  PaneNavItem,
  PaneSplit,
  PaneSearch,
  SegTabs,
  Checkbox,
  compactFieldClass,
  fieldClass,
  FoldMark,
  MenuSelect,
  ghostActionClass,
  primaryActionClass,
  rowActionClass,
  secondaryActionClass,
  InlineNotice,
} from "../components/PageFrame";
import type {
  AgentCapabilitiesDto,
  BindingInput,
  ComboSurfaceDto,
  GlobalDriftDto,
  CodexContinuityDto,
  GlobalDriftDetailDto,
  ImportV2Result,
  GlobalApplyResultDto,
  GlobalWritePreviewDto,
  OfficialAccountStatusDto,
  Profile,
  ProfileInput,
  ModelCapabilityDto,
  FetchModelsResultDto,
  FetchGatewayCatalogDto,
  ProfileValidationDto,
  ValidationCheckDto,
  GatewayProbeDto,
  RequestPolicy,
  RoleModels,
  LaunchPlanPreviewDto,
} from "../types";

/** 按住拖排序（连接页的组 / 组内连接行、添加连接里的绑定模型共用）：返回拖动中的状态、起拖函数与每项的位移样式；
 *  suppressClickRef 在松手那一刻为真，项上的点击处理据此不响应 */
function useDragSort() {
  /** 拖动中的那一项：scope = "groups"（拖组）或某个 Agent id（拖该组里的连接行） */
  const [dragSort, setDragSort] = useState<{
    scope: string;
    id: string;
    from: number;
    target: number;
    dy: number;
    slots: { left: number; width: number }[];
    settling: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  /** 按住拖排序：动 6px 才进拖拽态（点按照常生效），跟手、其余项让位，松手吸附后落位（同侧栏项目树）。
   *  组和组内连接行共用：listSelector 找容器、itemAttr 标出参与排序的项 */
  function startDragSort(
    e: React.PointerEvent,
    scope: string,
    id: string,
    listSelector: string,
    itemAttr: string,
    onCommit: (from: number, to: number) => void,
  ) {
    if (e.button !== 0) return;
    const startY = e.clientY;
    const list = (e.currentTarget as HTMLElement).closest(listSelector);
    let active = false;
    let slots: { left: number; width: number }[] = [];
    let from = 0;
    let lastTarget = 0;
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
    const finish = () => {
      cleanup();
      if (!active) return;
      // 项上的按钮（官方登录 / ⋯ / 新版 / 编辑）跟着一起移动，松手常还在原按钮上：吞掉紧随的这一次 click
      suppressClickRef.current = true;
      const swallow = (ev: MouseEvent) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => {
        suppressClickRef.current = false;
        window.removeEventListener("click", swallow, { capture: true });
      }, 0);
      const target = lastTarget;
      if (target === from) {
        setDragSort(null);
        return;
      }
      setDragSort((cur) =>
        cur ? { ...cur, dy: tabDragSettleDx(cur.slots, from, target), settling: true } : null,
      );
      window.setTimeout(() => {
        onCommit(from, target);
        setDragSort(null);
      }, 170);
    };
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.abs(ev.clientY - startY) <= 6 || !list) return;
        const els = Array.from(list.querySelectorAll<HTMLElement>(`[${itemAttr}]`));
        if (els.length < 2) return;
        active = true;
        slots = els.map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.top, width: r.height };
        });
        from = Math.max(0, els.findIndex((el) => el.getAttribute(itemAttr) === id));
        lastTarget = from;
        window.getSelection()?.removeAllRanges();
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
      }
      const raw = ev.clientY - startY;
      const target = tabDragTarget(slots, from, clampTabDragDx(slots, from, raw));
      lastTarget = target;
      setDragSort({ scope, id, from, target, dy: rubberbandTabDx(slots, from, raw), slots, settling: false });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }
  /** 拖动中某一项的位移与动效类：源项跟手，夹在中间的让位（高矮不一，见 tabDragShift） */
  function dragSortStyle(scope: string, id: string, index: number) {
    if (!dragSort || dragSort.scope !== scope) return { style: undefined, cls: "", dragging: false };
    const dragging = dragSort.id === id;
    const shift = dragging
      ? dragSort.dy
      : tabDragShift(dragSort.slots, dragSort.from, dragSort.target, index);
    return {
      style: { transform: `translateY(${shift}px)` },
      cls: dragging
        ? `relative z-10 ${dragSort.settling ? "transition-transform duration-150 ease-out" : ""}`
        : "transition-transform duration-150 ease-out",
      dragging,
    };
  }
  return { dragSort, startDragSort, dragSortStyle, suppressClickRef };
}

/** 添加 / 编辑连接整页面板（PagePanel，2026-11-01 由弹层改来；导出供 UI 测试挂载） */
export function ProfileModal({
  initial,
  presetAgent,
  presetGatewayId,
  officialSupported,
  officialStatusByAgent,
  effectiveGlobalId,
  onClose,
  onSaved,
  onOfficialCreated,
  onOpenGateway,
  backLabel = "返回连接",
  hidden = false,
}: {
  initial: Profile | null;
  /** 从某个 Agent 组的「＋ 添加连接」打开时预选该 Agent */
  presetAgent?: string;
  /** 从网关库「为此网关添加连接」打开时预选该网关（选用已有网关） */
  presetGatewayId?: string;
  /** 各 Agent 是否支持官方账号（来自 official_account_status） */
  officialSupported: Record<string, boolean>;
  /** 各 Agent 官方账号当前登录状态（供添加官方账号时当场展示与决定是否弹出引导登录） */
  officialStatusByAgent?: Record<string, OfficialAccountStatusDto>;
  /** 经外部切回识别后的当前生效全局连接 id（未传时回落 settings.activeGlobalProfiles） */
  effectiveGlobalId?: string | null;
  onClose: () => void;
  /** 保存成功回调：页面据此判断要不要提示「该 Agent 有标签在跑，需重开才生效」 */
  onSaved?: (agent: string, name: string) => void;
  /** 经统一「添加连接」建好官方连接后回调：需要登录时自动打开卡片式官方登录 */
  onOfficialCreated?: (agent: string, profile: Profile, needsLogin: boolean) => void;
  onOpenGateway?: (id: string) => void;
  /** 返回钮文字：从网关库进来时写「返回网关库」 */
  backLabel?: string;
  /** 连接页切走了：面板藏起来，填的内容留着 */
  hidden?: boolean;
}) {
  const saveProfile = useAppStore((s) => s.saveProfile);
  const bindGateway = useAppStore((s) => s.bindGateway);
  const saveGateway = useAppStore((s) => s.saveGateway);
  const gateways = useAppStore((s) => s.gateways);
  const loadGateways = useAppStore((s) => s.loadGateways);
  // 新建时的默认选择只在打开那一刻算一次：没有连接在用的网关（多半刚在网关库建好）直接选上，
  // Agent 先挑装好的（gateway-option.ts addConnectionDefaults）
  const [opening] = useState(() => {
    if (initial) return null;
    const s = useAppStore.getState();
    const installed = new Set(s.agents.filter((a) => a.binaryPath).map((a) => a.id));
    const pick = addConnectionDefaults({
      gateways: s.gateways,
      boundGatewayIds: s.profiles.map((p) => p.gatewayId),
      installed: AGENTS.map((a) => a.id).filter((id) => installed.has(id)),
      presetAgent,
      presetGatewayId,
    });
    const gw = pick.gatewayId ? s.gateways.find((g) => g.id === pick.gatewayId) : undefined;
    return { agent: pick.agent, gateway: gw ?? null };
  });
  // 一键接入：选中的 provider 预设（含完整槽位与推荐模型）；null = 手填
  const [appliedPreset, setAppliedPreset] = useState<ProviderPreset | null>(null);
  // 服务商下拉显示的是哪家（2026-10-31：原先选完回到占位字，看不出套用了谁）；手改地址后清空
  const [presetName, setPresetName] = useState("");
  // 「同时绑到」部分失败：网关已建好，再点保存只补绑还没成功的几家，不再新建网关（2026-10-31 审查：原先重试会多建一个）
  const [retry, setRetry] = useState<{ gatewayId: string; done: string[] } | null>(null);
  // 换 Agent 时清掉了预设带来的地址：提示一句，免得以为丢了
  const [agentSwitchNote, setAgentSwitchNote] = useState<string | null>(null);
  // 「同时绑到」勾选的额外 Agent：保存时用同一份网关一次建多条绑定
  const [extraAgents, setExtraAgents] = useState<string[]>([]);
  const [bindMode, setBindMode] = useState<"new" | "existing">(
    opening?.gateway || gateways.length > 0 ? "existing" : "new",
  );
  const [bindGatewayId, setBindGatewayId] = useState(opening?.gateway?.id ?? "");
  // 选中网关后收起列表，只留选中的那一行 +「更换」（2026-10-31 用户：选中的时候自动折叠起来）
  const [gwListOpen, setGwListOpen] = useState(!opening?.gateway);
  const modalSettings = useAppStore((s) => s.settings);
  const updateModalSettings = useAppStore((s) => s.updateSettings);
  const [makeDefaultOnCreate, setMakeDefaultOnCreate] = useState(
    () => !initial && !useAppStore.getState().settings?.defaultProfiles?.[opening?.agent ?? "claude-code"],
  );
  // 统一添加官方号时可选「本机默认官方号 / 独立隔离官方号」（支持目录隔离的六家）
  const allModalProfiles = useAppStore((s) => s.profiles);
  const loadModalAll = useAppStore((s) => s.loadAll);
  const [officialCreateMode, setOfficialCreateMode] = useState<"default" | "isolated">("default");
  const [officialIsolatedName, setOfficialIsolatedName] = useState("");
  const [officialShareHome, setOfficialShareHome] = useState(true);
  const [combo, setCombo] = useState<ComboSurfaceDto | null>(null);
  // 已绑模型名单按住拖排序（2026-11-18 用户：添加完的模型顺序应能手动拖动）
  const modelDrag = useDragSort();
  const [form, setForm] = useState({
    agent: initial?.agent ?? opening?.agent ?? "claude-code",
    name: initial?.name ?? opening?.gateway?.name ?? "",
    accountType: (initial?.accountType ?? "api") as "api" | "official",
    noAuth: initial?.noAuth ?? false,
    protocol: (initial?.protocol ??
      AGENT_PROTOCOLS[initial?.agent ?? opening?.agent ?? "claude-code"]?.default ??
      null) as string | null,
    apiBackend: (initial?.apiBackend ?? null) as string | null,
    baseUrl: initial?.baseUrl ?? "",
    // 打开时已预选网关（网关库「为此网关添加连接」/ 没有连接在用的网关）：同点选网关一样默认带目录第一个能对话的模型
    models:
      initial?.models ??
      (opening?.gateway
        ? splitChatModels(opening.gateway.models.filter((m) => m.status !== "stale").map((m) => m.id)).chat.slice(0, 1)
        : ([] as string[])),
    roleModels: (initial?.roleModels ?? {}) as RoleModels,
    extraEnvText: Object.entries(initial?.extraEnv ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    binaryPath: initial?.runtimeOverrides?.binaryPath ?? "",
    homeDir: initial?.runtimeOverrides?.homeDir ?? "",
    extraArgsText: formatCliArgs(initial?.runtimeOverrides?.extraArgs),
    requestPolicy: {
      temperature: initial?.requestPolicy?.temperature ?? null,
      topP: initial?.requestPolicy?.topP ?? null,
      maxOutputTokens: initial?.requestPolicy?.maxOutputTokens ?? null,
      reasoningEffort: initial?.requestPolicy?.reasoningEffort ?? null,
      headerEnv: initial?.requestPolicy?.headerEnv ?? {},
    } as RequestPolicy,
    apiKey: "",
  });
  // 编辑已有连接时的「表单 / 配置」切换：配置 = 这家 CLI 自己格式的片段（connection_snippet.rs；docs/design-config-file-editor.md 第二部分）
  const [view, setView] = useState<"form" | "snippet">("form");
  const [snippet, setSnippet] = useState<SnippetDto | null>(null);
  const [snippetText, setSnippetText] = useState("");
  const [snippetError, setSnippetError] = useState<string | null>(null);
  // 片段解析成功、写回表单后要接着保存：等表单状态更新完再提交
  const [submitAfterApply, setSubmitAfterApply] = useState(false);
  // 「配置」视图的「打开文件」：在 Mesa 的编辑配置文件弹层里打开真实文件（密钥占位、写前备份，不走外部编辑器）
  const [realFileOpen, setRealFileOpen] = useState(false);
  // 打开时的表单快照：去网关库前 / 关弹层前判断有没有没保存的修改。协议不算（选网关时会被自动推导改写，不是人改的）
  const snapshotOf = (f: typeof form) => JSON.stringify({ ...f, protocol: null });
  const [formSnapshot] = useState(() => snapshotOf(form));
  const dirty = snapshotOf(form) !== formSnapshot;
  // 2026-10-31 用户：添加连接填了一半，点到弹层外面就关了、内容全丢。照网关库：填过东西时点遮罩不关，
  // Esc / 关闭钮 / 取消先问一句
  const [openedGateway] = useState(bindGatewayId);
  const touched =
    dirty ||
    bindGatewayId !== openedGateway ||
    extraAgents.length > 0 ||
    (view === "snippet" && !!snippet && snippetText !== snippet.text);
  async function guardedClose() {
    if (
      touched &&
      !(await confirmDialog("放弃没保存的内容？\n\n这条连接填写的内容还没保存，关掉后就没了。", {
        danger: true,
        confirmText: "放弃",
        focusCancel: true,
      }))
    )
      return;
    onClose();
  }
  async function leaveToGateway(gatewayId: string) {
    if (!onOpenGateway) return;
    if (dirty && !(await confirmDialog("这条连接还有没保存的修改，去网关库会丢掉。仍要去？", { confirmText: "去网关库" }))) return;
    onOpenGateway(gatewayId);
    onClose();
  }
  const [headerEnvText, setHeaderEnvText] = useState(
    Object.entries(initial?.requestPolicy?.headerEnv ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );
  // 同一 Agent 下重名只提醒不拦：名字是给人看的，启动栏 / 选择器里同名分不清
  const allProfiles = useAppStore((s) => s.profiles);
  const sameNameTaken = (name: string) =>
    name !== "" &&
    allProfiles.some(
      (p) =>
        p.id !== initial?.id &&
        p.agent === form.agent &&
        p.name.trim().toLowerCase() === name.toLowerCase(),
    );
  const [fetching, setFetching] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<string[] | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [fetchedCapabilityCount, setFetchedCapabilityCount] = useState(0);
  const [fetchError, setFetchError] = useState<string | null>(null);
  // 获取模型的厂商分组面板：开关 / 筛选词 / 展开的厂商组（预选了已有网关且它有目录时直接展开）
  const [pickerOpen, setPickerOpen] = useState(
    Boolean(opening?.gateway && opening.gateway.models.length > 0),
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // 有目录时名单尾部不常驻手填空行（选模型只走上面的面板），点「＋ 手填目录里没有的模型」才出
  const [manualSlotOpen, setManualSlotOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState("");
  const [openVendors, setOpenVendors] = useState<ReadonlySet<string>>(new Set());
  // 模型面板当前看哪个厂商胶囊；空 = 自动（常用 > 第一个已选模型那家 > 全部）
  const [pickerVendor, setPickerVendor] = useState("");
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [capabilities, setCapabilities] = useState<ModelCapabilityDto[]>([]);
  const [agentCapabilities, setAgentCapabilities] = useState<AgentCapabilitiesDto | null>(null);
  const formId = useId();
  // 添加连接的顺序（2026-10-23 弹层审查）：Agent → 账号类型 → 网关（新建 / 已有）→ 模型 → 名称。
  // 账号类型在上：官方账号不用网关，「新建 / 已有网关」只在 API 下出现，也只在 API 下生效
  const usesExisting = !initial && form.accountType === "api" && bindMode === "existing";
  const showGatewayFields =
    form.accountType === "api" && !initial && bindMode !== "existing";
  // 模型选择器数据源：新建网关 = 「验证并获取」拉取结果；选用已有网关/编辑连接 = 该网关目录
  // （null = 无网关语境——官方账号或纯新建，不出选择器）
  const catalogGatewayId = usesExisting ? bindGatewayId : (initial?.gatewayId ?? null);
  // 名称放最后、自动起：没手改过就按网关 / 服务商 / 地址起，这家 Agent 下撞名补首个模型（suggestConnectionName）
  const [nameTouched, setNameTouched] = useState(false);
  const autoName = (() => {
    if (initial) return "";
    const base =
      form.accountType === "official"
        ? "官方账号"
        : usesExisting
          ? (gateways.find((g) => g.id === bindGatewayId)?.name ?? "")
          : (appliedPreset?.name ?? endpointHost(form.baseUrl));
    return suggestConnectionName({
      base,
      firstModel: form.models.find((m) => m.trim()) ?? null,
      takenNames: allProfiles.filter((p) => p.agent === form.agent).map((p) => p.name),
    });
  })();
  const effectiveName = (initial || nameTouched ? form.name : autoName).trim();
  // 模型框的例子跟着 Agent 走：取这家第一个服务商的推荐模型，没有就不举例
  const modelPlaceholder = (() => {
    const example = presetsForAgent(form.agent).find((p) => p.provider.models?.length)
      ?.provider.models?.[0];
    return example ? `模型名，如 ${example}` : "模型名";
  })();
  // 网关目录里标了失效的旧模型不列（选了也用不了），数字与网关行「N 个模型」同口径（2026-10-31 截图：427 vs 473）
  const gatewayCatalog = catalogGatewayId
    ? (gateways.find((g) => g.id === catalogGatewayId)?.models ?? [])
        .filter((m) => m.status !== "stale")
        .map((m) => m.id)
    : null;
  // 出图 / 视频 / 向量等模型不能当 Agent 的对话模型：选择面板里不列，只报隐藏了几个（model-kinds.ts）
  const { chat: pickerModels, hidden: pickerHidden } = splitChatModels(
    showGatewayFields ? (fetchedModels ?? []) : (gatewayCatalog ?? []),
  );

  // 协议推导（选用已有网关 / 编辑绑定）：qwen/kimi 的候选协议各自落固定槽位
  //（与后端 gateway_store::slot_for_agent 同口径）。所选网关恰好只填了一个候选槽时
  // 协议唯一确定——高级设置里只读展示，不再让手选（多槽已填 = 真选择，保留下拉）
  const PROTOCOL_SLOT: Record<string, Record<string, "anthropic" | "openai">> = {
    qwen: { openai: "openai", anthropic: "anthropic" },
    kimi: { kimi: "openai", openai: "openai", anthropic: "anthropic" },
  };
  const derivedProtocol = (() => {
    if (showGatewayFields) return null; // 新建网关：协议决定 Base URL 落哪个槽，保持手选
    const mapping = PROTOCOL_SLOT[form.agent];
    if (!mapping) return null;
    const gw = gateways.find((g) => g.id === catalogGatewayId);
    if (!gw) return null;
    const filledSlots = new Set(
      Object.values(mapping).filter((slot) => (gw.slots[slot] ?? "").trim()),
    );
    if (filledSlots.size !== 1) return null;
    const slot = [...filledSlots][0];
    const candidates = Object.entries(mapping)
      .filter(([, s]) => s === slot)
      .map(([p]) => p);
    const def = AGENT_PROTOCOLS[form.agent]?.default;
    return candidates.includes(def ?? "") ? (def ?? null) : (candidates[0] ?? null);
  })();
  useEffect(() => {
    if (derivedProtocol && form.protocol !== derivedProtocol)
      setForm((f) => ({ ...f, protocol: derivedProtocol }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [derivedProtocol]);

  useEffect(() => {
    let cancelled = false;
    void invoke<AgentCapabilitiesDto[]>("agent_capabilities")
      .then((items) => {
        if (!cancelled) setAgentCapabilities(items.find((item) => item.agent === form.agent) ?? null);
      })
      .catch(() => {
        if (!cancelled) setAgentCapabilities(null);
      });
    return () => {
      cancelled = true;
    };
  }, [form.agent]);

  useEffect(() => {
    // 编辑绑定也要拿网关目录（模型选择器的数据源），不再仅限新建。商店里已有一份可先用；
    // 重拉回来会让整个连接页跟着重渲染，放到滑入走完再拉（同网关库口径），不在滑入的帧里插活
    const timer = window.setTimeout(() => void loadGateways(), PAGE_PANEL_SLIDE_MS);
    return () => window.clearTimeout(timer);
  }, [loadGateways]);

  useEffect(() => {
    if (!initial?.id) {
      setCombo(null);
      return;
    }
    let cancelled = false;
    void invoke<ComboSurfaceDto>("combo_surface", {
      profileId: initial.id,
      model: form.models[0] || null,
    })
      .then((c) => {
        if (!cancelled) setCombo(c);
      })
      .catch(() => {
        if (!cancelled) setCombo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [initial?.id, form.models]);

  useEffect(() => {
    let cancelled = false;
    if (!form.models.length) {
      setCapabilities([]);
      return;
    }
    void invoke<ModelCapabilityDto[]>("model_capabilities", {
      models: form.models,
      gatewayId: catalogGatewayId,
    })
      .then((items) => {
        if (!cancelled) setCapabilities(items);
      })
      .catch(() => {
        if (!cancelled) setCapabilities([]);
      });
    return () => {
      cancelled = true;
    };
  }, [form.models, catalogGatewayId]);

  /** 解析「每行 KEY=VALUE」文本为环境变量表，# 开头视为注释 */
  function parseEnvLines(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    return out;
  }

  /** 解析 Header 名=环境变量名；值只允许是变量名，不接受密文。 */
  function parseHeaderEnvLines(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    return out;
  }

  /** 请求策略数字输入：空 = null；非法中间态（NaN，如 "-"/"1e"）返回 undefined 不落表单，
      避免 NaN 存进 profiles.json 时 serde_json 序列化直接失败 */
  function parseOptionalNumber(raw: string): number | null | undefined {
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  /** 模型槽位编辑：i 越界 = 尾部空槽首击，先追加再就位（后续击键走更新分支） */
  function setModelSlot(i: number, v: string) {
    if (i < form.models.length) {
      const next = [...form.models];
      next[i] = v;
      setForm({ ...form, models: next });
    } else {
      setForm({ ...form, models: [...form.models, v] });
    }
  }

  function removeModelSlot(i: number) {
    setForm({ ...form, models: form.models.filter((_, j) => j !== i) });
  }

  /** 目录里点一下：没选就加入、已选就去掉（原先已选的灰掉点不了，只能回名单点 ×） */
  function toggleModelInList(m: string) {
    const v = m.trim();
    if (form.models.some((x) => x.trim() === v)) {
      setForm({ ...form, models: form.models.filter((x) => x.trim() !== v) });
      return;
    }
    addModelToList(v);
  }

  /** 名单行按住拖：from / to 是在已填模型里的位置（空行不参与、留在原处）；Claude 同「设为默认」先把别名映射转成显式 */
  function moveFilledModel(from: number, to: number) {
    const filledAt = form.models.flatMap((m, i) => (m.trim() ? [i] : []));
    const filled = filledAt.map((i) => form.models[i]);
    const [moved] = filled.splice(from, 1);
    filled.splice(to, 0, moved);
    const models = [...form.models];
    filledAt.forEach((at, k) => {
      models[at] = filled[k];
    });
    const roleModels =
      form.agent === "claude-code" && form.accountType === "api"
        ? explicitClaudeRoles(form.models, form.roleModels)
        : form.roleModels;
    setForm({ ...form, roleModels, models });
  }

  /** 名单行「设为默认」：挪到第一个（Claude 先把别名映射转成显式，挪顺序不改别名指向） */
  function setDefaultModel(m: string) {
    const v = m.trim();
    const roleModels =
      form.agent === "claude-code" && form.accountType === "api"
        ? explicitClaudeRoles(form.models, form.roleModels)
        : form.roleModels;
    setForm({ ...form, roleModels, models: [v, ...form.models.filter((x) => x.trim() !== v)] });
  }

  /** 从获取面板添加：优先填进第一个空槽，没有去尾部追加 */
  function addModelToList(m: string) {
    const v = m.trim();
    if (!v || form.models.some((x) => x.trim() === v)) return;
    const emptyIdx = form.models.findIndex((x) => !x.trim());
    const next = [...form.models];
    if (emptyIdx >= 0) next[emptyIdx] = v;
    else next.push(v);
    setForm({ ...form, models: next });
  }

  /** 「验证并获取」：真实请求验证端点+密钥（force 跳过缓存），成功即拉到模型目录并：
      ① 预设推荐模型未被手改 → 与目录求交后替换（不在目录的不选，不整目录预填）；
      ② 名单仍为空 → 默认选目录第一个，避免空名单「完全不注入」的静默陷阱。 */
  async function verifyAndFetch() {
    setFetching(true);
    setFetchError(null);
    const started = Date.now();
    let autoNote = "";
    try {
      const res = await invoke<FetchModelsResultDto>("fetch_models", {
        baseUrl: form.baseUrl.trim(),
        apiKey: form.apiKey || null,
        profileId: initial?.id ?? null,
        agentId: form.agent,
        protocol: form.protocol,
        force: true,
      });
      setFetchedModels(res.models);
      setFetchedAt(res.fetchedAt);
      setFetchedCapabilityCount(res.capabilityMetadataCount);
      const rec = appliedPreset?.models;
      if (rec?.length && sameModelList(form.models, rec)) {
        const hit = intersectCatalog(rec, res.models);
        if (hit.length) {
          setForm((f) => ({ ...f, models: hit }));
          autoNote = ` · 已选中 ${hit.length} 个推荐模型`;
        }
      }
      if (!form.models.some((m) => m.trim()) && res.models.length > 0) {
        setForm((f) => ({ ...f, models: [res.models[0]] }));
        setPickerOpen(true);
        if (!autoNote) autoNote = " · 已默认选中第一个模型，可再调整";
      }
      setTestResult({
        ok: true,
        text: `✓ 连通 · ${res.models.length} 个模型 · ${Date.now() - started}ms${autoNote}`,
      });
    } catch (e) {
      // 只在密钥框下报一次，补「下一步怎么改」（模型区不再重复同一条）
      setTestResult({ ok: false, text: `✗ ${String(e)}${probeHint(String(e))}` });
      setFetchError(null);
      setFetchedModels(null);
      setFetchedAt(null);
      setFetchedCapabilityCount(0);
    } finally {
      setFetching(false);
    }
  }

  // 网关没给能力字段时就地下载公共能力库（原先要离开弹层去页头 ⋯）
  const [capDbBusy, setCapDbBusy] = useState(false);
  async function downloadCapDb() {
    setCapDbBusy(true);
    try {
      await invoke("download_model_db");
      setFetchedCapabilityCount((n) => n || 1);
      toast("模型能力库已下载，上下文长度和思考能力按它认", "success");
    } catch (e) {
      toast(`能力库下载失败：${String(e)}`, "warning");
    } finally {
      setCapDbBusy(false);
    }
  }

  /** 已有网关：现拉目录并立刻写入该网关，不改当前勾选的绑定模型。 */
  async function refreshExistingCatalog() {
    if (!catalogGatewayId) return;
    setFetching(true);
    setFetchError(null);
    try {
      const result = await invoke<FetchGatewayCatalogDto>("fetch_gateway_catalog", {
        gatewayId: catalogGatewayId,
        preferSlot: slotForAgent(form.agent, form.protocol),
      });
      await loadGateways();
      setPickerOpen(true);
      setFetchedAt(result.gateway.catalogFetchedAt);
      setFetchedCapabilityCount(result.capabilityMetadataCount);
    } catch (e) {
      setFetchError(String(e));
    } finally {
      setFetching(false);
    }
  }

  /** 切到「配置」：按当前表单（含没保存的改动）渲染这家 CLI 格式的片段 */
  async function openSnippet() {
    setSnippetError(null);
    try {
      const dto = await invoke<SnippetDto>("connection_snippet_render", {
        agent: form.agent,
        fields: fieldsFromForm({ ...form, name: effectiveName }, headerEnvText, initial?.keyHint ?? null),
      });
      setSnippet(dto);
      setSnippetText(dto.text);
      setView("snippet");
    } catch (err) {
      setError(String(err));
    }
  }

  /** 解析片段写回表单；解析不过留在「配置」页报错，返回 false */
  async function applySnippet(): Promise<boolean> {
    try {
      const fields = await invoke<SnippetFields>("connection_snippet_parse", {
        agent: form.agent,
        accountType: form.accountType,
        text: snippetText,
      });
      // 编辑已有连接：地址、密钥、请求参数归网关，改了拦下（不悄悄丢）
      const before = fieldsFromForm({ ...form, name: effectiveName }, headerEnvText, initial?.keyHint ?? null);
      const owned = initial?.gatewayId ? gatewayOwnedChanges(before, fields) : [];
      if (owned.length) {
        setSnippetError(
          `${owned.join("、")}属于这条连接用的网关，在这里改不了：到页头「网关库」里改这个网关（所有用它的连接一起生效）。`,
        );
        return false;
      }
      const next = applyFieldsToForm(form, fields);
      setForm(next.form);
      setHeaderEnvText(next.headerEnvText);
      setSnippetError(null);
      return true;
    } catch (err) {
      setSnippetError(String(err));
      return false;
    }
  }

  async function switchView(next: "form" | "snippet") {
    if (next === view) return;
    if (next === "snippet") {
      await openSnippet();
    } else if (await applySnippet()) {
      setView("form");
    }
  }

  // 「配置」页点保存：片段写回表单后，等这次渲染拿到新表单再提交（submit 读的是表单状态）
  useEffect(() => {
    if (!submitAfterApply) return;
    setSubmitAfterApply(false);
    setView("form");
    // 写回后表单还缺东西（如名单空了）：不提交，回到表单看按钮左边的缺项提示
    if (blocker) return;
    (document.getElementById(formId) as HTMLFormElement | null)?.requestSubmit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submitAfterApply, formId]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const input: ProfileInput = {
      agent: form.agent,
      name: effectiveName,
      accountType: form.accountType,
      noAuth: form.accountType === "api" && form.noAuth,
      protocol: AGENT_PROTOCOLS[form.agent] ? form.protocol : null,
      // grok 专用：API 后端（仅设为全局写入消费），其余 Agent 不携带
      apiBackend: form.agent === "grok" ? form.apiBackend : null,
      // 官方账号：认证交给 CLI 登录，不落端点/密钥
      baseUrl: form.accountType === "official" ? "" : form.baseUrl.trim(),
      // 槽位化编辑允许空串/重复中间态，保存时归一：去空白、去空、去重（保序）
      models: [...new Set(form.models.map((m) => m.trim()).filter(Boolean))],
      // 模型分工：只留名单里还在的；不支持分工的 Agent 存空（后端也只在支持的家消费）
      // Claude 存显式映射（旧绑定在这里按名单顺序算一遍写进去，指向不变）
      roleModels: rolesFor(form.agent).length
        ? normalizeRoleModels(
            form.agent === "claude-code" && form.accountType === "api"
              ? explicitClaudeRoles(form.models, form.roleModels)
              : form.roleModels,
            form.models.map((m) => m.trim()),
          )
        : {},
      extraEnv: parseEnvLines(form.extraEnvText),
      runtimeOverrides: normalizeRuntimeOverrides({
        binaryPath: form.binaryPath,
        homeDir: form.homeDir,
        extraArgsText: form.extraArgsText,
      }),
      requestPolicy: {
        ...form.requestPolicy,
        headerEnv: parseHeaderEnvLines(headerEnvText),
      },
      apiKey: form.accountType === "official" ? null : form.apiKey || null,
      expectedGatewayRevision: initial?.gatewayId
        ? gateways.find((g) => g.id === initial.gatewayId)?.revision ?? null
        : null,
    };
    const beforeProfileIds = new Set(useAppStore.getState().profiles.map((p) => p.id));
    const applyCreatedDefault = async (agentId: string, explicitId?: string) => {
      if (initial || !makeDefaultOnCreate) return;
      const createdId =
        explicitId ??
        useAppStore
          .getState()
          .profiles.find((p) => !beforeProfileIds.has(p.id) && p.agent === agentId)?.id;
      if (!createdId) return;
      const cur = { ...(useAppStore.getState().settings?.defaultProfiles ?? {}) };
      cur[agentId] = createdId;
      await updateModalSettings({ defaultProfiles: cur }).catch(() => {});
    };
    try {
      if (retry) {
        // 补绑：网关已在上一次保存时建好，只给还没成功的几家建绑定
        const targets = [
          { agent: input.agent, protocol: input.protocol, main: true },
          ...extraBindTargets(input.agent, input.protocol, extraAgents)
            .filter((t) => t.ok)
            .map((t) => ({ agent: t.agent, protocol: t.protocol, main: false })),
        ].filter((t) => !retry.done.includes(t.agent));
        const done = [...retry.done];
        try {
          for (const t of targets) {
            await bindGateway({
              agent: t.agent,
              name: t.main ? input.name : undefined,
              gatewayId: retry.gatewayId,
              kind: "api",
              protocol: t.protocol,
              apiBackend: t.main ? input.apiBackend : null,
              models: input.models,
              roleModels: t.main ? input.roleModels : undefined,
              extraEnv: t.main ? input.extraEnv : {},
              runtimeOverrides: t.main ? input.runtimeOverrides : undefined,
            });
            done.push(t.agent);
          }
        } catch (err) {
          setRetry({ gatewayId: retry.gatewayId, done });
          setError(`还有绑定没成功：${String(err)}。网关已保存，改好后再点「补绑剩下的」。`);
          return;
        }
        await applyCreatedDefault(input.agent);
        onSaved?.(input.agent, input.name);
        onClose();
        return;
      }
      if (usesExisting) {
        if (!bindGatewayId) throw new Error("请选择网关");
        const bind: BindingInput = {
          agent: input.agent,
          name: input.name,
          gatewayId: bindGatewayId,
          kind: "api",
          protocol: input.protocol,
          apiBackend: input.apiBackend,
          models: input.models,
          roleModels: input.roleModels,
          extraEnv: input.extraEnv,
          runtimeOverrides: input.runtimeOverrides,
        };
        const created = await bindGateway(bind);
        await applyCreatedDefault(input.agent, created.id);
        onSaved?.(input.agent, input.name);
        onClose();
        return;
      }
      // 「同时绑到」：先建网关（拿到 id、按预设/同族槽位补齐其他协议槽），再逐家绑定。
      // 走 saveGateway 而非 saveProfile——后者一次只建一条绑定且只填一个槽。
      if (
        !initial &&
        bindMode !== "existing" &&
        input.accountType === "api" &&
        extraAgents.length > 0
      ) {
        const targets = extraBindTargets(input.agent, input.protocol, extraAgents).filter(
          (t) => t.ok,
        );
        const gw = await saveGateway(null, {
          name: input.name,
          noAuth: input.noAuth,
          slots: gatewayDraftSlots(
            { agent: input.agent, protocol: input.protocol, baseUrl: input.baseUrl ?? "" },
            targets,
            appliedPreset,
          ),
          headerEnv: parseHeaderEnvLines(headerEnvText),
          models: input.models.map((id) => ({
            id,
            source: "user",
            status: "available",
            lastSeenAt: null,
            catalogSlot: null,
            temperature: input.requestPolicy?.temperature ?? null,
            topP: input.requestPolicy?.topP ?? null,
            maxOutputTokens: input.requestPolicy?.maxOutputTokens ?? null,
            reasoningEffort: input.requestPolicy?.reasoningEffort ?? null,
          })),
          apiKey: input.apiKey,
        });
        const done: string[] = [];
        let mainCreatedId: string | undefined;
        try {
          const createdMain = await bindGateway({
            agent: input.agent,
            name: input.name,
            gatewayId: gw.id,
            kind: "api",
            protocol: input.protocol,
            apiBackend: input.apiBackend,
            models: input.models,
            roleModels: input.roleModels,
            extraEnv: input.extraEnv,
            runtimeOverrides: input.runtimeOverrides,
          });
          mainCreatedId = createdMain.id;
          done.push(input.agent);
          for (const t of targets) {
            await bindGateway({
              agent: t.agent,
              gatewayId: gw.id,
              kind: "api",
              protocol: t.protocol,
              models: input.models,
              extraEnv: {},
            });
            done.push(t.agent);
          }
        } catch (err) {
          // 网关已保存：绑定失败不回滚网关；记下网关与已成功的几家，再点保存只补绑剩下的（不重复建网关）
          setRetry({ gatewayId: gw.id, done });
          setError(`部分绑定失败：${String(err)}。网关已保存，改好后点「补绑剩下的」。`);
          return;
        }
        await applyCreatedDefault(input.agent, mainCreatedId);
        onSaved?.(input.agent, input.name);
        onClose();
        return;
      }
      if (!initial && input.accountType === "official") {
        const hasDefaultOfficial = allModalProfiles.some(
          (p) =>
            p.agent === input.agent &&
            p.accountType === "official" &&
            officialAccountModeOf(p) === "default",
        );
        const wantIsolated =
          supportsMultiOfficial(input.agent) &&
          (officialCreateMode === "isolated" || hasDefaultOfficial);
        if (wantIsolated) {
          const cleanName = officialIsolatedName.trim() || input.name.trim();
          if (!cleanName) throw new Error("请填写独立官方号的备注名（如「团队 Max」「个人 Plus」）");
          const res = await invoke<CreateOfficialAccountResult>("official_create_account", {
            agent: input.agent,
            name: cleanName,
            shareHome: officialShareHome,
          });
          await loadModalAll();
          await applyCreatedDefault(input.agent, res.profile.id);
          onSaved?.(input.agent, res.profile.name);
          onOfficialCreated?.(input.agent, res.profile, !res.alreadyConnected);
          onClose();
          return;
        }
        await saveProfile(null, input);
        const created = useAppStore
          .getState()
          .profiles.find((p) => !beforeProfileIds.has(p.id) && p.agent === input.agent);
        await applyCreatedDefault(input.agent, created?.id);
        onSaved?.(input.agent, input.name);
        if (created) {
          const alreadyLoggedIn = Boolean(officialStatusByAgent?.[input.agent]?.connected);
          onOfficialCreated?.(input.agent, created, !alreadyLoggedIn);
        }
        onClose();
        return;
      }
      await saveProfile(initial?.id ?? null, input);
      await applyCreatedDefault(input.agent);
      onSaved?.(input.agent, input.name);
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  }

  // 先选网关、后换 Agent：选中的网关可能没有新 Agent 要的协议地址
  const pickedMissing =
    usesExisting && !retry && bindGatewayId
      ? gatewayMissingSlot(gateways.find((g) => g.id === bindGatewayId)?.slots ?? {}, form.agent)
      : null;
  const blocker =
    saveBlocker({
      accountType: form.accountType,
      usesExisting: usesExisting && !retry,
      gatewayPicked: Boolean(bindGatewayId),
      newGateway: showGatewayFields && !retry,
      baseUrl: form.baseUrl,
      name: effectiveName,
    }) ?? (pickedMissing ? `选中的网关缺 ${pickedMissing} 地址，换一个网关或去网关库补` : null);
  const editGateway = initial?.gatewayId ? gateways.find((g) => g.id === initial.gatewayId) : undefined;

  const agentLabel = AGENTS.find((a) => a.id === (initial?.agent ?? form.agent))?.label ?? form.agent;
  const effectSetGlobalReason =
    form.agent === "agy" && form.accountType !== "official"
      ? AGY_API_GLOBAL_REASON
      : agentCapabilities && !agentCapabilities.setGlobal.supported
        ? (agentCapabilities.setGlobal.reason ?? "这家不支持设为全局")
        : null;
  const editGwHealth = editGateway ? gatewayHealth(editGateway) : null;
  const editIsDefault = Boolean(initial && modalSettings?.defaultProfiles?.[initial.agent] === initial.id);
  const resolvedEditGlobalId =
    effectiveGlobalId !== undefined
      ? effectiveGlobalId
      : initial
        ? modalSettings?.activeGlobalProfiles?.[initial.agent]
        : null;
  const editIsGlobal = Boolean(initial && resolvedEditGlobalId === initial.id);
  const extraEnvLineCount = form.extraEnvText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#")).length;
  const runtimeOverrideCount = countRuntimeOverrides(
    normalizeRuntimeOverrides({
      binaryPath: form.binaryPath,
      homeDir: form.homeDir,
      extraArgsText: form.extraArgsText,
    }),
  );
  const configDirMeta = configDirMetaFor(form.agent);
  const parsedExtraArgs = parseCliArgs(form.extraArgsText);
  return (
    <PagePanel
      hidden={hidden}
      title={initial ? "编辑连接" : "添加连接"}
      subtitle={
        initial ? (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <AgentIcon agent={initial.agent} label={agentLabel} size={14} />
            <span className="font-medium text-l2">{initial.name}</span>
            <span className="text-l4">·</span>
            <span>{agentLabel}</span>
            {editIsDefault && (
              <span className="rounded-full bg-cta-pill px-1.5 py-px text-micro text-cta-pill-text">
                默认
              </span>
            )}
            {editIsGlobal && (
              <span className="rounded-full bg-ok px-1.5 py-px text-micro text-ok-text">
                ● 全局默认
              </span>
            )}
          </span>
        ) : (
          "选目标 CLI，复用已有网关钥匙或一键填入新密钥"
        )
      }
      backLabel={backLabel}
      onBack={() => void guardedClose()}
      actions={
        initial ? (
          <SegTabs
            items={[
              { id: "form", label: "连接设置" },
              { id: "snippet", label: "注入与全局预览" },
            ]}
            value={view}
            onChange={(id) => void switchView(id as "form" | "snippet")}
          />
        ) : (
          <div className="flex items-center gap-2 text-sm">
            <span className="hidden text-xs text-l3 sm:inline">目标 CLI</span>
            <AgentIcon agent={form.agent} label={agentLabel} size={16} />
            <div className="w-44">
              <MenuSelect
                aria-label="Agent"
                value={form.agent}
                options={AGENTS.map((a) => ({ value: a.id, label: a.label }))}
                onChange={(agent) => {
                  setForm({
                    ...form,
                    agent,
                    accountType: officialSupported[agent] ? form.accountType : "api",
                    protocol: AGENT_PROTOCOLS[agent]?.default ?? null,
                  });
                  setMakeDefaultOnCreate(!modalSettings?.defaultProfiles?.[agent]);
                  setTestResult(null);
                  setFetchError(null);
                  setFetchedModels(null);
                  // 换 Agent = 换协议语境：预设与「同时绑到」的勾选都要重选；预设填的地址是给上一家协议的，一并清空
                  if (appliedPreset && agent !== form.agent) {
                    setForm((f) => ({ ...f, baseUrl: "" }));
                    setAgentSwitchNote("换了 Agent，服务商预设填的地址已清空，重新选服务商或填地址");
                  } else {
                    setAgentSwitchNote(null);
                  }
                  setAppliedPreset(null);
                  setPresetName("");
                  setExtraAgents([]);
                }}
              />
            </div>
          </div>
        )
      }
      /* 还缺什么 / 保存失败写在按钮左边常驻 */
      footerNote={
        (error || blocker) && (
          <span className={`line-clamp-2 ${error ? "text-err-text" : "text-l3"}`} title={error ?? undefined}>
            {error ?? blocker}
          </span>
        )
      }
      footer={
        <>
          <button type="button" onClick={() => void guardedClose()} className={secondaryActionClass}>
            取消
          </button>
          {view === "snippet" ? (
            <button
              type="button"
              disabled={saving}
              onClick={() => void applySnippet().then((ok) => ok && setSubmitAfterApply(true))}
              className={primaryActionClass}
            >
              {saving ? "保存中…" : "保存"}
            </button>
          ) : (
            <button
              type="submit"
              form={formId}
              disabled={saving || Boolean(blocker)}
              className={primaryActionClass}
            >
              {saving ? "保存中…" : retry ? "补绑剩下的" : "保存连接"}
            </button>
          )}
        </>
      }
    >
      <form id={formId} onSubmit={submit}>
        {view === "snippet" && (
          <div className="space-y-3">
            {initial?.id && (
              <EffectPreview
                defaultOpen
                profileId={initial.id}
                setGlobalReason={effectSetGlobalReason}
              />
            )}
            <div className="overflow-hidden rounded-lg border border-hairline ccode-well">
              {snippet && (
                <div className="flex items-center gap-3 border-b border-hairline px-3.5 py-2">
                  <p className="min-w-0 flex-1 truncate text-xs text-l2" title={snippet.file}>
                    <span className="font-medium text-l1">{snippet.format === "toml" ? "TOML" : "JSON"}</span>
                    <span className="text-l3"> · 对应 {snippet.file}</span>
                  </p>
                  {snippetFileTag(form.agent) && (
                    <button
                      type="button"
                      className={`${ghostActionClass} shrink-0`}
                      title="打开真实的配置文件（里面是现在全局生效的配置，不一定是这条连接）；密钥显示为占位，保存前自动备份"
                      onClick={() => setRealFileOpen(true)}
                    >
                      打开真实文件
                    </button>
                  )}
                </div>
              )}
              <div className="h-[min(52vh,560px)] overflow-hidden">
                <Suspense fallback={<p className="p-3 text-xs text-l3">◌ 正在打开编辑器…</p>}>
                  <MonacoField
                    value={snippetText}
                    language={snippet?.language ?? "json"}
                    onChange={setSnippetText}
                    ariaLabel="连接配置片段"
                  />
                </Suspense>
              </div>
              {snippetError && <div className="border-t border-hairline p-2.5"><InlineNotice tone="err">{snippetError}</InlineNotice></div>}
              <p className="border-t border-hairline px-3.5 py-2 text-micro leading-5 text-l3">
                这就是「设为全局」会写进这家配置文件的那几项；配置文件里放不下的连接设置在 mesa 小节。地址、密钥、请求头和温度、思考档等请求参数属于网关，这里只显示，要改去「网关库」。
                这里只收这条连接的设置，别的 CLI 设置到连接页这家 Agent 的 ⋯「编辑配置文件」里改。切回连接设置或保存时会检查并写回表单。
              </p>
            </div>
          </div>
        )}
        <div hidden={view === "snippet"}>

        {/* 添加连接：三合一凭证来源卡片（取代原先上下两排 SegTabs：API/官方 + 新建/已有） */}
        {!initial && (
          <div className="mb-4">
            <span className="mb-1.5 block text-xs text-l3">选择凭证来源</span>
            <div
              role="radiogroup"
              aria-label="选择凭证来源"
              className={`grid gap-2 ${officialSupported[form.agent] ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}
            >
              <button
                type="button"
                role="radio"
                aria-checked={form.accountType === "api" && bindMode === "existing"}
                onClick={() => {
                  setBindMode("existing");
                  setPickerOpen(false);
                  setExtraAgents([]);
                  setAppliedPreset(null);
                  setForm((f) => ({ ...f, accountType: "api", noAuth: false }));
                }}
                className={`flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  form.accountType === "api" && bindMode === "existing"
                    ? "border-field bg-seg-sel/75 text-l1"
                    : "border-hairline bg-inset/70 text-l2 hover:border-field hover:bg-hover hover:text-l1"
                }`}
              >
                <span className="flex w-full items-center justify-between gap-1.5">
                  <span className="text-xs font-medium text-l1">选用已有网关</span>
                  <span
                    className={`rounded-full px-1.5 py-px text-micro tabular-nums ${
                      form.accountType === "api" && bindMode === "existing" && gateways.length > 0
                        ? "bg-inset text-l2"
                        : "bg-canvas/70 text-l3"
                    }`}
                  >
                    {gateways.length > 0 ? `推荐 · ${gateways.length}` : "0"}
                  </span>
                </span>
                <span className="text-micro leading-4 text-l3">直接复用网关库里存好的钥匙</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={form.accountType === "api" && bindMode === "new"}
                onClick={() => {
                  setBindMode("new");
                  setPickerOpen(false);
                  setExtraAgents([]);
                  setForm((f) => ({ ...f, accountType: "api" }));
                }}
                className={`flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  form.accountType === "api" && bindMode === "new"
                    ? "border-field bg-seg-sel/75 text-l1"
                    : "border-hairline bg-inset/70 text-l2 hover:border-field hover:bg-hover hover:text-l1"
                }`}
              >
                <span className="text-xs font-medium text-l1">填入新 API 密钥</span>
                <span className="text-micro leading-4 text-l3">自动沉淀进网关库供以后复用</span>
              </button>
              {officialSupported[form.agent] && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.accountType === "official"}
                  onClick={() => {
                    setForm((f) => ({ ...f, accountType: "official", noAuth: false }));
                    setExtraAgents([]);
                  }}
                  className={`flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                    form.accountType === "official"
                      ? "border-field bg-seg-sel/75 text-l1"
                      : "border-hairline bg-inset/70 text-l2 hover:border-field hover:bg-hover hover:text-l1"
                  }`}
                >
                  <span className="text-xs font-medium text-l1">官方账号</span>
                  <span className="text-micro leading-4 text-l3">免填密钥，走 CLI 自身官方登录</span>
                </button>
              )}
            </div>
            {form.accountType === "official" && (() => {
              const st = officialStatusByAgent?.[form.agent];
              const identity = formatOfficialIdentity(st?.email, st?.plan);
              const hasDefaultOfficial = allModalProfiles.some(
                (p) =>
                  p.agent === form.agent &&
                  p.accountType === "official" &&
                  officialAccountModeOf(p) === "default",
              );
              const multiSupported = supportsMultiOfficial(form.agent);
              const useIsolated = multiSupported && (officialCreateMode === "isolated" || hasDefaultOfficial);
              return (
                <div className="mt-3 space-y-2.5 rounded-lg border border-hairline ccode-well px-3.5 py-3 text-xs">
                  <div className="flex items-center gap-2.5">
                    <VendorIcon vendor={vendorForOfficialAgent(form.agent)} name={agentLabel} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5 font-medium text-l1">
                        <span>使用 {agentLabel} 官方账号</span>
                        {st?.connected ? (
                          <span className="rounded-full bg-ok/20 px-1.5 py-px text-micro font-normal text-ok-text">
                            本机已登录{identity ? ` · ${identity}` : ""}
                          </span>
                        ) : (
                          <span className="rounded-full bg-inset px-1.5 py-px text-micro font-normal text-l3">
                            尚未登录 · 保存后打开登录引导
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-micro text-l3">
                        由官方 CLI 自行认证，Mesa 不读取或保存登录令牌；启动时不注入第三方地址与密钥。
                      </span>
                    </span>
                  </div>
                  {multiSupported && (
                    <div className="border-t border-hairline/70 pt-2.5">
                      <div className="mb-1.5 text-micro text-l3">账号存放位置</div>
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {!hasDefaultOfficial && (
                          <button
                            type="button"
                            onClick={() => setOfficialCreateMode("default")}
                            className={`rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                              !useIsolated
                                ? "border-field bg-seg-sel/75 text-l1"
                                : "border-hairline bg-canvas/50 text-l2 hover:bg-hover"
                            }`}
                          >
                            <div className="text-xs font-medium text-l1">本机默认官方号</div>
                            <div className="text-micro text-l3">复用电脑里已登录的默认账号</div>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setOfficialCreateMode("isolated")}
                          className={`rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                            useIsolated
                              ? "border-field bg-seg-sel/75 text-l1"
                              : "border-hairline bg-canvas/50 text-l2 hover:bg-hover"
                          }`}
                        >
                          <div className="text-xs font-medium text-l1">独立隔离官方号</div>
                          <div className="text-micro text-l3">
                            单独目录（{isolatedEnvVarOf(form.agent)}），不覆盖默认登录
                          </div>
                        </button>
                      </div>
                      {useIsolated && (
                        <div className="mt-2 space-y-2">
                          <div>
                            <label className="mb-1 block text-micro text-l2">账号备注名</label>
                            <input
                              type="text"
                              value={officialIsolatedName}
                              onChange={(e) => setOfficialIsolatedName(e.target.value)}
                              placeholder="例如：课题组 Plus / 个人 Max"
                              className="h-8 w-full rounded-md border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
                            />
                          </div>
                          <Checkbox
                            className="text-micro text-l2"
                            checked={officialShareHome}
                            onChange={setOfficialShareHome}
                            label="共享主目录的技能与配置（只单独保存登录状态）"
                          />
                        </div>
                      )}
                    </div>
                  )}
                  {form.agent === "agy" && (
                    <p className="text-micro text-l3">
                      Antigravity 官方 CLI 仅支持单个 Google 官方登录；如需多路配置，可选择「填入新 API 密钥」添加多条 Gemini API Key 或中转连接。
                    </p>
                  )}
                </div>
              );
            })()}
          </div>
        )}

        {/* 编辑时统一一张网关来源卡说清归属（地址、密钥、逐模型参数都在网关改） */}
        {initial?.gatewayId && (
          <div className="mb-4 flex items-center gap-3 rounded-lg border border-hairline ccode-well px-3.5 py-2.5 text-xs">
            <VendorIcon
              vendor={editGateway ? vendorForGateway(editGateway) : null}
              name={editGateway?.name ?? "网关"}
            />
            <span className="min-w-0 flex-1" title={editGateway ? gatewayPickerRows([editGateway])[0]?.detail : undefined}>
              <span className="flex items-center gap-1.5">
                <span className="text-l3">来源网关</span>
                <span className="truncate font-medium text-l1">{editGateway?.name ?? "（已删除）"}</span>
                {editGwHealth && (
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-micro ${
                      editGwHealth.tone === "ok"
                        ? "bg-ok text-ok-text"
                        : editGwHealth.tone === "err"
                          ? "bg-err text-err-text"
                          : editGwHealth.tone === "warn"
                            ? "bg-warn text-warn-text"
                            : "bg-inset text-l3"
                    }`}
                  >
                    <span
                      className={`size-1.5 rounded-full ${
                        editGwHealth.tone === "ok"
                          ? "bg-ok-text"
                          : editGwHealth.tone === "err"
                            ? "bg-err-text"
                            : editGwHealth.tone === "warn"
                              ? "bg-warn-text"
                              : "bg-l4"
                      }`}
                    />
                    {editGwHealth.label}
                  </span>
                )}
              </span>
              {editGateway && (
                <span className="mt-0.5 block truncate text-micro text-l3">
                  {gatewayHostLine(editGateway, "")}
                  {editGateway.keyHint ? ` · 密钥 ${editGateway.keyHint}` : editGateway.noAuth ? " · 本地免密" : ""}
                  {" · 改密钥、地址或逐模型思考档统一在网关改"}
                </span>
              )}
            </span>
            {onOpenGateway && (
              <button
                type="button"
                className={`${rowActionClass} shrink-0`}
                title="地址、密钥和每个模型的思考档 / 温度都在网关库里改"
                onClick={() => void leaveToGateway(initial.gatewayId!)}
              >
                打开所属网关 ↗
              </button>
            )}
          </div>
        )}
        {usesExisting && (
          <div className="mb-4">
            {gateways.length === 0 ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-hairline ccode-well px-3 py-2.5 text-xs text-l3">
                <span>还没有已保存的网关。可切到右侧「填入新 API 密钥」直接添加。</span>
                <button
                  type="button"
                  onClick={() => setBindMode("new")}
                  className={`${rowActionClass} shrink-0`}
                >
                  去填新密钥
                </button>
              </div>
            ) : (
              <ul className="max-h-52 space-y-1 overflow-auto rounded-lg border border-hairline ccode-well p-1.5" aria-label="已有网关">
                {gatewayPickerRows(gateways)
                  .filter((row) => gwListOpen || !bindGatewayId || row.id === bindGatewayId)
                  .map((row) => {
                  const selected = bindGatewayId === row.id;
                  const gw = gateways.find((g) => g.id === row.id);
                  // 没填这家 Agent 要的协议地址：标明缺什么，并给一键「去补地址 ↗」直达网关编辑
                  const missing = gw ? gatewayMissingSlot(gw.slots, form.agent) : null;
                  const health = gw ? gatewayHealth(gw) : null;
                  const activeModelsCount = gw ? gw.models.filter((m) => m.status !== "stale").length : 0;
                  if (missing) {
                    return (
                      <li key={row.id}>
                        <div className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-left">
                          <span className="opacity-60">
                            <VendorIcon vendor={gw ? vendorForGateway(gw) : null} name={row.name} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-l3">{row.name}</span>
                              <span className="shrink-0 rounded-full bg-warn px-1.5 py-px text-micro text-warn-text">
                                缺 {missing} 地址
                              </span>
                            </span>
                            <span className="block truncate text-micro text-l4" title={row.detail}>
                              {agentLabel} 需要 {missing} 协议地址，补上即可复用
                            </span>
                          </span>
                          {onOpenGateway && (
                            <button
                              type="button"
                              onClick={() => void leaveToGateway(row.id)}
                              className={`${rowActionClass} shrink-0`}
                            >
                              去补地址 ↗
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  }
                  return (
                    <li key={row.id}>
                      <button
                        type="button"
                        aria-pressed={selected}
                        className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors ${
                          selected ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                        }`}
                        onClick={() => {
                          // 收起状态下点选中的那行 = 展开重选
                          if (!gwListOpen && selected) {
                            setGwListOpen(true);
                            return;
                          }
                          setGwListOpen(false);
                          if (selected) return;
                          setBindGatewayId(row.id);
                          const first = gw
                            ? splitChatModels(gw.models.filter((m) => m.status !== "stale").map((m) => m.id)).chat[0]
                            : undefined;
                          if (gw) setForm((f) => ({ ...f, models: first ? [first] : [], accountType: "api" }));
                          setPickerOpen(Boolean(gw && gw.models.length > 0));
                          setPickerFilter("");
                          setPickerVendor("");
                          setOpenVendors(new Set());
                        }}
                      >
                        <VendorIcon vendor={gw ? vendorForGateway(gw) : null} name={row.name} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-l1">{row.name}</span>
                            {health && (
                              <span
                                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-micro ${
                                  health.tone === "ok"
                                    ? "bg-ok text-ok-text"
                                    : health.tone === "err"
                                      ? "bg-err text-err-text"
                                      : health.tone === "warn"
                                        ? "bg-warn text-warn-text"
                                        : "bg-inset text-l3"
                                }`}
                              >
                                {health.label}
                              </span>
                            )}
                          </span>
                          <span className="block truncate text-micro text-l3" title={row.detail}>
                            {gw ? gatewayHostLine(gw, "") : row.detail}
                            {gw?.keyHint ? ` · 密钥 ${gw.keyHint}` : gw?.noAuth ? " · 本地免密" : ""}
                            {gw ? ` · ${activeModelsCount} 个模型` : ""}
                          </span>
                        </span>
                        {selected && !gwListOpen ? (
                          <span className="shrink-0 text-micro text-l2">更换网关</span>
                        ) : selected ? (
                          <Check aria-hidden="true" className="size-4 shrink-0 text-l1" />
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {showGatewayFields && (
          <div className="mb-4 rounded-lg border border-hairline ccode-well p-3.5">
        {(() => {
          const agentPresets = presetsForAgent(form.agent);
          const hasMultiProtocol = Boolean(
            AGENT_PROTOCOLS[form.agent] && AGENT_PROTOCOLS[form.agent].options.length > 1,
          );
          const showPresets = !initial && agentPresets.length > 0;
          const noPresetReason = !initial && agentPresets.length === 0 ? NO_PRESET_REASON[form.agent] : undefined;
          return (
            <>
              {noPresetReason && (
                <p className="mb-3 text-xs text-l3">{noPresetReason}</p>
              )}
              {agentSwitchNote && <p className="mb-2 text-xs text-warn-text">{agentSwitchNote}</p>}
              {hasMultiProtocol && (
                <label className="mb-3 block text-sm">
                  <span className="mb-1 block text-xs text-l3">接口协议（地址按这个协议填）</span>
                  <MenuSelect
                    aria-label="接口协议"
                    value={form.protocol ?? AGENT_PROTOCOLS[form.agent].default}
                    options={AGENT_PROTOCOLS[form.agent].options.map((p) => ({ value: p, label: protocolLabel(p) }))}
                    onChange={(protocol) => setForm({ ...form, protocol })}
                  />
                </label>
              )}
              <div className={showPresets && !hasMultiProtocol ? "mb-3 grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]" : "space-y-3 mb-3"}>
                {showPresets && (
                  <label className="block text-sm">
                    <span className="mb-1 block text-xs text-l3">服务商预设</span>
                    <MenuSelect
                      aria-label="服务商"
                      value={presetName}
                      placeholder={form.baseUrl.trim() ? "自定义地址（也可重选）" : "选服务商自动填地址…"}
                      options={agentPresets.map((p) => ({
                        value: p.name,
                        short: p.name,
                        icon: <VendorIcon vendor={vendorForSlots(p.provider.slots)} name={p.name} className="size-3.5" />,
                        label: `${p.name}${p.provider.models?.length ? " · 含推荐模型" : ""}${
                          p.confidence === "official"
                            ? " · 官方"
                            : p.confidence === "verified-compatible"
                              ? " · 已验证兼容"
                              : p.confidence === "address-only"
                                ? " · 仅填地址"
                                : ""
                        }${p.note ? `（${p.note}）` : ""}`,
                      }))}
                      onChange={(name) => {
                        const preset = agentPresets.find((p) => p.name === name);
                        if (preset) {
                          setAppliedPreset(preset.provider);
                          setPresetName(preset.name);
                          setAgentSwitchNote(null);
                          setForm({
                            ...form,
                            baseUrl: preset.baseUrl,
                            protocol: preset.protocol ?? form.protocol,
                            models: preset.provider.models ? [...preset.provider.models] : [],
                            noAuth: preset.provider.noAuth ?? false,
                          });
                          setTestResult(null);
                          setFetchError(null);
                          setFetchedModels(null);
                          if (preset.provider.models?.length) setPickerOpen(false);
                        }
                      }}
                    />
                  </label>
                )}
                <label className="block text-sm">
                  <span className="mb-1 block text-xs text-l3">地址</span>
                  <input
                    className={fieldClass}
                    placeholder="https://api.example.com"
                    value={form.baseUrl}
                    onChange={(e) => {
                      setForm({ ...form, baseUrl: e.target.value });
                      setAgentSwitchNote(null);
                      if (appliedPreset) setAppliedPreset(null);
                      setPresetName("");
                    }}
                  />
                </label>
              </div>
            </>
          );
        })()}
        {(form.agent === "claude-code" || form.protocol === "anthropic") &&
          form.baseUrl.trim().replace(/\/+$/, "").endsWith("/v1") && (
          <p className="-mt-2 mb-3 text-xs text-warn-text">
            Anthropic 客户端会自动在地址后拼 /v1/messages，以 /v1 结尾将打成 /v1/v1/messages 报 404（此时「验证并获取」仍能成功，不代表运行可用）——请去掉末尾的 /v1
          </p>
        )}
        {zhipuOpenAiSlotBillingHint(form.baseUrl) && (
          <p className="-mt-2 mb-3 text-xs text-warn-text">
            {zhipuOpenAiSlotBillingHint(form.baseUrl)}
          </p>
        )}
        <div className="text-sm">
          <label htmlFor={`${formId}-key`} className="mb-1 block text-xs text-l3">密钥</label>
          <div className="flex items-center gap-2">
            <input
              id={`${formId}-key`}
              className={`${fieldClass} min-w-0 flex-1`}
              type="password"
              autoComplete="new-password"
              placeholder={initial ? "留空则不修改" : form.noAuth ? "本地端点无密钥，可留空" : "API 密钥"}
              value={form.apiKey}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            />
            <button
              type="button"
              onClick={() => void verifyAndFetch()}
              disabled={fetching || !form.baseUrl.trim()}
              title={
                form.baseUrl.trim()
                  ? "真实请求验证地址与密钥，并拉取模型目录；服务商推荐模型会自动选中"
                  : "先填地址"
              }
              className={`${secondaryActionClass} shrink-0 whitespace-nowrap`}
            >
              {fetching ? "验证中…" : "验证并拉取模型"}
            </button>
          </div>
          {testResult && (
            <p className={`mt-1.5 text-xs ${testResult.ok ? "text-ok-text" : "text-err-text"}`}>
              {testResult.text}
            </p>
          )}
        </div>
          </div>
        )}
        <div className="mb-4 text-sm">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-xs text-l3">
              {form.agent === "claude-code" && form.accountType === "api"
                ? "绑定模型"
                : "绑定模型（#1 为启动默认，其余可在对话中切换）"}
            </span>
            {pickerModels.length > 0 && !manualSlotOpen && (
              <button
                type="button"
                onClick={() => setManualSlotOpen(true)}
                className="text-micro text-l3 hover:text-l1"
              >
                ＋ 手填目录外模型
              </button>
            )}
          </div>
          {(() => {
            const sw = MODEL_SWITCH[form.agent];
            if (!sw) return null;
            const filled = form.models.filter((m) => m.trim()).length;
            const over = sw.max != null && filled > sw.max;
            if (sw.max == null || filled < sw.max) return null;
            return (
              <p
                title={sw.hint}
                className={`mb-2 text-xs ${over ? "text-warn-text" : "text-l3"}`}
              >
                {`最多 ${sw.max} 个模型可进入 CLI 选择器`}
                {over && `；当前超出 ${filled - (sw.max ?? 0)} 个`}
              </p>
            );
          })()}
          <div className="overflow-hidden rounded-lg border border-hairline ccode-well">
            <div className="p-2.5">
              {form.accountType === "api" && !form.models.some((m) => m.trim()) && pickerModels.length > 0 && (
                <p className="mb-2 px-1 text-xs text-warn-text">
                  还没选模型：在下方目录里点选，不选就用 CLI 自己的默认模型（多半不在这个网关上）。
                </p>
              )}
              {/* 上半区：已选有序模型槽（#1 默认启动） */}
              {(() => {
                const max = MODEL_SWITCH[form.agent]?.max ?? null;
                const filled = form.models.filter((m) => m.trim()).length;
                const slots = [...form.models];
                const manualSlot = pickerModels.length === 0 || manualSlotOpen;
                if (manualSlot && (slots.length === 0 || slots[slots.length - 1].trim() !== ""))
                  slots.push("");
                const firstFilled = slots.findIndex((m) => m.trim());
                const claudeMapped = form.agent === "claude-code" && form.accountType === "api";
                if (slots.length === 0) return null;
                const draggable = filled > 1;
                let filledRank = -1;
                return (
                  <div className="space-y-1.5" data-model-list>
                    {max != null && filled > max && (
                      <div className="mb-1 flex items-center gap-2 px-1 text-xs text-warn-text">
                        <span>选择器只显示前 {max} 个，另有 {filled - max} 个不会进 CLI</span>
                        <button
                          type="button"
                          onClick={() =>
                            setForm({
                              ...form,
                              models: form.models
                                .map((m) => m.trim())
                                .filter(Boolean)
                                .slice(0, max),
                            })
                          }
                          className="text-l3 hover:text-l1"
                        >
                          只保留前 {max} 个
                        </button>
                      </div>
                    )}
                    {slots.map((m, i) => {
                      const isTrailingEmpty = !m.trim() && i === slots.length - 1;
                      const isPrimary = i === firstFilled && !claudeMapped && Boolean(m.trim());
                      // 只有填了模型的行参与拖动；位置按已填行数，空行不算
                      const rank = m.trim() ? ++filledRank : -1;
                      const rowDrag = rank >= 0 ? modelDrag.dragSortStyle("models", String(rank), rank) : null;
                      return (
                        <div
                          key={i}
                          data-model-row={rank >= 0 ? String(rank) : undefined}
                          style={rowDrag?.style}
                          // 输入框占了大半行：从行首序号 / 握把或其余空白处按住上下拖，输入框和按钮照常用
                          onPointerDown={(e) => {
                            if (!draggable || rank < 0) return;
                            if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) return;
                            modelDrag.startDragSort(e, "models", String(rank), "[data-model-list]", "data-model-row", moveFilledModel);
                          }}
                          title={(() => {
                            const c = capabilities.find(
                              (item) => item.model === m.trim(),
                            );
                            if (!m.trim() || !c) return undefined;
                            const flags = [
                              c.thinking ? "思考" : null,
                              c.tools === true
                                ? "工具"
                                : c.tools === false
                                  ? "无工具"
                                  : "工具未知",
                              c.vision === true
                                ? "图像"
                                : c.vision === false
                                  ? "无图像"
                                  : "图像未知",
                            ].filter(Boolean);
                            const ctx = contextLabel(c.context);
                            return ctx ? `${flags.join(" · ")} · 上下文 ${ctx}` : flags.join(" · ");
                          })()}
                          className={`group relative flex items-center gap-2 rounded-md border px-2.5 py-1.5 ${
                            rowDrag?.dragging ? "shadow-md" : "transition-colors"
                          } ${rowDrag?.cls ?? ""} ${
                            isTrailingEmpty
                              ? "border-dashed border-hairline bg-canvas/40 hover:border-field focus-within:border-solid focus-within:border-field focus-within:bg-canvas"
                              : isPrimary
                                ? "border-[color-mix(in_oklab,var(--color-cta)_32%,var(--color-hairline))] bg-canvas focus-within:border-field"
                                : "border-hairline bg-canvas hover:border-field focus-within:border-field"
                          }`}
                        >
                          {draggable && rank >= 0 && (
                            <span
                              aria-hidden
                              className="pointer-events-none absolute inset-y-0 left-0 flex w-2.5 items-center justify-center text-l4 opacity-0 transition-opacity group-hover:opacity-100"
                            >
                              <GripVertical size={12} strokeWidth={1.8} />
                            </span>
                          )}
                          <span
                            title={draggable && rank >= 0 ? "按住上下拖，调整模型顺序（#1 为启动默认）" : undefined}
                            className={`w-5 shrink-0 text-right font-mono text-micro tabular-nums text-l4 ${
                              draggable && rank >= 0 ? (modelDrag.dragSort ? "cursor-grabbing" : "cursor-grab") : ""
                            }`}
                          >
                            {isTrailingEmpty ? <Plus aria-hidden="true" className="ml-auto size-3" /> : `#${i + 1}`}
                          </span>
                          <input
                            aria-label={`第 ${i + 1} 个模型`}
                            className={`min-w-0 flex-1 bg-transparent py-0.5 font-mono text-xs outline-none placeholder:font-sans placeholder:text-l3 ${
                              isPrimary ? "font-medium text-l1" : "text-l2"
                            }`}
                            placeholder={isTrailingEmpty && filled > 0 ? "再手填一个模型 ID" : `输入或从下方挑选${modelPlaceholder}`}
                            autoFocus={manualSlotOpen && isTrailingEmpty}
                            value={m}
                            onChange={(e) => setModelSlot(i, e.target.value)}
                          />
                          {nonChatReason(m.trim()) && (
                            <span
                              className="shrink-0 text-micro text-caution-text"
                              title={nonChatReason(m.trim()) ?? undefined}
                            >
                              不能对话
                            </span>
                          )}
                          {claudeMapped ? null : isPrimary ? (
                            <span className="shrink-0 rounded-full bg-cta-pill px-2 py-px text-micro text-cta-pill-text">
                              默认启动
                            </span>
                          ) : (
                            m.trim() && (
                              <button
                                type="button"
                                onClick={() => setDefaultModel(m)}
                                className="shrink-0 rounded-md px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                              >
                                设为默认
                              </button>
                            )
                          )}
                          <button
                            type="button"
                            aria-label={m.trim() ? `移除 ${m}` : "清空此行"}
                            onClick={() => removeModelSlot(i)}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-err-text"
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                    {max != null && filled >= max && manualSlot && (
                      <button
                        type="button"
                        onClick={() =>
                          setForm({ ...form, models: [...form.models, ""] })
                        }
                        className="px-2 py-1 text-xs text-l3 hover:text-l1"
                      >
                        ＋ 仍要添加（选择器只显示前 {max} 个）
                      </button>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* 下半区：目录增删工具栏与厂商折叠抽屉（与上方有序模型槽合成一体工作台） */}
            {showGatewayFields && fetchedModels && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline px-3 py-2 empty:hidden">
                {fetchedModels.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!pickerOpen && openVendors.size === 0) {
                        const first = form.models.find((x) => x.trim());
                        if (first) setOpenVendors(new Set([vendorOf(first)]));
                      }
                      setPickerOpen(!pickerOpen);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs text-l2 transition-colors hover:text-l1"
                  >
                    <FoldMark open={pickerOpen} />
                    <span className="truncate">
                      从目录 <span className="font-medium text-l1">{pickerModels.length}</span> 个可对话模型中增删
                    </span>
                  </button>
                )}
                {fetchedModels.length > 0 && (
                  <>
                    {fetchedCapabilityCount === 0 && (
                      <span className="flex items-center gap-1.5 text-xs text-warn-text">
                        <span title="这家网关的 /models 只有模型 ID：上下文长度、会不会思考、能不能看图要靠公共能力库认">
                          网关没给能力字段
                        </span>
                        <button type="button" className={rowActionClass} disabled={capDbBusy} onClick={() => void downloadCapDb()}>
                          {capDbBusy ? "下载中…" : "下载能力库"}
                        </button>
                      </span>
                    )}
                    {fetchedCapabilityCount > 0 && (
                      <span className="shrink-0 text-micro text-l3">
                        {catalogCapabilityNote(
                          fetchedModels.length,
                          fetchedCapabilityCount,
                        )}
                      </span>
                    )}
                  </>
                )}
                {fetchedModels.length === 0 && (
                  <span className="text-xs text-l3">接口返回 0 个模型，可在上方手填模型 ID</span>
                )}
              </div>
            )}
            {!showGatewayFields && catalogGatewayId && form.accountType === "api" && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline px-3 py-2">
                {gatewayCatalog && gatewayCatalog.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (!pickerOpen && openVendors.size === 0) {
                        const first = form.models.find((x) => x.trim());
                        if (first) setOpenVendors(new Set([vendorOf(first)]));
                      }
                      setPickerOpen(!pickerOpen);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs text-l2 transition-colors hover:text-l1"
                  >
                    <FoldMark open={pickerOpen} />
                    <span className="truncate">
                      从网关目录 <span className="font-medium text-l1">{pickerModels.length}</span> 个可对话模型中增删
                    </span>
                  </button>
                ) : (
                  <span className="min-w-0 flex-1 text-micro text-l3">
                    还没有目录，点右侧「获取目录」拉取，或在上方直接手填。
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => void refreshExistingCatalog()}
                  disabled={fetching}
                  title="重新拉取这个网关的模型目录并保存；不会改当前已勾选的模型"
                  className={`${gatewayCatalog && gatewayCatalog.length > 0 ? ghostActionClass : rowActionClass} shrink-0 whitespace-nowrap`}
                >
                  {fetching
                    ? "获取中…"
                    : gatewayCatalog && gatewayCatalog.length > 0
                      ? "刷新目录"
                      : "获取目录"}
                </button>
                {fetchError && (
                  <InlineNotice tone="err" className="basis-full">{fetchError}</InlineNotice>
                )}
                {fetchedAt &&
                  catalogCapabilityNote(
                    gatewayCatalog?.length ?? 0,
                    fetchedCapabilityCount,
                  ) && (
                    <p
                      className={`basis-full text-xs ${
                        fetchedCapabilityCount === 0 ? "text-warn-text" : "text-l4"
                      }`}
                    >
                      {catalogCapabilityNote(
                        gatewayCatalog?.length ?? 0,
                        fetchedCapabilityCount,
                      )}
                    </p>
                  )}
              </div>
            )}
            {pickerOpen && pickerModels.length > 0 && (() => {
              const common = commonPickerModels(
                pickerModels,
                appliedPreset?.models ?? [],
                allProfiles.filter((p) => p.id !== initial?.id).flatMap((p) => p.models),
                "",
              );
              const groups = groupModelsByVendor(pickerModels);
              const searching = pickerFilter.trim() !== "";
              const firstPicked = form.models.find((m) => m.trim());
              const autoVendor = common.length ? "常用" : firstPicked && groups.some((g) => g.vendor === vendorOf(firstPicked)) ? vendorOf(firstPicked) : "全部";
              const active = pickerVendor || autoVendor;
              const list = searching
                ? groupModelsByVendor(pickerModels, pickerFilter).flatMap((g) => g.models)
                : active === "常用"
                  ? common
                  : active === "全部"
                    ? pickerModels
                    : (groups.find((g) => g.vendor === active)?.models ?? []);
              const chips = [
                ...(common.length ? [{ vendor: "常用", n: common.length }] : []),
                { vendor: "全部", n: pickerModels.length },
                ...groups.map((g) => ({ vendor: g.vendor, n: g.models.length })),
              ];
              return (
                <div className="space-y-2 border-t border-hairline bg-canvas/35 px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <input
                      autoFocus
                      className={`${compactFieldClass} min-w-0 flex-1`}
                      placeholder="筛选模型名…"
                      value={pickerFilter}
                      onChange={(e) => setPickerFilter(e.target.value)}
                    />
                    <span className="shrink-0 text-micro text-l3">已选 {form.models.filter((m) => m.trim()).length} 个</span>
                  </div>
                  {!searching && chips.length > 2 && (
                    <div className="flex max-h-[3.75rem] flex-wrap gap-1 overflow-y-auto pb-0.5" role="radiogroup" aria-label="按厂商看">
                      {chips.map((c) => (
                        <button
                          key={c.vendor}
                          type="button"
                          role="radio"
                          aria-checked={active === c.vendor}
                          onClick={() => setPickerVendor(c.vendor)}
                          className={`flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 transition-colors ${
                            active === c.vendor ? "bg-seg-sel text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                          }`}
                        >
                          <span className="text-micro">{c.vendor}</span>
                          <span className="text-micro text-l4">{c.n}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {pickerHidden.length > 0 && (
                    <p className="text-micro text-l3" title={pickerHidden.join("\n")}>
                      已隐藏 {pickerHidden.length} 个出图、向量等不能对话的模型
                    </p>
                  )}
                  <div className="grid max-h-48 gap-1 overflow-y-auto sm:grid-cols-2">
                    {list.length === 0 ? (
                      <p className="col-span-full py-1 text-xs text-l3">没有匹配的模型，换个词或清除筛选。</p>
                    ) : (
                      list.map((m) => {
                        const added = form.models.some((x) => x.trim() === m);
                        return (
                          <button
                            key={m}
                            type="button"
                            aria-pressed={added}
                            title={added ? "再点一下从名单去掉" : "点一下加进名单"}
                            onClick={() => toggleModelInList(m)}
                            className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left font-mono text-micro transition-colors ${
                              added
                                ? "bg-[color-mix(in_oklab,var(--color-cta)_12%,transparent)] text-l1 hover:bg-[color-mix(in_oklab,var(--color-cta)_16%,transparent)]"
                                : "text-l2 hover:bg-hover hover:text-l1"
                            }`}
                          >
                            <span className="truncate">{m}</span>
                            {added && <Check aria-hidden="true" className="size-3.5 shrink-0 text-l1" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
        {/* 模型分工（2026-10-17）：哪些小任务 / 子 Agent 用哪个模型，原先由 Mesa 暗中补齐，现在摆出来可改。
            名单里有模型才出现（2026-10-23：空名单时只能选「跟主模型」，整块是噪声）；下拉用 MenuSelect，
            与弹层里其余下拉同一套长相（原生 select 是系统样式、字号也对不上） */}
        {form.accountType === "api" && form.agent === "claude-code" && (() => {
          const listed = [...new Set(form.models.map((m) => m.trim()).filter(Boolean))];
          if (listed.length === 0) return null;
          return (
            <ClaudeModelMapping
              models={listed}
              roles={form.roleModels}
              connName={form.name.trim()}
              gatewayId={catalogGatewayId}
              onRolesChange={(roleModels) => setForm({ ...form, roleModels })}
              onSetDefault={(m) => {
                // 先把映射转成显式，再挪顺序：挪名单不能顺带改掉别名指向
                const roleModels = explicitClaudeRoles(form.models, form.roleModels);
                const rest = form.models.filter((x) => x.trim() !== m);
                setForm({ ...form, roleModels, models: [m, ...rest] });
              }}
            />
          );
        })()}
        {form.accountType === "api" && form.agent !== "claude-code" && rolesFor(form.agent).length > 0 && (() => {
          const listed = [...new Set(form.models.map((m) => m.trim()).filter(Boolean))];
          if (listed.length === 0) return null;
          // 没在启动时选模型时，主模型 = 名单第一个
          const mainLabel = `跟主模型（${listed[0]}）`;
          return (
            <div className="mb-4">
              <span className="mb-1.5 block text-xs text-l3">模型分工</span>
              <div className="rounded-lg border border-hairline ccode-well">
                <div className="space-y-2.5 px-3.5 py-3">
                  {rolesFor(form.agent).map((r) => (
                    <div key={r.key} className="grid grid-cols-[6.5rem_1fr] items-start gap-x-3">
                      <span className="pt-1.5 text-xs text-l2">{r.label}</span>
                      {/* text-sm 定住下拉字号：按钮 font: inherit，不给就随外层变大（与 Agent 下拉对齐） */}
                      <span className="min-w-0 text-sm">
                        <MenuSelect
                          aria-label={r.label}
                          value={form.roleModels[r.key] ?? ""}
                          options={[
                            { value: "", label: mainLabel },
                            ...listed.map((m) => ({ value: m, label: m })),
                          ]}
                          onChange={(v) =>
                            setForm({
                              ...form,
                              roleModels: { ...form.roleModels, [r.key]: v || null },
                            })
                          }
                        />
                        <span className="mt-0.5 block text-micro leading-4 text-l3">{r.hint}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          );
        })()}
        {/* 同时绑到：换 Agent 不必重走一遍「添加连接 → 选网关 → 挑模型」——
            同一份网关和模型名单一次建多条绑定；协议按各家默认推导，保存后可单独调整 */}
        {/* 同时绑到（2026-10-31 简化）：只列协议兼容的几家，做成点选小胶囊；说明与不兼容的原因收进悬停 */}
        {showGatewayFields && form.accountType === "api" && (() => {
          const targets = extraBindTargets(form.agent, form.protocol, AGENTS.map((a) => a.id));
          const ok = targets.filter((t) => t.ok);
          const blocked = targets.filter((t) => !t.ok);
          if (ok.length === 0) return null;
          return (
            <div className="mb-4">
              <span
                className="mb-1.5 block text-xs text-l3"
                title={`保存时用同一份网关和模型名单给选中的 Agent 各建一条连接，协议按各家自动适配。${
                  blocked.length ? `\n${blocked.map((t) => `${AGENTS.find((a) => a.id === t.agent)?.label ?? t.agent}：${t.reason ?? "协议不兼容"}`).join("\n")}` : ""
                }`}
              >
                顺便给这几家也建一条
              </span>
              <div className="flex flex-wrap gap-1.5">
                {ok.map((t) => {
                  const on = extraAgents.includes(t.agent);
                  return (
                    <button
                      key={t.agent}
                      type="button"
                      aria-pressed={on}
                      onClick={() =>
                        setExtraAgents((cur) => (on ? cur.filter((x) => x !== t.agent) : [...cur, t.agent]))
                      }
                      className={`flex h-7 items-center gap-1 rounded-full px-2.5 ${
                        on ? "border border-transparent bg-seg-sel text-l1" : "border border-hairline text-l3 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      {on && <Check aria-hidden="true" className="size-3" />}
                      <span className="text-xs">{AGENTS.find((a) => a.id === t.agent)?.label ?? t.agent}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}
        <div className={!initial && !sameNameTaken(effectiveName) ? "mb-4 grid gap-3 sm:grid-cols-[minmax(0,1.25fr)_auto] sm:items-end" : "mb-3"}>
          <label className="block text-sm">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-xs text-l3">连接名称</span>
              {!initial && !nameTouched && autoName && (
                <span className="text-micro text-l3">已自动起名，可直接改</span>
              )}
            </div>
            <input
              className={fieldClass}
              placeholder={initial ? "这条连接叫什么" : "选好网关和模型后自动起，也可以自己改"}
              value={initial || nameTouched ? form.name : autoName}
              onChange={(e) => {
                setNameTouched(true);
                setForm({ ...form, name: e.target.value });
              }}
            />
          </label>
          {!initial && !sameNameTaken(effectiveName) && (
            <div className="flex h-8 items-center">
              <Checkbox
                className="text-xs text-l2"
                checked={makeDefaultOnCreate}
                onChange={setMakeDefaultOnCreate}
                label={`设为 ${agentLabel} 默认连接`}
              />
            </div>
          )}
        </div>
        {/* 同名提示带一键改名（原先只给一句建议，要自己照着敲）；放在 label 外，按钮不被当成输入框的标签 */}
        {sameNameTaken(effectiveName) && (() => {
          const first = form.models.find((m) => m.trim())?.trim();
          const suggestion = first ? `${effectiveName} · ${first}` : null;
          const usable = suggestion && !sameNameTaken(suggestion) ? suggestion : null;
          return (
            // 提示一行、改名按钮另起一行做成正经按钮（原先跟在黄字后面像普通文字，看不出能点）
            <div className="-mt-1 mb-3 space-y-1.5">
              <p className="text-xs text-warn-text">这个 Agent 下已有同名连接，启动栏里会分不清{usable ? "。" : "，建议加上模型或用途。"}</p>
              {usable && (
                <button
                  type="button"
                  className={rowActionClass}
                  onClick={() => {
                    setNameTouched(true);
                    setForm({ ...form, name: usable });
                  }}
                >
                  改成「{usable}」
                </button>
              )}
            </div>
          );
        })()}
        {!initial && sameNameTaken(effectiveName) && (
          <Checkbox
            className="mb-4 text-xs text-l2"
            checked={makeDefaultOnCreate}
            onChange={setMakeDefaultOnCreate}
            label={`设为 ${agentLabel} 默认连接（Mesa 启动栏自动预选）`}
          />
        )}
        <details
          className="mb-2 overflow-hidden rounded-lg border border-hairline ccode-well"
          onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
        >
          {/* 折叠指示统一 FoldMark（设计系统禁手写 ▸/▾；原生 summary 三角也算） */}
          <summary className="flex cursor-pointer list-none select-none items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover/60 [&::-webkit-details-marker]:hidden">
            <span className="flex items-center gap-1.5">
              <FoldMark open={advancedOpen} />
              <span>高级设置</span>
            </span>
            <span className="truncate text-micro font-normal text-l3">
              {(() => {
                const parts: string[] = [];
                if (runtimeOverrideCount > 0) parts.push(`运行环境 ${runtimeOverrideCount} 项`);
                if (extraEnvLineCount > 0) parts.push(`环境变量 ${extraEnvLineCount} 项`);
                return parts.length > 0 ? `已设 ${parts.join(" · ")}` : "运行环境、启动参数与环境变量";
              })()}
            </span>
          </summary>
          <div className="border-t border-hairline px-3.5 py-3">
            {(showGatewayFields || (form.accountType === "api" && !(initial && !showGatewayFields))) && (
              <p className="mb-2 text-micro font-medium text-l2">跟着网关走<span className="ml-1.5 font-normal text-l3">用这个网关的其他连接也一样</span></p>
            )}
            {showGatewayFields && (
              <Checkbox
                className="mb-3 text-xs text-l2"
                checked={form.noAuth}
                onChange={(noAuth) => setForm({ ...form, noAuth })}
                label="本地端点无密钥"
              />
            )}
            {(showGatewayFields || (form.accountType === "api" && !(initial && !showGatewayFields))) && (
              <p className="mb-2 mt-3 border-t border-hairline pt-3 text-micro font-medium text-l2">只对这条连接</p>
            )}
            {AGENT_PROTOCOLS[form.agent] && !showGatewayFields && (
              derivedProtocol ? (
                <div className="mb-3 text-sm">
                  <span className="mb-1 block text-xs text-l3">接口协议</span>
                  <p className="text-xs text-l2">
                    {protocolLabel(derivedProtocol)}
                    <span className="ml-1.5 text-micro text-l3">按网关填了哪个地址自动确定</span>
                  </p>
                </div>
              ) : (
              <label className="mb-3 block text-sm">
                <span className="mb-1 block text-xs text-l3">接口协议</span>
                <MenuSelect
                  aria-label="接口协议"
                  value={form.protocol ?? AGENT_PROTOCOLS[form.agent].default}
                  options={AGENT_PROTOCOLS[form.agent].options.map((p) => ({ value: p, label: protocolLabel(p) }))}
                  onChange={(protocol) => setForm({ ...form, protocol })}
                />
              </label>
              )
            )}
            {form.agent === "grok" && form.accountType === "api" && (
              <label className="mb-3 block text-sm">
                <span className="mb-1 block text-xs text-l3">API 后端</span>
                <MenuSelect
                  aria-label="API 后端"
                  value={form.apiBackend ?? ""}
                  options={[
                    { value: "", label: "默认（chat_completions）" },
                    { value: "responses", label: "responses" },
                    { value: "messages", label: "messages" },
                  ]}
                  onChange={(v) => setForm({ ...form, apiBackend: v || null })}
                />
                <span className="mt-1 block text-micro text-l3">
                  这家中转用哪种接口和 Grok 对话。一般不用改；中转说明里写了要用 responses 或 messages 才选。只在「设为全局默认」后生效（在 Mesa 里启动带不上），中转自己的模型目录写明了接口时以目录为准。
                </span>
              </label>
            )}
            {form.accountType === "api" &&
              initial &&
              !showGatewayFields &&
              (combo?.policyChannelNote || combo?.effortReadonly || combo?.mixedModelsNote) && (
              <p className="mb-3 space-y-1 text-xs text-l3">
                {combo?.policyChannelNote && (
                  <span className="block text-micro text-l3">{combo.policyChannelNote}</span>
                )}
                {combo?.effortReadonly && (
                  <span className="block text-micro text-l3">思考档已保存在网关，当前 CLI 没有注入通道，启动时不会写进去。</span>
                )}
                {combo?.mixedModelsNote && (
                  <span className="block text-micro text-warn-text">{combo.mixedModelsNote}</span>
                )}
              </p>
            )}
            {form.accountType === "api" && !(initial && !showGatewayFields) && (
            <div className="mb-3 rounded border border-hairline ccode-well p-2">
              <p className="mb-2 text-xs font-medium text-l2">请求策略</p>
              {combo?.policyChannelNote && (
                <p className="mb-1 text-micro text-l3">{combo.policyChannelNote}</p>
              )}
              {combo?.effortReadonly && (
                <p className="mb-1 text-micro text-l3">思考档已保存在网关，当前 CLI 没有注入通道，启动时不会写进去。</p>
              )}
              {combo && combo.channelEffort === "persist" && form.requestPolicy.reasoningEffort && (
                <p className="mb-1 text-micro text-l3">思考档已保存在网关，仅「设为全局默认」写入后生效，启动注入不携带。</p>
              )}
              {combo && combo.channelTemperature !== "inject" && form.requestPolicy.temperature != null && (
                <p className="mb-1 text-micro text-l3">{combo.channelTemperature === "persist" ? "温度已保存在网关，仅「设为全局默认」写入后生效，启动注入不携带。" : "温度已保存在网关，当前 CLI 没有通道，启动时不会注入。"}</p>
              )}
              {combo?.mixedModelsNote && (
                <InlineNotice tone="warn" size="micro" className="mb-1">{combo.mixedModelsNote}</InlineNotice>
              )}
              {!initial && bindMode === "new" && (
                <>
              <div className="grid grid-cols-3 gap-2">
                {([[
                  "temperature", "温度", "temperature"], ["topP", "top_p（采样范围）", "topP"], ["maxOutputTokens", "输出上限", "maxOutputTokens"]] as const).map(([key, label, capability]) => {
                  const support = agentCapabilities?.requestPolicy[capability];
                  return <label key={key} className="text-xs text-l3">{label}<span className="ml-1 text-micro text-l3">{channelLabel(support)}</span><input className={fieldClass} type="number" min={key === "temperature" ? "0" : key === "topP" ? "0" : "1"} max={key === "temperature" ? "2" : key === "topP" ? "1" : undefined} step={key === "temperature" ? "0.1" : key === "topP" ? "0.05" : "1"} placeholder="默认" value={form.requestPolicy[key] ?? ""} onChange={(e) => { const n = parseOptionalNumber(e.target.value); if (n !== undefined) setForm({ ...form, requestPolicy: { ...form.requestPolicy, [key]: n } }); }} /></label>;
                })}
              </div>
              <label className="mt-2 block text-xs text-l3">思考档<span className="ml-1 text-micro text-l3">{channelLabel(agentCapabilities?.requestPolicy.reasoningEffort)}</span>{agentCapabilities?.effortOptions?.length ? (
                <MenuSelect
                  aria-label="思考档"
                  value={form.requestPolicy.reasoningEffort ?? ""}
                  options={[
                    { value: "", label: "默认" },
                    ...agentCapabilities.effortOptions.map((opt) => ({ value: opt, label: opt })),
                  ]}
                  onChange={(v) => setForm({ ...form, requestPolicy: { ...form.requestPolicy, reasoningEffort: v || null } })}
                />
              ) : (
                <input className={fieldClass} placeholder="如 low / medium / high" value={form.requestPolicy.reasoningEffort ?? ""} onChange={(e) => setForm({ ...form, requestPolicy: { ...form.requestPolicy, reasoningEffort: e.target.value || null } })} />
              )}</label>
                </>
              )}
              {initial && (
                <p className="mb-2 text-micro text-l3">思考档 / 温度 / 输出上限在网关库里按模型编辑，这里改了也不会覆盖已有逐模型策略。</p>
              )}
              {showGatewayFields && (
              <label className="mt-2 block text-xs text-l3">自定义 Header（Header 名=环境变量名）<span className="ml-1 text-micro text-l3">{channelLabel(agentCapabilities?.requestPolicy.customHeaders)}</span><textarea className={`${fieldClass} h-16 font-mono text-xs`} placeholder="X-Provider-Region=MODEL_REGION\nX-Trace-Id=TRACE_ID" value={headerEnvText} onChange={(e) => setHeaderEnvText(e.target.value)} /></label>
              )}
              {showGatewayFields && (
                <p className="mt-1 text-micro text-l3">思考档、温度这些存到网关里这次选的每个模型上，以后在网关库按模型改。Header 的值只写环境变量名，Mesa 不保存明文。</p>
              )}
            </div>
            )}
            {/* 单条连接运行环境覆盖：可执行文件路径 / 配置目录 / 额外启动参数 */}
            <div className="mb-3 space-y-2.5 border-b border-hairline/70 pb-3">
              <div>
                <label className="mb-1 block text-xs text-l3">
                  可执行文件路径
                  <span className="ml-1.5 text-micro text-l4">留空则自动探测本机默认 CLI</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    className={`${fieldClass} flex-1 font-mono text-xs`}
                    placeholder="例如：/opt/homebrew/bin/codex 或自定义测试版路径"
                    value={form.binaryPath}
                    onChange={(e) => setForm({ ...form, binaryPath: e.target.value })}
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const picked = await open({ multiple: false, directory: false }).catch(() => null);
                      if (typeof picked === "string" && picked.trim()) {
                        setForm((f) => ({ ...f, binaryPath: picked.trim() }));
                      }
                    }}
                    className="h-8 shrink-0 rounded-md border border-field px-2.5 text-xs text-l2 hover:bg-hover hover:text-l1"
                  >
                    浏览…
                  </button>
                </div>
              </div>
              {configDirMeta && (
                <div>
                  <label className="mb-1 block text-xs text-l3">
                    自定义配置目录
                    <span className="ml-1.5 font-mono text-micro text-l4">{configDirMeta.envVar}</span>
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      className={`${fieldClass} flex-1 font-mono text-xs`}
                      placeholder={`留空走默认目录（如 ${configDirMeta.placeholder}）`}
                      value={form.homeDir}
                      onChange={(e) => setForm({ ...form, homeDir: e.target.value })}
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const picked = await open({ multiple: false, directory: true }).catch(() => null);
                        if (typeof picked === "string" && picked.trim()) {
                          setForm((f) => ({ ...f, homeDir: picked.trim() }));
                        }
                      }}
                      className="h-8 shrink-0 rounded-md border border-field px-2.5 text-xs text-l2 hover:bg-hover hover:text-l1"
                    >
                      浏览…
                    </button>
                  </div>
                  {configDirMeta.note && (
                    <p className="mt-1 text-micro text-l4">{configDirMeta.note}</p>
                  )}
                </div>
              )}
              <div>
                <label className="mb-1 block text-xs text-l3">
                  额外启动参数
                  <span className="ml-1.5 text-micro text-l4">每次启动自动追加，支持引号包裹含空格参数</span>
                </label>
                <input
                  type="text"
                  className={`${fieldClass} font-mono text-xs`}
                  placeholder="例如：--verbose 或 -c sandbox_mode=workspace-write"
                  value={form.extraArgsText}
                  onChange={(e) => setForm({ ...form, extraArgsText: e.target.value })}
                />
                {parsedExtraArgs.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    <span className="text-micro text-l4">将传入：</span>
                    {parsedExtraArgs.map((arg, idx) => (
                      <code
                        key={`${idx}-${arg}`}
                        className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro text-l2"
                      >
                        {arg}
                      </code>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <label className="block text-sm">
              <span className="mb-1 block text-xs text-l3">
                附加环境变量（每行 KEY=VALUE，可覆盖内置值
                {form.accountType === "official" ? "与设置页出网代理" : ""}）
              </span>
              <textarea
                className={`${fieldClass} h-20 font-mono text-xs`}
                placeholder={
                  "HTTPS_PROXY=http://127.0.0.1:7890\nNO_PROXY=localhost,127.0.0.1"
                }
                value={form.extraEnvText}
                onChange={(e) =>
                  setForm({ ...form, extraEnvText: e.target.value })
                }
              />
            </label>
            {(() => {
              const secret = secretLikeEnvKeys(form.extraEnvText);
              return secret.length > 0 ? (
                <p className="mt-1 text-micro text-warn-text">
                  {secret.join("、")} 看起来是密钥。附加环境变量是明文存的，导出连接时也会被剔掉；
                  {form.accountType === "official" ? "官方账号不需要密钥" : "密钥请填在网关的「密钥」里（只存在本机的密钥文件）"}。
                </p>
              ) : null;
            })()}
            {form.agent === "kimi" && (
              <p className="mt-1 text-micro text-l3">
                Kimi 的思考输出在个别中转上显示不出来时，可以在这里加一行试试：用 Anthropic 协议的加 KIMI_MODEL_ADAPTIVE_THINKING=false；用 OpenAI 协议的加 KIMI_MODEL_REASONING_KEY=reasoning_content（或 reasoning_details、reasoning，看中转返回哪个字段）。平时不用填。
              </p>
            )}
          </div>
        </details>
        </div>
      </form>
      {realFileOpen && (
        <Suspense fallback={null}>
          <ConfigFileEditorDialog
            agentId={form.agent}
            agentLabel={agentLabel}
            initialTag={snippetFileTag(form.agent) ?? undefined}
            onClose={() => setRealFileOpen(false)}
          />
        </Suspense>
      )}
    </PagePanel>
  );
}

/** 接口协议的界面叫法（内部值 anthropic / openai / kimi 不直接给人看） */
function protocolLabel(p: string): string {
  if (p === "anthropic") return "Anthropic 兼容";
  if (p === "openai") return "OpenAI 兼容";
  if (p === "kimi") return "Kimi 官方协议";
  return p;
}

/** 目录面板最前的「常用」：服务商推荐的 + 别的连接已在用的，只列目录里有的，按这个顺序去重 */
function commonPickerModels(catalog: string[], recommended: string[], inUse: string[], filter: string): string[] {
  const has = new Set(catalog);
  const q = filter.trim().toLowerCase();
  return [...new Set([...recommended, ...inUse])].filter((m) => has.has(m) && (!q || m.toLowerCase().includes(q)));
}

/** 分组折叠状态持久化的 localStorage key：值为折叠中的 Agent id 数组 */
const COLLAPSED_KEY = "ccode.profiles.collapsed";
/** 连接页左栏选中项（all / image / agent id） */
const PANE_KEY = "ccode.profiles.pane";


/** 读取已持久化的折叠分组；无记录时默认折叠「还没有连接」的组，避免空组淹没已有连接 */
function loadCollapsedGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (!raw) {
      const list = useAppStore.getState().profiles;
      return new Set(
        AGENTS.filter((a) => !list.some((p) => p.agent === a.id)).map(
          (a) => a.id,
        ),
      );
    }
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

/** 最新版检查结果（check_agent_updates）；latest 为 null 表示该渠道查不到 */
interface AgentUpdateInfo {
  id: string;
  installed: string | null;
  latest: string | null;
  outdated: boolean;
  /** brew 渠道滞后提示：上游 npm 已更新的版本号；查不到为 null */
  upstreamNote: string | null;
  /** 上游 npm 包名（配套 upstreamNote，供复制 npm 安装命令） */
  upstreamPackage: string | null;
  /** 渠道切换一体命令（brew 卸载 + npm 安装），配套 upstreamNote */
  upstreamCommand: string | null;
  /** 本次更新将走交互式 TUI 自更新（kimi upgrade 方向键选择界面）：更新改在完整终端执行 */
  interactiveTui: boolean;
  /** 交互式自更新的终端预填命令（interactiveTui 为 true 时必有值） */
  interactiveUpdateCommand: string | null;
}

/** 各 Agent 在 TUI 模型切换页可用的模型数上限（注入模式；matrix 调研结论）。
 *  max = null 表示不限（选择器列出全部已配置模型） */

/** 各 CLI 断开官方账号的方式（Mesa 不删 auth 文件，引导用 CLI 自己的 logout；
 *  命令按官方文档/CLI help 核实，见 agent_specs.rs 的 official_account 注释） */
const OFFICIAL_LOGOUT_HINT: Record<string, string> = {
  "claude-code": "claude auth logout（或 TUI 内 /logout）",
  codex: "codex logout",
  gemini: "TUI 内 /auth signout",
  codebuddy: "TUI 内 /logout",
  cursor: "cursor-agent logout",
  grok: "grok logout",
  kimi: "TUI 内 /logout",
  qwen: "TUI 内 /auth",
};

const displayHost = endpointHost;

/** 连接行网格（2026-10-29 起）：窄 = 图标 | 名称 / 端点 · 模型 / 说明 | 状态 | 操作；
 *  容器宽 ≥60rem = 图标 | 名称 / 说明 | 端点 · 模型 | 状态 | 操作。出图模型行共用，上下对齐、不出横向滚动 */
export const PROFILE_ROW_GRID =
  "grid min-h-16 grid-cols-[auto_minmax(0,1fr)_auto_auto] content-center items-center gap-x-3 px-3 py-2.5 text-sm @min-[60rem]/rows:grid-cols-[auto_minmax(12rem,14.5rem)_minmax(0,1fr)_auto_auto] @min-[60rem]/rows:gap-x-4";

/** 状态列配色：纯状态 = 中性字 + 语义色小圆点；例外（缺/失败）字也着色，扫一眼就能挑出来 */
const STATUS_TONE: Record<ProfileStatusTone, { text: string; dot: string | null }> = {
  ok: { text: "text-l2", dot: "bg-ok-text" },
  warn: { text: "text-warn-text", dot: "bg-warn-text" },
  err: { text: "text-err-text", dot: "bg-err-text" },
  muted: { text: "text-l3", dot: null },
};

/** 名称旁的标记胶囊：配置失效 / 已停用（健康类，每行至多一颗）与 默认 / 全局（选用类）。
 *  默认、全局不是健康状态，但决定启动时用谁——2026-10-23 起从灰色 caption 提到名称旁，一眼能找到 */
function StatusPill({
  tone,
  tip,
  children,
}: {
  tone: "ok" | "err" | "muted" | "accent";
  tip: string;
  children: string;
}) {
  const cls =
    tone === "ok"
      ? "bg-ok text-ok-text"
      : tone === "err"
        ? "bg-err text-err-text"
        : tone === "accent"
          ? "bg-cta-pill text-cta-pill-text"
          : "bg-inset text-l3";
  return (
    <span
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-1.5 py-px text-micro font-normal ${cls}`}
      title={tip}
    >
      {children}
    </span>
  );
}

/** 官方账号状态：收进组头芯片（已安装才挂），不再占一整行「未连接」。
 *  未连接仍出「连接」——那是 CLI 登录入口，不是「＋ 添加连接」。
 *  hook 约束：挂在 per-agent 组头上，useHoverTip 才能逐组实例化。 */
function OfficialStatusChip({
  agentId,
  st,
  onConnect,
}: {
  agentId: string;
  st: OfficialAccountStatusDto;
  onConnect: () => void;
}) {
  const anchorRef = useRef<HTMLElement>(null);
  const { tip, show, hide } = useHoverTip(anchorRef);
  // 勾只在「刚登录成功」那一下亮几秒（2026-10-28 用户：不用一直挂着）：看到的是未登录 → 已登录的那次翻转才亮，
  // 打开页面时本来就登着的不亮
  const wasConnected = useRef(st.connected);
  const [justConnected, setJustConnected] = useState(false);
  useEffect(() => {
    if (st.connected && !wasConnected.current) {
      setJustConnected(true);
      const t = window.setTimeout(() => setJustConnected(false), 3000);
      wasConnected.current = true;
      return () => window.clearTimeout(t);
    }
    wasConnected.current = st.connected;
  }, [st.connected]);
  const hasOutboundProxy = Boolean(
    useAppStore((s) => s.settings?.outboundProxy?.trim()),
  );
  const lines: string[] = [];
  if (st.detail) lines.push(st.detail);
  if (st.connected) {
    const hint = OFFICIAL_LOGOUT_HINT[agentId];
    if (hint) lines.push(`断开方式：${hint}`);
  } else if (st.loginCommand) {
    lines.push(`点「官方登录」将在终端执行：${st.loginCommand}`);
  }
  if (!hasOutboundProxy) {
    lines.push("官方通道直连厂商；国内网络请在设置 → 网络填写出网代理");
  }
  if (st.connected) {
    return (
      <span
        ref={anchorRef}
        onMouseEnter={show}
        onMouseLeave={hide}
        tabIndex={0}
        // 已登录：中性小胶囊（2026-10-28 用户：绿点「官方」像连通状态，和行里「● 测试通过」撞）；
        // 与未登录时的「官方登录」按钮同位同高，登录前后原地切换；勾只在刚登录成功时亮几秒
        className="inline-flex h-5 shrink-0 cursor-default items-center gap-1 rounded-full bg-inset px-2 text-micro text-l2"
      >
        {justConnected && <Check size={11} strokeWidth={2.4} className="text-ok-text" aria-hidden="true" />}
        官方已登录
        {lines.length > 0 && <HoverTip tip={tip} text={lines.join("\n")} />}
      </span>
    );
  }
  return (
    <span ref={anchorRef} className="inline-flex text-xs">
      <button
        type="button"
        onMouseEnter={show}
        onMouseLeave={hide}
        onClick={onConnect}
        title={lines.join("\n") || "在终端登录官方账号"}
        className={rowActionClass}
      >
        官方登录
      </button>
      {lines.length > 0 && <HoverTip tip={tip} text={lines.join("\n")} />}
    </span>
  );
}

function validationTone(status: ValidationCheckDto["status"]): string {
  if (status === "passed") return "text-ok-text";
  if (status === "failed") return "text-err-text";
  return "text-l4";
}

function ValidationDialog({
  profile,
  result,
  running,
  onClose,
}: {
  profile: Profile;
  result: ProfileValidationDto | null;
  running: boolean;
  onClose: () => void;
}) {
  const rows: Array<[string, ValidationCheckDto | null]> = [
    ["本地配置解析", result?.local ?? null],
    ["CLI 预检", result?.cli ?? null],
    ["API / 模型", result?.api ?? null],
  ];
  return (
    <Modal
      open
      title={`验证连接 · ${profile.name}`}
      description="密钥只在后端用于预检，不会返回界面"
      onClose={onClose}
      size="lg"
      dismissOnBackdrop={!running}
      footer={
        !running ? (
          <button type="button" onClick={onClose} className={secondaryActionClass}>
            关闭
          </button>
        ) : undefined
      }
    >
      <div className="divide-y divide-hairline rounded-lg ccode-well">
        {rows.map(([label, item], index) => (
          <div
            key={label}
            className="grid grid-cols-[20px_112px_1fr] items-start gap-2 px-3 py-2.5 text-xs"
          >
            <span className={`mt-0.5 flex items-center ${item ? validationTone(item.status) : "text-l4"}`}>
              {item?.status === "passed" ? (
                <CircleCheck size={14} strokeWidth={1.9} aria-hidden="true" />
              ) : item?.status === "failed" ? (
                <CircleX size={14} strokeWidth={1.9} aria-hidden="true" />
              ) : running && index === 0 ? (
                <RefreshCw size={13} strokeWidth={1.9} className="animate-spin" aria-hidden="true" />
              ) : (
                "—"
              )}
            </span>
            <span className="font-medium text-l2">{label}</span>
            <div className="min-w-0 text-l3">
              <p className="break-words">
                {item?.message ??
                  (running && index === 0 ? "正在检查…" : "等待检查")}
              </p>
              {item?.latencyMs != null && (
                <span className="mt-1 block font-mono text-l4">
                  {item.latencyMs}ms
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3 text-xs">
        {running ? (
          <span className="inline-flex items-center gap-1.5 text-l3">
            <RefreshCw size={12} strokeWidth={1.9} className="animate-spin" aria-hidden="true" />
            正在执行 CLI 与最小模型列表请求，最长约 35 秒…
          </span>
        ) : result ? (
          <InlineNotice tone={result.ok ? "ok" : "err"}>
            {result.ok ? "三层验证全部通过" : "存在未通过项，请按上方提示修复后重试"}
          </InlineNotice>
        ) : null}
      </div>
    </Modal>
  );
}

/** 启动计划预览弹层：结构化展示二进制/参数/注入 env（含来源）/清理变量/初始指令注入，
    密钥值永不显示 */
function PreviewDialog({
  profile,
  result,
  onClose,
}: {
  profile: Profile;
  result: LaunchPlanPreviewDto;
  onClose: () => void;
}) {
  return (
    <Modal
      open
      title={`启动前预览 · ${profile.name}`}
      description="启动时实际注入的完整参数与环境变量"
      onClose={onClose}
      size="lg"
      footer={
        <button type="button" onClick={onClose} className={secondaryActionClass}>
          关闭
        </button>
      }
    >
        <div className="max-h-[60vh] space-y-4 overflow-y-auto text-xs">
          <div>
            <p className="mb-1 font-medium text-l2">程序路径</p>
            <p className="break-all font-mono text-l3">
              {result.binary ?? "未找到"}
            </p>
          </div>
          <div>
            <p className="mb-1 font-medium text-l2">启动参数</p>
            {result.args.length ? (
              <ul className="space-y-0.5">
                {result.args.map((arg, index) => (
                  <li key={index} className="break-all font-mono text-l3">
                    {arg}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-l4">（无）</p>
            )}
          </div>
          <div>
            <p className="mb-1 font-medium text-l2">注入环境变量</p>
            {result.env.length ? (
              <ul className="space-y-1">
                {result.env.map((item, index) => (
                  <li key={index} className="flex flex-wrap items-baseline gap-2">
                    <span className="rounded-md border border-hairline px-1.5 py-0.5 font-mono text-micro text-l2">
                      {item.name}
                    </span>
                    <span className="text-l4">{item.source}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-l4">（无）</p>
            )}
          </div>
          {result.notes.length > 0 && (
            <div>
              <p className="mb-1 font-medium text-l2">协议与上下文</p>
              <ul className="space-y-0.5">
                {result.notes.map((note, index) => (
                  <li key={index} className="text-l3">
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.overlays.length > 0 && (
            <div>
              <p className="mb-1 font-medium text-l2">临时生效配置</p>
              {result.overlays.map((overlay, index) => (
                <div key={index} className="mb-2">
                  <span className="rounded-md border border-hairline px-1.5 py-0.5 font-mono text-micro text-l2">
                    {overlay.name}
                  </span>
                  <pre className="mt-1 overflow-x-auto rounded-md border border-hairline p-2 font-mono text-micro text-l3">
                    {overlay.content}
                  </pre>
                  {overlay.note && (
                    <p className="mt-1 text-micro text-l4">{overlay.note}</p>
                  )}
                </div>
              ))}
            </div>
          )}
          <div>
            <p className="mb-1 font-medium text-l2">启动时屏蔽的环境变量</p>
            {result.envRemove.length ? (
              <div className="flex flex-wrap gap-1.5">
                {result.envRemove.map((name) => (
                  <span
                    key={name}
                    className="rounded-md border border-hairline px-1.5 py-0.5 font-mono text-micro text-l2"
                  >
                    {name}
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-l4">（无）</p>
            )}
          </div>
          <div>
            <p className="mb-1 font-medium text-l2">开场指令注入</p>
            <p className="text-l3">
              {result.promptSupported ? "支持" : "不支持，需手动发送"}
            </p>
          </div>
        </div>
        <p className="mt-3 border-t border-hairline pt-2.5 text-micro text-l4">
          密钥值永不显示；同名变量后者覆盖前者（附加环境变量优先级最高）。
        </p>
    </Modal>
  );
}

function changeOpLabel(op: string): string {
  if (op === "add") return "新增";
  if (op === "remove") return "删除";
  if (op === "modify") return "修改";
  return op;
}

function fileActionLabel(action: string): string {
  if (action === "create") return "新建";
  if (action === "modify") return "修改";
  if (action === "delete") return "删除";
  return action;
}

/** 官方账号能「设为全局」（撤掉 API 键、交回 CLI 登录，走预览确认）的 Agent。
 *  与 global_config.rs `official_global_is_patch` 双端镜像；OpenCode 没有官方账号，Cursor 不支持设为全局 */
const OFFICIAL_GLOBAL_AGENTS = new Set(["codex", "claude-code", "gemini", "qwen", "codebuddy", "kimi", "grok", "agy"]);
const AGY_API_GLOBAL_REASON =
  "Antigravity CLI 只从环境变量读端点和密钥，Mesa 不改你的 shell 配置；请从 Mesa 启动、点这行的「外部终端」图标，或点右侧 ⋯ →「复制终端启动命令」（经 mesa_helper 现取密钥，不落明文）。";
function officialGlobalIsPatch(agent: string): boolean {
  return OFFICIAL_GLOBAL_AGENTS.has(agent);
}

/** 「外部 CLI 文件已被改过」明细：逐项写 Mesa 写的 → 现在磁盘上的（密钥已脱敏）。
 *  三个去向：按 Mesa 重写一遍 / 保留外部改动（不再记成 Mesa 的全局默认）/ 关掉 */
function GlobalDriftDialog({
  agentLabel,
  profile,
  detail,
  error,
  busy,
  onClose,
  onRewrite,
  onKeep,
}: {
  agentLabel: string;
  profile: Profile;
  detail: GlobalDriftDetailDto | null;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onRewrite: () => void;
  onKeep: () => void;
}) {
  const opText = (op: string) => (op === "remove" ? "被删掉了" : op === "add" ? "多出来" : "被改了");
  return (
    <Modal
      open
      title={`外部改过的地方 · ${agentLabel}`}
      description={`对照 Mesa 上次写入的「${profile.accountType === "official" ? "官方账号" : profile.name}」，看磁盘上现在哪里不一样（密钥已脱敏）。`}
      onClose={onClose}
      size="lg"
      footer={
        <>
          <button type="button" onClick={onClose} className={secondaryActionClass}>
            关闭
          </button>
          <button
            type="button"
            disabled={busy || !detail}
            onClick={onKeep}
            title="文件不动；Mesa 不再把这份配置记成自己写的全局默认，这条提醒也随之消失"
            className={secondaryActionClass}
          >
            保留外部改动
          </button>
          <button
            type="button"
            disabled={busy || !detail}
            onClick={onRewrite}
            className={primaryActionClass}
          >
            按 Mesa 重写
          </button>
        </>
      }
    >
      <div className="space-y-3 text-xs leading-5">
        {!detail && !error && (
          <p className="inline-flex items-center gap-1.5 text-l3">
            <RefreshCw size={12} strokeWidth={1.9} className="animate-spin" aria-hidden="true" />
            正在对照磁盘…
          </p>
        )}
        {error && <InlineNotice tone="err">{error}</InlineNotice>}
        {detail && detail.files.length === 0 && (
          <p className="text-l3">现在和 Mesa 写的一致了，可能刚被改回来。</p>
        )}
        {detail?.files.map((file) => (
          <div key={file.path}>
            <p className="font-medium text-l2">
              {file.path}
              {file.action === "deleted" && <span className="ml-2 text-warn-text">整个文件不见了</span>}
            </p>
            <ul className="mt-1 divide-y divide-hairline rounded-md border border-hairline">
              {file.changes.map((c) => (
                <li key={`${c.op}:${c.path}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-2.5 py-1.5">
                  <span className="break-all font-mono text-micro text-l2">{c.path}</span>
                  <span className="text-micro text-warn-text">{opText(c.op)}</span>
                  <span className="col-span-2 break-all font-mono text-micro text-l3">
                    {c.op === "add" ? (
                      <>现在：{c.after}</>
                    ) : c.op === "remove" ? (
                      <>Mesa 写的：{c.before}</>
                    ) : (
                      <>
                        Mesa 写的：{c.before} <span className="text-l4">→</span> 现在：{c.after}
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
            {file.omitted > 0 && <p className="mt-1 text-micro text-l4">另有 {file.omitted} 项未列出</p>}
          </div>
        ))}
      </div>
    </Modal>
  );
}

/** 「设为全局默认」确认前的脱敏预览：文件、字段增删改、此入口带不上的策略、是否要重开。 */
function GlobalWritePreviewDialog({
  profile,
  loading,
  preview,
  error,
  conflict,
  onCancel,
  onConfirm,
}: {
  profile: Profile;
  loading: boolean;
  preview: GlobalWritePreviewDto | null;
  error: string | null;
  conflict: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open
      title={`写入 CLI 全局默认 · ${profile.name}`}
      description="先看将改哪些文件。确认后才写入；失败自动回滚。"
      onClose={onCancel}
      size="lg"
      footer={
        <>
          <button type="button" onClick={onCancel} className={secondaryActionClass}>
            取消
          </button>
          <button
            type="button"
            autoFocus={!conflict}
            disabled={loading || !preview || !!error}
            onClick={onConfirm}
            className={primaryActionClass}
          >
            {conflict ? "仍要写入" : "写入全局默认"}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-xs leading-5">
        {loading && (
          <p className="inline-flex items-center gap-1.5 text-l3">
            <RefreshCw size={12} strokeWidth={1.9} className="animate-spin" aria-hidden="true" />
            正在对照磁盘生成脱敏预览…
          </p>
        )}
        {error && <InlineNotice tone="err">{error}</InlineNotice>}
        {conflict && (
          <InlineNotice tone="warn">{conflict}</InlineNotice>
        )}
        {preview && (
          <>
            <p className="text-l3">{preview.scopeNote}</p>
            {preview.files.length === 0 ? (
              <p className="text-l3">磁盘已是这份配置，再写入不会改内容。</p>
            ) : (
              <ul className="space-y-2">
                {preview.files.map((file) => (
                  <li key={file.path}>
                    <p className="font-medium text-l2">
                      {fileActionLabel(file.action)} {file.path}
                    </p>
                    <ul className="mt-1 space-y-0.5 font-mono text-micro text-l3">
                      {file.changes.map((c) => (
                        <li key={`${c.op}:${c.path}`} className="break-all">
                          {changeOpLabel(c.op)} {c.path}
                          {c.op === "remove"
                            ? c.before
                              ? ` ← ${c.before}`
                              : ""
                            : c.after
                              ? ` → ${c.after}`
                              : ""}
                        </li>
                      ))}
                    </ul>
                    {file.omitted > 0 && (
                      <p className="text-micro text-l4">另有 {file.omitted} 项未列出</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {preview.skippedPolicies.length > 0 && (
              <div>
                <p className="font-medium text-l2">不会通过此入口生效</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-l3">
                  {preview.skippedPolicies.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            )}
            {preview.overrideNotes.length > 0 && (
              <div>
                <p className="font-medium text-l2">外部用时可能被别处盖掉</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-l3">
                  {preview.overrideNotes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            )}
            <p className="text-l3">{preview.restartNote}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

/** 「设为全局」进度/结果弹层：确认后立即弹出（写入 + CLI 复检含网络检查，要几秒到
    十几秒，没反馈像点了没反应）；完成后同层切换为结果视图；验证未通过可一键展开
    三层验证详情（复用 ValidationDialog）。进行中禁关（点遮罩无效、无关闭钮）防误触 */
function GlobalApplyDialog({
  profile,
  running,
  applied,
  error,
  onClose,
  onShowValidation,
}: {
  profile: Profile;
  running: boolean;
  applied: GlobalApplyResultDto | null;
  error: string | null;
  onClose: () => void;
  onShowValidation: () => void;
}) {
  const cli = applied?.validation.cli ?? null;
  return (
    <Modal
      open
      title={`写入 CLI 全局默认 · ${profile.name}`}
      description="已写入外部 CLI 配置文件；失败已回滚。不改 Mesa 启动预选。"
      onClose={onClose}
      size="lg"
      dismissOnBackdrop={!running}
      footer={
        !running ? (
          <>
            {applied && !applied.validation.ok && (
              <button type="button" onClick={onShowValidation} className={secondaryActionClass}>
                查看验证详情
              </button>
            )}
            <button type="button" autoFocus onClick={onClose} className={primaryActionClass}>
              知道了
            </button>
          </>
        ) : undefined
      }
    >
        <div className="text-xs leading-5">
          {running ? (
            <p className="inline-flex items-center gap-1.5 text-l3">
              <RefreshCw size={12} strokeWidth={1.9} className="animate-spin" aria-hidden="true" />
              正在写入全局配置并做 CLI 复检（含网络检查，可能要几秒到十几秒）…
            </p>
          ) : error ? (
            <InlineNotice tone="err">{error}</InlineNotice>
          ) : applied ? (
            <div className="space-y-2">
              <div>
                <p className="font-medium text-l2">已写入全局连接：</p>
                <ul className="mt-1 space-y-0.5 font-mono text-l3">
                  {applied.files.map((f) => (
                    <li key={f} className="break-all">
                      {f}
                    </li>
                  ))}
                </ul>
              </div>
              {cli && (
                <p
                  className={`break-words ${
                    cli.status === "passed" ? "text-ok-text" : "text-err-text"
                  }`}
                >
                  CLI 配置检查：{cli.status === "passed" ? "通过" : "未通过"} —{" "}
                  {cli.message}
                </p>
              )}
            </div>
          ) : null}
        </div>
    </Modal>
  );
}

export default function ProfilesPage({ visible }: { visible: boolean }) {
  const connectionLoadError = useAppStore((s) => s.connectionLoadError);
  const retryConnections = useAppStore((s) => s.loadAll);
  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const profileIssues = useAppStore((s) => s.profileIssues);
  const [driftByAgent, setDriftByAgent] = useState<Record<string, GlobalDriftDto>>({});
  const [validationMap, setValidationMap] = useState<Record<string, { ok: boolean; checkedAt: string }>>(() => {
    try {
      return JSON.parse(localStorage.getItem("ccode.profileValidation") ?? "{}") as Record<string, { ok: boolean; checkedAt: string }>;
    } catch {
      return {};
    }
  });

  function rememberValidation(profileId: string, result: ProfileValidationDto) {
    const next = { ...validationMap, [profileId]: { ok: result.ok, checkedAt: result.checkedAt } };
    setValidationMap(next);
    try {
      localStorage.setItem("ccode.profileValidation", JSON.stringify(next));
    } catch {
      /* localStorage unavailable: current view still shows the result */
    }
  }

  // 组头「! N 项连接冲突」胶囊的点击弹层（锚定 Agent 分组头）
  const [conflictPop, setConflictPop] = useState<{
    x: number;
    y: number;
    agentId: string;
  } | null>(null);

  // 外部 CLI 文件被改过（漂移）：连接变化、全局写入后、回到本页时重查
  const [driftTick, setDriftTick] = useState(0);
  const activeGlobalMap = useAppStore((st) => st.settings?.activeGlobalProfiles);
  useEffect(() => {
    if (!visible) return;
    const agents = [...new Set(profiles.map((p) => p.agent))];
    let cancelled = false;
    Promise.all(
      agents.map(async (agent) => {
        try {
          return [agent, await invoke<GlobalDriftDto>("check_global_drift", { agent })] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const m: Record<string, GlobalDriftDto> = {};
      for (const e of entries) if (e) m[e[0]] = e[1];
      setDriftByAgent(m);
    });
    return () => {
      cancelled = true;
    };
  }, [profiles, visible, driftTick, activeGlobalMap]);

  // Codex 客户端续聊体检：切过全局后，客户端里哪些老对话接不上（渠道没定义 / 模型不在目录里），给「补齐」
  const [codexContinuity, setCodexContinuity] = useState<CodexContinuityDto | null>(null);
  const [continuityBusy, setContinuityBusy] = useState(false);
  useEffect(() => {
    if (!visible || !profiles.some((p) => p.agent === "codex")) return;
    let cancelled = false;
    invoke<CodexContinuityDto>("codex_client_continuity")
      .then((d) => !cancelled && setCodexContinuity(d))
      .catch(() => !cancelled && setCodexContinuity(null));
    return () => {
      cancelled = true;
    };
  }, [profiles, visible, driftTick, activeGlobalMap]);
  async function fixCodexContinuity() {
    if (continuityBusy) return;
    setContinuityBusy(true);
    try {
      const files = await invoke<string[]>("fix_codex_client_continuity");
      await refreshGlobalBackups();
      setDriftTick((t) => t + 1);
      toast(
        files.length > 0
          ? "已补齐。重启 Codex 客户端后，那些对话就能接着聊；要撤回在 Codex 连接行 ⋯ 里「撤销上次写入」"
          : "没有要补的",
        "success",
      );
    } catch (e) {
      toast(`补齐失败：${String(e)}`, "error");
    } finally {
      setContinuityBusy(false);
    }
  }

  // 悬浮卡（用量 / 连接冲突）：Escape / 任意滚动即关闭（同 ContextMenu；滚动关闭也避免与锚点脱离）
  useEffect(() => {
    if (!conflictPop) return;
    const closeAll = () => {
      setConflictPop(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeAll();
    };
    // capture 阶段的滚动监听能捕获任意容器的滚动
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", closeAll, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", closeAll, true);
    };
  }, [conflictPop]);
  const agents = useAppStore((s) => s.agents);
  const removeProfile = useAppStore((s) => s.removeProfile);
  const loadAll = useAppStore((s) => s.loadAll);
  const setPendingTerminal = useAppStore((s) => s.setPendingTerminal);
  const setPage = useAppStore((s) => s.setPage);
  // npm 渠道不可用时的「一键安装 Node.js」：渠道判定用依赖体检结果（dep-check.ts）
  const depCheck = useAppStore((s) => s.depCheck);
  const refreshDepCheck = useAppStore((s) => s.refreshDepCheck);
  // 记住是哪个 Agent 因缺 Node.js 装不了：Node.js 装好后清掉报错、接着走它的安装确认，
  // 不让用户再找一遍按钮
  const [nodeInstallFor, setNodeInstallFor] = useState<string | null>(null);
  const depInstall = useDepInstall((_tool, res) => {
    if (res.ok) {
      void refreshDepCheck();
      const pending = nodeInstallFor;
      setNodeInstallFor(null);
      setError(null);
      if (pending) void onInstall(pending);
    }
  });
  // 各 Agent 官方账号连接状态（P1a；仅 supported 的 Agent 会展示状态行）
  const [officialStatus, setOfficialStatus] = useState<
    Record<string, OfficialAccountStatusDto>
  >({});
  /** 每家 Agent 全部官方绑定的逐条状态（含独立隔离号） */
  const [officialBindings, setOfficialBindings] = useState<
    Record<string, OfficialBindingStatusDto[]>
  >({});
  /** 「＋ 添加官方号」弹层（目录隔离的六家） */
  const [addOfficialModal, setAddOfficialModal] = useState<string | null>(null);
  const [addOfficialName, setAddOfficialName] = useState("");
  const [addOfficialShareHome, setAddOfficialShareHome] = useState(true);
  const [addOfficialBusy, setAddOfficialBusy] = useState(false);
  /** 卡片式官方登录弹层目标 */
  const [loginTarget, setLoginTarget] = useState<OfficialLoginTarget | null>(null);
  /** 每家最近一次完成官方状态检测的时间戳，以及刷新中状态 */
  const [officialCheckedAt, setOfficialCheckedAt] = useState<Record<string, number>>({});
  const [officialRefreshing, setOfficialRefreshing] = useState<Record<string, boolean>>({});
  const [, setCheckedClockTick] = useState(0);
  useEffect(() => {
    if (!visible) return;
    const t = window.setInterval(() => setCheckedClockTick((n) => n + 1), 30000);
    return () => window.clearInterval(t);
  }, [visible]);
  // 冲突提醒的显式忽略（同收件箱 v3.88 口径）：按「冲突清单签名」记录，⟳ 重检后
  // 残留项有增减（签名变化）提醒自动复现；只隐藏提醒，官方账号启动拦截仍在后端生效
  const [conflictDismissed, setConflictDismissed] = useState<Record<string, string>>(
    () => {
      try {
        return JSON.parse(
          localStorage.getItem("ccode.conflictDismissed") ?? "{}",
        ) as Record<string, string>;
      } catch {
        return {};
      }
    },
  );
  function dismissConflicts(agentId: string, conflicts: string[]) {
    const sig = [...conflicts].sort().join("\n");
    setConflictDismissed((prev) => {
      const next = { ...prev, [agentId]: sig };
      try {
        localStorage.setItem("ccode.conflictDismissed", JSON.stringify(next));
      } catch {
        /* 存储不可用仅本次会话生效 */
      }
      return next;
    });
    setConflictPop(null);
  }
  function conflictNoticeFor(agentId: string) {
    return agentConflictState({
      agentId,
      conflicts: officialStatus[agentId]?.conflicts,
      dismissedSignature: conflictDismissed[agentId],
      profiles: profiles.filter((p) => p.agent === agentId),
      activeGlobalProfileId: effectiveGlobalProfileId(
        settings?.activeGlobalProfiles?.[agentId],
        driftByAgent[agentId],
      ),
    });
  }

  // 官方账号别名 → 本机 CLI 实测的完整型号（后端查 Claude 状态时按版本后台重测，十几秒内落盘）
  const [officialAliases, setOfficialAliases] = useState<OfficialAliasTable>({});
  function loadOfficialAliases() {
    invoke<OfficialAliasTable>("official_model_aliases")
      .then(setOfficialAliases)
      .catch(() => {});
  }

  /** 重新检测某个 Agent 的官方账号连接状态（含默认号与附加隔离号） */
  async function refreshOfficial(agentId: string) {
    setOfficialRefreshing((prev) => ({ ...prev, [agentId]: true }));
    try {
      const [st, list] = await Promise.all([
        invoke<OfficialAccountStatusDto>("official_account_status", { agentId }),
        invoke<OfficialBindingStatusDto[]>("official_bindings_status", { agentId }).catch(
          () => [] as OfficialBindingStatusDto[],
        ),
      ]);
      setOfficialStatus((prev) => ({ ...prev, [agentId]: st }));
      setOfficialBindings((prev) => ({ ...prev, [agentId]: list }));
      setOfficialCheckedAt((prev) => ({ ...prev, [agentId]: Date.now() }));
      if (agentId === "claude-code" || agentId === "gemini") {
        // 实测在后台跑：现在先读一次，稍后再读一次拿刚测出来的
        loadOfficialAliases();
        window.setTimeout(loadOfficialAliases, 20000);
      }
    } catch {
      toast(`无法读取 ${labelOf(agentId)} 官方账号状态`, "warning");
    } finally {
      setOfficialRefreshing((prev) => ({ ...prev, [agentId]: false }));
    }
  }

  /** 兜底：切到内嵌终端执行官方登录命令 */
  function openTerminalLoginFallback(target: OfficialLoginTarget) {
    const binding = target.bindingId
      ? profiles.find((p) => p.id === target.bindingId) ?? null
      : profiles.find((p) => p.agent === target.agentId && p.accountType === "official") ?? null;
    const bSt = target.bindingId
      ? (officialBindings[target.agentId] ?? []).find((x) => x.bindingId === target.bindingId) ?? null
      : null;
    const cmd = bSt?.loginCommand ?? officialStatus[target.agentId]?.loginCommand;
    if (!cmd) {
      toast(`${target.agentLabel} 暂不支持内置登录，请在终端自行登录`, "warning");
      return;
    }
    const env = {
      ...(bSt?.loginEnv ?? officialStatus[target.agentId]?.loginEnv ?? {}),
      ...(binding?.extraEnv ?? {}),
    };
    setLoginTarget(null);
    setPendingTerminal({
      cwd: "~",
      extraEnv: env,
      title: target.accountName
        ? `登录 ${target.agentLabel} · ${target.accountName}`
        : `登录 ${target.agentLabel}`,
      prefillCommand: cmd,
      shellOnly: true,
      reuseKey: target.bindingId ? `login:${target.agentId}:${target.bindingId}` : `login:${target.agentId}`,
    });
    setPage("terminal");
  }

  /** 为某条具体官方账号绑定打开卡片式官方登录引导（可一键改用终端兜底） */
  function loginOfficialBinding(profile: Profile, st: OfficialBindingStatusDto | null) {
    const det = agents.find((a) => a.id === profile.agent);
    setLoginTarget({
      agentId: profile.agent,
      agentLabel: labelOf(profile.agent),
      bindingId: profile.id,
      accountName: profile.name,
      version: det?.version ?? null,
      connected: st?.connected ?? false,
      email: st?.email ?? null,
      plan: st?.plan ?? null,
    });
  }

  /** 创建独立隔离目录官方账号，并立即打开卡片式登录引导 */
  async function submitCreateIsolatedOfficial(agentId: string) {
    const clean = addOfficialName.trim();
    if (!clean) {
      toast("请先填写账号备注名（如「团队 Max」「备用 Plus」）", "warning");
      return;
    }
    setAddOfficialBusy(true);
    try {
      const res = await invoke<CreateOfficialAccountResult>("official_create_account", {
        agent: agentId,
        name: clean,
        shareHome: addOfficialShareHome,
      });
      await loadAll();
      await refreshOfficial(agentId);
      setAddOfficialModal(null);
      setAddOfficialName("");
      const det = agents.find((a) => a.id === agentId);
      setLoginTarget({
        agentId,
        agentLabel: labelOf(agentId),
        bindingId: res.profile.id,
        accountName: res.profile.name,
        version: det?.version ?? null,
        connected: res.alreadyConnected,
      });
      toast(`已创建独立官方号「${res.profile.name}」，按引导完成登录即可使用`, "success");
    } catch (e) {
      toast(`创建失败：${String(e)}`, "error");
    } finally {
      setAddOfficialBusy(false);
    }
  }

  // 页面保持挂载：挂载与每次回切本页都重新探测（登录完成后回来要能看到已连接；
  // 探测是本地 auth 文件只读扫描，成本低）
  useEffect(() => {
    if (!visible) return;
    for (const a of AGENTS) void refreshOfficial(a.id);
  }, [visible]);

  /** 组头「官方登录」：打开卡片式登录引导，完成自动刷新状态 */
  function connectOfficial(agentId: string) {
    const st = officialStatus[agentId];
    if (!st?.supported) return;
    const det = agents.find((a) => a.id === agentId);
    const official = profiles.find(
      (p) => p.agent === agentId && p.accountType === "official" && officialAccountModeOf(p) === "default",
    );
    setLoginTarget({
      agentId,
      agentLabel: labelOf(agentId),
      bindingId: official?.id ?? null,
      accountName: official?.name ?? "默认官方账号",
      version: det?.version ?? null,
      connected: st.connected,
      email: st.email ?? null,
      plan: st.plan ?? null,
    });
  }

  async function clearAccountConflicts(agentId: string) {
    const st = officialStatus[agentId];
    if (!st?.cleanupSupported) return;
    if (!(await confirmDialog(`只移除 ${labelOf(agentId)} 已识别的 API 环境项，并保留其他配置。继续？`, { danger: true })))
      return;
    try {
      const files = await invoke<string[]>("clear_account_conflicts", { agentId });
      // 若当前全局默认是 API 连接（含在外部切回的 Mesa API 连接），清理会撤掉它写入的键：同步解除全局标记并刷新漂移，避免立刻跳「外部改过」
      const activeId = effectiveGlobalProfileId(
        settings?.activeGlobalProfiles?.[agentId],
        driftByAgent[agentId],
      );
      const activeProfile = activeId ? profiles.find((p) => p.id === activeId) : null;
      if (activeProfile && activeProfile.accountType !== "official") {
        await invoke("forget_active_global", { agent: agentId }).catch(() => {});
        await loadSettings();
      }
      setDriftTick((t) => t + 1);
      await refreshOfficial(agentId);
      setConflictPop(null);
      setNotice(files.length ? `已清理：${files.join("、")}` : "没有可清理的已识别冲突项");
      setTimeout(() => setNotice(null), 5000);
    } catch (e) {
      setError(String(e));
    }
  }
  const [modal, setModal] = useState<{
    initial: Profile | null;
    presetAgent?: string;
    presetGatewayId?: string;
    /** 从网关库进来的：关掉后回到网关库的这个网关 */
    backToGateway?: string;
  } | null>(null);
  const [gwLib, setGwLib] = useState(false);
  // 网关库是从「添加 / 编辑连接」返回时重开的：不再播滑入（整页面板，回到上一层）
  const [gwBack, setGwBack] = useState(false);
  const [gwFocus, setGwFocus] = useState<string | null>(null);
  // 网关库「打开即新建」（上手引导发起）；gwOpenToken 换 key 让已开着的库按新请求重开
  const [gwNew, setGwNew] = useState(false);
  const [gwOpenToken, setGwOpenToken] = useState(0);
  // 别处（上手引导 / 下一步提示）发来的一次性请求：打开网关库 / 添加连接弹窗
  const gatewayLibraryReq = useAppStore((s) => s.gatewayLibraryReq);
  useEffect(() => {
    if (!gatewayLibraryReq) return;
    useAppStore.getState().setGatewayLibraryReq(null);
    setModal(null);
    setGwFocus(null);
    setGwNew(gatewayLibraryReq.create);
    setGwOpenToken(gatewayLibraryReq.token);
    setGwBack(false);
    setGwLib(true);
  }, [gatewayLibraryReq]);
  const profileModalReq = useAppStore((s) => s.profileModalReq);
  useEffect(() => {
    if (!profileModalReq) return;
    useAppStore.getState().setProfileModalReq(null);
    setGwLib(false);
    setGwFocus(null);
    setModal({ initial: null });
  }, [profileModalReq]);
  const [topMenu, setTopMenu] = useState<{ x: number; y: number } | null>(null);
  const [rowMenu, setRowMenu] = useState<{
    x: number;
    y: number;
    profile: Profile;
  } | null>(null);
  // 「编辑配置文件」弹层：哪家 Agent（docs/design-config-file-editor.md）
  const [configEditor, setConfigEditor] = useState<string | null>(null);
  const [groupMenu, setGroupMenu] = useState<{
    x: number;
    y: number;
    agentId: string;
  } | null>(null);
  // 「复制到其他 Agent…」二级菜单（#14）：点 rowMenu 项后替换弹出，列出同协议族目标
  const [copyMenu, setCopyMenu] = useState<{
    x: number;
    y: number;
    profile: Profile;
  } | null>(null);
  const [validationDialog, setValidationDialog] = useState<{
    profile: Profile;
    result: ProfileValidationDto | null;
    running: boolean;
  } | null>(null);
  // 启动计划预览弹层（preview_launch_plan）：结构化展示，替代旧 alertDialog 堆文本
  const [previewDialog, setPreviewDialog] = useState<{
    profile: Profile;
    result: LaunchPlanPreviewDto;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 操作成功提示（复制到其他 Agent 等），几秒后自动消失
  const [notice, setNotice] = useState<string | null>(null);
  const [syncingCatalogId, setSyncingCatalogId] = useState<string | null>(null);
  // 行上「测试」的就地结果：测试中 / 刚测完（后端状态重算前先用它，重算后以后端为准，失败原因留在悬停里）
  const [rowProbe, setRowProbe] = useState<
    Record<string, { running: true } | { running: false; ok: boolean; message: string }>
  >({});
  // 行上刚点完「测试」且通过：原位亮 3 秒作回执就收起（2026-10-31 用户：「测试通过」不常驻）；失败留着等人处理
  useEffect(() => {
    const done = Object.entries(rowProbe)
      .filter(([, v]) => !v.running && v.ok)
      .map(([id]) => id);
    if (done.length === 0) return;
    const t = window.setTimeout(() => {
      setRowProbe((cur) => {
        const next = { ...cur };
        for (const id of done) {
          const v = next[id];
          if (v && !v.running && v.ok) delete next[id];
        }
        return next;
      });
    }, 3000);
    return () => window.clearTimeout(t);
  }, [rowProbe]);
  // 搜索：按名称/端点/模型过滤配置行（2026-10-29 起收成页头放大镜，点开才是输入框；安装状态过滤并进左栏：未安装的 Agent 灰显标「未安装」）
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  // 左栏选中项（2026-10-29 借鉴 Claude 设置页「左选右看」）：all = 九家连排，image = 出图模型，其余是 Agent id；记住上次看的
  const [pane, setPaneState] = useState<string>(() => {
    try {
      return localStorage.getItem(PANE_KEY) ?? "";
    } catch {
      return "";
    }
  });
  function selectPane(next: string) {
    setPaneState(next);
    try {
      localStorage.setItem(PANE_KEY, next);
    } catch {
      // 存不下就只在本次生效
    }
  }
  // 别的页要打开某一项（设置页「去连接页设置」→ 出图模型）：本页可见时读走请求
  useEffect(() => {
    if (!visible) return;
    try {
      const req = localStorage.getItem(PROFILES_PANE_REQ_KEY);
      if (!req) return;
      localStorage.removeItem(PROFILES_PANE_REQ_KEY);
      selectPane(req);
    } catch {
      // 读不到就停在原来那一项
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  // 组折叠状态：首次默认折叠空组，手动折叠后持久化到 localStorage
  // 分组顺序（2026-10-28 用户：可拖动排序）：组头按住拖，松手存 localStorage；键盘走组头 ⋯ 的上移 / 下移
  const [groupOrder, setGroupOrder] = useState<string[] | null>(() => loadAgentGroupOrder());
  // 组内连接顺序（同日用户：每个连接也可自定义排序）：按 Agent 分存，行按住拖或 ⋯ 上移 / 下移
  const [profileOrder, setProfileOrder] = useState<Record<string, string[]>>(() => loadProfileOrder());
  const { dragSort, startDragSort, dragSortStyle, suppressClickRef: suppressHeaderClickRef } = useDragSort();
  function commitGroupMove(visibleIds: string[], from: number, to: number) {
    const full = orderAgentIds(
      AGENTS.map((a) => a.id),
      groupOrder,
    );
    const next = moveWithinVisible(full, visibleIds, from, to);
    setGroupOrder(next);
    saveAgentGroupOrder(next);
  }
  function commitProfileMove(agentId: string, visibleIds: string[], from: number, to: number) {
    setProfileOrder((cur) => {
      const full = orderAgentIds(
        profiles.filter((p) => p.agent === agentId).map((p) => p.id),
        cur[agentId],
      );
      const next = { ...cur, [agentId]: moveWithinVisible(full, visibleIds, from, to) };
      saveProfileOrder(next);
      return next;
    });
  }
  /** 某个 Agent 的全部连接，按用户排过的顺序（没排过的、新加的接在后面，保持原顺序） */
  function sortedProfilesOf(agentId: string) {
    const own = profiles.filter((p) => p.agent === agentId);
    const order = orderAgentIds(
      own.map((p) => p.id),
      profileOrder[agentId],
    );
    return order.map((id) => own.find((p) => p.id === id)!);
  }
  const [collapsedGroups, setCollapsedGroups] =
    useState<Set<string>>(loadCollapsedGroups);
  useEffect(() => {
    try {
      if (localStorage.getItem(COLLAPSED_KEY)) return;
    } catch {
      return;
    }
    setCollapsedGroups(
      new Set(
        AGENTS.filter((a) => !profiles.some((p) => p.agent === a.id)).map(
          (a) => a.id,
        ),
      ),
    );
  }, [profiles]);

  /** 更新折叠集合并同步写入 localStorage */
  function updateCollapsed(updater: (prev: Set<string>) => Set<string>) {
    setCollapsedGroups((prev) => {
      const next = updater(prev);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // 存储不可用时静默降级为仅本次会话生效
      }
      return next;
    });
  }
  const [globalBackups, setGlobalBackups] = useState<Record<string, boolean>>(
    {},
  );
  // 「首次写入前」原始快照（永久保留）：控制「恢复初始状态」入口显隐
  const [originalBackups, setOriginalBackups] = useState<Record<string, boolean>>(
    {},
  );
  // 公共模型能力库（models.dev + LiteLLM，都不通退 OpenRouter）状态：顶部 ⋯ 菜单的更新入口。
  // 启动时没下过或超过 14 天会自己下；没下成时用随包快照
  const [modelDb, setModelDb] = useState<{
    downloaded: boolean;
    models: number;
    pricedModels?: number;
    downloadedAt?: string | null;
    bundledModels?: number;
    bundledAt?: string | null;
  } | null>(null);
  const [modelDbBusy, setModelDbBusy] = useState(false);
  useEffect(() => {
    invoke<{
      downloaded: boolean;
      models: number;
      pricedModels?: number;
      downloadedAt?: string | null;
      bundledModels?: number;
      bundledAt?: string | null;
    }>("model_db_status")
      .then(setModelDb)
      .catch(() => toast("模型能力库状态读取失败", "warning"));
  }, []);

  /** 下载/更新公共模型能力库：下载后接入的模型自动带上正确的上下文/输出/视觉/推理声明与定价 */
  async function onModelDbDownload() {
    if (modelDbBusy) return;
    setModelDbBusy(true);
    setNotice("正在下载模型能力库…");
    try {
      const s = await invoke<{
        downloaded: boolean;
        models: number;
        pricedModels?: number;
        downloadedAt?: string | null;
        bundledModels?: number;
        bundledAt?: string | null;
      }>("download_model_db");
      setModelDb(s);
      setNotice(
        `模型能力库已就绪：${s.models} 个模型 · ${s.pricedModels ?? 0} 个带价`,
      );
      setTimeout(() => setNotice(null), 4000);
      setError(null);
    } catch (e) {
      setNotice(null);
      setError(String(e));
    } finally {
      setModelDbBusy(false);
    }
  }
  // 各 Agent 的升级/安装进行态、动作类型、实时输出与最近结果（可并发操作多个 Agent）
  const [updating, setUpdating] = useState<Record<string, boolean>>({});
  const [cmdKind, setCmdKind] = useState<Record<string, "update" | "install">>({});
  const [liveOutput, setLiveOutput] = useState<Record<string, string>>({});
  const [updateResults, setUpdateResults] = useState<
    Record<string, AgentCmdResult>
  >({});
  // Collapse 收起过渡（200ms）期间保留最后一次结果快照，避免收起瞬间内容跳空
  const lastUpdateResultsRef = useRef<Record<string, AgentCmdResult>>({});
  // 本次会话内已通过更新命令确认已是最新的版本（离线或无轻量查询口的渠道在 8s 提示收起及热重载后不再常驻「更新」）
  const [confirmedLatest, setConfirmedLatest] = useState<Record<string, string>>(() => {
    try {
      const raw = sessionStorage.getItem("ccode.confirmedAgentLatest");
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  });
  // 首次 check_agent_updates 是否已返回：未返回前不在右上角提前闪出「更新」
  const [updateCheckReady, setUpdateCheckReady] = useState(false);
  // 更新成功提示 8s 自动收起（失败保留——输出要留着排错）；同一 Agent 的新结果覆盖旧计时
  const updateResultTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>(
    {},
  );
  function dismissUpdateResult(agentId: string) {
    clearTimeout(updateResultTimersRef.current[agentId]);
    delete updateResultTimersRef.current[agentId];
    setUpdateResults((prev) => {
      if (!(agentId in prev)) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  }
  function applyUpdateResult(agentId: string, res: AgentCmdResult) {
    lastUpdateResultsRef.current[agentId] = res;
    setUpdateResults((prev) => ({ ...prev, [agentId]: res }));
    clearTimeout(updateResultTimersRef.current[agentId]);
    void refreshUpdateInfo();
    if (!res.ok) return;
    const ver =
      res.versionAfter ??
      agents.find((a) => a.id === agentId)?.version ??
      "ok";
    setConfirmedLatest((prev) => {
      const next = { ...prev, [agentId]: ver };
      try {
        sessionStorage.setItem("ccode.confirmedAgentLatest", JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
    updateResultTimersRef.current[agentId] = setTimeout(() => {
      setUpdateResults((prev) => {
        if (!prev[agentId]?.ok) return prev;
        const next = { ...prev };
        delete next[agentId];
        return next;
      });
    }, 8000);
  }
  useEffect(
    () => () => {
      for (const t of Object.values(updateResultTimersRef.current)) clearTimeout(t);
    },
    [],
  );
  // 各 Agent 最新版检查（组头「新版/已更新」状态；查不到渠道的组头回退普通「更新」按钮）
  const [updateInfo, setUpdateInfo] = useState<Record<string, AgentUpdateInfo>>(
    {},
  );

  const updateCheckSeqRef = useRef(0);
  async function refreshUpdateInfo(force = false) {
    if (force) {
      setConfirmedLatest({});
      try {
        sessionStorage.removeItem("ccode.confirmedAgentLatest");
      } catch {
        /* ignore */
      }
    }
    // 多家同时更新时几次检查会并发：只采信最后发起的那次，先发后到的旧结果不覆盖
    const seq = ++updateCheckSeqRef.current;
    try {
      const list = await invoke<AgentUpdateInfo[]>("check_agent_updates", {
        force,
      });
      if (seq !== updateCheckSeqRef.current) return;
      setUpdateInfo(Object.fromEntries(list.map((i) => [i.id, i])));
      useAppStore.getState().setCliUpdateChecks(list);
    } catch {
      /* 检查失败（网络等）不影响页面 */
    } finally {
      setUpdateCheckReady(true);
    }
  }
  // 交互式自更新（kimi upgrade 等）路由到终端执行，绕过后端的缓存失效链路：
  // 记下待重查标记，回切本页时 force 刷新（页面在 App.tsx 保持挂载，不会重新 mount）
  const interactiveUpdateLaunchedRef = useRef(false);
  const visibleRef = useRef(visible);
  useEffect(() => {
    const was = visibleRef.current;
    visibleRef.current = visible;
    if (!visible || was) return;
    if (interactiveUpdateLaunchedRef.current) {
      interactiveUpdateLaunchedRef.current = false;
      void (async () => {
        await refreshUpdateInfo(true);
        await loadAll();
      })();
    } else {
      // 未标记的回切也顺手刷一次：后端缓存有 2 分钟 TTL，未过期时是纯缓存命中
      void refreshUpdateInfo();
    }
  }, [visible]);
  // 挂载查一次（更新/安装完成时由 applyUpdateResult 直接重查，避免 8s 自动收起再次触发请求）
  useEffect(() => {
    void refreshUpdateInfo();
  }, []);
  // 运行中 run 的交互输入（如回答 brew 的 [y/n]）
  const [cmdInput, setCmdInput] = useState<Record<string, string>>({});
  // 各 run 最近一次收到输出块的时间戳（ref 即可，渲染时按当前时间算闲置分钟数）
  const lastChunkAtRef = useRef<Record<string, number>>({});
  // 仅用于让闲置提醒每 15s 重算一次
  const [, setIdleTick] = useState(0);

  /** 向运行中的安装/更新进程写一行输入（Enter 发送，自动补 \n） */
  async function sendUpdaterInput(agentId: string) {
    const text = cmdInput[agentId] ?? "";
    if (!text) return;
    setCmdInput((prev) => ({ ...prev, [agentId]: "" }));
    try {
      await invoke("updater_write", { agentId, data: `${text}\n` });
    } catch (e) {
      setError(String(e));
    }
  }

  /** 跑更新/安装命令：先挂事件监听再 invoke；结果以 done 事件为准，invoke 返回值兜底 */
  async function runAgentCmd(
    agentId: string,
    command: "update_agent" | "install_agent",
  ) {
    const kind = command === "install_agent" ? "install" : "update";
    dismissUpdateResult(agentId);
    setCmdKind((prev) => ({ ...prev, [agentId]: kind }));
    setUpdating((prev) => ({ ...prev, [agentId]: true }));
    setLiveOutput((prev) => ({ ...prev, [agentId]: "" }));
    lastChunkAtRef.current[agentId] = Date.now();
    // 闲置提醒用的节拍器：每 15s 触发一次重渲染，run 结束即清
    const idleTimer = setInterval(() => setIdleTick((t) => t + 1), 15000);
    const unOut = await listen<string>(
      `agent-update-output-${agentId}`,
      (e) => {
        lastChunkAtRef.current[agentId] = Date.now();
        setLiveOutput((prev) => ({
          ...prev,
          [agentId]: (prev[agentId] ?? "") + e.payload,
        }));
      },
    );
    let doneArrived = false;
    const unDone = await listen<AgentCmdResult>(
      `agent-update-done-${agentId}`,
      (e) => {
        doneArrived = true;
        applyUpdateResult(agentId, e.payload);
      },
    );
    try {
      const res = await invoke<AgentCmdResult>(command, { agentId });
      if (!doneArrived) {
        applyUpdateResult(agentId, res);
      }
      await loadAll();
    } catch (e) {
      if (!doneArrived) {
        applyUpdateResult(agentId, {
          ok: false,
          output: String(e),
          method: "",
          versionBefore: null,
          versionAfter: null,
        });
      }
    } finally {
      clearInterval(idleTimer);
      unOut();
      unDone();
      setUpdating((prev) => ({ ...prev, [agentId]: false }));
    }
  }

  /** 升级某个 Agent 的 CLI；完成后重新 detect 刷新版本号。
   *  交互式 TUI 自更新（kimi upgrade 方向键选择界面）行输入无法应答，
   *  与官方账号「连接」同款：开完整终端让用户用方向键操作 */
  async function onUpdate(agentId: string) {
    const prefill = interactiveUpdatePrefill(updateInfo[agentId]);
    if (prefill) {
      interactiveUpdateLaunchedRef.current = true;
      setPendingTerminal({
        cwd: "~",
        extraEnv: {},
        title: `更新 ${labelOf(agentId)}`,
        prefillCommand: prefill,
        shellOnly: true,
      });
      setPage("terminal");
      return;
    }
    await runAgentCmd(agentId, "update_agent");
  }

  /** 安装未装的 Agent：先亮出将执行的命令，用户确认后才跑 */
  async function onInstall(agentId: string) {
    setNodeInstallFor(null);
    try {
      const method = await invoke<string | null>("install_method_preview", {
        agentId,
      });
      if (!method) {
        setError(installToolHelp(agentId, IS_WINDOWS_UA));
        // 文案之外给出口：渠道允许时错误旁追加「一键安装 Node.js」；尚未体检先探测一次
        if (!useAppStore.getState().depCheck) void refreshDepCheck();
        setNodeInstallFor(agentId);
        return;
      }
      const st = useAppStore.getState();
      const notes = installNotes(agentId, method, {
        isWindows: IS_WINDOWS_UA,
        proxyConfigured: !!st.settings?.outboundProxy?.trim(),
        gitMissing: st.depCheck?.git.status === "missing",
      });
      const noteText = notes.length ? `\n\n${notes.join("\n\n")}` : "";
      if (
        !(await confirmDialog(
          `将通过以下命令安装 ${labelOf(agentId)}：\n\n${method}${noteText}\n\n继续？`,
        ))
      )
        return;
    } catch (e) {
      setError(String(e));
      return;
    }
    await runAgentCmd(agentId, "install_agent");
  }

  const labelOf = (agentId: string) =>
    AGENTS.find((a) => a.id === agentId)?.label ?? agentId;

  /** 每个 Agent 是否有可恢复的完整全局配置批次（控制「撤销上次写入」按钮显隐）；
      顺带查「首次写入前」原始快照（控制「恢复初始状态」入口显隐） */
  async function refreshGlobalBackups() {
    const entries = await Promise.all(
      AGENTS.map(
        async (a) =>
          [
            a.id,
            await invoke<boolean>("has_global_backup", { agent: a.id }),
          ] as const,
      ),
    );
    setGlobalBackups(Object.fromEntries(entries));
    const originals = await Promise.all(
      AGENTS.map(
        async (a) =>
          [
            a.id,
            await invoke<boolean>("has_original_backup", { agent: a.id }),
          ] as const,
      ),
    );
    setOriginalBackups(Object.fromEntries(originals));
  }

  useEffect(() => {
    refreshGlobalBackups().catch(() => toast("全局配置备份状态读取失败", "warning"));
  }, [profiles]);

  /** 能力表（agent_capabilities）：「设为全局」按 setGlobal 置灰 + 原因提示，与后端报错同源 */
  const [caps, setCaps] = useState<Record<string, AgentCapabilitiesDto>>({});
  useEffect(() => {
    invoke<AgentCapabilitiesDto[]>("agent_capabilities")
      .then((list) =>
        setCaps(Object.fromEntries(list.map((c) => [c.agent, c]))),
      )
      .catch(() => toast("Agent 能力读取失败，部分操作可能暂时不可用", "warning"));
  }, []);

  /** 三层验证结果镜像进 store（收件箱「配置失效」条目）；通过则摘除。原因取第一个未通过层 */
  function mirrorValidation(p: Profile, result: ProfileValidationDto) {
    const layers: [string, ValidationCheckDto][] = [
      ["本地解析", result.local],
      ["CLI 预检", result.cli],
      ["API 连通", result.api],
    ];
    const failed = layers.find(([, c]) => c.status === "failed");
    useAppStore.getState().setProfileIssue(
      p.id,
      failed
        ? { name: p.name, agent: p.agent, reason: `${failed[0]}：${failed[1].message}` }
        : null,
    );
  }

  /** 把 profile 事务化写入该 CLI 的全部目标文件，UI 明示影响范围 */
  async function runApplyGlobal(p: Profile) {
    setWritePreview(null);
    setApplyDialog({ profile: p, running: true, applied: null, error: null });
    try {
      const applied = await invoke<GlobalApplyResultDto>(
        "apply_profile_global",
        {
          profileId: p.id,
        },
      );
      await refreshGlobalBackups();
      await loadSettings();
      setDriftTick((t) => t + 1);
      void refreshOfficial(p.agent);
      mirrorValidation(p, applied.validation);
      rememberValidation(p.id, applied.validation);
      setApplyDialog({ profile: p, running: false, applied, error: null });
      setError(null);
    } catch (e) {
      setApplyDialog({
        profile: p,
        running: false,
        applied: null,
        error: String(e),
      });
    }
  }

  /** 一键「设为全局」（连接行地球图标，2026-10-28 用户：每次写都弹预览和进度两个框太麻烦）：
   *  不弹预览、不弹进度，写完一条提示带「撤销」；复检在后台跑，没通过再提示。
   *  cc-switch 提醒每个 Agent 只问一次（globalConflictAck）；要看改什么走 ⋯ 里的「写入 CLI 全局默认…」 */
  const [globalBusy, setGlobalBusy] = useState<string | null>(null);
  async function quickApplyGlobal(p: Profile, opts?: { undoOf?: boolean }) {
    if (globalBusy || applyDialog || writePreview) return;
    const agent = p.agent;
    if (
      !opts?.undoOf &&
      p.accountType === "official" &&
      officialStatus[agent]?.supported &&
      !officialStatus[agent]?.connected
    ) {
      const detail = officialStatus[agent]?.detail ?? "";
      const prompt =
        agent === "codex" && detail.includes("同时含 OPENAI_API_KEY")
          ? `${detail}\n\n切回官方后，仍需在终端执行 codex logout 再重新登录 ChatGPT 官方账号。仍要切回官方？`
          : agent === "codex" && detail.includes("API Key")
            ? "Codex 当前 ~/.codex/auth.json 里是 API Key 配置（不是 ChatGPT 官方登录）。切回官方账号会先备份再移除这份 API Key 凭据（提示里可撤销），切换后外部终端和客户端会要求登录 ChatGPT 账号。仍要切回官方？"
            : `${labelOf(agent)} 还没登录官方账号。切过去后外部终端和客户端会要求先登录。仍要切回官方？`;
      if (!(await confirmDialog(prompt))) return;
    }
    const acked = settings?.globalConflictAck ?? [];
    if (!acked.includes(agent)) {
      const conflict = await invoke<string | null>("set_global_conflict", { agent }).catch(() => null);
      if (conflict) {
        const ok = await confirmDialog(
          `${conflict}\n\n以后切换 ${labelOf(agent)} 不再问这一句。`,
          { confirmText: "切换，以后不再问" },
        );
        if (!ok) return;
        await updateSettings({ globalConflictAck: [...new Set([...acked, agent])] });
      }
    }
    const prevId = effectiveGlobalProfileId(
      settings?.activeGlobalProfiles?.[agent],
      driftByAgent[agent],
    );
    const prev = prevId && prevId !== p.id ? (profiles.find((x) => x.id === prevId) ?? null) : null;
    setGlobalBusy(p.id);
    try {
      const applied = await invoke<GlobalApplyResultDto>("apply_profile_global", { profileId: p.id, validate: false });
      await refreshGlobalBackups();
      await loadSettings();
      setDriftTick((t) => t + 1);
      void refreshOfficial(agent);
      setError(null);
      const name = p.accountType === "official" ? "官方账号" : `「${p.name}」`;
      // Codex 客户端要重启才读新的模型目录：装了客户端就在提示里给「重启客户端」（Mac / Windows）
      const codexClient =
        agent === "codex" && (IS_MAC || IS_WINDOWS)
          ? await invoke<{ clientId: string; installed: boolean }[]>("client_open_list")
              .then((l) => l.find((c) => c.clientId === "codex-desktop" && c.installed))
              .catch(() => undefined)
          : undefined;
      const actions = [
        ...(opts?.undoOf ? [] : [{ label: "撤销", onClick: () => void undoQuickGlobal(agent, prev) }]),
        ...(codexClient
          ? [
              {
                label: "重启 Codex 客户端",
                onClick: () =>
                  // 点按钮即确认；走正常退出，客户端有任务在跑时由它自己弹退出确认，这里不再加一层
                  void (async () => {
                    // 退出最多等 20 秒，期间转圈，结果提示按同一个 key 顶替它
                    const key = "codex-client-restart";
                    toast("正在重启 Codex 客户端…", "info", { key, busy: true });
                    try {
                      await invoke("client_restart", { clientId: "codex-desktop" });
                      toast("Codex 客户端已重新打开，新建的对话走新连接", "success", { key });
                    } catch (e) {
                      toast(String(e), "warning", { key });
                    }
                  })(),
              },
            ]
          : []),
      ];
      toast(
        `外部 ${labelOf(agent)} 已切到${name}${agent === "codex" ? "；Codex 客户端重启后生效" : "，新开的会话生效"}`,
        "success",
        actions.length ? { actions } : undefined,
      );
      // 只报 shell 确实导出了的变量或 Codex 混合 auth.json 提醒（不报每次都一样的项目级说明，那些在「写入 CLI 全局默认…」预览里看）
      const immediateOverrides = (applied.overrideNotes ?? []).filter(
        (n) => n.startsWith("你的 shell") || n.startsWith("~/.codex/auth.json"),
      );
      if (immediateOverrides.length) toast(immediateOverrides.join("；"), "warning");
      void invoke<ProfileValidationDto>("validate_global_profile", { profileId: p.id })
        .then((v) => {
          mirrorValidation(p, v);
          rememberValidation(p.id, v);
          if (!v.ok)
            toast(`${name}已写入，但复检没通过`, "warning", {
              actions: [{ label: "查看", onClick: () => setValidationDialog({ profile: p, result: v, running: false }) }],
            });
        })
        .catch(() => {});
    } catch (e) {
      toast(`切换失败：${String(e)}`, "error");
    } finally {
      setGlobalBusy(null);
    }
  }

  /** 撤销一键切换：之前有 Mesa 写的全局连接就切回它（连「全局使用中」一起回来），没有就撤销上次写入 */
  async function undoQuickGlobal(agent: string, prev: Profile | null) {
    if (prev) {
      await quickApplyGlobal(prev, { undoOf: true });
      return;
    }
    try {
      await invoke<string[]>("restore_global_backup", { agent });
      await refreshGlobalBackups();
      await loadSettings();
      setDriftTick((t) => t + 1);
      void refreshOfficial(agent);
      toast(`已撤销 ${labelOf(agent)} 的全局写入`, "success");
    } catch (e) {
      toast(`撤销失败：${String(e)}`, "error");
    }
  }

  /** 「外部 CLI 文件已被改过」点开：Mesa 写的 vs 磁盘现在的 */
  const [driftView, setDriftView] = useState<{
    agent: string;
    profile: Profile;
    detail: GlobalDriftDetailDto | null;
    error: string | null;
  } | null>(null);
  async function openDriftView(p: Profile) {
    setDriftView({ agent: p.agent, profile: p, detail: null, error: null });
    try {
      const detail = await invoke<GlobalDriftDetailDto>("global_drift_detail", { agent: p.agent });
      setDriftView({ agent: p.agent, profile: p, detail, error: null });
    } catch (e) {
      setDriftView({ agent: p.agent, profile: p, detail: null, error: String(e) });
    }
  }
  async function keepExternalChanges(agent: string) {
    try {
      await invoke("forget_active_global", { agent });
      await loadSettings();
      setDriftTick((t) => t + 1);
      setDriftView(null);
      toast(`${labelOf(agent)} 的外部改动已保留，Mesa 不再把它记成全局默认`, "success");
    } catch (e) {
      toast(String(e), "error");
    }
  }

  /** 一键添加官方账号连接（名字后端固定「官方账号」，不需要网关、密钥） */
  async function addOfficialProfile(agent: string) {
    try {
      await saveOfficialProfile(null, {
        agent,
        name: "官方账号",
        accountType: "official",
        noAuth: false,
        protocol: null,
        baseUrl: null,
        models: [],
        extraEnv: {},
        apiKey: null,
      });
      toast(
        officialStatus[agent]?.connected
          ? `已添加 ${labelOf(agent)} 官方账号，点那一行的地球图标就能把外部 ${labelOf(agent)} 切回官方`
          : `已添加 ${labelOf(agent)} 官方账号；还没登录，先点组头的「官方登录」`,
        "success",
      );
    } catch (e) {
      toast(`添加失败：${String(e)}`, "error");
    }
  }

  /** 行内「设为全局」：能直接写的才给（官方账号只有能只改几行的 Agent 给，其余官方仍走 ⋯ 里的恢复初始） */
  function canQuickGlobal(p: Profile): boolean {
    if (p.noAuth || p.slotMissing) return false;
    if (p.accountType === "official") {
      // 独立隔离目录官方号（CLAUDE_CONFIG_DIR / CODEX_HOME）只在 Mesa 进程内生效，不写外部全局
      if (officialAccountModeOf(p) === "isolatedDir") return false;
      return officialGlobalIsPatch(p.agent);
    }
    if (p.agent === "agy") return false;
    return caps[p.agent]?.setGlobal.supported === true;
  }

  async function onApplyGlobal(p: Profile) {
    if (applyDialog || writePreview) return;
    if (
      p.accountType === "official" &&
      officialGlobalIsPatch(p.agent) &&
      officialStatus[p.agent]?.supported &&
      !officialStatus[p.agent]?.connected &&
      !(await confirmDialog(
        `${labelOf(p.agent)} 还没登录官方账号。切过去后外部终端和客户端会要求先登录。仍要切回官方？`,
      ))
    )
      return;
    setWritePreview({
      profile: p,
      loading: true,
      preview: null,
      error: null,
      conflict: null,
    });
    try {
      const [preview, conflict] = await Promise.all([
        invoke<GlobalWritePreviewDto>("preview_profile_global", {
          profileId: p.id,
        }),
        invoke<string | null>("set_global_conflict", { agent: p.agent }).catch(
          () => null,
        ),
      ]);
      setWritePreview({
        profile: p,
        loading: false,
        preview,
        error: null,
        conflict: conflict ?? null,
      });
    } catch (e) {
      setWritePreview({
        profile: p,
        loading: false,
        preview: null,
        error: String(e),
        conflict: null,
      });
    }
  }

  async function onValidate(p: Profile) {
    setValidationDialog({ profile: p, result: null, running: true });
    try {
      const result = await invoke<ProfileValidationDto>("validate_profile", {
        profileId: p.id,
      });
      mirrorValidation(p, result);
      rememberValidation(p.id, result);
      setValidationDialog({ profile: p, result, running: false });
      setError(null);
    } catch (e) {
      setValidationDialog(null);
      setError(String(e));
    }
  }

  async function onPreviewLaunchPlan(p: Profile) {
    try {
      const result = await invoke<LaunchPlanPreviewDto>("preview_launch_plan", { profileId: p.id, model: p.models[0] ?? null });
      setPreviewDialog({ profile: p, result });
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 恢复该 Agent 最近一个完整备份批次；恢复前先备份当前状态。 */
  async function onRestoreBackup(agentId: string) {
    if (
      !(await confirmDialog(
        `把 ${labelOf(agentId)} 的配置恢复到最近一次备份？\n\n现在的配置会先备份，可以再换回来。`,
      ))
    )
      return;
    try {
      const files = await invoke<string[]>("restore_global_backup", {
        agent: agentId,
      });
      await refreshGlobalBackups();
      // 恢复后全局内容不再是任何连接的快照，后端已清「全局生效」标记，重拉设置刷新徽标
      await loadSettings();
      setDriftTick((t) => t + 1);
      void refreshOfficial(agentId);
      await alertDialog(
        files.length
          ? `已恢复完整批次：\n${files.join("\n")}`
          : "没有可恢复的完整备份批次",
      );
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 恢复到「Mesa 首次写入前」的原始状态（永久快照，不参与批次轮换）。
      当前状态会先存成常规批次，恢复后想反悔可再点「撤销上次写入」 */
  async function onRestoreOriginal(agentId: string) {
    if (
      !(await confirmDialog(
        `把 ${labelOf(agentId)} 的全局配置恢复成 Mesa 改动之前的样子？\n\n反悔可以点「撤销上次写入」。`,
      ))
    )
      return;
    try {
      const files = await invoke<string[]>("restore_original_backup", {
        agent: agentId,
      });
      await refreshGlobalBackups();
      // 后端已清「全局生效」标记，重拉设置刷新徽标
      await loadSettings();
      await alertDialog(
        files.length
          ? `已恢复首次写入前的原始状态：\n${files.join("\n")}`
          : "首次写入前没有任何目标文件，已全部清除",
      );
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 导出网关+绑定 v2；含密钥须二次确认，文件权限 0600 */
  async function onExport() {
    try {
      const wantKeys = await confirmDialog(
        "导出是否包含密钥？包含时文件是明文，请只放在本机可信位置。点取消则导出不含密钥。",
      );
      let includeKeys = !!wantKeys;
      if (includeKeys) {
        const sure = await confirmDialog(
          "再确认一次：导出文件将写入明文密钥，并设为仅你可读。确定包含？",
          { danger: true, confirmText: "仍要包含密钥" },
        );
        if (!sure) return;
      }
      const path = await save({
        defaultPath: "ccode-gateways.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return;
      await invoke("export_gateways_v2", { path, includeKeys });
      setError(null);
      setNotice(
        `已导出：${path}${includeKeys ? "（含密钥，请妥善保管文件）" : "（不含密钥）"}`,
      );
    } catch (e) {
      setError(String(e));
    }
  }

  /** 导入 v2 网关包；失败再走旧 profiles 数组 */
  async function onImport() {
    try {
      const path = await open({
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return;
      try {
        const res = await invoke<ImportV2Result>("import_gateways_v2", { path });
        await loadAll();
        setError(null);
        const skip = res.skippedSlots.length
          ? `\n跳过 ${res.skippedSlots.length} 项：\n${res.skippedSlots.join("\n")}`
          : "";
        await alertDialog(`已导入 ${res.addedGateways} 个网关、${res.addedBindings} 条绑定${skip}`);
      } catch {
        const added = await invoke<number>("import_profiles", { path });
        await loadAll();
        setError(null);
        await alertDialog(`已导入 ${added} 个连接（旧格式，密钥需逐个补填）`);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  async function onDelete(p: Profile) {
    // 定时任务把 profile_id 当硬绑定（scheduler 里缺失即停、拒绝静默改投别的连接），
    // 解绑前必须把这些任务摊给用户看——否则只会在下次运行时炸在日志里。
    const affected = await invoke<ScheduleDto[]>("list_schedules")
      .then((all) => all.filter((s) => s.profileId === p.id))
      .catch(() => [] as ScheduleDto[]);
    const warn = scheduleWarnText(affected);
    // 删连接清点（W2b）：把「删了会怎样」说在事前——项目侧引用会被级联清理、
    // 目标回落项目默认、定时按上句 fail-loud。数不出来（命令失败）不拦删除。
    const usageWarn = await invoke<UnbindRefs>("profile_usage_refs", { id: p.id })
      .then((refs) => usageWarnText(refs))
      .catch(() => "");
    if (
      !(await confirmDialog(
        `解绑「${p.name}」？\n\n网关和密钥保留。${usageWarn}${warn}`,
        {
          danger: true,
        },
      ))
    )
      return;
    try {
      await removeProfile(p.id);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 复制到其他 agent（#14）：密钥在后端 0600 文件内直读直写，不经前端；成功后刷新列表并提示 */
  async function onCopyToAgent(p: Profile, targetAgent: string) {
    try {
      const created = await invoke<Profile>("copy_profile_to_agent", {
        profileId: p.id,
        targetAgent,
      });
      await loadAll();
      invoke("rebuild_tray").catch(() =>
        toast("连接已复制，但托盘菜单刷新失败", "warning"),
      );
      setNotice(`已复制连接到 ${labelOf(targetAgent)}：「${created.name}」`);
      setTimeout(() => setNotice(null), 4000);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  const [uninstalledNavOpen, setUninstalledNavOpen] = useState(false);
  const gwIssueCount = gateways.filter((g) => {
    const t = gatewayHealth(g).tone;
    return t === "err" || t === "warn";
  }).length;

  const q = search.trim().toLowerCase();
  const matchProfile = (p: Profile) =>
    !q || [p.name, p.baseUrl ?? "", ...p.models].join("\n").toLowerCase().includes(q);
  const orderedAgents = orderAgentIds(
    AGENTS.map((a) => a.id),
    groupOrder,
  ).map((id) => AGENTS.find((a) => a.id === id)!);
  // 实际画出来的组（搜索时没命中的组不画）：拖动排序只在这些组之间挪
  const shownAgents = orderedAgents.filter(
    (a) => !q || profiles.some((p) => p.agent === a.id && matchProfile(p)),
  );
  const shownIds: string[] = shownAgents.map((a) => a.id);
  // 右边实际看的：存下的选中项还在就用它；搜索把它筛掉了 / 第一次打开时，落到第一个有连接的 Agent
  const activePane =
    pane === "all" || pane === "image" || shownIds.includes(pane)
      ? pane
      : (shownAgents.find((a) => profiles.some((p) => p.agent === a.id && matchProfile(p)))?.id ??
        shownIds[0] ??
        "all");
  // 未安装且 0 连接的 CLI 默认折叠进底部「未安装 CLI」，不抢主视野
  const foldedUninstalledAgents = !q
    ? shownAgents.filter(
        (a) =>
          !agents.find((x) => x.id === a.id)?.binaryPath &&
          !profiles.some((p) => p.agent === a.id) &&
          activePane !== a.id,
      )
    : [];
  const foldedUninstalledIds = new Set(foldedUninstalledAgents.map((a) => a.id));
  const primaryNavAgents = shownAgents.filter((a) => !foldedUninstalledIds.has(a.id));
  const primaryNavIds = primaryNavAgents.map((a) => a.id);
  const paneAgents =
    activePane === "all"
      ? !q && !uninstalledNavOpen
        ? primaryNavAgents
        : shownAgents
      : shownAgents.filter((a) => a.id === activePane);
  const paneAgentIds = paneAgents.map((a) => a.id);
  const dupNameIds = duplicateNameIds(profiles);
  // 保存后的「要重启标签才生效」提示（仅当该 Agent 确有标签在跑）
  const [savedNote, setSavedNote] = useState<string | null>(null);
  // 「设为全局」进度/结果弹层：确认后立即弹出（写文件 + CLI 复检含网络检查要几秒到
  // 十几秒，没反馈像点了没反应）；非 null 期间禁止重入
  const [applyDialog, setApplyDialog] = useState<{
    profile: Profile;
    running: boolean;
    applied: GlobalApplyResultDto | null;
    error: string | null;
  } | null>(null);
  const [writePreview, setWritePreview] = useState<{
    profile: Profile;
    loading: boolean;
    preview: GlobalWritePreviewDto | null;
    error: string | null;
    conflict: string | null;
  } | null>(null);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const saveOfficialProfile = useAppStore((s) => s.saveProfile);
  const loadSettings = useAppStore((s) => s.loadSettings);
  // 托盘被 cc-switch 挡路后转来的请求：弹该连接的「设为全局」确认（挡路说明在确认框里）。
  // 连接还没加载完就等下一轮；profileId 为空只是跳到本页
  const trayGlobalReq = useAppStore((s) => s.trayGlobalReq);
  useEffect(() => {
    if (!trayGlobalReq) return;
    if (!trayGlobalReq.profileId) {
      useAppStore.getState().setTrayGlobalReq(null);
      return;
    }
    if (profiles.length === 0 && !connectionLoadError) return;
    useAppStore.getState().setTrayGlobalReq(null);
    const p = profiles.find((x) => x.id === trayGlobalReq.profileId);
    if (p) void onApplyGlobal(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trayGlobalReq, profiles, connectionLoadError]);

  /** 「新对话」：用这条连接开一段空白对话（与侧栏「新对话」同一落点），发一句话就能看出连接可不可用。
   *  不预先挡缺端点 / 缺密钥 / 已停用的连接——问题由输入框和启动提示如实说出来 */
  function openChatWith(profile: Profile) {
    void openChatWithProfile(profile);
  }

  const [externalDialogTarget, setExternalDialogTarget] = useState<ExternalTerminalTarget | null>(
    null,
  );

  function useExternalWith(profile: Profile, initialFullAccess?: boolean) {
    setExternalDialogTarget({
      kind: "new",
      profile,
      initialFullAccess,
    });
  }

  async function copyTerminalLaunchCommand(profile: Profile) {
    try {
      const useFullAccess = Boolean(settings?.externalTerminalFullAccess);
      const cmd = await invoke<string>("profile_terminal_command", {
        profileId: profile.id,
        fullAccess: useFullAccess,
      });
      await navigator.clipboard.writeText(cmd);
      toast(
        useFullAccess
          ? "已复制终端启动命令（含 --full-access 完全访问；运行时经 mesa_helper 现取密钥，不落明文）"
          : "已复制终端启动命令（运行时经 mesa_helper 现取密钥，不落明文；Mesa 关着也能在任意终端直接跑）",
        "success",
      );
    } catch (e) {
      await alertDialog(`复制失败：${String(e)}`);
    }
  }

  // 连接行「改作出图模型」：把这条连接里的出图模型设成出图模型，切到左栏「出图模型」
  const imageGenRef = useRef<HTMLElement | null>(null);
  const imageGenSetting = useAppStore((s) => `${s.settings?.imageGenGatewayId ?? ""}\u0001${s.settings?.imageGenModel ?? ""}`);
  const imageGenModelName = useAppStore((s) => s.settings?.imageGenModel ?? "");
  const imageGenVendor = vendorForModel(imageGenModelName);
  async function convertToImageGen(gatewayId: string, model: string) {
    try {
      await setImageGenModel(gatewayId, model);
      setNotice(`已把 ${model} 设为出图模型（左栏「出图模型」）。这条连接里没有能对话的模型，用不上了可以在 ⋯ 里删除`);
      selectPane("image");
    } catch (e) {
      setError(String(e));
    }
  }

  /** 行上「测试」：就地对这条连接用的协议槽 + 它的启动模型发一次基础请求（与网关库「测试」同一条命令，
   *  结果按槽 / 模型 / 地址密钥指纹存进网关，后端据此算出这条连接的「测试通过 / 测试失败」），不开网关库 */
  /** 官方账号行的「测试」（2026-10-28）：没有网关可测，就用这条连接无头发一句话（走 CLI 自己的登录），
   *  回复了算通过；失败的原因由后端 summarize_headless_error 收成一句（登录过期、个人账号被停用等）。
   *  会用一点官方额度，所以不自动跑，只在点了时测 */
  async function probeOfficialRow(profile: Profile) {
    if (rowProbe[profile.id]?.running) return;
    setRowProbe((cur) => ({ ...cur, [profile.id]: { running: true } }));
    try {
      const reply = await invoke<string>("ai_prompt", {
        profileId: profile.id,
        fnKey: null,
        prompt: "这是连接测试，请只回复两个字：收到",
      });
      const passed = { running: false as const, ok: true, message: reply.trim().slice(0, 40) };
      setRowProbe((cur) => ({ ...cur, [profile.id]: passed }));
      // 通过只亮一会儿，再回到「官方账号」（2026-10-28 用户）；失败一直留着等人处理。
      // 只撤这一次的结果：期间又点了重测（换成新对象）就不动
      window.setTimeout(() => {
        setRowProbe((cur) => {
          if (cur[profile.id] !== passed) return cur;
          const next = { ...cur };
          delete next[profile.id];
          return next;
        });
      }, 4000);
    } catch (e) {
      setRowProbe((cur) => ({
        ...cur,
        [profile.id]: { running: false, ok: false, message: String(e) },
      }));
    }
  }

  async function probeRow(profile: Profile) {
    if (profile.accountType === "official") return probeOfficialRow(profile);
    if (!profile.gatewayId || rowProbe[profile.id]?.running) return;
    setRowProbe((cur) => ({ ...cur, [profile.id]: { running: true } }));
    try {
      const dto = await invoke<GatewayProbeDto>("probe_gateway_slot", {
        gatewayId: profile.gatewayId,
        slot: slotForAgent(profile.agent, profile.protocol),
        model: profile.models[0] ?? null,
        basicOnly: true,
        baseUrl: null,
        apiKey: null,
        noAuth: null,
      });
      const failed = dto.checks.find((c) => c.status === "failed");
      setRowProbe((cur) => ({
        ...cur,
        [profile.id]: { running: false, ok: dto.ok, message: failed?.message ?? "" },
      }));
    } catch (e) {
      setRowProbe((cur) => ({
        ...cur,
        [profile.id]: { running: false, ok: false, message: String(e) },
      }));
    }
    // 测试结果已写进网关：重拉连接，让状态列换成后端算出的结论
    await loadAll().catch(() => {});
  }

  /** 连接行的就地修复：先刷新网关目录，再让后端重新计算绑定同步状态。
   * 不自动改写绑定模型——目录刷新可能新增大量模型，替换绑定仍由用户在编辑弹层确认。
   */
  async function refreshGatewayCatalog(profile: Profile) {
    if (!profile.gatewayId) return;
    setRowMenu(null);
    setError(null);
    setSyncingCatalogId(profile.id);
    try {
      const result = await invoke<FetchGatewayCatalogDto>("fetch_gateway_catalog", {
        gatewayId: profile.gatewayId,
        preferSlot: slotForAgent(profile.agent, profile.protocol),
      });
      await loadAll();
      const n = result.gateway.models.length;
      const cap = catalogCapabilityNote(n, result.capabilityMetadataCount);
      setNotice(
        `已刷新「${profile.name}」的模型目录 · ${n} 个模型${
          result.gateway.catalogFromSlot ? ` · ${result.gateway.catalogFromSlot} 槽` : ""
        }${cap ? `。${cap}` : ""}`,
      );
      setTimeout(() => setNotice(null), 5000);
    } catch (e) {
      setError(`模型目录刷新失败：${String(e)}`);
    } finally {
      setSyncingCatalogId(null);
    }
  }

  /** 停用/取消停用（settings.hiddenProfiles 整表覆盖；字段名沿用旧称不改存储）：
      软停用 = 不被自动路径挑中（启动栏预选/兜底、恢复会话、AI 功能回落），
      手动指定仍可用——启动栏下拉里沉到「已停用」分组可手选 */
  async function toggleHiddenProfile(profile: Profile) {
    const cur = new Set(settings?.hiddenProfiles ?? []);
    if (cur.has(profile.id)) cur.delete(profile.id);
    else cur.add(profile.id);
    await updateSettings({ hiddenProfiles: [...cur] });
  }

  /** 设为该 Agent 的默认配置（settings.defaultProfiles 整图覆盖；再点一次取消） */
  async function toggleDefaultProfile(profile: Profile) {
    const cur = { ...(settings?.defaultProfiles ?? {}) };
    if (cur[profile.agent] === profile.id) delete cur[profile.agent];
    else cur[profile.agent] = profile.id;
    await updateSettings({ defaultProfiles: cur });
  }
  const liveSessions = useAppStore((s) => s.liveSessions);
  const runningAgents = new Set(
    Object.keys(liveSessions).map((k) => k.split("\n")[0]),
  );

  return (
    // 2026-10-29 借鉴 Claude 设置页（连接页重做）：左边 Agent 栏（官方图标 + 连接数，可拖宽、可拖动排序、吸顶），右边只看选中的那家
    // （或「全部」九家连排、「出图模型」）；Agent 节不套卡，节标题粗体 + 细线，连接行名称在上、端点 · 模型灰字在下。
    // 页头与宽度维持原样（PageFrame wide）；搜索收成页头里的放大镜，点开才是输入框
    <>
      <PageFrame width="wide">
        <PageHeader
          title="连接"
          meta={`每个 Agent 绑哪个网关、用哪些模型 · ${profiles.length} 个连接`}
          actions={
            <>
              {searchOpen || search ? (
                <PaneSearch
                  inputRef={searchRef}
                  className="w-56"
                  value={search}
                  onChange={setSearch}
                  placeholder="搜索连接 / 端点 / 模型"
                  label="搜索连接"
                  onBlur={() => {
                    if (!search.trim()) setSearchOpen(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setSearch("");
                      setSearchOpen(false);
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setSearchOpen(true);
                    requestAnimationFrame(() => searchRef.current?.focus());
                  }}
                  title="搜索连接 / 端点 / 模型"
                  aria-label="搜索连接"
                  className="flex h-8 w-8 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
                >
                  <Search size={15} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setGwNew(false);
                  setGwBack(false);
                  setGwLib(true);
                }}
                title={
                  gwIssueCount > 0
                    ? `网关库（共 ${gateways.length} 个网关 · ${gwIssueCount} 个待处理）`
                    : `网关库（共 ${gateways.length} 个网关）`
                }
                className={`${secondaryActionClass} inline-flex items-center gap-1.5`}
              >
                <span>网关库</span>
                {gwIssueCount > 0 && (
                  <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                // 左栏正看着某家 Agent：默认就加这家的连接（2026-11-18 用户：原先一律落到 Claude Code）
                onClick={() =>
                  setModal({
                    initial: null,
                    presetAgent: activePane !== "all" && activePane !== "image" ? activePane : undefined,
                  })
                }
                className={`${primaryActionClass} gap-1`}
              >
                <Plus size={13} strokeWidth={2.2} aria-hidden="true" />
                <span>添加连接</span>
              </button>
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={Boolean(topMenu)}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setTopMenu({ x: rect.right, y: rect.bottom + 4 });
                }}
                title="更多连接操作"
                aria-label="更多连接操作"
                className="flex h-8 w-8 items-center justify-center rounded-md text-l2 hover:bg-hover hover:text-l1"
              >
                <MoreHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </>
          }
        />
      <PaneSplit>
        <PaneNav inline narrow="hide" storageKey="ccode.profiles.navWidth" label="调整 Agent 栏宽度" defaultWidth={216} minWidth={176} maxWidth={340}>
          <div className="pb-4">
            <div className="flex flex-col gap-0.5">
              <PaneNavItem
                icon={<LayoutList size={15} strokeWidth={1.8} aria-hidden="true" />}
                label="全部"
                count={<span className="tabular-nums">{profiles.filter(matchProfile).length}</span>}
                selected={activePane === "all"}
                onClick={() => selectPane("all")}
              />
            </div>
            <PaneNavGroup label="Agent" />
            {/* 按住上下拖调整 Agent 顺序；未安装且无连接的折叠进底部「未安装 CLI」，不抢主视野 */}
            <div data-agent-group-list className="flex flex-col gap-0.5">
              {primaryNavAgents.map((agent, navIndex) => {
                const det = agents.find((x) => x.id === agent.id);
                const installed = !!det?.binaryPath;
                const cliVer = installed ? formatCliVersion(det?.version) : null;
                const count = profiles.filter((p) => p.agent === agent.id && matchProfile(p)).length;
                const conflictNotice = conflictNoticeFor(agent.id);
                const conflicted = conflictNotice !== null;
                const navState = agentNavUpdateState({
                  agentLabel: agent.label,
                  installed,
                  updating: !!updating[agent.id],
                  cmdKind: cmdKind[agent.id],
                  result: updateResults[agent.id],
                  outdated: checkSaysOutdated(
                    updateInfo[agent.id],
                    agents.find((x) => x.id === agent.id)?.version,
                  ),
                  latest: updateInfo[agent.id]?.latest,
                });
                const navDrag = dragSortStyle("navgroups", agent.id, navIndex);
                return (
                  <div
                    key={agent.id}
                    data-agent-group={agent.id}
                    style={navDrag.style}
                    className={navDrag.cls}
                    onPointerDown={(e) =>
                      startDragSort(e, "navgroups", agent.id, "[data-agent-group-list]", "data-agent-group", (from, to) =>
                        commitGroupMove(primaryNavIds, from, to),
                      )
                    }
                  >
                    <PaneNavItem
                      icon={<AgentIcon agent={agent.id} label={agent.label} size={16} />}
                      label={
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate">{agent.label}</span>
                          {conflicted && (
                            <span
                              className="size-1.5 shrink-0 rounded-full bg-warn-text"
                              title={
                                conflictNotice?.kind === "mesa_global_api"
                                  ? `当前全局默认是 API 连接「${conflictNotice.activeGlobalApiName}」，在 Mesa 里启动官方账号会被拦下`
                                  : "有连接冲突：本地配置里的残留密钥会覆盖官方账号登录"
                              }
                            />
                          )}
                        </span>
                      }
                      count={
                        navState.kind === "running" ? (
                          <span
                            className="inline-flex items-center gap-1 text-l2"
                            title={navState.title}
                          >
                            <RefreshCw size={11} strokeWidth={2} className="animate-spin" aria-hidden="true" />
                            <span>{navState.label}</span>
                          </span>
                        ) : navState.kind === "done-ok" ? (
                          <span
                            className="inline-flex items-center gap-0.5 text-ok-text animate-pulse-brief"
                            title={navState.title}
                          >
                            <Check size={11} strokeWidth={2.2} aria-hidden="true" />
                            <span className="tabular-nums">
                              {navState.label} · {count}
                            </span>
                          </span>
                        ) : navState.kind === "done-err" ? (
                          <span
                            role="button"
                            className="inline-flex items-center gap-0.5 rounded-sm text-err-text hover:brightness-125 hover:underline"
                            title={navState.title}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              selectPane(agent.id);
                            }}
                          >
                            <X size={11} strokeWidth={2.2} aria-hidden="true" />
                            <span className="tabular-nums">
                              {navState.label}
                              {installed ? ` · ${count}` : ""}
                            </span>
                          </span>
                        ) : navState.kind === "uninstalled" ? (
                          "未安装"
                        ) : navState.kind === "outdated" ? (
                          <span className="inline-flex items-center gap-1">
                            <span
                              role="button"
                              className="inline-flex size-[18px] items-center justify-center rounded-full bg-cta-pill/55 text-cta-pill-text transition-colors hover:bg-cta-pill"
                              title={navState.title}
                              aria-label={navState.title}
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                selectPane(agent.id);
                                void onUpdate(agent.id);
                              }}
                            >
                              <ArrowUp size={11} strokeWidth={2.4} aria-hidden="true" />
                            </span>
                            <span className="min-w-[1rem] text-right tabular-nums">{count}</span>
                          </span>
                        ) : (
                          <span className="tabular-nums">{count}</span>
                        )
                      }
                      muted={!installed}
                      selected={activePane === agent.id}
                      title={`${installed ? `${agent.label}${cliVer ? ` ${cliVer}` : ""}：${count} 个连接；按住上下拖可调整顺序` : `${agent.label}（本机未安装）`}${caps[agent.id]?.tierNote ? `\n${caps[agent.id].tierNote}` : ""}`}
                      onClick={() => {
                        if (suppressHeaderClickRef.current) return;
                        selectPane(agent.id);
                      }}
                    />
                  </div>
                );
              })}
            </div>
            {foldedUninstalledAgents.length > 0 && (
              <div className="mt-1">
                <button
                  type="button"
                  onClick={() => setUninstalledNavOpen((v) => !v)}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-xs text-l4 hover:bg-hover hover:text-l2"
                >
                  <FoldMark open={uninstalledNavOpen} />
                  <span className="flex-1 text-left">未安装 CLI</span>
                  <span className="tabular-nums">{foldedUninstalledAgents.length}</span>
                </button>
                {uninstalledNavOpen && (
                  <div className="mt-0.5 flex flex-col gap-0.5">
                    {foldedUninstalledAgents.map((agent) => (
                      <PaneNavItem
                        key={agent.id}
                        icon={<AgentIcon agent={agent.id} label={agent.label} size={16} />}
                        label={agent.label}
                        count="未安装"
                        muted
                        selected={activePane === agent.id}
                        title={`${agent.label}（本机未安装）${caps[agent.id]?.tierNote ? `\n${caps[agent.id].tierNote}` : ""}`}
                        onClick={() => selectPane(agent.id)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
            <PaneNavGroup label="其他" />
            <PaneNavItem
              icon={
                // 选了出图模型就用这个模型厂商的图标（gpt-image → OpenAI…），没选或认不出给中性图片图标
                imageGenVendor ? (
                  <VendorIcon vendor={imageGenVendor} name={imageGenModelName} />
                ) : (
                  <ImageIcon size={15} strokeWidth={1.8} aria-hidden="true" />
                )
              }
              label="出图模型"
              title={imageGenModelName ? `出图模型：${imageGenModelName}` : "还没选出图模型"}
              selected={activePane === "image"}
              onClick={() => selectPane("image")}
            />
          </div>
        </PaneNav>
        <div className="min-w-0 flex-1">
        {/* 内容区窄于 48rem 时左栏藏起，换成这个下拉（拖动排序只在宽的时候有；「全部」里的节标题照旧能拖） */}
        <div className="max-w-72 @min-[48rem]/pane:hidden">
          <MenuSelect
            aria-label="选择 Agent"
            value={activePane}
            onChange={selectPane}
            options={[
              { value: "all", label: `全部 · ${profiles.filter(matchProfile).length}` },
              ...shownAgents.map((agent) => {
                const installed = !!agents.find((x) => x.id === agent.id)?.binaryPath;
                const count = profiles.filter((p) => p.agent === agent.id && matchProfile(p)).length;
                const st = agentNavUpdateState({
                  agentLabel: agent.label,
                  installed,
                  updating: !!updating[agent.id],
                  cmdKind: cmdKind[agent.id],
                  result: updateResults[agent.id],
                  outdated: checkSaysOutdated(
                    updateInfo[agent.id],
                    agents.find((x) => x.id === agent.id)?.version,
                  ),
                  latest: updateInfo[agent.id]?.latest,
                });
                const suffix =
                  st.kind === "running"
                    ? st.label
                    : st.kind === "done-ok" || st.kind === "done-err"
                      ? `${st.label} · ${count}`
                      : st.kind === "outdated"
                        ? `↑ · ${count}`
                        : st.kind === "uninstalled"
                          ? "未安装"
                          : String(count);
                return { value: agent.id, label: `${agent.label} · ${suffix}` };
              }),
              { value: "image", label: "出图模型" },
            ]}
          />
        </div>
        {/* 注入模式的核心规则：保存后有标签在跑才提示，与错误/通知统一落右栏顶部 */}
        {savedNote && (
          <NoticeBar tone="warn" className="mb-3" onDismiss={() => setSavedNote(null)}>
            {savedNote}
          </NoticeBar>
        )}
        {error && <NoticeBar tone="err" className="mt-4" onDismiss={() => setError(null)}>{error}</NoticeBar>}
        {/* npm 渠道不可用（无 Node.js）时的一键安装出口：渠道由依赖体检判定，
            渠道不允许（无 brew/winget）时保持纯文案不画按钮 */}
        {nodeInstallFor && (
          <div className="mt-2">
            {depCheck && canOneClickInstall("node", depCheck.channel) && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => void depInstall.install("node")}
                  disabled={depInstall.entries.node.running}
                  className={`${secondaryActionClass} text-xs`}
                >
                  {depInstall.entries.node.running
                    ? "安装中…"
                    : "一键安装 Node.js"}
                </button>
                {!depInstall.entries.node.running && (
                  <span className="text-xs text-l3">
                    装好后接着安装 {labelOf(nodeInstallFor)}
                  </span>
                )}
              </div>
            )}
            <DepInstallLog entry={depInstall.entries.node} />
          </div>
        )}
        {notice && <NoticeBar className="mt-4" onDismiss={() => setNotice(null)}>{notice}</NoticeBar>}

        {connectionLoadError && (
          <NoticeBar tone="warn" className="my-3">
            <span className="block font-medium text-l1">连接加载失败，已保留上次成功的数据</span>
            <span className="mt-0.5 block break-words text-l3">{connectionLoadError}</span>
            <button type="button" className="mt-1.5 text-link hover:underline" onClick={() => void retryConnections().catch(() => {})}>重新读取连接</button>
          </NoticeBar>
        )}

        {/* agent 分组：左栏选一家只画这一家；选「全部」九家连排（可折叠、可拖组头排序）。列标题行已去掉（2026-10-25 用户拍板） */}
        {activePane !== "image" && paneAgents.length === 0 && (
          <EmptyState
            title={q ? `没有匹配「${search.trim()}」的连接` : "还没有连接"}
            detail={q ? "换个关键词试试，或清除搜索查看全部 Agent。" : "先添加一条官方账号或 API 网关连接，即可开始对话。"}
            action={
              q ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setSearchOpen(false);
                  }}
                  className={secondaryActionClass}
                >
                  清除搜索
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setModal({ initial: null })}
                  className={`${primaryActionClass} gap-1`}
                >
                  <Plus size={13} strokeWidth={2.2} aria-hidden="true" />
                  添加连接
                </button>
              )
            }
          />
        )}
        <div data-agent-group-list>
          {paneAgents.map((agent) => {
            const groupIndex = paneAgentIds.indexOf(agent.id);
            const det = agents.find((a) => a.id === agent.id);
            const list = sortedProfilesOf(agent.id).filter(matchProfile);
            const listIds = list.map((p) => p.id);
            const allView = activePane === "all";
            // 只看一家时没有折叠（左栏就是切换）；「全部」里照旧能折叠
            const isCollapsed = allView && collapsedGroups.has(agent.id);
            const groupDrag = dragSortStyle("groups", agent.id, groupIndex);
            // 2026-10-29 起不套卡（借鉴 Claude 设置页）：节标题粗体 + 标题行下一根细线，节与节大留白；
            // 未安装的不降透明度（opacity<1 会改变 fixed 后代的包含块，悬浮层定位会错乱），节标题旁写「未安装」
            return (
              <section
                key={agent.id}
                data-agent-group={agent.id}
                style={groupDrag.style}
                className={`mt-6 first:mt-3 ${allView ? "mb-6" : ""} ${groupDrag.cls}`}
              >
                <div
                  className={`group relative flex min-h-11 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-hairline pb-2 ${
                    allView && !dragSort ? "cursor-grab" : ""
                  }`}
                  onPointerDown={(e) => {
                    if (!allView) return;
                    startDragSort(e, "groups", agent.id, "[data-agent-group-list]", "data-agent-group", (from, to) =>
                      commitGroupMove(paneAgentIds, from, to),
                    );
                  }}
                >
                  {/* 握把浮在左外侧、不占布局（只在「全部」里能拖组头） */}
                  {allView && (
                    <span
                      aria-hidden
                      title="按住组头上下拖，调整分组顺序"
                      className="pointer-events-none absolute inset-y-0 -left-4 flex w-3 items-center justify-center text-l4 opacity-0 transition-opacity group-hover:opacity-100"
                    >
                      <GripVertical size={14} strokeWidth={1.8} />
                    </span>
                  )}
                  {allView && (
                  <button
                    onClick={() => {
                      if (suppressHeaderClickRef.current) return;
                      // 更新/安装进行中禁止折叠，避免交互输入行（如 brew [y/n]）被隐藏
                      if (updating[agent.id] && !isCollapsed) return;
                      updateCollapsed((prev) => {
                        const next = new Set(prev);
                        if (next.has(agent.id)) next.delete(agent.id);
                        else next.add(agent.id);
                        return next;
                      });
                    }}
                    aria-label={isCollapsed ? "展开" : "收起"}
                    className="flex shrink-0 items-center justify-center rounded-md text-l4 hover:text-l1"
                  >
                    <FoldMark open={!isCollapsed} />
                  </button>
                  )}
                  <AgentIcon agent={agent.id} label={agent.label} size={18} />
                  {/* 比页名「连接」（text-lg）低一档，同技能页分组名（2026-10-30 用户） */}
                  <h2
                    className="text-base font-semibold text-l1"
                    title={
                      det?.binaryPath
                        ? `${agent.binary} ${det.version ?? ""}`.trim()
                        : undefined
                    }
                  >
                    {agent.label}
                  </h2>
                  {det?.binaryPath && (() => {
                    const cliVer = formatCliVersion(det.version);
                    return cliVer ? (
                      <span
                        className="shrink-0 font-mono text-xs tabular-nums text-l4"
                        title={`${agent.binary} ${det.version ?? ""}`.trim()}
                      >
                        {cliVer}
                      </span>
                    ) : null;
                  })()}
                  {/* 组头不写连接数（2026-10-28 用户拍板去掉）：展开就看得见，常驻只添噪 */}
                  {/* 连接冲突提升为组头琥珀胶囊（v3.93；2026-11-24 分档）：只有存在默认目录官方号、且并非
                      「进程级可覆盖三家自己设的 API 全局默认」时才亮；点击弹层列出具体文件/变量 */}
                  {(() => {
                    const notice = conflictNoticeFor(agent.id);
                    if (!notice) return null;
                    return (
                      <button
                        type="button"
                        onClick={(event) => {
                          const rect =
                            event.currentTarget.getBoundingClientRect();
                          setConflictPop({
                            x: rect.left,
                            y: rect.bottom + 4,
                            agentId: agent.id,
                          });
                        }}
                        title={
                          notice.kind === "mesa_global_api"
                            ? `当前全局默认是 API 连接「${notice.activeGlobalApiName}」，在 Mesa 里启动官方账号会受影响，点击查看明细`
                            : "本地配置文件中的残留密钥会覆盖官方账号登录，点击查看明细"
                        }
                        className="flex h-5 shrink-0 items-center gap-1 rounded-full bg-warn px-2 text-micro text-warn-text transition-[filter] hover:brightness-125"
                      >
                        ! {notice.conflicts.length} 项连接冲突
                      </button>
                    );
                  })()}
                  {!det?.binaryPath && (
                    <span className="text-xs text-l4">未安装</span>
                  )}
                  {/* 组头只报要处理的条数（2026-10-31）：行上不再写「测试通过」，有问题的得一眼看出有几条 */}
                  {(() => {
                    const n = list.filter((p) => {
                      if (profileIssues[p.id]) return true;
                      const probe = rowProbe[p.id];
                      if (probe && !probe.running && !probe.ok) return true;
                      if (
                        effectiveGlobalProfileId(
                          settings?.activeGlobalProfiles?.[p.agent],
                          driftByAgent[p.agent],
                        ) === p.id &&
                        driftByAgent[p.agent]?.status === "drifted"
                      )
                        return true;
                      if (p.models.length > 0 && p.models.every((m) => modelKind(m) !== "chat")) return true;
                      const gone =
                        p.accountType === "official"
                          ? []
                          : unsyncedModels(p.models, gateways.find((g) => g.id === p.gatewayId)?.models);
                      const st = profileStatusCell({ ...p, unsynced: gone });
                      return st?.tone === "err" || st?.tone === "warn";
                    }).length;
                    return n > 0 ? (
                      <span className="shrink-0 text-xs text-warn-text" title="这几条连接有问题要处理，看行尾的黄 / 红字">
                        {n} 条要处理
                      </span>
                    ) : null;
                  })()}
                  {officialStatus[agent.id]?.supported && det?.binaryPath && (
                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      <OfficialStatusChip
                        agentId={agent.id}
                        st={officialStatus[agent.id]}
                        onConnect={() => connectOfficial(agent.id)}
                      />
                      {(() => {
                        const ago = formatCheckedAgo(officialCheckedAt[agent.id]);
                        const busy = Boolean(officialRefreshing[agent.id]);
                        return (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void refreshOfficial(agent.id)}
                            title={ago ? `${ago}，点击重新检测官方账号状态` : "重新检测官方账号状态"}
                            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro text-l4 transition-colors hover:bg-hover hover:text-l2 disabled:opacity-50"
                          >
                            <RefreshCw size={10} className={busy ? "animate-spin" : ""} aria-hidden="true" />
                            {ago && <span>{ago}</span>}
                          </button>
                        );
                      })()}
                    </span>
                  )}
                  {/* 官方账号接入：还没有任何官方连接时一键加默认官方号；目录隔离的六家已有后继续提供「＋ 添加官方号」，Antigravity 写明只能登录一个 */}
                  {officialStatus[agent.id]?.supported &&
                    det?.binaryPath &&
                    (!profiles.some((p) => p.agent === agent.id && p.accountType === "official") ? (
                      <button
                        type="button"
                        onClick={() => void addOfficialProfile(agent.id)}
                        title={`添加一条「官方账号」连接：在 Mesa 里用 ${agent.label} 自己的登录启动，也能一键把外部 ${agent.label} 切回官方`}
                        className={`${ghostActionClass} gap-1`}
                      >
                        <Plus size={12} strokeWidth={2} aria-hidden="true" />
                        <span>官方账号</span>
                      </button>
                    ) : supportsMultiOfficial(agent.id) ? (
                      <button
                        type="button"
                        onClick={() => {
                          setAddOfficialName("");
                          setAddOfficialShareHome(true);
                          setAddOfficialModal(agent.id);
                        }}
                        title={`添加另一个 ${agent.label} 官方账号（独立隔离目录，支持多会话同时并发与满额换号接力）`}
                        className={`${ghostActionClass} gap-1`}
                      >
                        <Plus size={12} strokeWidth={2} aria-hidden="true" />
                        <span>添加官方号</span>
                      </button>
                    ) : agent.id === "agy" ? (
                      // agy 官方只有一个登录位、没有多账号功能；Mesa 不代管它的登录令牌（2026-12-01 红线），在这说明白免得以为按钮丢了
                      <span
                        className="shrink-0 text-xs text-l4"
                        title="Antigravity CLI 官方只支持登录一个账号，Mesa 不代管它的登录（Google 会封禁把 Antigravity 登录用在其他客户端的账号）。要换号，请在 Antigravity CLI 里输入 /logout 后重新登录。"
                      >
                        只能登录一个官方账号
                      </span>
                    ) : null)}
                  <div className="ml-auto flex items-center gap-1">
                    <button
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={groupMenu?.agentId === agent.id}
                      onClick={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        setGroupMenu({
                          x: rect.right,
                          y: rect.bottom + 4,
                          agentId: agent.id,
                        });
                      }}
                      aria-label={`${agent.label} 更多操作`}
                      title="更多操作（登录、配置文件、备份与排序）"
                      className="flex h-7 w-7 items-center justify-center rounded-md text-l2 hover:bg-hover hover:text-l1"
                    >
                      <MoreHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                    {(() => {
                      const info = updateInfo[agent.id];
                      const headerState = agentHeaderUpdateState({
                        installed: !!det?.binaryPath,
                        installedVersion: det?.version,
                        updating: !!updating[agent.id],
                        cmdKind: cmdKind[agent.id],
                        result: updateResults[agent.id],
                        info: info && {
                          latest: info.latest,
                          outdated: checkSaysOutdated(info, det?.version),
                        },
                        updateCheckReady,
                        confirmedVersion: confirmedLatest[agent.id],
                        tuiPrefill: interactiveUpdatePrefill(info),
                        upstreamNote: info ? upstreamNoteText(info) : null,
                        upstreamCommand: info ? upstreamCommand(info) : null,
                      });
                      if (headerState.kind === "install") {
                        return (
                          <button
                            onClick={() => onInstall(agent.id)}
                            disabled={headerState.running}
                            className={`${secondaryActionClass} px-2.5`}
                          >
                            {headerState.running ? (
                              <span className="inline-flex items-center gap-1.5">
                                <RefreshCw size={12} strokeWidth={2} className="animate-spin" aria-hidden="true" />
                                安装中…
                              </span>
                            ) : (
                              "安装"
                            )}
                          </button>
                        );
                      }
                      if (headerState.kind === "running") {
                        return (
                          <span className="inline-flex h-8 items-center gap-1.5 px-2 text-xs text-l2" role="status">
                            <RefreshCw size={12} strokeWidth={2} className="animate-spin" aria-hidden="true" />
                            <span>{headerState.label}</span>
                          </span>
                        );
                      }
                      if (headerState.kind === "done-ok") {
                        return (
                          <span
                            className="inline-flex h-8 items-center gap-1 px-2 text-xs text-ok-text animate-pulse-brief"
                            role="status"
                          >
                            <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                            <span>{headerState.label}</span>
                          </span>
                        );
                      }
                      if (headerState.kind === "upstream-lag") {
                        // brew 已最新但上游 npm 更高（渠道滞后边角场景）：收成一枚安静的 ⧉ 图标钮，点击复制渠道切换命令
                        return (
                          <button
                            type="button"
                            title={`${headerState.note}\n点击复制渠道切换命令：${headerState.command}\n含义：卸载 brew 版本并改装 npm 版本（之后更新走 npm 渠道，Mesa 自动按 npm 检查）`}
                            onClick={() =>
                              void navigator.clipboard.writeText(headerState.command)
                            }
                            aria-label="复制渠道切换命令"
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
                          >
                            <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        );
                      }
                      if (headerState.kind === "outdated") {
                        return (
                          <button
                            onClick={() => onUpdate(agent.id)}
                            title={
                              headerState.tuiPrefill
                                ? `有新版本 ${headerState.latest ?? ""}；交互式更新（${headerState.tuiPrefill}），将在终端中打开，需方向键选择`
                                : `有新版本 ${headerState.latest ?? ""}，点击更新`
                            }
                            className="flex h-7 items-center rounded-md border border-cta-pill-text/25 bg-cta-pill/55 px-2 text-xs font-medium text-cta-pill-text transition-colors hover:border-cta-pill-text/45 hover:bg-cta-pill"
                          >
                            新版
                          </button>
                        );
                      }
                      if (headerState.kind === "fallback-update") {
                        return (
                          <button
                            onClick={() => onUpdate(agent.id)}
                            title={
                              headerState.tuiPrefill
                                ? `交互式更新（${headerState.tuiPrefill}），将在终端中打开，需方向键选择`
                                : undefined
                            }
                            className="flex h-8 items-center rounded-sm px-2 text-xs text-l2 hover:bg-hover hover:text-l1"
                          >
                            {headerState.label}
                          </button>
                        );
                      }
                      return null;
                    })()}
                  </div>
                </div>

                {!isCollapsed && (
                  <div>
                    {/* 安装/更新进度与结果统一折叠面板（0fr↔1fr 平滑展开与 8s 自动收起，避免列表跳动） */}
                    <Collapse
                      open={Boolean(updating[agent.id] || updateResults[agent.id])}
                      className="mx-3 pt-2"
                    >
                      <div className="overflow-hidden rounded-lg ccode-well text-xs text-l2">
                        {updating[agent.id] ? (
                          <>
                            <UpdateProgressBar downloaded={0} total={null} className="rounded-none" />
                            <div className="flex items-center gap-2 px-3 py-2 text-l1">
                              <RefreshCw
                                size={13}
                                strokeWidth={2}
                                className="shrink-0 animate-spin text-l3"
                                aria-hidden="true"
                              />
                              <span className="font-medium">
                                {
                                  agentCardHeadline({
                                    agentLabel: agent.label,
                                    cmdKind: cmdKind[agent.id] ?? (det?.binaryPath ? "update" : "install"),
                                    installedVersion: det?.version,
                                    targetVersion: updateInfo[agent.id]?.latest,
                                  }).title
                                }
                              </span>
                            </div>
                            <pre
                              // callback ref：每次渲染都把滚动条钉在底部，实现跟随输出自动滚动
                              ref={(el) => {
                                if (el) el.scrollTop = el.scrollHeight;
                              }}
                              className="max-h-40 overflow-auto whitespace-pre-wrap break-all border-t border-hairline bg-canvas px-3 py-2 font-mono text-xs text-l2"
                            >
                              {collapseCarriageReturns(liveOutput[agent.id] ?? "") || "运行中，等待输出…"}
                            </pre>
                            {(() => {
                              // 120s 无新输出给提示；新块到达（时间戳刷新）或 run 结束（整块隐藏）自动消失
                              const last = lastChunkAtRef.current[agent.id];
                              const idleMin = last
                                ? Math.floor((Date.now() - last) / 60000)
                                : 0;
                              if (idleMin < 2) return null;
                              return (
                                <div className="border-t border-hairline bg-warn px-3 py-1.5 text-xs text-warn-text">
                                  已 {idleMin}{" "}
                                  分钟无新输出：可能是网络慢，或命令在等待输入（在下方输入行回答）。若持续异常可把当前内容发给开发者。
                                </div>
                              );
                            })()}
                            <div className="flex items-center gap-1.5 border-t border-hairline bg-canvas px-3 py-1.5">
                              <span className="font-mono text-xs text-l4">
                                &gt;
                              </span>
                              <input
                                value={cmdInput[agent.id] ?? ""}
                                onChange={(e) =>
                                  setCmdInput((prev) => ({
                                    ...prev,
                                    [agent.id]: e.target.value,
                                  }))
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter")
                                    void sendUpdaterInput(agent.id);
                                }}
                                placeholder="需要交互时在此输入（如 y），Enter 发送"
                                className="flex-1 bg-transparent font-mono text-xs text-l2 outline-none placeholder:text-l4"
                              />
                            </div>
                          </>
                        ) : (
                          (() => {
                            const r =
                              updateResults[agent.id] ??
                              lastUpdateResultsRef.current[agent.id];
                            if (!r) return null;
                            const head = agentCardHeadline({
                              agentLabel: agent.label,
                              cmdKind: cmdKind[agent.id] ?? "update",
                              result: r,
                            });
                            const hint = r.ok
                              ? null
                              : diagnose(r.output, r.method, IS_WINDOWS_UA);
                            return (
                              <>
                                <div className="flex items-center gap-2 px-3 py-2">
                                  {r.ok ? (
                                    <CircleCheck
                                      size={14}
                                      strokeWidth={1.9}
                                      className="shrink-0 text-ok-text"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <CircleX
                                      size={14}
                                      strokeWidth={1.9}
                                      className="shrink-0 text-err-text"
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span
                                    className={
                                      r.ok
                                        ? "font-medium text-l1"
                                        : "font-medium text-err-text"
                                    }
                                  >
                                    {head.title}
                                  </span>
                                  <button
                                    type="button"
                                    aria-label="收起更新提示"
                                    onClick={() => dismissUpdateResult(agent.id)}
                                    className="ml-auto flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 hover:bg-hover hover:text-l1"
                                  >
                                    <X size={13} strokeWidth={1.8} aria-hidden="true" />
                                  </button>
                                </div>
                                {r.output && (
                                  <details
                                    open={!r.ok}
                                    className="border-t border-hairline px-3 py-1.5"
                                  >
                                    <summary className="cursor-pointer list-none select-none text-l3 hover:text-l2">
                                      查看输出详情
                                    </summary>
                                    <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-canvas p-2 font-mono text-l2">
                                      {r.output}
                                    </pre>
                                  </details>
                                )}
                                {hint && (
                                  <p className="flex items-start gap-1.5 border-t border-hairline px-3 py-1.5 text-xs text-l3">
                                    <Info size={13} strokeWidth={1.8} aria-hidden="true" className="mt-0.5 shrink-0 text-l4" />
                                    <span>建议：{hint}</span>
                                  </p>
                                )}
                              </>
                            );
                          })()
                        )}
                      </div>
                    </Collapse>
                    {agent.id === "codex" && codexContinuity && (() => {
                      const c = codexContinuity;
                      const broken = c.missingProviderThreads + c.missingModelThreads;
                      if (broken === 0 && c.plaintextBlocks === 0) return null;
                      const parts = [
                        c.missingProviderThreads > 0 ? `${c.missingProviderThreads} 条缺渠道定义` : null,
                        c.missingModelThreads > 0 ? `${c.missingModelThreads} 条的模型不在模型目录里` : null,
                      ].filter(Boolean);
                      const text =
                        broken > 0
                          ? `Codex 客户端里有 ${broken} 条对话接不上（${parts.join("、")}）。补齐只加不删、不改默认连接，写前备份；重启客户端后生效。${
                              c.plaintextBlocks > 0 ? `顺带把 ${c.plaintextBlocks} 个渠道里的明文密钥改成用时从 Mesa 取。` : ""
                            }`
                          : `Codex 配置里有 ${c.plaintextBlocks} 个 Mesa 写下的渠道还存着明文密钥。补齐后改成用时从 Mesa 取，配置文件里不再留密钥。`;
                      const helperBlocked = codexContinuityHelperBlocked(c);
                      return (
                        <div className="mx-3 mt-2 flex items-start gap-3 rounded-md border border-hairline bg-canvas/55 p-2.5 text-xs text-l2">
                          <p className="min-w-0 flex-1">{text}</p>
                          <button
                            type="button"
                            disabled={continuityBusy || helperBlocked}
                            title={helperBlocked ? "找不到 Mesa 随包的取密钥小程序（开发版先完整构建一次）" : undefined}
                            onClick={() => void fixCodexContinuity()}
                            className="shrink-0 rounded-md border border-field px-2 py-0.5 text-xs text-l1 transition-colors hover:bg-hover disabled:opacity-50 disabled:hover:bg-transparent"
                          >
                            {continuityBusy ? "补齐中…" : "补齐"}
                          </button>
                        </div>
                      );
                    })()}

                    {list.length === 0 ? (
                      <div className="flex items-center justify-between border-b border-hairline px-1 py-3.5 text-xs text-l3">
                        <span>还没有连接</span>
                        <button
                          type="button"
                          onClick={() => setModal({ initial: null, presetAgent: agent.id })}
                          className={`${ghostActionClass} gap-1`}
                        >
                          <Plus size={12} strokeWidth={2} aria-hidden="true" />
                          <span>为 {agent.label} 添加</span>
                        </button>
                      </div>
                    ) : (
                      // 行间极细分割线（hairline）替代卡片间距：整列垂直严格对齐，视觉节奏与官方账号行一致
                      // 列表宽于 60rem 时「端点 · 模型」挪成名字右边的一列（宽屏不再左右两头空一大截），窄了折回名字下面
                      <ul data-profile-list className="@container/rows divide-y divide-hairline border-b border-hairline">
                        {list.map((profile, rowIndex) => {
                          const hidden = (
                            settings?.hiddenProfiles ?? []
                          ).includes(profile.id);
                          const isDefault =
                            settings?.defaultProfiles?.[profile.agent] ===
                            profile.id;
                          const isGlobal =
                            effectiveGlobalProfileId(
                              settings?.activeGlobalProfiles?.[profile.agent],
                              driftByAgent[profile.agent],
                            ) === profile.id;
                          // 行上不写时间（2026-10-31 用户）：上次使用只进名字悬停
                          const lastUsedTip = profile.lastUsedAt ? `上次使用 ${absTime(profile.lastUsedAt)}` : "还没用过";
                          const drifted = isGlobal && driftByAgent[profile.agent]?.status === "drifted";
                          const switchedExternally =
                            isGlobal && !drifted && Boolean(driftByAgent[profile.agent]?.switchedExternally);
                          const gw = profile.gatewayId ? gateways.find((g) => g.id === profile.gatewayId) : undefined;
                          const gwHealth = gw ? gatewayHealth(gw) : null;
                          // 绑定了、但网关目录里已经没有的模型：状态列点名，模型列划掉
                          const goneModels =
                            profile.accountType === "official"
                              ? []
                              : unsyncedModels(
                                  profile.models,
                                  gw?.models,
                                );
                          const status = profileStatusCell({ ...profile, unsynced: goneModels });
                          const officialMode = officialAccountModeOf(profile);
                          const officialBindSt =
                            profile.accountType === "official"
                              ? (officialBindings[profile.agent]?.find((x) => x.bindingId === profile.id) ?? null)
                              : null;
                          const officialConnected =
                            profile.accountType === "official"
                              ? (officialBindSt ? officialBindSt.connected : Boolean(officialStatus[profile.agent]?.connected))
                              : false;
                          const officialPlan =
                            officialBindSt?.plan ??
                            (officialMode === "default" && officialStatus[profile.agent]?.connected
                              ? (officialStatus[profile.agent]?.plan ?? null)
                              : null);
                          // 邮箱不常驻，只在悬停或独立多号提示时给
                          const officialEmail =
                            officialBindSt?.email ??
                            profile.officialRef?.accountHint ??
                            (officialMode === "default" && officialStatus[profile.agent]?.connected
                              ? (officialStatus[profile.agent]?.email ?? null)
                              : null);
                          const imageOnly =
                            profile.models.length > 0 && profile.models.every((m) => modelKind(m) !== "chat");
                          const imageGenPick = imageOnly ? (profile.models.find(isImageGenModel) ?? null) : null;
                          // 已经是出图模型了：不再给按钮，状态改说「已作出图模型」
                          const imageGenDone =
                            imageGenPick !== null && imageGenSetting === `${profile.gatewayId ?? ""}\u0001${imageGenPick}`;
                          // 同组重名：补首个模型名区分（只改显示，不动名字）
                          const nameSuffix =
                            dupNameIds.has(profile.id) && profile.models[0]
                              ? profile.models[0]
                              : null;
                          const rowDrag = dragSortStyle(agent.id, profile.id, rowIndex);
                          return (
                          <li
                            key={profile.id}
                            data-profile-row={profile.id}
                            style={rowDrag.style}
                            // 组内排序：行上空白处按住上下拖（按钮、链接照常点）；键盘走行尾 ⋯ 的上移 / 下移
                            onPointerDown={(e) => {
                              if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) return;
                              startDragSort(e, agent.id, profile.id, "[data-profile-list]", "data-profile-row", (from, to) =>
                                commitProfileMove(agent.id, listIds, from, to),
                              );
                            }}
                            // 点整行空白处 = 编辑（网关库同口径）；拖过之后的那次点击已被 startDragSort 吞掉，选中文字时不打开
                            onClick={(e) => {
                              if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) return;
                              if (window.getSelection()?.toString()) return;
                              setModal({ initial: profile });
                            }}
                            className={`group relative cursor-pointer ${PROFILE_ROW_GRID} ${
                              rowDrag.dragging ? "" : "transition-colors"
                            } ${
                              // 拖着走的那行：实底浮起，免得透出底下让位的行
                              rowDrag.dragging
                                ? "bg-raised shadow-md"
                                : // 全局使用中的那条：极轻 4% 淡强调底 + 70% 柔化左缘细条，清晰辨识当前生效又不喧宾夺主
                                  isGlobal
                                  ? "bg-[color-mix(in_oklab,var(--color-cta)_4.5%,transparent)] shadow-[inset_2px_0_0_color-mix(in_oklab,var(--color-cta)_70%,transparent)] hover:bg-[color-mix(in_oklab,var(--color-cta)_7%,transparent)]"
                                  : "hover:bg-hover/60"
                            } ${rowDrag.cls}`}
                          >
                            {/* 握把浮在左内边距里、不占布局，悬停才露出 */}
                            {list.length > 1 && (
                              <span
                                aria-hidden
                                title="按住行上空白处上下拖，调整连接顺序"
                                className="pointer-events-none absolute inset-y-0 left-0.5 flex w-3 items-center justify-center text-l4 opacity-0 transition-opacity group-hover:opacity-100"
                              >
                                <GripVertical size={14} strokeWidth={1.8} />
                              </span>
                            )}
                            {/* 格子摆放：窄 = 图标 | 名称 / 端点 · 模型 / 说明（三行） | 状态 | 操作；宽 = 图标 | 名称 / 说明 | 端点 · 模型 | 状态 | 操作 */}
                            <span className="col-start-1 row-span-3 row-start-1 flex self-center">
                              <VendorIcon
                                vendor={
                                  profile.accountType === "official"
                                    ? vendorForOfficialAgent(profile.agent)
                                    : vendorForProfile(
                                        profile.baseUrl,
                                        gw,
                                      )
                                }
                                name={profile.name}
                              />
                            </span>
                              <span className="col-start-2 row-start-1 flex min-w-0 items-center gap-1.5">
                                <span
                                  className="truncate text-base font-medium text-l1"
                                  title={`${
                                    nameSuffix
                                      ? `${profile.name}（同一 Agent 下有同名连接，这里补上首个模型 ${nameSuffix} 区分；可在「编辑」里改名）`
                                      : profile.name
                                  }\n${lastUsedTip}`}
                                >
                                  {profile.name}
                                  {nameSuffix && (
                                    <span className="font-normal text-l3"> · {nameSuffix}</span>
                                  )}
                                </span>
                                {isDefault && (
                                  <StatusPill tone="accent" tip="Mesa 启动栏预选这份连接。只改启动栏，不写外部 CLI 文件。">默认</StatusPill>
                                )}
                                {/* 全局（2026-10-31 由操作列「全局使用中」挪来）：名字旁小签 + 整行淡强调底；外部改过变黄、点开看差异 */}
                                {isGlobal && (
                                  <button
                                    type="button"
                                    onClick={() => (drifted ? void openDriftView(profile) : undefined)}
                                    title={
                                      drifted
                                        ? `Mesa 写进去之后，外部又改过这份配置（${(driftByAgent[profile.agent]?.files ?? []).join("、") || "配置文件"}）。点开看改了哪里，可按 Mesa 重写或保留外部改动`
                                        : switchedExternally
                                          ? `在外部 ${labelOf(profile.agent)} 里切到了这条。如需按 Mesa 完整同步模型目录和辅助项，可在 ⋯ 里重新写入全局默认`
                                          : `外部 ${labelOf(profile.agent)}（系统终端${profile.agent === "codex" ? "、Codex 客户端" : ""}）现在用这条。要改回 Mesa 写的样子或撤销，在 ⋯ 里`
                                    }
                                    className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-px text-micro ${
                                      drifted
                                        ? "bg-warn text-warn-text hover:brightness-110"
                                        : "cursor-default bg-cta-pill/60 font-medium text-cta-pill-text"
                                    }`}
                                  >
                                    <span className={`size-1.5 shrink-0 rounded-full ${drifted ? "bg-warn-text" : "bg-cta"}`} aria-hidden="true" />
                                    {drifted ? "外部改过" : "全局"}
                                  </button>
                                )}
                                {profileIssues[profile.id] ? (
                                  <StatusPill tone="err" tip={profileIssues[profile.id].reason}>配置失效</StatusPill>
                                ) : hidden ? (
                                  <StatusPill tone="muted" tip="已停用：不会被恢复会话和 AI 功能自动挑中；启动栏下拉里沉到「已停用」分组，仍可手选">已停用</StatusPill>
                                ) : null}
                                {(() => {
                                  const lines = runtimeOverridesSummary(profile.agent, profile.runtimeOverrides);
                                  return lines.length > 0 ? (
                                    <StatusPill tone="muted" tip={lines.join("\n")}>自定义运行</StatusPill>
                                  ) : null;
                                })()}
                              </span>
                              {/* 第二行（宽屏中间列）：统一格式「端点或认证说明 ｜ 启动默认模型徽章 + 备选」，不夹带冗余网关名；端点栏宽窄屏都定宽，模型列左对齐、中间不加点 */}
                              <span className="col-start-2 row-start-2 mt-0.5 flex min-w-0 items-center gap-2 text-xs @min-[60rem]/rows:col-start-3 @min-[60rem]/rows:row-span-2 @min-[60rem]/rows:row-start-1 @min-[60rem]/rows:mt-0 @min-[60rem]/rows:self-center">
                                  <span
                                    className={`w-40 min-w-0 max-w-[44%] shrink-0 truncate @min-[60rem]/rows:max-w-none ${
                                      profile.accountType !== "official" && profile.baseUrl
                                        ? "font-mono text-micro text-l3"
                                        : "text-xs text-l3"
                                    }`}
                                    title={
                                      profile.accountType === "official"
                                        ? `${officialEmail ? `账号：${officialEmail}\n` : ""}${officialPlan ? `套餐：${officialPlan}\n` : ""}${profile.officialRef?.shareHome ? "共享主目录的技能与配置，仅单独保存这个账号的登录状态\n" : ""}官方账号登录（CLI 自身认证，不注入端点/密钥）`
                                        : `${gw ? `来源网关：${gw.name}\n` : ""}${profile.baseUrl ? displayHost(profile.baseUrl) : "使用 CLI 默认端点"}`
                                    }
                                  >
                                    {profile.accountType === "official"
                                      ? officialMode === "isolatedDir"
                                        ? officialConnected
                                          ? officialPlan
                                            ? `${profile.officialRef?.shareHome ? "共享配置" : "独立官方"} · ${officialPlan}`
                                            : profile.officialRef?.shareHome
                                              ? "共享配置 · 已登录"
                                              : "独立官方 · 已登录"
                                          : profile.officialRef?.shareHome
                                            ? "共享配置 · 未登录"
                                            : "独立官方 · 未登录"
                                        : officialPlan
                                          ? `官方 · ${officialPlan}`
                                          : "CLI 官方认证"
                                      : profile.baseUrl
                                        ? displayHost(profile.baseUrl)
                                        : "默认端点"}
                                  </span>
                                  <span
                                    className="flex min-w-0 items-center gap-1.5 overflow-hidden"
                                    title={
                                      profile.models.length > 0
                                        ? profile.models
                                            .map((m) =>
                                              profile.accountType === "official" ? officialModelLabel(profile.agent, m, officialAliases).text : m,
                                            )
                                            .join(" · ")
                                        : undefined
                                    }
                                  >
                                    {profile.models.length > 0 ? (
                                      <>
                                        {profile.models.slice(0, 2).map((m, i) => {
                                          const label =
                                            profile.accountType === "official"
                                              ? officialModelLabel(profile.agent, m, officialAliases)
                                              : { text: m, tip: m };
                                          return (
                                          <span
                                            key={m}
                                            className={`font-mono text-micro ${
                                              i === 0 ? "shrink-0" : "min-w-0 truncate"
                                            } ${
                                              goneModels.includes(m)
                                                ? "text-warn-text line-through"
                                                : i === 0
                                                  ? "rounded-md border border-hairline bg-inset px-1.5 py-0.5 text-l1"
                                                  : "text-l3"
                                            }`}
                                            title={
                                              goneModels.includes(m)
                                                ? `${m}：已不在网关的模型目录里，点「编辑」去掉或换一个`
                                                : i === 0
                                                  ? `${label.tip}（启动默认模型）`
                                                  : label.tip
                                            }
                                          >
                                            {label.text}
                                          </span>
                                          );
                                        })}
                                        {profile.models.length > 2 && (
                                          <span className="shrink-0 text-micro text-l3">
                                            +{profile.models.length - 2} 备选
                                          </span>
                                        )}
                                      </>
                                    ) : (
                                      <span
                                        className="rounded-md border border-hairline bg-inset px-1.5 py-0.5 text-micro text-l2"
                                        title={
                                          profile.accountType === "official"
                                            ? "这家 CLI 没有可读的官方模型名单，启动时用它自己的默认模型；要换在 CLI 里用 /model"
                                            : undefined
                                        }
                                      >
                                        {profile.accountType === "official" ? "CLI 默认" : "未指定模型"}
                                      </span>
                                    )}
                                  </span>
                              </span>
                            {/* 状态列：只说要人处理的例外（2026-10-31）。测试通过 / 未测试不写字，悬停出「测试」，点了就地测，
                                通过亮 3 秒收起、失败留着，点一下重测 */}
                            <span className="col-start-3 row-span-3 row-start-1 flex min-w-0 items-center self-center text-xs @min-[60rem]/rows:col-start-4">
                              {(() => {
                                // 名单里全是出图 / 视频等模型：这条连接对话不了（启动闸会拒），状态列直说
                                if (imageOnly) {
                                  return (
                                    <span
                                      className="flex min-w-0 items-center gap-1 text-warn-text"
                                      title={`${profile.models.join("、")} 不能用来和 Agent 对话。出图模型在左栏「出图模型」里配；点「改作出图模型」一步转过去`}
                                    >
                                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn-text" />
                                      <span className="truncate">{imageGenDone ? "已作出图模型" : "只有出图模型"}</span>
                                    </span>
                                  );
                                }
                                const local = rowProbe[profile.id];
                                // 官方账号：已登录、这家能无头调用（OpenCode 没有官方账号）才给测
                                const officialProbeable =
                                  profile.accountType === "official" && !!officialStatus[profile.agent]?.connected;
                                const probeable = canProbeProfile(profile) || officialProbeable;
                                if (local?.running) {
                                  return (
                                    <span className="flex items-center gap-1 text-l3" role="status">
                                      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-l3" />
                                      测试中…
                                    </span>
                                  );
                                }
                                // 后端算出结论优先；后端还认不出这次结果（比如被目录过期压住以外的情形）时用就地结果兜底
                                const localShown: ProfileStatus | null = local
                                  ? local.ok
                                    ? { text: "测试通过", tip: "刚才的连接测试通过", tone: "ok" }
                                    : { text: "测试失败", tip: "刚才的连接测试没通过", tone: "err" }
                                  : null;
                                // 官方账号的后端状态只是固定的「官方账号」：测过就以这次结果为准，否则它会把结果盖住
                                const shown: ProfileStatus | null =
                                  profile.accountType === "official" ? (localShown ?? status) : (status ?? localShown);
                                if (shown) {
                                  const why =
                                    local && !local.running && !local.ok && local.message
                                      ? `\n${local.message}`
                                      : "";
                                  const body = (
                                    <>
                                      {STATUS_TONE[shown.tone].dot && (
                                        <span
                                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_TONE[shown.tone].dot}`}
                                        />
                                      )}
                                      <span className="truncate">{shown.text}</span>
                                    </>
                                  );
                                  // 模型不在目录：重测清不掉，点一下直接打开编辑去改模型
                                  if (shown === status && shown.text === CONNECTION_STATUS_CAPTION.model_unsynced[0]) {
                                    return (
                                      <button
                                        type="button"
                                        onClick={() => setModal({ initial: profile })}
                                        title={shown.tip}
                                        className={`flex min-w-0 items-center gap-1 rounded-md px-1 -mx-1 hover:bg-hover ${STATUS_TONE[shown.tone].text}`}
                                      >
                                        {body}
                                      </button>
                                    );
                                  }
                                  return probeable ? (
                                    <button
                                      type="button"
                                      onClick={() => void probeRow(profile)}
                                      title={`${shown.tip}${why}\n${shown === localShown ? "点击重新测试" : "点击测试：用这个账号发一句话（会用一点额度）"}`}
                                      className={`flex min-w-0 items-center gap-1 rounded-md px-1 -mx-1 hover:bg-hover ${STATUS_TONE[shown.tone].text}`}
                                    >
                                      {body}
                                    </button>
                                  ) : (
                                    <span
                                      className={`flex min-w-0 items-center gap-1 ${STATUS_TONE[shown.tone].text}`}
                                      title={`${shown.tip}${why}`}
                                    >
                                      {body}
                                    </span>
                                  );
                                }
                                return null;
                              })()}
                            </span>
                            <span className="col-start-4 row-span-3 row-start-1 flex items-center justify-end gap-1 self-center whitespace-nowrap @min-[60rem]/rows:col-start-5">
                              {gw && gwHealth && (gwHealth.tone === "err" || gwHealth.tone === "warn") && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setGwFocus(gw.id);
                                    setGwBack(false);
                                    setGwNew(false);
                                    setGwLib(true);
                                  }}
                                  title={`所属网关「${gw.name}」${gwHealth.label}，点此打开网关修复`}
                                  className={rowActionClass}
                                >
                                  去网关修
                                </button>
                              )}
                              {imageGenPick && profile.gatewayId && !imageGenDone && (
                                <button
                                  type="button"
                                  className={rowActionClass}
                                  title={`把 ${imageGenPick} 设为出图模型（左栏「出图模型」），Agent 画图时用它；这条连接本身不动，用不上了可在 ⋯ 里删除`}
                                  onClick={() => void convertToImageGen(profile.gatewayId!, imageGenPick)}
                                >
                                  改作出图模型
                                </button>
                              )}
                              {showCatalogSyncAction(profile) && (
                                  <button
                                    type="button"
                                    className={rowActionClass}
                                    disabled={syncingCatalogId === profile.id}
                                    title="目录超过 7 天未刷新。绑定模型不在目录时请点编辑勾选，刷新清不掉。"
                                    onClick={() => void refreshGatewayCatalog(profile)}
                                  >
                                    {syncingCatalogId === profile.id ? "同步中…" : "同步目录"}
                                  </button>
                                )}
                                {/* 独立隔离官方号尚未登录时直接给「登录」钮；agy 未激活托管号给「设为当前」钮 */}
                                {profile.accountType === "official" &&
                                  officialMode === "isolatedDir" &&
                                  !officialConnected && (
                                    <button
                                      type="button"
                                      onClick={() => loginOfficialBinding(profile, officialBindSt)}
                                      title="在终端里使用该账号专属隔离目录完成登录"
                                      className={`${ghostActionClass} h-7 border border-field px-2 text-xs text-l2`}
                                    >
                                      去登录
                                    </button>
                                  )}
                                {/* 次要图标动作（测试 / 外部终端 / 设为全局）：opacity 淡显不占位跳动 */}
                                {(() => {
                                  if (imageOnly || rowProbe[profile.id]?.running) return null;
                                  const hasShownStatus =
                                    profile.accountType === "official"
                                      ? Boolean(rowProbe[profile.id] || status)
                                      : Boolean(status || rowProbe[profile.id]);
                                  if (hasShownStatus) return null;
                                  const officialProbeable =
                                    profile.accountType === "official" && officialConnected;
                                if (officialProbeable) {
                                  return (
                                    <button
                                      type="button"
                                      onClick={() => void probeRow(profile)}
                                      title="测试：用这条官方账号发一句话试试（走 CLI 自己的登录，会用一点官方额度）"
                                      aria-label={`测试官方账号：${labelOf(profile.agent)}`}
                                      className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1 ${hoverRevealClass}`}
                                    >
                                      <Activity size={14} strokeWidth={1.8} aria-hidden="true" />
                                    </button>
                                  );
                                }
                                return canProbeProfile(profile) ? (
                                  <button
                                    type="button"
                                    onClick={() => void probeRow(profile)}
                                    title={
                                      profile.connectionStatus === "ready"
                                        ? "测试：上次测试通过，点一下用它的启动模型再测一次"
                                        : "测试：用它的启动模型发一次请求，结果写在这里"
                                    }
                                    aria-label={`测试连接：${profile.name}`}
                                    className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1 ${hoverRevealClass}`}
                                  >
                                    <Activity size={14} strokeWidth={1.8} aria-hidden="true" />
                                  </button>
                                ) : null;
                              })()}
                              <button
                                type="button"
                                onClick={() => useExternalWith(profile)}
                                title={
                                  settings?.externalTerminalFullAccess
                                    ? "外部终端：选择工作文件夹与权限，在外部终端新开会话（当前默认完全访问）"
                                    : "外部终端：选择工作文件夹与权限，在外部终端新开会话"
                                }
                                aria-label={`外部终端打开：${profile.name}`}
                                className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1 ${hoverRevealClass}`}
                              >
                                <SquareArrowOutUpRight size={14} strokeWidth={1.8} aria-hidden="true" />
                              </button>
                              {!isGlobal && canQuickGlobal(profile) ? (
                                <button
                                  type="button"
                                  disabled={globalBusy !== null}
                                  onClick={() => void quickApplyGlobal(profile)}
                                  title={
                                    profile.accountType === "official"
                                      ? `设为全局：把外部 ${labelOf(profile.agent)} 切回官方账号（直接写，提示里可撤销）`
                                      : `设为全局：把外部 ${labelOf(profile.agent)} 切到这条连接（直接写，提示里可撤销）`
                                  }
                                  aria-label={`设为全局：${profile.name}`}
                                  className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50 ${
                                    globalBusy === profile.id ? "opacity-100" : hoverRevealClass
                                  }`}
                                >
                                  {globalBusy === profile.id ? (
                                    <RefreshCw size={14} strokeWidth={1.8} className="animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Globe size={14} strokeWidth={1.8} aria-hidden="true" />
                                  )}
                                </button>
                              ) : !isGlobal &&
                                profile.agent === "agy" &&
                                profile.accountType !== "official" &&
                                !profile.noAuth &&
                                !profile.slotMissing ? (
                                <button
                                  type="button"
                                  disabled
                                  title={AGY_API_GLOBAL_REASON}
                                  aria-label={`不可设为全局：${profile.name}`}
                                  className={`inline-flex h-7 w-7 cursor-not-allowed items-center justify-center rounded-md text-l4 opacity-40 ${hoverRevealClass}`}
                                >
                                  <Globe size={14} strokeWidth={1.8} aria-hidden="true" />
                                </button>
                              ) : null}
                              {/* 右缘常驻轻量操作，保证宽屏左中右视觉平衡且窄窗不藏幽灵占位 */}
                              <button
                                type="button"
                                onClick={() => openChatWith(profile)}
                                title="新对话：用这个连接开一段新对话，发一句话就能看出它能不能用"
                                aria-label={`新对话：${profile.name}`}
                                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
                              >
                                <NAV_ICONS.quickChat size={14} strokeWidth={1.8} aria-hidden="true" />
                                <span>新对话</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setModal({ initial: profile })}
                                className={ghostActionClass}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                onClick={(event) => {
                                  const rect =
                                    event.currentTarget.getBoundingClientRect();
                                  setRowMenu({
                                    x: rect.right,
                                    y: rect.bottom + 4,
                                    profile,
                                  });
                                }}
                                aria-label={`更多操作：${profile.name}`}
                                className="flex h-7 w-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                              >
                                <MoreHorizontal size={14} strokeWidth={1.8} aria-hidden="true" />
                              </button>
                            </span>
                          </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
        {activePane === "all" && !q && foldedUninstalledAgents.length > 0 && (
          <div className="my-4">
            <button
              type="button"
              onClick={() => setUninstalledNavOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-l4 hover:bg-hover hover:text-l2"
            >
              <FoldMark open={uninstalledNavOpen} />
              <span>
                {uninstalledNavOpen
                  ? "收起本机未安装的 CLI"
                  : `展开 ${foldedUninstalledAgents.length} 个未安装且无连接的 CLI（可一键安装）`}
              </span>
            </button>
          </div>
        )}
        {/* 出图模型（2026-10-24 用户「连接这里配置生图模型」）：不属于哪个 Agent 的对话连接，单独一块；
            长相与 Agent 分组一致、行与连接行同一网格（PROFILE_ROW_GRID）。编辑处只此一处，设置页只显示现状并跳过来 */}
        {(activePane === "image" || (activePane === "all" && !q)) && (
          <ImageGenPanel gridClass={PROFILE_ROW_GRID} sectionRef={imageGenRef} />
        )}
        </div>
      </PaneSplit>
      </PageFrame>
      {/* 连接冲突弹层：组头琥珀胶囊点出，列出具体文件/变量；只含文件名与变量名，密钥值不出后端 */}
      {conflictPop &&
        (() => {
          const st = officialStatus[conflictPop.agentId];
          const notice = conflictNoticeFor(conflictPop.agentId);
          if (!st || !notice) return null;
          const officialProfile =
            profiles.find((p) => p.id === notice.officialProfileId) ?? null;
          const canSwitchOfficialGlobal = Boolean(
            officialProfile && canQuickGlobal(officialProfile),
          );
          return (
            <div
              className="fixed inset-0 z-20"
              onClick={() => setConflictPop(null)}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute w-80 rounded-md border border-field ccode-float-surface p-3 text-xs"
                // 防出屏：往左/往上收（卡片 w-80 约 320px、高约 270px）
                style={{
                  left: Math.max(
                    8,
                    Math.min(conflictPop.x, window.innerWidth - 336),
                  ),
                  top: Math.max(
                    8,
                    Math.min(conflictPop.y, window.innerHeight - 280),
                  ),
                }}
              >
                <div className="mb-1.5 font-medium text-warn-text">
                  ! {notice.conflicts.length} 项连接冲突 ·{" "}
                  {labelOf(conflictPop.agentId)}
                </div>
                <ul className="space-y-1">
                  {notice.conflicts.map((c) => (
                    <li
                      key={c}
                      className="rounded-sm ccode-well px-1.5 py-1 font-mono text-l2"
                    >
                      {c}
                    </li>
                  ))}
                </ul>
                {notice.kind === "mesa_global_api" ? (
                  <>
                    <p className="mt-2 leading-5 text-l3">
                      当前全局默认是 API 连接「{notice.activeGlobalApiName}」，所以本地配置文件里写有这些键。
                      在 Mesa 里用官方账号启动会受它们影响而被拦下；平时只用 API 连接不受影响。
                    </p>
                    <p className="mt-1.5 leading-5 text-l3">
                      <span className="text-l2">只用 API 连接</span>：点「忽略」。
                      <span className="text-l2">要用官方账号</span>
                      {canSwitchOfficialGlobal
                        ? "：点「将官方账号设为全局」切回官方（只撤这几项，提示里可撤销）。"
                        : "：在配置文件里撤掉这些键后点状态行 ⟳ 重新检测。"}
                    </p>
                  </>
                ) : (
                  <>
                    <p className="mt-2 leading-5 text-l3">
                      {notice.mesaOverridesOfficial
                        ? "这些键只影响 Mesa 外直接敲命令：在 Mesa 里用官方账号启动时会临时盖掉它们，不受影响；外部终端会照它们走 API 计费。"
                        : "这些键会覆盖官方账号登录并产生 API 计费：在 Mesa 里用官方账号启动会被拦下，外部终端也会照它们走 API。平时用 API 连接不受影响。"}
                    </p>
                    <p className="mt-1.5 leading-5 text-l3">
                      <span className="text-l2">只用 API 连接</span>：点「忽略」。
                      <span className="text-l2">外部也要用官方账号</span>
                      {canSwitchOfficialGlobal
                        ? "：点「将官方账号设为全局」（只撤这几项，提示里可撤销），或点「备份后清理已识别项」，或自行编辑文件后点状态行 ⟳ 重新检测。"
                        : "：点「备份后清理已识别项」，或自行编辑文件后点状态行 ⟳ 重新检测。"}
                    </p>
                  </>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {canSwitchOfficialGlobal && officialProfile && (
                    <button
                      type="button"
                      disabled={globalBusy !== null}
                      className="rounded-sm border border-warn-bd bg-warn px-2 py-1 text-xs text-warn-text hover:brightness-110 disabled:opacity-50"
                      onClick={() => {
                        setConflictPop(null);
                        void quickApplyGlobal(officialProfile);
                      }}
                    >
                      将官方账号设为全局
                    </button>
                  )}
                  {notice.kind === "residual" && st.cleanupSupported && (
                    <button
                      type="button"
                      className={
                        canSwitchOfficialGlobal
                          ? "rounded-sm border border-field px-2 py-1 text-xs text-l2 hover:bg-hover hover:text-l1"
                          : "rounded-sm border border-warn-bd bg-warn px-2 py-1 text-xs text-warn-text hover:brightness-110"
                      }
                      onClick={() => void clearAccountConflicts(conflictPop.agentId)}
                    >
                      备份后清理已识别项
                    </button>
                  )}
                  <button
                    type="button"
                    className="rounded-sm px-2 py-1 text-xs text-l3 hover:bg-hover hover:text-l1"
                    title="只隐藏这条提醒；官方账号启动拦截仍生效，残留项有变化时提醒自动回来"
                    onClick={() => dismissConflicts(conflictPop.agentId, [...notice.conflicts])}
                  >
                    忽略
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
      {gwLib && (
        <GatewayLibrary
          key={gwOpenToken}
          animate={!gwBack}
          hidden={!visible}
          initialId={gwFocus}
          initialNew={gwNew}
          onClose={() => {
            setGwLib(false);
            setGwBack(false);
            setGwFocus(null);
            setGwNew(false);
            // 网关可能改过地址 / 密钥 / 重测过：行上就地结果作废，以后端重算为准
            setRowProbe({});
          }}
          onAddConnection={(id) => {
            setGwLib(false);
            setGwNew(false);
            setModal({ initial: null, presetGatewayId: id, backToGateway: id });
          }}
          onEditProfile={(p) => {
            setGwLib(false);
            setGwNew(false);
            setModal({ initial: p, backToGateway: p.gatewayId ?? undefined });
          }}
        />
      )}
      {modal && (
        <ProfileModal
          key={modal.initial?.id ?? `new-${modal.presetGatewayId ?? ""}-${modal.presetAgent ?? ""}`}
          initial={modal.initial}
          backLabel={modal.backToGateway ? "返回网关库" : "返回连接"}
          hidden={!visible}
          presetAgent={modal.presetAgent}
          presetGatewayId={modal.presetGatewayId}
          officialSupported={Object.fromEntries(
            Object.entries(officialStatus).map(([k, v]) => [k, v.supported]),
          )}
          officialStatusByAgent={officialStatus}
          onOfficialCreated={(agent, profile, needsLogin) => {
            void refreshOfficial(agent);
            if (needsLogin) {
              const det = agents.find((a) => a.id === agent);
              setLoginTarget({
                agentId: agent,
                agentLabel: labelOf(agent),
                bindingId: profile.id,
                accountName: profile.name,
                version: det?.version ?? null,
                connected: false,
              });
            }
          }}
          effectiveGlobalId={
            modal.initial
              ? effectiveGlobalProfileId(
                  settings?.activeGlobalProfiles?.[modal.initial.agent],
                  driftByAgent[modal.initial.agent],
                )
              : null
          }
          onClose={() => {
            // 从网关库进来的：回到库里刚才那个网关
            const back = modal.backToGateway;
            setModal(null);
            if (back) {
              setGwFocus(back);
              setGwOpenToken((t) => t + 1);
              // 回到上一层：不再播滑入
              setGwBack(true);
              setGwLib(true);
            }
          }}
          onOpenGateway={(id) => {
            setModal(null);
            setGwBack(false);
            setGwFocus(id);
            setGwNew(false);
            setGwLib(true);
          }}
          onSaved={(agent, name) => {
            // 注入模式：改动只对**新启动**的标签生效，已在跑的要重开
            if (runningAgents.has(agent))
              setSavedNote(
                `已保存「${name}」。这家 Agent 有对话正在运行——连接是在启动那一刻注入的，那几段要**停下再接着聊**才用上改动。`,
              );
          }}
        />
      )}
      {topMenu && (
        <ContextMenu
          x={topMenu.x}
          y={topMenu.y}
          alignRight
          onClose={() => setTopMenu(null)}
          items={[
            { label: "导入连接", icon: Import, onSelect: () => void onImport() },
            { label: "导出连接", icon: FileDown, onSelect: () => void onExport() },
            { separator: true },
            {
              icon: Database,
              // 名字固定、现况放行尾小字（2026-10-28 用户截图：长括号把菜单撑满、日期被截断）
              label: modelDbBusy ? "正在更新模型能力库…" : "更新模型能力库",
              hint: modelDbBusy
                ? undefined
                : modelDb?.downloaded
                  ? `${modelDb.models} 个${modelDb.downloadedAt ? ` · ${modelDb.downloadedAt.slice(5, 10)}` : ""}`
                  : `随包 ${modelDb?.bundledModels ?? 0} 个${
                      modelDb?.bundledAt ? ` · ${modelDb.bundledAt.slice(5, 10)}` : ""
                    }`,
              disabled: modelDbBusy,
              title:
                "各家模型的上下文、输出上限、看图、思考与官方定价的公共数据（models.dev 与 LiteLLM 合并，都连不上才用 OpenRouter；直连不通走设置里的出网代理）。启动时没下过或超过 14 天会自己更新，没下成时用安装包里带的那份。统计页费用估算随之更新（定价优先级：自定义定价 > 本库 > 内置价目）。点「获取模型」时也会沉淀该网关实测数据。",
              onSelect: () => void onModelDbDownload(),
            },
          ]}
        />
      )}
      {rowMenu && (
        <ContextMenu
          x={rowMenu.x}
          y={rowMenu.y}
          alignRight
          onClose={() => setRowMenu(null)}
          items={[
            // 组内排序：拖动的键盘 / 不方便拖时的替代
            ...(() => {
              const ids = sortedProfilesOf(rowMenu.profile.agent)
                .filter(matchProfile)
                .map((p) => p.id);
              const i = ids.indexOf(rowMenu.profile.id);
              if (ids.length < 2) return [];
              return [
                {
                  icon: ArrowUp,
                  label: "上移一位",
                  disabled: i <= 0,
                  onSelect: () => commitProfileMove(rowMenu.profile.agent, ids, i, i - 1),
                },
                {
                  icon: ArrowDown,
                  label: "下移一位",
                  disabled: i >= ids.length - 1,
                  onSelect: () => commitProfileMove(rowMenu.profile.agent, ids, i, i + 1),
                },
                { separator: true as const },
              ];
            })(),
            {
              label: "验证",
              icon: ShieldCheck,
              onSelect: () => void onValidate(rowMenu.profile),
            },
            {
              label: "启动前预览",
              icon: Eye,
              onSelect: () => void onPreviewLaunchPlan(rowMenu.profile),
            },
            {
              label: "在外部终端打开…",
              icon: SquareArrowOutUpRight,
              disabled: !!rowMenu.profile.slotMissing,
              title: "选择工作文件夹、启动模型与完全访问权限，在外部终端新开会话",
              onSelect: () => useExternalWith(rowMenu.profile),
            },
            {
              label: "复制终端启动命令",
              icon: Terminal,
              disabled: !!rowMenu.profile.slotMissing,
              title:
                "复制经 mesa_helper 现取密钥与会话级配置的命令（不含明文密钥）；不开 Mesa 也能在任意终端直接敲，或自己绑成 shell 别名",
              onSelect: () => void copyTerminalLaunchCommand(rowMenu.profile),
            },
            ...(rowMenu.profile.accountType !== "official" &&
            rowMenu.profile.gatewayId
              ? [
                  {
                    icon: RefreshCw,
                    label: "刷新网关模型目录",
                    title:
                      "重新获取该网关的模型目录；不会自动修改当前绑定的模型名单",
                    onSelect: () => void refreshGatewayCatalog(rowMenu.profile),
                  },
                ]
              : []),
            { separator: true },
            {
              // 「停用」的准确形态（软停用）：不动数据、不动启动行为，只让自动路径
              // （启动栏预选/兜底、恢复会话、AI 功能回落）不再挑中它；手动指定仍可用。
              // 真正的「禁用」在注入模式下无意义——配置只在启动那一刻生效，
              // 没被选中的配置本来就不产生任何作用
              icon: EyeOff,
              label: (settings?.hiddenProfiles ?? []).includes(rowMenu.profile.id)
                ? "取消停用"
                : "停用此连接",
              title:
                "不再被恢复会话和 AI 功能自动挑中；启动栏下拉里沉到「已停用」分组，仍可手选",
              onSelect: () => void toggleHiddenProfile(rowMenu.profile),
            },
            {
              // 用户要的「启用」其实是这个：注入模式没有全局激活态，
              // 能表达的是「这个 Agent 默认用哪套」（启动栏据此预选）
              icon: Star,
              label:
                settings?.defaultProfiles?.[rowMenu.profile.agent] ===
                rowMenu.profile.id
                  ? "取消 Mesa 启动默认"
                  : "设为 Mesa 启动默认",
              title: "只改 Mesa 新启动时的预选，不写外部 CLI 配置，也不改某个项目的默认",
              onSelect: () => void toggleDefaultProfile(rowMenu.profile),
            },
            {
              icon: CopyPlus,
              label: "复制到其他 Agent…",
              onSelect: () =>
                setCopyMenu({
                  x: rowMenu.x,
                  y: rowMenu.y,
                  profile: rowMenu.profile,
                }),
            },
            { separator: true },
            {
              icon: Globe,
              label:
                rowMenu.profile.accountType !== "official"
                  ? "写入 CLI 全局默认…"
                  : "写入 CLI 全局默认（切回官方）…",
              disabled:
                rowMenu.profile.noAuth ||
                !!rowMenu.profile.slotMissing ||
                (rowMenu.profile.accountType === "official"
                  ? officialAccountModeOf(rowMenu.profile) === "isolatedDir" ||
                    !officialGlobalIsPatch(rowMenu.profile.agent)
                  : rowMenu.profile.agent === "agy" ||
                    (caps[rowMenu.profile.agent] !== undefined &&
                      !caps[rowMenu.profile.agent].setGlobal.supported)),
              title:
                rowMenu.profile.accountType === "official"
                  ? officialAccountModeOf(rowMenu.profile) === "isolatedDir"
                    ? "独立隔离目录官方号仅在 Mesa 进程内生效，不写外部全局配置"
                    : officialGlobalIsPatch(rowMenu.profile.agent)
                    ? "只撤掉会盖过官方登录的端点、密钥和中转模型名，交回 CLI 自己的官方登录；别的配置不动（先预览）"
                    : "这家 CLI 暂不支持从 Mesa 写入全局默认"
                  : rowMenu.profile.slotMissing
                    ? "这个网关还没配该协议的端点"
                  : rowMenu.profile.noAuth
                    ? "无密钥连接不写入全局配置"
                  : rowMenu.profile.agent === "agy"
                    ? AGY_API_GLOBAL_REASON
                    : (caps[rowMenu.profile.agent]?.setGlobal.reason ??
                      "修改外部 CLI 的配置文件（先备份、失败自动回滚）。不改 Mesa 启动栏预选，也不改项目默认。已打开的进程需要新开才会读到。"),
              onSelect: () => void onApplyGlobal(rowMenu.profile),
            },
            ...(rowMenu.profile.accountType === "official" &&
            officialAccountModeOf(rowMenu.profile) === "isolatedDir"
              ? [
                  {
                    icon: LogIn,
                    label: "登录 / 重登此官方账号",
                    onSelect: () => {
                      const st =
                        officialBindings[rowMenu.profile.agent]?.find(
                          (x) => x.bindingId === rowMenu.profile.id,
                        ) ?? null;
                      loginOfficialBinding(rowMenu.profile, st);
                    },
                  },
                ]
              : []),
            { separator: true },
            {
              icon: Trash2,
              label: "解绑",
              danger: true,
              onSelect: () => void onDelete(rowMenu.profile),
            },
          ]}
        />
      )}
      {groupMenu && (
        <ContextMenu
          x={groupMenu.x}
          y={groupMenu.y}
          alignRight
          onClose={() => setGroupMenu(null)}
          items={[
            // 拖动排序的键盘 / 不方便拖时的替代
            {
              icon: ArrowUp,
              label: "上移一位",
              disabled: shownIds.indexOf(groupMenu.agentId) <= 0,
              onSelect: () => {
                const i = shownIds.indexOf(groupMenu.agentId);
                commitGroupMove(shownIds, i, i - 1);
              },
            },
            {
              icon: ArrowDown,
              label: "下移一位",
              disabled: shownIds.indexOf(groupMenu.agentId) >= shownIds.length - 1,
              onSelect: () => {
                const i = shownIds.indexOf(groupMenu.agentId);
                commitGroupMove(shownIds, i, i + 1);
              },
            },
            { separator: true },
            ...(officialStatus[groupMenu.agentId]?.supported
              ? [
                  {
                    icon: LogIn,
                    label: officialStatus[groupMenu.agentId].connected
                      ? "刷新官方账号"
                      : "登录官方账号",
                    onSelect: () =>
                      officialStatus[groupMenu.agentId].connected
                        ? void refreshOfficial(groupMenu.agentId)
                        : connectOfficial(groupMenu.agentId),
                  },
                ]
              : []),
            // Cursor 没有可编辑的全局配置（cli-config.json 里没有连接相关的内容，Mesa 不写）
            ...(groupMenu.agentId !== "cursor"
              ? [
                  {
                    icon: FileCode,
                    label: "编辑配置文件…",
                    title: "直接改这家 Agent 读的全局配置文件；密钥显示为占位，保存前自动备份",
                    onSelect: () => setConfigEditor(groupMenu.agentId),
                  },
                ]
              : []),
            {
              icon: Undo2,
              label: "撤销上次写入",
              disabled: !globalBackups[groupMenu.agentId],
              title: globalBackups[groupMenu.agentId]
                ? "回到最近一次写入（设为全局默认 / 在客户端打开时补写的渠道定义）前的状态；写了几遍就要撤销几遍。想彻底回到 Mesa 介入前的手工配置，用下面的「恢复初始状态」"
                : "还没有可撤销的写入",
              onSelect: () => void onRestoreBackup(groupMenu.agentId),
            },
            {
              icon: RotateCcw,
              label: "恢复初始状态",
              disabled: !originalBackups[groupMenu.agentId],
              title: originalBackups[groupMenu.agentId]
                ? "彻底回到 Mesa 首次写入前的原始配置（永久快照，连续多次写入也一次回到底）"
                : "还没有首次写入前的快照",
              onSelect: () => void onRestoreOriginal(groupMenu.agentId),
            },
          ]}
        />
      )}
      {configEditor && (
        <Suspense fallback={null}>
          <ConfigFileEditorDialog
            agentId={configEditor}
            agentLabel={labelOf(configEditor)}
            onClose={() => setConfigEditor(null)}
          />
        </Suspense>
      )}
      {copyMenu && (
        <ContextMenu
          x={copyMenu.x}
          y={copyMenu.y}
          onClose={() => setCopyMenu(null)}
          items={copyTargets(
            copyMenu.profile.agent,
            copyMenu.profile.protocol,
          ).map((t) => ({
            label: t.label,
            disabled: !t.compatible,
            title: t.reason,
            onSelect: () => void onCopyToAgent(copyMenu.profile, t.id),
          }))}
        />
      )}
      {driftView && (
        <GlobalDriftDialog
          agentLabel={labelOf(driftView.agent)}
          profile={driftView.profile}
          detail={driftView.detail}
          error={driftView.error}
          busy={globalBusy !== null}
          onClose={() => setDriftView(null)}
          onKeep={() => void keepExternalChanges(driftView.agent)}
          onRewrite={() => {
            const target = profiles.find((x) => x.id === driftView.detail?.profileId) ?? driftView.profile;
            setDriftView(null);
            void quickApplyGlobal(target, { undoOf: true });
          }}
        />
      )}
      {validationDialog && (
        <ValidationDialog
          profile={validationDialog.profile}
          result={validationDialog.result}
          running={validationDialog.running}
          onClose={() => {
            if (!validationDialog.running) setValidationDialog(null);
          }}
        />
      )}
      {previewDialog && (
        <PreviewDialog
          profile={previewDialog.profile}
          result={previewDialog.result}
          onClose={() => setPreviewDialog(null)}
        />
      )}
      {writePreview && (
        <GlobalWritePreviewDialog
          profile={writePreview.profile}
          loading={writePreview.loading}
          preview={writePreview.preview}
          error={writePreview.error}
          conflict={writePreview.conflict}
          onCancel={() => setWritePreview(null)}
          onConfirm={() => void runApplyGlobal(writePreview.profile)}
        />
      )}
      {applyDialog && (
        <GlobalApplyDialog
          profile={applyDialog.profile}
          running={applyDialog.running}
          applied={applyDialog.applied}
          error={applyDialog.error}
          onClose={() => {
            if (!applyDialog.running) setApplyDialog(null);
          }}
          onShowValidation={() => {
            // 「查看验证详情」：进度/结果层换三层验证层（同一份 validation 数据）
            if (applyDialog.applied) {
              setValidationDialog({
                profile: applyDialog.profile,
                result: applyDialog.applied.validation,
                running: false,
              });
            }
            setApplyDialog(null);
          }}
        />
      )}
      <Modal
        open={Boolean(addOfficialModal)}
        onClose={() => {
          if (!addOfficialBusy) setAddOfficialModal(null);
        }}
        dismissOnBackdrop={!addOfficialBusy}
        size="md"
        title={addOfficialModal ? `添加 ${labelOf(addOfficialModal)} 官方账号` : "添加官方账号"}
        description={
          addOfficialModal
            ? `Mesa 会为这个账号分配独立配置目录，不改动原本的默认登录；添加后可多会话并发使用${
                hasOfficialQuotaCard(addOfficialModal)
                  ? "，也可在用量页并排查看各号余量、满额时一键换号接力。"
                  : "，触发限额时也可一键换号接力。"
              }`
            : undefined
        }
        footer={
          addOfficialModal ? (
            <>
              <button
                type="button"
                disabled={addOfficialBusy}
                onClick={() => setAddOfficialModal(null)}
                className={secondaryActionClass}
              >
                取消
              </button>
              <button
                type="button"
                disabled={addOfficialBusy || !addOfficialName.trim()}
                onClick={() => void submitCreateIsolatedOfficial(addOfficialModal)}
                className={primaryActionClass}
              >
                {addOfficialBusy ? "创建中…" : "创建并开始登录"}
              </button>
            </>
          ) : undefined
        }
      >
        {addOfficialModal && (
          <div className="space-y-3 text-xs text-l2">
            <div>
              <label className="mb-1 block text-xs text-l3">账号备注名</label>
              <input
                type="text"
                autoFocus
                value={addOfficialName}
                onChange={(e) => setAddOfficialName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !addOfficialBusy && addOfficialName.trim()) {
                    void submitCreateIsolatedOfficial(addOfficialModal);
                  }
                }}
                placeholder={
                  addOfficialModal === "claude-code"
                    ? "例如：团队 Max / 个人 Pro"
                    : addOfficialModal === "codex"
                      ? "例如：工作 Plus / 备用 Pro"
                      : addOfficialModal === "grok"
                        ? "例如：SuperGrok 主号 / 备用号"
                        : addOfficialModal === "kimi"
                          ? "例如：个人 Allegretto / 备用号"
                          : addOfficialModal === "gemini"
                            ? "例如：个人 Google / 工作号"
                            : "例如：中国站 / 国际站"
                }
                className={fieldClass}
              />
            </div>
            <div className="rounded-lg ccode-well px-3 py-2.5">
              <Checkbox
                className="text-xs text-l1"
                checked={addOfficialShareHome}
                onChange={setAddOfficialShareHome}
                label="共享主目录的技能与配置（只隔离登录状态）"
              />
              <p className="mt-1 pl-5 text-micro leading-relaxed text-l3">
                开启后会把主目录里的技能、提示词与常规配置链入新账号，登录凭据仍完全分开；以后删除这个账号只解绑链接，绝不动主目录原文件。
              </p>
            </div>
            <p className="text-micro text-l4" title={`环境变量：${isolatedEnvVarOf(addOfficialModal)}`}>
              独立目录由 Mesa 自动隔离管理，不影响你在系统终端里的原默认账号。
            </p>
          </div>
        )}
      </Modal>
      <OfficialLoginModal
        target={loginTarget}
        onClose={() => setLoginTarget(null)}
        onCompleted={async (agentId) => {
          await loadAll();
          await refreshOfficial(agentId);
          setLoginTarget((cur) => {
            if (!cur || cur.agentId !== agentId) return cur;
            return { ...cur, connected: true };
          });
        }}
        onFallbackTerminal={openTerminalLoginFallback}
      />
      <ExternalTerminalDialog
        target={externalDialogTarget}
        onClose={() => setExternalDialogTarget(null)}
        onLaunched={({ fullAccess }) => {
          const name =
            externalDialogTarget?.kind === "new" ? externalDialogTarget.profile.name : "";
          if (name) {
            setNotice(
              fullAccess
                ? `已在外部终端启动「${name}」（完全访问）`
                : `已在外部终端启动「${name}」`,
            );
            setTimeout(() => setNotice(null), 4000);
          }
        }}
      />
    </>
  );
}
