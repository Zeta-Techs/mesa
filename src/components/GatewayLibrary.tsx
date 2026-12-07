import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { contextLabel } from "../model-caps-label";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store";
import { AGENTS } from "../types";
import { PROVIDER_PRESETS, type ProviderPreset } from "../presets";
import { vendorForGateway, vendorForSlots } from "../vendor-icon";
import VendorIcon from "./VendorIcon";
import AgentIcon from "./AgentIcon";
import { mergeGatewayCatalog } from "../gateway-catalog";
import { Checkbox, compactFieldClass, EmptyState, fieldClass, FoldMark, ghostActionClass, MenuSelect, primaryActionClass, quietActionClass, RowAction, rowActionClass, secondaryActionClass, NoticeBar, InlineNotice } from "./PageFrame";
import { Activity, Check, ChevronRight, RefreshCw, Trash2, Zap } from "lucide-react";
import PagePanel, { PAGE_PANEL_SLIDE_MS } from "./PagePanel";
import GatewayAutoConfig from "./GatewayAutoConfig";
import { gatewayHealth, gatewayMissingSlot, manualModelError, modelHasPolicy, probeHint, SLOT_LABEL } from "../connection-form";
import { planAutoConfig, roleModelsFor, rowModels } from "../gateway-autoconfig";
import { splitChatModels } from "../model-kinds";
import { parseReasoningEffort, reasoningEffortValue } from "../reasoning-effort";
import { confirmDialog } from "./ConfirmDialog";
import { toast } from "../toast";
import { scheduleWarnText, sumRefs, usageWarnText, type UnbindRefs } from "../unbind-impact";
import { policyFieldHint, policyFieldMode } from "../combo-field";
import {
  EMPTY_CAPS_FORM,
  capsFormFromOverride,
  capsFormIsEmpty,
  parseCapsOverrideForm,
  type CapsOverrideFormState,
  type TriState,
} from "../model-caps-override";
import { type GatewaySlotName } from "../gateway-slot";
import { groupModelsByVendor, visibleVendorGroups } from "../model-vendors";
import {
  applyFetchedCatalog,
  catalogFetchNotice,
  catalogFetchSlot,
  catalogSlotWalkOrder,
  effectiveSlotUrl,
  fetchModelsInvokeArgs,
  gatewayProbeModel,
  primaryProbeSlot,
  parseHeaderEnv,
  probeDtoToSummary,
  responsesSlotUrlWarning,
  zhipuOpenAiSlotBillingHint,
  slotsFollowMaster,
} from "../gateway-draft";
import { gatewayFilledSlots, gatewayHosts, gatewayPickerRows } from "../gateway-option";
import { gatewayHasWallet } from "../gateway-balance";
import type {
  ComboSurfaceDto,
  FetchGatewayCatalogDto,
  FetchModelsResultDto,
  Gateway,
  GatewayBalanceDto,
  GatewayInput,
  GatewayModel,
  GatewayProbeDto,
  ModelCapabilityDto,
  ModelCapsOverrideDto,
  Profile,
  ProtocolSlots,
  ScheduleDto,
  SlotProbeSummary,
} from "../types";

const SLOT_LABELS: { key: keyof ProtocolSlots; label: string }[] = [
  { key: "anthropic", label: "Anthropic" },
  { key: "openai", label: "OpenAI 兼容" },
  { key: "responses", label: "Responses（Codex）" },
  { key: "gemini", label: "Gemini" },
  { key: "cursor", label: "Cursor" },
];

function emptySlots(): ProtocolSlots {
  return { anthropic: "", openai: "", responses: "", gemini: "", cursor: "" };
}

function numOrNull(raw: string): number | null {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function probeSummaryText(sum: SlotProbeSummary | undefined): string {
  if (!sum || sum.lastOk == null) return "— 未测";
  if (sum.lastOk) {
    return sum.lastLatencyMs != null ? `✓ ${sum.lastLatencyMs}ms` : "✓";
  }
  return "✗ 失败";
}

/** 低频危险的文字钮：平时灰、悬停才红（点了还有确认框） */
const dangerGhostClass = ghostActionClass.replace("hover:text-l1", "hover:text-err-text");

/** 地址像本机 / 局域网端点（http 明文、localhost、私网 IP、.local）：只有这时才给「无密钥」勾选 */
function looksLocalEndpoint(raw: string): boolean {
  const url = raw.trim();
  if (!url) return false;
  if (/^http:\/\//i.test(url)) return true;
  const host = /^[a-z]+:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(url)?.[1]?.toLowerCase() ?? "";
  return (
    host === "localhost" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

/** 编辑网关页的分段标题：只用留白和字重分组，右侧可挂轻量说明 */
function GroupHeading({ children, meta }: { children: ReactNode; meta?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 pt-2">
      <h3 className="text-xs font-semibold tracking-wide text-l2">{children}</h3>
      {meta && <span className="text-micro text-l4">{meta}</span>}
    </div>
  );
}

function ModelClassFilter({
  ids,
  vendor,
  onVendor,
  filter,
  onFilter,
  trailing,
}: {
  ids: string[];
  vendor: string;
  onVendor: (vendor: string) => void;
  filter: string;
  onFilter: (value: string) => void;
  /** 筛选框右边的动作（网关库的「＋ 手填模型」） */
  trailing?: ReactNode;
}) {
  const groups = groupModelsByVendor(ids);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <input
          className={`${compactFieldClass} h-8 min-w-0 flex-1 px-2.5`}
          placeholder="筛选模型名…"
          value={filter}
          onChange={(e) => onFilter(e.target.value)}
        />
        {trailing}
      </div>
      {/* 厂商分组已按家合并（model-vendors.ts），胶囊直接换行铺开，不再套一个带滚动条的小框 */}
      {groups.length > 1 && (
        <div
          className="flex flex-wrap gap-1"
          role="radiogroup"
          aria-label="模型分类"
        >
          <button
            type="button"
            role="radio"
            aria-checked={vendor === "all"}
            className={`flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs ${
              vendor === "all" ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:bg-hover hover:text-l1"
            }`}
            onClick={() => onVendor("all")}
          >
            全部
            <span className="text-micro text-l4">{ids.length}</span>
          </button>
          {groups.map((group) => {
            const selected = vendor === group.vendor;
            return (
              <button
                key={group.vendor}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs ${
                  selected ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                }`}
                onClick={() => onVendor(group.vendor)}
              >
                {group.vendor}
                <span className="text-micro text-l4">{group.models.length}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function VendorModelSections({
  ids,
  vendor,
  filter,
  openVendors,
  onToggle,
  renderItem,
}: {
  ids: string[];
  vendor: string;
  filter: string;
  openVendors: ReadonlySet<string>;
  onToggle: (vendor: string) => void;
  renderItem: (id: string) => ReactNode;
}) {
  const groups = visibleVendorGroups(ids, vendor, filter);
  if (groups.length === 0) {
    return <p className="px-1 py-1 text-xs text-l3">没有匹配的模型</p>;
  }
  const searching = filter.trim() !== "";
  // 模型不多（≤20）时不折叠厂商组：原先默认全收起，设一个模型的参数要先点开组（2026-10-31）
  const foldVendors = vendor === "all" && groups.length > 1 && !searching && ids.length > 20;
  return (
    <div>
      {groups.map((group) => {
        const open = !foldVendors || openVendors.has(group.vendor);
        return (
          <div key={group.vendor}>
            {foldVendors && (
              <button
                type="button"
                className="flex min-h-7 w-full items-center gap-1.5 text-left text-xs font-medium text-l2 hover:text-l1"
                onClick={() => onToggle(group.vendor)}
              >
                <FoldMark open={open} />
                <span className="min-w-0 flex-1 truncate">{group.vendor}</span>
                <span className="text-micro text-l4">{group.models.length}</span>
              </button>
            )}
            {/* 折叠成厂商组时模型缩进一级，组名和模型名不再同一列（原先分不清哪行是组） */}
            {open && (
              <div className={foldVendors ? "pl-4" : undefined}>
                {group.models.map((id) => (
                  <Fragment key={id}>{renderItem(id)}</Fragment>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const REASONING_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

function ReasoningEffortPicker({
  value,
  disabled,
  onChange,
}: {
  value: string | null;
  disabled: boolean;
  onChange: (next: string | null) => void;
}) {
  const parsed = parseReasoningEffort(value);
  return (
    <div className="mt-0.5 space-y-1">
      <div className="flex flex-wrap gap-x-2 gap-y-1">
        {REASONING_LEVELS.map((level) => (
          <Checkbox
            key={level}
            checked={parsed.levels.includes(level)}
            disabled={disabled}
            label={<span className="font-mono text-micro">{level}</span>}
            onChange={(on) => {
              const levels = on
                ? [...parsed.levels, level]
                : parsed.levels.filter((item) => item !== level);
              const ordered = REASONING_LEVELS.filter((item) => levels.includes(item));
              const launch =
                parsed.launch && ordered.includes(parsed.launch)
                  ? parsed.launch
                  : ordered.includes("high")
                    ? "high"
                    : (ordered[0] ?? null);
              onChange(reasoningEffortValue(ordered, launch));
            }}
          />
        ))}
      </div>
      {parsed.levels.length > 1 && (
        <div className="text-micro text-l3">
          开场默认
          <span className="mt-0.5 block text-sm">
            <MenuSelect
              aria-label="开场默认思考档"
              disabled={disabled}
              value={parsed.launch ?? parsed.levels[0]}
              options={parsed.levels.map((level) => ({ value: level, label: level }))}
              onChange={(v) => onChange(reasoningEffortValue(parsed.levels, v))}
            />
          </span>
        </div>
      )}
      <p className="text-micro text-l3">勾选的档位可在会话里切换。开场只用其中一档。</p>
    </div>
  );
}

function catalogAge(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso.slice(0, 16).replace("T", " ");
  const days = Math.max(0, Math.floor((Date.now() - t) / 86400000));
  if (days === 0) return "今天获取";
  if (days === 1) return "1 天前获取";
  return `${days} 天前获取`;
}

export default function GatewayLibrary({
  onClose,
  initialId,
  initialNew,
  onAddConnection,
  onEditProfile,
  animate = true,
  hidden = false,
}: {
  onClose: () => void;
  /** 从连接返回网关库时重开不再播滑入 */
  animate?: boolean;
  /** 连接页切走了：面板藏起来，内容留着 */
  hidden?: boolean;
  initialId?: string | null;
  /** 打开即进「新建网关」表单（上手引导「打开网关库」） */
  initialNew?: boolean;
  /** 「＋ 为此网关添加连接」：打开预选好这个网关的添加连接弹层（2026-10-31 用户拍板：库内不再另有一套建连接表单） */
  onAddConnection?: (gatewayId: string) => void;
  /** 点已绑的连接：打开它的编辑弹层 */
  onEditProfile?: (profile: Profile) => void;
}) {
  const gateways = useAppStore((s) => s.gateways);
  const profiles = useAppStore((s) => s.profiles);
  const agents = useAppStore((s) => s.agents);
  const bindGateway = useAppStore((s) => s.bindGateway);
  const keyInputId = useId();
  const walletInputId = useId();
  const loadGateways = useAppStore((s) => s.loadGateways);
  const saveGateway = useAppStore((s) => s.saveGateway);
  const removeGateway = useAppStore((s) => s.removeGateway);
  const [editing, setEditing] = useState<Gateway | "new" | null>(null);
  const [probingListAll, setProbingListAll] = useState(false);
  const [newBindAgents, setNewBindAgents] = useState<string[]>([]);
  const [verifyingNew, setVerifyingNew] = useState(false);
  const [name, setName] = useState("");
  const [noAuth, setNoAuth] = useState(false);
  const [slots, setSlots] = useState<ProtocolSlots>(emptySlots());
  // Base URL 主输入：中转站九成情况五个协议槽同址。值为空的槽与「仍等于旧主值」的槽
  // 跟随主输入；手动改过的槽脱离跟随（镜像到改写为止的经典交互）
  const [masterUrl, setMasterUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [walletToken, setWalletToken] = useState("");
  const [walletUserId, setWalletUserId] = useState("");
  const [headerText, setHeaderText] = useState("");
  // 兼容选项（2026-10-28）：超时文本框留字符串，保存时再转数字
  const [compatTimeout, setCompatTimeout] = useState("");
  const [compatNoBetas, setCompatNoBetas] = useState(false);
  const [compatNoThinking, setCompatNoThinking] = useState(false);
  const [balanceMode, setBalanceMode] = useState<"" | "newapi" | "http">("");
  const [balanceUrl, setBalanceUrl] = useState("");
  const [models, setModels] = useState<GatewayModel[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [comboByModel, setComboByModel] = useState<Record<string, ComboSurfaceDto>>({});
  const [caps, setCaps] = useState<Record<string, ModelCapabilityDto>>({});
  // 能力声明覆盖（注册链最高层）：列表整体读一次，表单按模型懒初始化
  const [capOverrides, setCapOverrides] = useState<Record<string, ModelCapsOverrideDto>>({});
  const [capForms, setCapForms] = useState<Record<string, CapsOverrideFormState>>({});
  const [capOverridesLoaded, setCapOverridesLoaded] = useState(false);
  const [capPending, setCapPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [fetchingCatalog, setFetchingCatalog] = useState(false);
  const [listFetchingId, setListFetchingId] = useState<string | null>(null);
  const [probingSlot, setProbingSlot] = useState<string | null>(null);
  const [probingAll, setProbingAll] = useState(false);
  // 服务商下拉显示选中的是哪家（新建表单）
  const [presetName, setPresetName] = useState("");
  // 手填进目录的模型名（拉不到 /models 的端点要靠它）
  const [manualModel, setManualModel] = useState("");
  const [showManual, setShowManual] = useState(false);
  // 模型区「只看已设置」
  const [onlySet, setOnlySet] = useState(false);
  // 列表行上「测试」进行中的网关
  const [rowProbingId, setRowProbingId] = useState<string | null>(null);
  const [draftProbes, setDraftProbes] = useState<Record<string, SlotProbeSummary>>({});
  const [showSlots, setShowSlots] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showWallet, setShowWallet] = useState(false);
  const [walletTesting, setWalletTesting] = useState(false);
  const [walletTestResult, setWalletTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    setWalletTestResult(null);
  }, [editing]);
  const [showBind, setShowBind] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [policyFilter, setPolicyFilter] = useState("");
  const [policyVendor, setPolicyVendor] = useState("all");
  const [policyOpenVendors, setPolicyOpenVendors] = useState<ReadonlySet<string>>(new Set());
  const modelSurfaceGen = useRef(0);
  // 「Agent 配置」区：新建网关保存后滚到这里接着绑
  const bindSectionRef = useRef<HTMLDivElement>(null);
  // 一键配置各 CLI：列表行上的入口打开编辑页并直接展开这一块
  // 「一键配置各 CLI」弹窗开给哪个网关（列表行魔棒 / 编辑页入口；2026-11-04 用户：原设计就是弹窗）
  const [autoConfigFor, setAutoConfigFor] = useState<string | null>(null);

  // 未保存判定：打开表单（或保存成功）那一刻的快照 vs 当前填写。逐模型能力声明各自有保存钮、不算在内
  const formSnapshot = useMemo(
    () =>
      JSON.stringify([
        name,
        noAuth,
        slots,
        masterUrl,
        apiKey,
        walletToken,
        walletUserId,
        headerText,
        compatTimeout,
        compatNoBetas,
        compatNoThinking,
        balanceMode,
        balanceUrl,
        models,
      ]),
    [
      name,
      noAuth,
      slots,
      masterUrl,
      apiKey,
      walletToken,
      walletUserId,
      headerText,
      compatTimeout,
      compatNoBetas,
      compatNoThinking,
      balanceMode,
      balanceUrl,
      models,
    ],
  );
  const [baseline, setBaseline] = useState<string | null>(null);
  // openEdit 一批 setState 落定后的首个渲染才是表单初值，在这里取基线
  useEffect(() => {
    if (editing !== null && baseline === null) setBaseline(formSnapshot);
  }, [editing, baseline, formSnapshot]);
  // 能力声明各自单独保存（不随「保存网关」），但填了没点保存也算没保存的修改，离开前一样要问
  const capDirty = Object.entries(capForms).some(
    ([id, f]) =>
      JSON.stringify(f) !==
      JSON.stringify(capOverrides[id] ? capsFormFromOverride(capOverrides[id]) : EMPTY_CAPS_FORM),
  );
  const dirty = editing !== null && ((baseline !== null && baseline !== formSnapshot) || capDirty);

  /** 离开编辑表单前：没改动直接放行，有改动问一句，默认焦点落在「取消」上 */
  async function confirmDiscard(): Promise<boolean> {
    if (!dirty) return true;
    const label = editing === "new" ? "新网关" : `网关「${editing?.name ?? ""}」`;
    return confirmDialog(`放弃没保存的修改？\n\n${label}里填写的内容还没保存，离开后就没了。`, {
      danger: true,
      confirmText: "放弃修改",
      focusCancel: true,
    });
  }

  async function closeLibrary() {
    if (await confirmDiscard()) onClose();
  }

  // 打开即显示：列表先用 store 里已有的网关；
  // 重拉网关会连同连接一起换掉、整个连接页跟着重渲染，放到滑入动画之后，免得面板滑到一半卡一下（2026-11-04 用户：点进去有点延迟）
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(
      () =>
        void loadGateways().catch((e) => {
          if (live) setError(`网关列表加载失败：${String(e)}`);
        }),
      animate ? PAGE_PANEL_SLIDE_MS : 0,
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // 只在打开时跑一次；animate 是打开那一刻的值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadGateways]);

  const openedInitial = useRef(false);
  useEffect(() => {
    if (openedInitial.current) return;
    if (initialNew && !initialId) {
      openedInitial.current = true;
      openEdit("new");
      return;
    }
    if (!initialId) return;
    const g = gateways.find((x) => x.id === initialId);
    if (g) {
      openedInitial.current = true;
      openEdit(g);
    }
  }, [initialId, initialNew, gateways]);

  function openEdit(g: Gateway | "new") {
    modelSurfaceGen.current += 1;
    setBaseline(null);
    setError(null);
    setNotice(null);
    setExpanded(null);
    setComboByModel({});
    setCapOverrides({});
    setCapForms({});
    setCapOverridesLoaded(false);
    setCapPending(null);
    setDraftProbes({});
    setShowAdvanced(false);
    setShowWallet(false);
    setShowBind(false);
    setShowModels(false);
    setPolicyFilter("");
    setPolicyVendor("all");
    setPolicyOpenVendors(new Set());
    setPresetName("");
    setManualModel("");
    setShowManual(false);
    setOnlySet(false);
    setNewBindAgents([]);
    if (g === "new") {
      setEditing("new");
      setName("");
      setNoAuth(false);
      setSlots(emptySlots());
      setMasterUrl("");
      setApiKey("");
      setWalletToken("");
      setWalletUserId("");
      setHeaderText("");
      setCompatTimeout("");
      setCompatNoBetas(false);
      setCompatNoThinking(false);
      setBalanceMode("");
      setBalanceUrl("");
      setModels([]);
      setShowSlots(false);
      return;
    }
    setEditing(g);
    setName(g.name);
    setNoAuth(g.noAuth);
    // 默认展开连接列表（卡片内部限高滚动，不会撑爆页面），方便进编辑页直接核对与跳转各 CLI 连接
    setShowBind(true);
    const next = {
      anthropic: g.slots.anthropic ?? "",
      openai: g.slots.openai ?? "",
      responses: g.slots.responses ?? "",
      gemini: g.slots.gemini ?? "",
      cursor: g.slots.cursor ?? "",
    };
    setSlots(next);
    // 主输入初值：所有已填槽同址时取该址（跟随关系天然成立），混址时留空不强猜
    const filled = Object.values(next).filter((v) => v.trim());
    const master =
      filled.length > 0 && filled.every((v) => v.trim() === filled[0].trim()) ? filled[0] : "";
    setMasterUrl(master);
    setShowSlots(!slotsFollowMaster(next, master));
    setApiKey("");
    setWalletToken("");
    setWalletUserId(g.walletUserId ?? "");
    setHeaderText(
      Object.entries(g.headerEnv)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n"),
    );
    setCompatTimeout(g.compat?.timeoutSecs ? String(g.compat.timeoutSecs) : "");
    setCompatNoBetas(!!g.compat?.noExperimentalBetas);
    setCompatNoThinking(!!g.compat?.noThinking);
    setBalanceMode(
      g.compat?.balanceMode === "newapi" || g.compat?.balanceMode === "http"
        ? g.compat.balanceMode
        : "",
    );
    setBalanceUrl(g.compat?.balanceUrl ?? "");
    setModels(g.models.map((m) => ({ ...m })));
  }

  /** 主输入变更：空槽与跟随中的槽（仍等于旧主值）一起改，手动改过的槽不动 */
  function onMasterChange(v: string) {
    const prev = masterUrl;
    setMasterUrl(v);
    setSlots((s) => {
      const out = { ...s };
      for (const { key } of SLOT_LABELS) {
        const cur = (s[key] ?? "").trim();
        if (cur === "" || cur === prev.trim()) out[key] = v;
      }
      return out;
    });
  }

  const modelIdsKey = models.map((m) => m.id).join("\u0001");
  async function loadModelSurface(ids: string[]) {
    if (editing === null || editing === "new" || ids.length === 0) return;
    const gatewayId = editing.id;
    const gen = ++modelSurfaceGen.current;
    const [combo, capability] = await Promise.allSettled([
      invoke<ComboSurfaceDto[]>("combo_surface_for_gateway_batch", {
        gatewayId,
        models: ids,
      }),
      invoke<ModelCapabilityDto[]>("model_capabilities", {
        models: ids,
        gatewayId,
      }),
    ]);
    if (gen !== modelSurfaceGen.current) return;
    const failures: string[] = [];
    if (combo.status === "fulfilled") {
      setComboByModel((current) => ({
        ...current,
        ...combo.value.reduce<Record<string, ComboSurfaceDto>>((all, item) => {
          all[item.model] = item;
          return all;
        }, {}),
      }));
    } else {
      failures.push(`模型策略加载失败：${String(combo.reason)}`);
    }
    if (capability.status === "fulfilled") {
      setCaps((current) => ({
        ...current,
        ...capability.value.reduce<Record<string, ModelCapabilityDto>>((all, item) => {
          all[item.model] = item;
          return all;
        }, {}),
      }));
    } else {
      failures.push(`模型能力加载失败：${String(capability.reason)}`);
    }
    if (failures.length) setError(failures.join("；"));
  }

  useEffect(() => {
    if (editing === null || editing === "new") return;
    // 首屏只批量预取前 24 个模型；其余模型在展开行时懒加载，避免大目录打开即打满 IPC。
    void loadModelSurface(models.slice(0, 24).map((m) => m.id));
    // modelIdsKey 只在目录增删模型时变化，编辑策略字段不会重复触发 IPC。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, modelIdsKey]);

  function patchModel(id: string, patch: Partial<GatewayModel>) {
    setModels((cur) => cur.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  }

  function patchCapForm(id: string, patch: Partial<CapsOverrideFormState>) {
    setCapForms((cur) => ({
      ...cur,
      [id]: { ...(cur[id] ?? EMPTY_CAPS_FORM), ...patch },
    }));
  }

  /** 展开模型行时按需载入覆盖列表并落表单初值（只落一次，不覆盖编辑中的草稿） */
  async function ensureCapOverrideForm(modelId: string) {
    let map = capOverrides;
    if (!capOverridesLoaded) {
      try {
        const list = await invoke<ModelCapsOverrideDto[]>("list_model_capability_overrides");
        map = Object.fromEntries(list.map((e) => [e.prefix, e]));
        setCapOverrides(map);
        setCapOverridesLoaded(true);
      } catch (e) {
        setError(`能力声明读取失败：${String(e)}`);
        return;
      }
    }
    setCapForms((cur) =>
      cur[modelId]
        ? cur
        : {
            ...cur,
            // 没有声明就是空表单：原先把空表单再过一遍 capsFormFromOverride，空串被当成 false，
            // 思考 / 视觉默认显示「不支持」，只填上下文一保存就把「不支持」一起写进去（2026-10-31 修）
            [modelId]: map[modelId] ? capsFormFromOverride(map[modelId]) : { ...EMPTY_CAPS_FORM },
          },
    );
  }

  /** 保存/清除单条能力声明；保存后刷新解析值，行徽章立即反映覆盖生效 */
  async function saveCapOverride(m: GatewayModel) {
    const form = capForms[m.id] ?? EMPTY_CAPS_FORM;
    if (capsFormIsEmpty(form)) {
      await clearCapOverride(m);
      return;
    }
    const parsed = parseCapsOverrideForm(form);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setCapPending(m.id);
    try {
      const list = await invoke<ModelCapsOverrideDto[]>("set_model_capability_override", {
        entry: {
          prefix: m.id,
          thinking: parsed.fields.thinking,
          context: parsed.fields.context,
          vision: parsed.fields.vision,
          // output/api_backend 不进 UI：output 的用户旋钮是上面的 max output（策略），
          // 能力层的 output 只喂 opencode limit.output（有兜底）；保存时原样保留不丢
          output: capOverrides[m.id]?.output ?? null,
          api_backend: capOverrides[m.id]?.api_backend ?? null,
        },
      });
      setCapOverrides(Object.fromEntries(list.map((e) => [e.prefix, e])));
      await loadModelSurface([m.id]);
      setError(null);
      setNotice(`已保存 ${m.id} 的能力声明`);
    } catch (e) {
      setError(`能力声明保存失败：${String(e)}`);
    } finally {
      setCapPending(null);
    }
  }

  async function clearCapOverride(m: GatewayModel) {
    if (!capOverrides[m.id]) {
      setNotice("这条模型没有已保存的能力声明");
      return;
    }
    setCapPending(m.id);
    try {
      const list = await invoke<ModelCapsOverrideDto[]>("clear_model_capability_override", {
        prefix: m.id,
      });
      setCapOverrides(Object.fromEntries(list.map((e) => [e.prefix, e])));
      setCapForms((cur) => ({ ...cur, [m.id]: { ...EMPTY_CAPS_FORM } }));
      await loadModelSurface([m.id]);
      setNotice(`已清除 ${m.id} 的能力声明`);
    } catch (e) {
      setError(`能力声明清除失败：${String(e)}`);
    } finally {
      setCapPending(null);
    }
  }

  const isKnownWalletHost = useMemo(
    () =>
      gatewayHasWallet({
        slots: {
          anthropic: slots.anthropic || masterUrl,
          openai: slots.openai || masterUrl,
          responses: slots.responses || masterUrl,
          gemini: slots.gemini || masterUrl,
          cursor: slots.cursor || masterUrl,
        },
      }),
    [slots, masterUrl],
  );
  const walletActive =
    isKnownWalletHost ||
    balanceMode === "newapi" ||
    (balanceMode === "http" &&
      (balanceUrl.trim().startsWith("https://") || balanceUrl.trim().startsWith("http://")));

  function slotSum(key: keyof ProtocolSlots): SlotProbeSummary | undefined {
    if (draftProbes[key]) return draftProbes[key];
    if (editing === null || editing === "new") return undefined;
    return (editing.slotProbes ?? []).find((s) => s.slot === key);
  }

  const draftEffectiveSlots = useMemo<ProtocolSlots>(
    () => ({
      anthropic: effectiveSlotUrl(slots, "anthropic", masterUrl) || undefined,
      openai: effectiveSlotUrl(slots, "openai", masterUrl) || undefined,
      responses: effectiveSlotUrl(slots, "responses", masterUrl) || undefined,
      gemini: effectiveSlotUrl(slots, "gemini", masterUrl) || undefined,
      cursor: effectiveSlotUrl(slots, "cursor", masterUrl) || undefined,
    }),
    [slots, masterUrl],
  );

  const compatibleNewBindAgents = useMemo(() => {
    const hasAnySlot = Object.values(draftEffectiveSlots).some((v) => Boolean(v?.trim()));
    if (!hasAnySlot) return [];
    return AGENTS.filter((a) => {
      const isInst = agents.some((d) => d.id === a.id && d.binaryPath);
      return isInst && gatewayMissingSlot(draftEffectiveSlots, a.id) === null;
    });
  }, [agents, draftEffectiveSlots]);

  const activeNewBindAgents = useMemo(
    () => newBindAgents.filter((id) => compatibleNewBindAgents.some((a) => a.id === id)),
    [newBindAgents, compatibleNewBindAgents],
  );

  async function save() {
    const savedSnapshot = formSnapshot;
    setSaving(true);
    setError(null);
    const headerEnv = parseHeaderEnv(headerText);
    const input: GatewayInput = {
      name: name.trim() || "未命名网关",
      noAuth,
      slots: {
        anthropic: effectiveSlotUrl(slots, "anthropic", masterUrl) || null,
        openai: effectiveSlotUrl(slots, "openai", masterUrl) || null,
        responses: effectiveSlotUrl(slots, "responses", masterUrl) || null,
        gemini: effectiveSlotUrl(slots, "gemini", masterUrl) || null,
        cursor: effectiveSlotUrl(slots, "cursor", masterUrl) || null,
      },
      headerEnv,
      compat: {
        timeoutSecs: (() => {
          const n = Math.round(Number(compatTimeout.trim()));
          return Number.isFinite(n) && n > 0 ? Math.min(n, 3600) : null;
        })(),
        noExperimentalBetas: compatNoBetas,
        noThinking: compatNoThinking,
        balanceMode: balanceMode || null,
        balanceUrl: balanceMode === "http" ? balanceUrl.trim() || null : null,
      },
      models,
      apiKey: apiKey.trim() || null,
      clearKey: editing !== "new" && editing !== null && noAuth && !apiKey.trim(),
      expectedRevision: editing === "new" || editing === null ? null : editing.revision ?? null,
      walletAccessToken: walletToken.trim() || null,
      walletUserId,
    };
    const id = editing === "new" || editing === null ? null : editing.id;
    try {
      const saved = await saveGateway(id, input);
      // store 刷新后的列表元素带 slotProbes，比 command 返回值更完整；id 以返回值为准不猜末位
      const fresh =
        useAppStore.getState().gateways.find((g) => g.id === saved.id) ?? saved;
      setEditing(fresh);
      setBaseline(savedSnapshot);
      if (!id && activeNewBindAgents.length > 0) {
        const planned = planAutoConfig({
          gateway: fresh,
          installed: activeNewBindAgents,
          profiles: useAppStore.getState().profiles,
          presets: PROVIDER_PRESETS,
          prices: {},
        });
        const chatFallback = splitChatModels(
          fresh.models.filter((m) => m.status !== "stale").map((m) => m.id),
        ).chat.slice(0, 2);
        let made = 0;
        const bindFailed: string[] = [];
        for (const agId of activeNewBindAgents) {
          const row = planned.find((r) => r.agent === agId && !r.skip);
          const pickedModels = row
            ? (row.defaultModel ? rowModels(row, row.defaultModel) : row.options)
            : chatFallback;
          try {
            await bindGateway({
              agent: agId,
              name: fresh.name,
              gatewayId: fresh.id,
              kind: "api",
              protocol: row?.protocol ?? null,
              models: pickedModels,
              roleModels: row ? roleModelsFor(row, pickedModels) : {},
              extraEnv: {},
            });
            made += 1;
          } catch (e) {
            const label = AGENTS.find((a) => a.id === agId)?.label ?? agId;
            bindFailed.push(`${label}：${String(e)}`);
          }
        }
        setNewBindAgents([]);
        if (bindFailed.length > 0) {
          setShowBind(true);
          setError(
            `网关「${saved.name}」已保存${made ? `，已建 ${made} 条连接` : ""}；未建成：${bindFailed.join("；")}`,
          );
        } else {
          toast(`网关「${saved.name}」已保存，并创建 ${made} 条 CLI 连接`, "success");
          setEditing(null);
        }
      } else if (!id) {
        setShowBind(true);
        setNotice(`网关「${saved.name}」已保存。接着点下方「＋ 为此网关添加连接」，选 Agent 和模型。`);
        requestAnimationFrame(() =>
          bindSectionRef.current?.scrollIntoView({ block: "nearest" }),
        );
      } else {
        toast(`网关「${saved.name}」已保存`, "success");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  /** 端点预设一键填充（新建表单）：同址只填 Base URL 主输入、槽位跟随；
      分槽供应商（智谱）各槽直填并展开槽位区；推荐模型只在目录为空时播种，不动手填内容 */
  function applyProviderPreset(preset: ProviderPreset) {
    setPresetName(preset.name);
    setName((cur) => cur.trim() || preset.name);
    setNoAuth(preset.noAuth ?? false);
    const entries = Object.entries(preset.slots) as [
      keyof ProtocolSlots,
      string,
    ][];
    const urls = entries.map(([, v]) => v);
    if (urls.length > 0 && urls.every((v) => v === urls[0])) {
      setMasterUrl(urls[0]);
      setSlots(emptySlots());
      setShowSlots(false);
    } else {
      const next = emptySlots();
      for (const [k, v] of entries) next[k] = v;
      setSlots(next);
      setMasterUrl("");
      setShowSlots(true);
    }
    if (preset.models?.length) {
      setModels((cur) =>
        cur.length
          ? cur
          : preset.models!.map((id) => ({
              id,
              source: "user",
              status: "available",
              lastSeenAt: null,
              catalogSlot: null,
              temperature: null,
              topP: null,
              maxOutputTokens: null,
              reasoningEffort: null,
            })),
      );
    }
  }

  async function onClearKey() {
    if (editing === null || editing === "new") return;
    const n = profiles.filter((p) => p.gatewayId === editing.id).length;
    const extra = n > 1 ? `共用这个网关的 ${n} 个 Agent 都会没密钥。` : "";
    if (
      !(await confirmDialog(`清除「${editing.name}」的本地密钥？${extra}`, { danger: true }))
    )
      return;
    try {
      await invoke("clear_gateway_key", { id: editing.id });
      await loadGateways();
      const list = await invoke<Gateway[]>("list_gateways");
      const fresh = list.find((g) => g.id === editing.id);
      if (fresh) setEditing(fresh);
      setApiKey("");
      setNotice("已清除本地密钥");
    } catch (e) {
      setError(String(e));
    }
  }

  async function onClearWalletToken() {
    if (editing === null || editing === "new") return;
    if (
      !(await confirmDialog(`清除「${editing.name}」的系统访问令牌？用量页将不再查钱包余额。`, {
        danger: true,
      }))
    )
      return;
    try {
      await invoke("clear_gateway_wallet_token", { id: editing.id });
      await loadGateways();
      const list = await invoke<Gateway[]>("list_gateways");
      const fresh = list.find((g) => g.id === editing.id);
      if (fresh) setEditing(fresh);
      setWalletToken("");
      setNotice("已清除系统访问令牌");
    } catch (e) {
      setError(String(e));
    }
  }

  async function onDelete(g: Gateway) {
    const bound = profiles.filter((p) => p.gatewayId === g.id);
    if (bound.length) {
      await onUnbindAndDelete(g, bound);
      return;
    }
    if (!(await confirmDialog(`删除网关「${g.name}」？密钥一并删除。`, { danger: true })))
      return;
    try {
      await removeGateway(g.id);
    } catch (e) {
      setError(String(e));
    }
  }

  // 解绑并删除：把挂在这个网关上的连接逐条解绑（与连接页「解绑」同一后端命令与清理口径），
  // 再删网关。事前摊开影响面，定时任务仍按 fail-loud 不改投。
  async function onUnbindAndDelete(g: Gateway, bound: Profile[]) {
    const ids = new Set(bound.map((p) => p.id));
    const schedules = await invoke<ScheduleDto[]>("list_schedules")
      .then((all) => all.filter((s) => s.profileId && ids.has(s.profileId)))
      .catch(() => [] as ScheduleDto[]);
    const refs = await Promise.all(
      bound.map((p) =>
        invoke<UnbindRefs>("profile_usage_refs", { id: p.id }).catch(() => null),
      ),
    ).then((list) => sumRefs(list.filter((r): r is UnbindRefs => r !== null)));
    const lines = bound
      .slice(0, 8)
      .map((p) => `· ${AGENTS.find((a) => a.id === p.agent)?.label ?? p.agent}「${p.name}」`)
      .join("\n");
    const more = bound.length > 8 ? `\n· 等共 ${bound.length} 个` : "";
    const ok = await confirmDialog(
      `「${g.name}」还有 ${bound.length} 个连接在用：\n${lines}${more}\n\n` +
        `删除后这些连接和密钥一起删掉。${usageWarnText(refs)}${scheduleWarnText(schedules)}`,
      { danger: true, confirmText: "解绑并删除" },
    );
    if (!ok) return;
    try {
      for (const p of bound) await invoke("delete_profile", { id: p.id });
      await removeGateway(g.id);
      await useAppStore.getState().loadAll();
    } catch (e) {
      await useAppStore.getState().loadAll();
      setError(`解绑并删除没有全部完成：${String(e)}`);
    }
  }

  async function undoMerge() {
    try {
      const n = await invoke<number>("unbind_split_merge");
      setNotice(n ? `已拆开 ${n} 条被合并的绑定` : "没有可拆开的自动合并");
      await loadGateways();
      await useAppStore.getState().loadAll();
    } catch (e) {
      setError(String(e));
    }
  }

  async function refreshListedCatalog(g: Gateway) {
    setListFetchingId(g.id);
    setError(null);
    setNotice(null);
    try {
      const result = await invoke<FetchGatewayCatalogDto>("fetch_gateway_catalog", {
        gatewayId: g.id,
        preferSlot: g.catalogFromSlot,
      });
      await loadGateways();
      const n = result.gateway.models.filter((m) => m.status !== "stale").length;
      setNotice(
        `${catalogFetchNotice(n, result.capabilityMetadataCount, result.gateway.catalogFromSlot)}绑定里已勾选的名单不会自动改，编辑连接时再勾选新模型。`,
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setListFetchingId(null);
    }
  }

  async function fetchCatalog() {
    const prefer = editing !== null && editing !== "new" ? editing.catalogFromSlot : null;
    const start = catalogFetchSlot(slots, masterUrl, prefer);
    if (!start) {
      setError("先填地址或某个协议槽");
      return;
    }
    setFetchingCatalog(true);
    setError(null);
    const gatewayId = editing !== null && editing !== "new" ? editing.id : null;
    let lastError = "没有可拉取的协议槽";
    try {
      for (const slot of catalogSlotWalkOrder(prefer)) {
        const baseUrl = effectiveSlotUrl(slots, slot, masterUrl);
        if (!baseUrl) continue;
        try {
          const result = await invoke<FetchModelsResultDto>(
            "fetch_models",
            fetchModelsInvokeArgs({
              baseUrl,
              apiKey,
              noAuth,
              slot,
              gatewayId,
            }),
          );
          if (result.models.length === 0) {
            lastError = `${slot} 槽返回空目录`;
            continue;
          }
          setModels(applyFetchedCatalog(models, result, slot, mergeGatewayCatalog));
          setNotice(
            `${catalogFetchNotice(result.models.length, result.capabilityMetadataCount, slot)}确认无误后点保存。`,
          );
          return;
        } catch (e) {
          lastError = String(e);
        }
      }
      setError(lastError);
    } finally {
      setFetchingCatalog(false);
    }
  }

  function probeModelFor(slot: GatewaySlotName): string | null {
    const id = editing !== null && editing !== "new" ? editing.id : null;
    return gatewayProbeModel(models, slot, id ? profiles.filter((p) => p.gatewayId === id) : []);
  }

  async function probeOne(slot: GatewaySlotName, basicOnly: boolean) {
    if (slot === "cursor" || slot === "gemini") {
      setError(slot === "cursor" ? "Cursor 为专有协议，不支持网关体检" : "Gemini 协议暂不支持网关体检");
      return;
    }
    const baseUrl = effectiveSlotUrl(slots, slot, masterUrl);
    if (!baseUrl) {
      setError("先填地址或这个槽的地址");
      return;
    }
    setProbingSlot(slot);
    setError(null);
    try {
      const dto = await invoke<GatewayProbeDto>("probe_gateway_slot", {
        gatewayId: editing !== null && editing !== "new" ? editing.id : null,
        slot,
        model: probeModelFor(slot),
        basicOnly,
        baseUrl,
        apiKey: noAuth ? null : apiKey.trim() || null,
        noAuth,
      });
      setDraftProbes((cur) => ({ ...cur, [slot]: probeDtoToSummary(slot, dto) }));
      if (dto.ok) {
        setNotice("测试通过，可以保存");
        const list = await invoke<Gateway[]>("list_gateways");
        const id = editing !== null && editing !== "new" ? editing.id : null;
        const fresh = id ? list.find((g) => g.id === id) : null;
        if (fresh) setEditing(fresh);
        await loadGateways();
      } else {
        const failed = dto.checks.find((c) => c.status === "failed");
        setError(failed ? `${failed.message}${probeHint(failed.message)}` : "测试失败，检查地址和密钥");
      }
    } catch (e) {
      setError(`${String(e)}${probeHint(String(e))}`);
    } finally {
      setProbingSlot(null);
    }
  }

  async function probeAll() {
    const filled = SLOT_LABELS.map((s) => s.key).filter(
      (k) =>
        k !== "cursor" &&
        k !== "gemini" &&
        Boolean(effectiveSlotUrl(slots, k, masterUrl)),
    );
    if (filled.length === 0) {
      setError("先填地址或某个协议槽");
      return;
    }
    setProbingAll(true);
    setError(null);
    setNotice(null);
    // 全部槽测完汇总成一条（原先先失败后成功时，红字和「测试通过」会同时挂着）
    const results: { slot: GatewaySlotName; ok: boolean; why?: string }[] = [];
    try {
      // 同一 URL 也不能跨协议槽复用完整体检结果：OpenAI/Responses/Anthropic
      // 的请求体、鉴权头和默认模型可能不同。只保留「每个支持体检的槽各测一次」，
      // 避免把一个协议成功错误镜像成另一个协议成功。
      for (const slot of filled) {
        try {
          const dto = await invoke<GatewayProbeDto>("probe_gateway_slot", {
            gatewayId: editing !== null && editing !== "new" ? editing.id : null,
            slot,
            model: probeModelFor(slot),
            basicOnly: true,
            baseUrl: effectiveSlotUrl(slots, slot, masterUrl),
            apiKey: noAuth ? null : apiKey.trim() || null,
            noAuth,
          });
          setDraftProbes((cur) => ({ ...cur, [slot]: probeDtoToSummary(slot, dto) }));
          const failed = dto.checks.find((c) => c.status === "failed");
          results.push({ slot, ok: dto.ok, why: failed ? `${failed.message}${probeHint(failed.message)}` : undefined });
        } catch (e) {
          results.push({ slot, ok: false, why: `${String(e)}${probeHint(String(e))}` });
        }
      }
      const line = results.map((r) => `${SLOT_LABEL[r.slot]} ${r.ok ? "✓" : "✗"}`).join(" / ");
      const bad = results.filter((r) => !r.ok);
      if (bad.length === 0) setNotice(`测试通过：${line}`);
      else setError(`${line}。${bad.map((r) => `${SLOT_LABEL[r.slot]}：${r.why ?? "测试失败"}`).join("；")}`);
      const id = editing !== null && editing !== "new" ? editing.id : null;
      if (id) {
        const list = await invoke<Gateway[]>("list_gateways");
        const fresh = list.find((g) => g.id === id);
        if (fresh) setEditing(fresh);
        await loadGateways();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setProbingAll(false);
    }
  }

  /** 手填一个模型进目录（拉不到 /models 的端点靠它）；随「保存网关」一起存 */
  function addManualModel() {
    const err = manualModelError(manualModel, models.map((m) => m.id));
    if (err) {
      setError(err);
      return;
    }
    const id = manualModel.trim();
    setModels((cur) => [
      ...cur,
      {
        id,
        source: "user",
        status: "available",
        lastSeenAt: null,
        catalogSlot: null,
        temperature: null,
        topP: null,
        maxOutputTokens: null,
        reasoningEffort: null,
      },
    ]);
    setManualModel("");
    setError(null);
    setNotice(`已加入 ${id}，点「保存网关」后生效`);
  }

  /** 从目录移除一个模型（多用于「历史失效」的）；已绑连接名单里的不受影响，随「保存网关」一起存 */
  function removeModel(id: string) {
    setModels((cur) => cur.filter((m) => m.id !== id));
    if (expanded === id) setExpanded(null);
  }

  /** 列表页一键测速全部已存网关（跳过缺密钥或没有可测协议槽的网关） */
  async function probeAllListed() {
    const targets = gateways.filter((g) => {
      if (!g.noAuth && !g.keyHint) return false;
      const slot = primaryProbeSlot(g.slots, "", g.catalogFromSlot);
      return Boolean(slot && slot !== "cursor" && slot !== "gemini");
    });
    if (targets.length === 0) {
      setError("没有可测速的网关（需填好支持体检的协议地址与密钥）");
      return;
    }
    setProbingListAll(true);
    setError(null);
    setNotice(null);
    let okCount = 0;
    const failedNames: string[] = [];
    try {
      for (const g of targets) {
        const slot = primaryProbeSlot(g.slots, "", g.catalogFromSlot);
        if (!slot) continue;
        setRowProbingId(g.id);
        try {
          const dto = await invoke<GatewayProbeDto>("probe_gateway_slot", {
            gatewayId: g.id,
            slot,
            model: gatewayProbeModel(g.models, slot, profiles.filter((p) => p.gatewayId === g.id)),
            basicOnly: true,
            baseUrl: g.slots[slot] ?? null,
            apiKey: null,
            noAuth: g.noAuth,
          });
          if (dto.ok) okCount += 1;
          else failedNames.push(g.name);
        } catch {
          failedNames.push(g.name);
        }
      }
      await loadGateways();
      if (failedNames.length === 0) {
        setNotice(`全部测速完成：${okCount} 个网关均连通正常`);
      } else {
        setError(`测速完成：${okCount} 个正常，${failedNames.length} 个失败（${failedNames.join("、")}）`);
      }
    } finally {
      setRowProbingId(null);
      setProbingListAll(false);
    }
  }

  /** 表单一键「验证连通并拉取模型」：拉取 /models 目录并对主协议槽做真实请求体检，合二为一减少二次点击 */
  async function verifyAndFetchGateway() {
    const prefer = editing !== null && editing !== "new" ? editing.catalogFromSlot : null;
    const startSlot = catalogFetchSlot(slots, masterUrl, prefer);
    const pSlot = primaryProbeSlot(slots, masterUrl, prefer);
    if (!startSlot && !pSlot) {
      setError("先填地址或某个协议槽");
      return;
    }
    setVerifyingNew(true);
    setError(null);
    setNotice(null);
    const gatewayId = editing !== null && editing !== "new" ? editing.id : null;
    let fetchedCount: number | null = null;
    let fetchedSlot: GatewaySlotName | null = null;
    let catalogErr: string | null = null;

    try {
      if (startSlot) {
        setFetchingCatalog(true);
        try {
          for (const slot of catalogSlotWalkOrder(prefer)) {
            const baseUrl = effectiveSlotUrl(slots, slot, masterUrl);
            if (!baseUrl) continue;
            try {
              const result = await invoke<FetchModelsResultDto>(
                "fetch_models",
                fetchModelsInvokeArgs({ baseUrl, apiKey, noAuth, slot, gatewayId }),
              );
              if (result.models.length === 0) {
                catalogErr = `${slot} 槽返回空目录`;
                continue;
              }
              setModels((cur) => applyFetchedCatalog(cur, result, slot, mergeGatewayCatalog));
              fetchedCount = result.models.length;
              fetchedSlot = slot;
              catalogErr = null;
              break;
            } catch (e) {
              catalogErr = String(e);
            }
          }
        } finally {
          setFetchingCatalog(false);
        }
      }

      let probeOk: boolean | null = null;
      let probeErr: string | null = null;
      if (pSlot && pSlot !== "cursor" && pSlot !== "gemini") {
        const baseUrl = effectiveSlotUrl(slots, pSlot, masterUrl);
        if (baseUrl) {
          setProbingSlot(pSlot);
          try {
            const dto = await invoke<GatewayProbeDto>("probe_gateway_slot", {
              gatewayId,
              slot: pSlot,
              model: probeModelFor(pSlot),
              basicOnly: false,
              baseUrl,
              apiKey: noAuth ? null : apiKey.trim() || null,
              noAuth,
            });
            setDraftProbes((cur) => ({ ...cur, [pSlot]: probeDtoToSummary(pSlot, dto) }));
            probeOk = dto.ok;
            if (!dto.ok) {
              const failed = dto.checks.find((c) => c.status === "failed");
              probeErr = failed ? `${failed.message}${probeHint(failed.message)}` : "测试失败，请检查地址和密钥";
            } else if (gatewayId) {
              await loadGateways();
            }
          } catch (e) {
            probeOk = false;
            probeErr = `${String(e)}${probeHint(String(e))}`;
          } finally {
            setProbingSlot(null);
          }
        }
      }

      if (probeOk === false && fetchedCount === null) {
        setError(probeErr ?? catalogErr ?? "验证失败，请检查地址与密钥");
      } else if (probeOk === false && fetchedCount !== null) {
        setNotice(`已拉取 ${fetchedCount} 个模型（${SLOT_LABEL[fetchedSlot!] ?? fetchedSlot}）`);
        setError(`连通体检未通过：${probeErr}`);
      } else if (fetchedCount !== null) {
        const slotNote = fetchedSlot ? `${SLOT_LABEL[fetchedSlot] ?? fetchedSlot} 协议` : "";
        setNotice(
          `✓ ${probeOk ? "连通正常 · " : ""}${slotNote ? `${slotNote} · ` : ""}已拉取 ${fetchedCount} 个模型，确认无误后点保存。`,
        );
        setShowModels(true);
      } else if (probeOk) {
        setNotice(
          catalogErr
            ? `✓ 连通正常（目录未拉到：${catalogErr}，可在下方手填模型名）`
            : "✓ 连通正常，可以保存",
        );
      } else if (catalogErr) {
        setError(`${catalogErr}${probeHint(catalogErr)}`);
      }
    } finally {
      setVerifyingNew(false);
    }
  }

  /** 列表行上直接测一次主协议槽（用已存的地址和密钥），结果写进行状态点 */
  async function probeListed(g: Gateway) {
    const slot = primaryProbeSlot(g.slots, "", g.catalogFromSlot);
    if (!slot) {
      setError(`「${g.name}」还没有能测试的协议地址`);
      return;
    }
    setRowProbingId(g.id);
    setError(null);
    setNotice(null);
    try {
      const dto = await invoke<GatewayProbeDto>("probe_gateway_slot", {
        gatewayId: g.id,
        slot,
        model: gatewayProbeModel(g.models, slot, profiles.filter((p) => p.gatewayId === g.id)),
        basicOnly: true,
        baseUrl: g.slots[slot] ?? null,
        apiKey: null,
        noAuth: g.noAuth,
      });
      await loadGateways();
      if (dto.ok) setNotice(`「${g.name}」测试通过`);
      else {
        const failed = dto.checks.find((c) => c.status === "failed");
        setError(`「${g.name}」${failed ? `${failed.message}${probeHint(failed.message)}` : "测试失败"}`);
      }
    } catch (e) {
      setError(`「${g.name}」${String(e)}${probeHint(String(e))}`);
    } finally {
      setRowProbingId(null);
    }
  }

  /** 离开网关库去连接弹层前：有没保存的修改先问 */
  async function goAddConnection(id: string) {
    if (!onAddConnection || !(await confirmDiscard())) return;
    onAddConnection(id);
  }
  async function goEditProfile(p: Profile) {
    if (!onEditProfile || !(await confirmDiscard())) return;
    onEditProfile(p);
  }

  const boundAgents = useMemo(() => {
    if (editing === null || editing === "new") return [];
    return profiles.filter((p) => p.gatewayId === editing.id);
  }, [editing, profiles]);
  // 连接区收起时的摘要：用到这个网关的 Agent，去重、最多列三家
  const boundAgentSummary = useMemo(() => {
    const labels = [...new Set(boundAgents.map((p) => AGENTS.find((a) => a.id === p.agent)?.label ?? p.agent))];
    return labels.length > 3 ? `${labels.slice(0, 3).join("、")} 等` : labels.join("、");
  }, [boundAgents]);

  const primarySlot = primaryProbeSlot(
    slots,
    masterUrl,
    editing !== null && editing !== "new" ? editing.catalogFromSlot : null,
  );
  const primaryProbe = primarySlot ? slotSum(primarySlot) : undefined;
  const slotsTogether = slotsFollowMaster(slots, masterUrl);
  // Codex（responses 槽）端点告警：跟随主输入或槽自填的最终生效地址都看
  const responsesUrlWarn = responsesSlotUrlWarning(
    effectiveSlotUrl(slots, "responses", masterUrl),
  );
  const openaiBillingHint = zhipuOpenAiSlotBillingHint(
    effectiveSlotUrl(slots, "openai", masterUrl),
  );

  const healthDot = { ok: "bg-ok-text", err: "bg-err-text", warn: "bg-warn-text", idle: "bg-l4" } as const;
  const editingName = editing !== null && editing !== "new" ? editing.name : null;
  const modelIds = models.map((row) => row.id).filter((id) => {
    if (!onlySet) return true;
    const m = models.find((row) => row.id === id);
    return Boolean(m && modelHasPolicy(m));
  });

  const manualRow = (
    <div className="flex items-center gap-2">
      <input
        aria-label="手填模型名"
        className={`${fieldClass} min-w-0 flex-1 font-mono text-xs`}
        placeholder="手填模型名，如 glm-5.3，回车加入"
        autoFocus={models.length > 0}
        value={manualModel}
        onChange={(e) => setManualModel(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            addManualModel();
          }
        }}
      />
      <button type="button" className={`${rowActionClass} shrink-0`} onClick={addManualModel}>
        加入
      </button>
    </div>
  );

  const listHealthStats = useMemo(() => {
    let ok = 0;
    let issue = 0;
    let unbound = 0;
    for (const g of gateways) {
      const h = gatewayHealth(g);
      if (h.tone === "ok") ok += 1;
      if (h.tone === "err" || h.tone === "warn") issue += 1;
      if (!profiles.some((p) => p.gatewayId === g.id)) unbound += 1;
    }
    return { ok, issue, unbound };
  }, [gateways, profiles]);

  const quickPresets = useMemo(
    () =>
      ["DeepSeek", "智谱 GLM Coding Plan（套餐）", "Kimi For Coding（套餐）", "阿里云百炼（兼容模式）", "OpenRouter", "Ollama 本地"]
        .map((n) => PROVIDER_PRESETS.find((p) => p.name === n))
        .filter((p): p is ProviderPreset => Boolean(p)),
    [],
  );

  return (
    // 整页面板（2026-11-01，取代 10-31 的统一弹层）：‹ 返回 / Esc 走 closeLibrary 或回列表（有没保存的修改先问）
    <PagePanel
      hidden={hidden}
      title={editing ? (editing === "new" ? "新建网关" : `编辑「${editingName}」`) : "网关库"}
      subtitle={editing ? "保存一次密钥与模型池，多 CLI 共享" : undefined}
      backLabel={editing ? "返回网关库" : "返回连接"}
      animate={animate}
      wide={!editing}
      onBack={async () => {
        if (!editing) return void closeLibrary();
        if (await confirmDiscard()) setEditing(null);
      }}
      footerNote={
        editing ? (
          <span className="text-xs text-l3">
            {editing === "new" && activeNewBindAgents.length > 0
              ? `保存网关后将同步创建 ${activeNewBindAgents.length} 条 CLI 连接`
              : dirty
                ? "有没保存的修改"
                : null}
          </span>
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-l3">
            {gateways.length > 0 && (
              <span>
                共 {gateways.length} 个网关
                {listHealthStats.ok > 0 && <span className="text-ok-text"> · {listHealthStats.ok} 正常</span>}
                {listHealthStats.issue > 0 && <span className="text-err-text"> · {listHealthStats.issue} 待处理</span>}
                {listHealthStats.unbound > 0 && <span> · {listHealthStats.unbound} 未绑 CLI</span>}
              </span>
            )}
            <button
              type="button"
              className={quietActionClass}
              title="把旧版本升级时自动合并到同一网关的连接拆回各自的网关（只在合并结果不对时用）"
              onClick={() => void undoMerge()}
            >
              撤销自动合并
            </button>
          </div>
        )
      }
      footer={
        editing ? (
          <>
            <button
              type="button"
              className={secondaryActionClass}
              onClick={async () => {
                if (await confirmDiscard()) setEditing(null);
              }}
            >
              取消
            </button>
            <button type="button" className={primaryActionClass} disabled={saving} onClick={() => void save()}>
              {saving
                ? "保存中…"
                : editing === "new" && activeNewBindAgents.length > 0
                  ? `保存网关并建 ${activeNewBindAgents.length} 条连接`
                  : "保存网关"}
            </button>
          </>
        ) : undefined
      }
      actions={
        !editing && (
          <div className="flex items-center gap-2">
            {gateways.length > 0 && (
              <button
                type="button"
                className={secondaryActionClass}
                disabled={probingListAll || rowProbingId !== null}
                title="对已填好协议地址与密钥的网关逐个做一次连通测速"
                onClick={() => void probeAllListed()}
              >
                {probingListAll ? "测速中…" : "全部测速"}
              </button>
            )}
            <button type="button" className={primaryActionClass} onClick={() => openEdit("new")}>
              ＋ 新建网关
            </button>
          </div>
        )
      }
    >
      {/* 结果提示固定在内容顶上（不随表单滚走） */}
      {(error || notice) && (
        <div className="mb-3 shrink-0 space-y-2">
          {error && <NoticeBar tone="err" onDismiss={() => setError(null)}>{error}</NoticeBar>}
          {notice && <NoticeBar onDismiss={() => setNotice(null)}>{notice}</NoticeBar>}
        </div>
      )}
      <div>
        {editing ? (
          <div className="space-y-4">
            <GroupHeading
              meta={editing === "new" ? "点选常用预设自动填好地址与推荐模型" : "修改密钥或地址后所有绑定连接同步生效"}
            >
              {editing === "new" ? "服务商预设与接口凭证" : "接口凭证"}
            </GroupHeading>
            <div className="space-y-3.5 rounded-lg border border-hairline ccode-well p-4">
              {editing === "new" && (
                <div className="space-y-2 border-b border-hairline pb-3">
                  <div className="flex flex-wrap gap-1.5">
                    {quickPresets.map((p) => {
                      const active = presetName === p.name;
                      const shortLabel = p.name.replace(/（.*）$/, "");
                      const vendor = vendorForSlots(p.slots);
                      return (
                        <button
                          key={p.name}
                          type="button"
                          aria-pressed={active}
                          onClick={() => applyProviderPreset(p)}
                          className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${
                            active
                              ? "border-field bg-seg-sel font-medium text-l1"
                              : "border-hairline bg-canvas text-l2 hover:border-field hover:text-l1"
                          }`}
                        >
                          <VendorIcon
                            vendor={vendor}
                            name={shortLabel}
                            className="size-3.5"
                          />
                          <span>{shortLabel}</span>
                          {active && <Check className="size-3 shrink-0" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                  <span className="block text-sm">
                    <MenuSelect
                      aria-label="服务商"
                      value={presetName}
                      placeholder="更多服务商预设，或直接在下方手填自定义地址…"
                      options={PROVIDER_PRESETS.map((p) => ({
                        value: p.name,
                        short: p.name,
                        icon: <VendorIcon vendor={vendorForSlots(p.slots)} name={p.name} className="size-3.5" />,
                        label: `${p.name}${p.models?.length ? " · 含推荐模型" : ""}${p.confidence === "official" ? " · 官方" : ""}`,
                      }))}
                      onChange={(v) => {
                        const preset = PROVIDER_PRESETS.find((p) => p.name === v);
                        if (preset) applyProviderPreset(preset);
                      }}
                    />
                  </span>
                  {presetName && (
                    <span className="block text-micro text-l3">
                      已套用「{presetName}」预设，地址与模型均可继续修改
                    </span>
                  )}
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
                <label className="block text-sm text-l2">
                  <span className="text-xs text-l3">网关名称</span>
                  <input
                    className={`${fieldClass} mt-1 w-full`}
                    placeholder="好认的名字，如 DeepSeek 官方"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="block text-sm text-l2">
                  <span className="text-xs text-l3">主接口地址</span>
                  <input
                    className={`${fieldClass} mt-1 w-full font-mono text-xs`}
                    value={masterUrl}
                    placeholder={
                      !masterUrl && Object.values(slots).filter((v) => v?.trim()).length > 1
                        ? "已按下方多协议独立地址分别配置（填此处会统一覆盖）"
                        : "https://…（多协议同址时只填这里）"
                    }
                    title="空槽与仍等于主输入的槽一起改；某个槽手填即脱离"
                    onChange={(e) => {
                      onMasterChange(e.target.value);
                      setPresetName("");
                    }}
                  />
                </label>
              </div>
              {responsesUrlWarn && <InlineNotice tone="warn" size="micro">{responsesUrlWarn}</InlineNotice>}
              {openaiBillingHint && <InlineNotice tone="warn" size="micro">{openaiBillingHint}</InlineNotice>}
              {(noAuth || looksLocalEndpoint(masterUrl)) && (
                <Checkbox className="text-sm text-l2" checked={noAuth} onChange={setNoAuth} label="无密钥（本地端点）" />
              )}
              {noAuth ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-micro text-l3">本地端点不需要密钥，测试和启动都不带密钥。</p>
                  <button
                    type="button"
                    className={`${secondaryActionClass} shrink-0`}
                    disabled={verifyingNew || fetchingCatalog || !!probingSlot}
                    onClick={() => void verifyAndFetchGateway()}
                  >
                    <Zap className="mr-1 size-3.5" aria-hidden="true" />
                    {verifyingNew ? "验证中…" : "验证连通并拉取模型"}
                  </button>
                </div>
              ) : (
                <div className="text-sm text-l2">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={keyInputId} className="text-xs text-l3">API 密钥</label>
                    {editing !== "new" && editing.keyHint && (
                      <button type="button" className={`${dangerGhostClass} -my-1`} onClick={() => void onClearKey()}>
                        清除本地密钥
                      </button>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <input
                      id={keyInputId}
                      className={`${fieldClass} min-w-0 flex-1`}
                      type="password"
                      autoComplete="new-password"
                      value={apiKey}
                      placeholder={editing !== "new" && editing.keyHint ? `已保存 ${editing.keyHint}，输入新密钥即替换` : "sk-…（仅保存在本机 0600 文件）"}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                    <button
                      type="button"
                      className={`${secondaryActionClass} shrink-0 whitespace-nowrap`}
                      disabled={verifyingNew || fetchingCatalog || !!probingSlot}
                      title="一次完成主协议槽连通体检与模型目录拉取"
                      onClick={() => void verifyAndFetchGateway()}
                    >
                      <Zap className="mr-1 size-3.5" aria-hidden="true" />
                      {verifyingNew ? "验证中…" : "验证连通并拉取模型"}
                    </button>
                  </div>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2.5 text-micro text-l3">
                <div className="flex flex-wrap items-center gap-2">
                  {primaryProbe?.lastOk != null ? (
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-px font-mono ${
                        primaryProbe.lastOk ? "bg-ok text-ok-text" : "bg-err text-err-text"
                      }`}
                    >
                      {probeSummaryText(primaryProbe)}
                    </span>
                  ) : (
                    <span className="text-l4">尚未测速</span>
                  )}
                  {editing !== "new" && catalogAge(editing.catalogFetchedAt) && (
                    <span>
                      模型目录{catalogAge(editing.catalogFetchedAt)}
                      {editing.catalogFromSlot
                        ? ` · ${SLOT_LABEL[editing.catalogFromSlot as GatewaySlotName] ?? editing.catalogFromSlot} 协议`
                        : ""}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className={ghostActionClass}
                    disabled={!!probingSlot || probingAll || !primarySlot || verifyingNew}
                    title={primarySlot ? "仅测试主协议槽连通性，不重拉模型目录" : "先填地址"}
                    onClick={() => primarySlot && void probeOne(primarySlot, false)}
                  >
                    {probingSlot && probingSlot === primarySlot && !verifyingNew ? "测试中…" : "仅测连通"}
                  </button>
                  <button
                    type="button"
                    className={ghostActionClass}
                    disabled={fetchingCatalog || verifyingNew}
                    title="仅拉取模型目录"
                    onClick={() => void fetchCatalog()}
                  >
                    {fetchingCatalog && !verifyingNew ? "获取中…" : "仅拉模型"}
                  </button>
                </div>
              </div>
            </div>

            <GroupHeading
              meta={editing === "new" ? "保存网关时可一步建好连接" : "点连接直接改模型顺序，点下方目录设温度与思考档"}
            >
              关联连接与模型池
            </GroupHeading>

            {/* 新建网关即闭环：直接勾选已安装且协议兼容的 CLI，保存时同步创建连接（免去建完 0 连接再点一轮） */}
            {editing === "new" && (
              <div className="rounded-lg border border-hairline ccode-well p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-l1">保存后顺便给这些 CLI 建连接（可选）</span>
                  <span className="text-micro text-l3">
                    {compatibleNewBindAgents.length > 0
                      ? "按已填协议地址自动筛出本机已安装且兼容的 CLI"
                      : "填好接口地址后自动列出兼容的已安装 CLI"}
                  </span>
                </div>
                {compatibleNewBindAgents.length > 0 && (
                  <>
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {compatibleNewBindAgents.map((ag) => {
                        const on = activeNewBindAgents.includes(ag.id);
                        return (
                          <button
                            key={ag.id}
                            type="button"
                            aria-pressed={on}
                            onClick={() =>
                              setNewBindAgents((cur) =>
                                on ? cur.filter((x) => x !== ag.id) : [...cur, ag.id],
                              )
                            }
                            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${
                              on
                                ? "border-field bg-seg-sel font-medium text-l1"
                                : "border-hairline bg-canvas text-l2 hover:border-field hover:text-l1"
                            }`}
                          >
                            <AgentIcon agent={ag.id} label={ag.label} size={14} />
                            <span>{ag.label}</span>
                            {on && <Check className="size-3 shrink-0" aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                    <p className="mt-2 text-micro text-l3">
                      将为勾选的 CLI 自动挑目录里最匹配的对话模型（未拉目录时保留空名单供后续勾选），保存后在连接页立即可用。
                    </p>
                  </>
                )}
              </div>
            )}

            {/* 用这个网关的连接：放在模型目录上方并收进独立卡片，避免几百个模型把已绑连接挤出视野 */}
            {editing !== "new" && (
              <div
                ref={bindSectionRef}
                className="scroll-mt-4 overflow-hidden rounded-lg border border-hairline ccode-well"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    onClick={() => setShowBind((v) => !v)}
                  >
                    <FoldMark open={showBind} />
                    <span className="text-sm font-medium text-l1">用这个网关的连接</span>
                    <span className="rounded-full bg-inset px-2 py-px text-micro tabular-nums text-l2">
                      {boundAgents.length} 条
                    </span>
                    {!showBind && boundAgents.length > 0 && (
                      <span className="truncate text-micro text-l3">{boundAgentSummary}</span>
                    )}
                  </button>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {onAddConnection && (
                      <button
                        type="button"
                        className={rowActionClass}
                        onClick={() => void goAddConnection(editing.id)}
                      >
                        ＋ 添加连接
                      </button>
                    )}
                    <button
                      type="button"
                      className={rowActionClass}
                      title="给每个装了的 CLI 各建一条连接"
                      onClick={() => setAutoConfigFor(editing.id)}
                    >
                      配齐各 CLI…
                    </button>
                  </div>
                </div>
                {showBind && (
                  <div className="border-t border-hairline">
                    {boundAgents.length === 0 ? (
                      <p className="px-3.5 py-3 text-xs text-l3">
                        还没有 CLI 连接绑定这个网关。点右上角「＋ 添加连接」或「配齐各 CLI…」即可接入。
                      </p>
                    ) : (
                      <div className="max-h-56 divide-y divide-hairline overflow-y-auto">
                        {boundAgents.map((p) => {
                          const agLabel = AGENTS.find((a) => a.id === p.agent)?.label ?? p.agent;
                          return (
                            <button
                              key={p.id}
                              type="button"
                              disabled={!onEditProfile}
                              className="group flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-xs transition-colors hover:bg-hover disabled:cursor-default"
                              onClick={() => void goEditProfile(p)}
                            >
                              <AgentIcon agent={p.agent} label={agLabel} size={15} />
                              <span className="w-28 shrink-0 truncate text-l3">{agLabel}</span>
                              <span className="min-w-0 flex-1 truncate font-medium text-l1">{p.name}</span>
                              <span className="max-w-[14rem] shrink-0 truncate rounded border border-hairline bg-canvas px-1.5 py-px font-mono text-micro text-l2">
                                {p.models[0] ?? "未选模型"}
                              </span>
                              {p.models.length > 1 && (
                                <span className="shrink-0 text-micro text-l4">+{p.models.length - 1}</span>
                              )}
                              {onEditProfile && (
                                <ChevronRight
                                  className="size-3.5 shrink-0 text-l4 transition-transform group-hover:translate-x-0.5 group-hover:text-l1"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="overflow-hidden rounded-lg border border-hairline ccode-well text-sm text-l2">
              <button
                type="button"
                className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60"
                onClick={() => setShowModels((v) => !v)}
              >
                <FoldMark open={showModels} />
                <span className="flex-1 text-sm font-medium text-l1">模型目录与逐模型参数</span>
                {models.some(modelHasPolicy) && (
                  <span className="rounded-full bg-inset px-2 py-px text-micro text-l2">
                    {models.filter(modelHasPolicy).length} 个已设参数
                  </span>
                )}
                <span className="rounded-full bg-inset px-2 py-px text-micro tabular-nums text-l2">
                  {models.length} 个模型
                </span>
              </button>
              {showModels && (
                <div className="space-y-2.5 border-t border-hairline px-3.5 py-3">
                  {/* 手填：拉不到 /models 的端点（如智谱 api/v1）靠它建目录。目录有模型时收成筛选框旁的「＋ 手填模型」 */}
                  {models.length === 0 && manualRow}
                  {models.length > 0 && (
                    <>
                      <ModelClassFilter
                        ids={models.map((row) => row.id)}
                        vendor={policyVendor}
                        onVendor={setPolicyVendor}
                        filter={policyFilter}
                        onFilter={setPolicyFilter}
                        trailing={
                          <button
                            type="button"
                            className={`${rowActionClass} shrink-0`}
                            aria-expanded={showManual}
                            onClick={() => setShowManual((v) => !v)}
                          >
                            {showManual ? "收起手填" : "＋ 手填模型"}
                          </button>
                        }
                      />
                      {showManual && manualRow}
                      {models.some(modelHasPolicy) && (
                        <Checkbox className="text-xs text-l3" checked={onlySet} onChange={setOnlySet} label="只看设了参数的" />
                      )}
                      <div className="max-h-[380px] overflow-y-auto rounded-md border border-hairline bg-canvas/70 px-3 py-1.5">
                      <VendorModelSections
                        ids={modelIds}
                        vendor={policyVendor}
                        filter={policyFilter}
                        openVendors={policyOpenVendors}
                        onToggle={(name) => {
                          setPolicyOpenVendors((prev) => {
                            const next = new Set(prev);
                            if (next.has(name)) next.delete(name);
                            else next.add(name);
                            return next;
                          });
                        }}
                    renderItem={(id) => {
                    const m = models.find((row) => row.id === id);
                    if (!m) return null;
                    const combo = comboByModel[m.id];
                    const cap = caps[m.id];
                    const open = expanded === m.id;
                    const effortMode = policyFieldMode({
                      capable: combo?.thinking ?? cap?.thinking ?? false,
                      injectAllowed: combo?.injectEffortAllowed ?? false,
                      channel: combo?.channelEffort,
                      probeFailed: combo?.probeEffort === "failed",
                      stored: m.reasoningEffort != null,
                    });
                    const tempMode = policyFieldMode({
                      capable: true,
                      injectAllowed: combo?.injectTemperatureAllowed ?? false,
                      channel: combo?.channelTemperature,
                      probeFailed: combo?.probeTemperature === "failed",
                      stored: m.temperature != null,
                    });
                    const topPMode = policyFieldMode({
                      capable: true,
                      injectAllowed: combo?.injectTopPAllowed ?? false,
                      channel: combo?.channelTopP,
                      probeFailed: combo?.probeTemperature === "failed",
                      stored: m.topP != null,
                    });
                    const maxMode = policyFieldMode({
                      capable: true,
                      injectAllowed: combo?.injectMaxTokensAllowed ?? false,
                      channel: combo?.channelMaxTokens,
                      probeFailed: false,
                      stored: m.maxOutputTokens != null,
                    });
                    return (
                      <div className="group border-b border-hairline py-1 last:border-b-0">
                        <div className="flex items-center gap-1">
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-2 text-left font-mono text-xs"
                          onClick={() => {
                            setExpanded(open ? null : m.id);
                            if (!open) {
                              if (!combo && !cap) void loadModelSurface([m.id]);
                              void ensureCapOverrideForm(m.id);
                            }
                          }}
                        >
                          <FoldMark open={open} />
                          <span className="min-w-0 flex-1 truncate">
                            {m.id}
                            {m.status === "stale" && (
                              <span className="ml-2 font-sans text-micro text-warn-text">历史失效</span>
                            )}
                            {modelHasPolicy(m) && (
                              <span className="ml-2 rounded-full bg-inset px-1.5 py-px font-sans text-micro text-l2">已设参数</span>
                            )}
                          </span>
                          <span className={`font-sans text-micro text-l3 ${m.status === "stale" ? "" : "group-focus-within:hidden group-hover:hidden"}`}>
                            {(cap ?? combo)?.thinking ? "思考" : ""}
                            {(cap ?? combo)?.vision ? " 视觉" : ""}
                            {cap?.context ? ` ${contextLabel(cap.context)}` : ""}
                          </span>
                        </button>
                        {/* 失效的常驻，其余悬停才出、出来时顶替右边的能力摘要（原先隐形占位，摘要和厂商组的计数对不齐）；已绑连接名单里的不受影响 */}
                        <button
                          type="button"
                          aria-label={`从目录移除 ${m.id}`}
                          title="从这个网关的目录里移除（已绑连接的名单不受影响）；保存网关后生效"
                          className={`shrink-0 text-micro text-l3 hover:text-err-text ${m.status === "stale" ? "px-1.5" : "hidden group-focus-within:inline group-hover:inline"}`}
                          onClick={() => removeModel(m.id)}
                        >
                          移除
                        </button>
                        </div>
                        {/* 展开的参数铺一块浅底、缩进到模型名下，和下一行模型分得开 */}
                        {open && (
                          <div className="mb-1 ml-5 mt-1 space-y-2 rounded-lg ccode-well p-3">
                            {combo?.probeNote && (
                              <InlineNotice tone="warn" size="micro">{combo.probeNote}</InlineNotice>
                            )}
                            {combo?.policyChannelNote && (
                              <p className="text-micro text-l3">{combo.policyChannelNote}</p>
                            )}
                            {/* 思考档里有多个勾选框和一个下拉，外层不能用 label（嵌套 label 非法，读屏关联会乱） */}
                            {effortMode !== "hidden" && (
                              <div role="group" aria-label="思考档" className="block text-micro text-l3">
                                思考档
                                {effortMode === "readonly" && (
                                  <span className="ml-1 text-l3">{policyFieldHint({
                                    capable: combo?.thinking ?? cap?.thinking ?? false,
                                    injectAllowed: combo?.injectEffortAllowed ?? false,
                                    channel: combo?.channelEffort,
                                    probeFailed: combo?.probeEffort === "failed",
                                    stored: m.reasoningEffort != null,
                                  })}</span>
                                )}
                                <ReasoningEffortPicker
                                  value={m.reasoningEffort}
                                  disabled={effortMode === "readonly"}
                                  onChange={(next) => patchModel(m.id, { reasoningEffort: next })}
                                />
                              </div>
                            )}
                            {/* 温度 / top_p / 输出上限并成一行三格（原先各占整行，一个模型展开就是一屏） */}
                            <div className="grid grid-cols-3 gap-2">
                            {tempMode !== "hidden" && (
                              <label className="block text-micro text-l3">
                                温度
                                {tempMode === "readonly" && (
                                  <span className="ml-1 text-l3">{policyFieldHint({
                                    capable: true,
                                    injectAllowed: combo?.injectTemperatureAllowed ?? false,
                                    channel: combo?.channelTemperature,
                                    probeFailed: combo?.probeTemperature === "failed",
                                    stored: m.temperature != null,
                                  })}</span>
                                )}
                                <input
                                  className={`${fieldClass} mt-0.5 w-full`}
                                  type="number"
                                  disabled={tempMode === "readonly"}
                                  step="0.1"
                                  min="0"
                                  max="2"
                                  placeholder="默认"
                                  value={m.temperature ?? ""}
                                  onChange={(e) =>
                                    patchModel(m.id, { temperature: numOrNull(e.target.value) })
                                  }
                                />
                              </label>
                            )}
                            {topPMode !== "hidden" && (
                              <label className="block text-micro text-l3">
                                top_p（采样范围）
                                {topPMode === "readonly" && (
                                  <span className="ml-1 text-l3">{policyFieldHint({
                                    capable: true,
                                    injectAllowed: combo?.injectTopPAllowed ?? false,
                                    channel: combo?.channelTopP,
                                    probeFailed: combo?.probeTemperature === "failed",
                                    stored: m.topP != null,
                                  })}</span>
                                )}
                                <input
                                  className={`${fieldClass} mt-0.5 w-full`}
                                  type="number"
                                  disabled={topPMode === "readonly"}
                                  step="0.05"
                                  min="0"
                                  max="1"
                                  placeholder="默认"
                                  value={m.topP ?? ""}
                                  onChange={(e) => patchModel(m.id, { topP: numOrNull(e.target.value) })}
                                />
                              </label>
                            )}
                            {maxMode !== "hidden" && (
                              <label className="block text-micro text-l3">
                                输出上限（token）
                                {maxMode === "readonly" && (
                                  <span className="ml-1 text-l3">{policyFieldHint({
                                    capable: true,
                                    injectAllowed: combo?.injectMaxTokensAllowed ?? false,
                                    channel: combo?.channelMaxTokens,
                                    probeFailed: false,
                                    stored: m.maxOutputTokens != null,
                                  })}</span>
                                )}
                                <input
                                  className={`${fieldClass} mt-0.5 w-full`}
                                  type="number"
                                  disabled={maxMode === "readonly"}
                                  min="1"
                                  placeholder="默认"
                                  value={m.maxOutputTokens ?? ""}
                                  onChange={(e) =>
                                    patchModel(m.id, {
                                      maxOutputTokens: numOrNull(e.target.value),
                                    })
                                  }
                                />
                              </label>
                            )}
                            </div>
                            {/* 能力声明另存：不随「保存网关」，点下面的钮立刻写、对本机所有 Agent 生效——单独成块并写明，免得以为能被「取消」撤回 */}
                            <div className="border-t border-hairline pt-2 first:border-t-0 first:pt-0">
                              <p className="text-micro text-l2">
                                能力声明
                                <span className="ml-1.5 rounded-full bg-warn px-1.5 py-px text-warn-text">单独保存 · 对所有 Agent 生效</span>
                              </p>
                              <p className="mt-0.5 text-micro text-l3">中转的新模型查不到或认错（上下文、会不会思考、能不能看图）时手填，优先级最高。</p>
                              <p className="mt-0.5 text-micro text-l3">
                                当前解析：
                                {cap
                                  ? `${contextLabel(cap.context) ? `${contextLabel(cap.context)} 上下文` : "上下文未知"}${cap.thinking ? " · 思考" : ""}${cap.vision ? " · 视觉" : ""}`
                                  : "加载中…"}
                                {capOverrides[m.id] ? " · 已声明（最高优先）" : ""}
                              </p>
                              <div className="mt-1 grid grid-cols-3 gap-2">
                                <label className="block text-micro text-l3">
                                  上下文窗口
                                  <input
                                    className={`${fieldClass} mt-0.5 w-full`}
                                    type="number"
                                    min="1"
                                    step="1024"
                                    placeholder="如 1048576"
                                    value={(capForms[m.id] ?? EMPTY_CAPS_FORM).context}
                                    onChange={(e) =>
                                      patchCapForm(m.id, { context: e.target.value })
                                    }
                                  />
                                </label>
                                  {(["thinking", "vision"] as const).map((field) => (
                                    <div key={field} className="text-micro text-l3">
                                      {field === "thinking" ? "思考" : "看图"}
                                      <span className="mt-0.5 block text-sm">
                                        <MenuSelect
                                          aria-label={field === "thinking" ? "思考能力声明" : "看图能力声明"}
                                          value={(capForms[m.id] ?? EMPTY_CAPS_FORM)[field]}
                                          options={[
                                            { value: "", label: "未声明" },
                                            { value: "true", label: "支持" },
                                            { value: "false", label: "不支持" },
                                          ]}
                                          onChange={(v) => patchCapForm(m.id, { [field]: v as TriState })}
                                        />
                                      </span>
                                    </div>
                                  ))}
                              </div>
                              <div className="mt-1">
                                <button
                                  type="button"
                                  className={secondaryActionClass}
                                  disabled={
                                    capPending === m.id ||
                                    (capsFormIsEmpty(capForms[m.id] ?? EMPTY_CAPS_FORM) &&
                                      !capOverrides[m.id])
                                  }
                                  onClick={() => void saveCapOverride(m)}
                                >
                                  {capPending === m.id
                                    ? "保存中…"
                                    : capsFormIsEmpty(capForms[m.id] ?? EMPTY_CAPS_FORM)
                                      ? "清除声明"
                                      : "保存声明"}
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                    }}
                      />
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            <GroupHeading meta="按需展开配置分协议地址、请求头与站点额度令牌">高级选项</GroupHeading>
            <div className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline ccode-well">
              <div>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-sm text-l2 transition-colors hover:bg-hover/60"
                  onClick={() => setShowSlots((v) => !v)}
                >
                  <FoldMark open={showSlots} />
                  <span className="flex-1 text-sm font-medium text-l1">多协议独立地址（协议槽）</span>
                  <span className="text-micro text-l3">{slotsTogether ? "跟随主接口地址" : "已设独立地址"}</span>
                </button>
                {showSlots && (
                  <div className="space-y-2.5 border-t border-hairline bg-canvas/40 px-3.5 py-3">
                    {SLOT_LABELS.map(({ key, label }) => {
                      const follows = !slots[key]?.trim() && !!masterUrl.trim();
                      const testable = key !== "cursor" && key !== "gemini";
                      return (
                        <div key={key} className="text-sm text-l2">
                          <span className="flex items-center justify-between gap-2 text-xs">
                            <span className="text-l1">
                              {label}
                              {follows && <span className="ml-1.5 text-micro text-l3">跟随主地址</span>}
                            </span>
                            <span className="font-mono text-micro text-l3">
                              {testable ? probeSummaryText(slotSum(key)) : "不支持测试"}
                            </span>
                          </span>
                          <span className="mt-1 flex items-center gap-2">
                            <input
                              aria-label={`${label} 地址`}
                              className={`${fieldClass} min-w-0 flex-1 font-mono text-xs`}
                              value={slots[key] ?? ""}
                              placeholder={follows ? masterUrl : "https://…"}
                              title={follows ? "留空 = 跟随上面的地址；填入即脱离跟随" : undefined}
                              onChange={(e) => setSlots((cur) => ({ ...cur, [key]: e.target.value }))}
                            />
                            {testable && (
                              <button
                                type="button"
                                className={`${rowActionClass} shrink-0`}
                                disabled={!!probingSlot || !effectiveSlotUrl(slots, key, masterUrl)}
                                onClick={() => void probeOne(key, false)}
                              >
                                {probingSlot === key ? "测试中…" : "测试"}
                              </button>
                            )}
                          </span>
                        </div>
                      );
                    })}
                    <button type="button" className={secondaryActionClass} disabled={probingAll} onClick={() => void probeAll()}>
                      {probingAll ? "测试中…" : "测试全部槽"}
                    </button>
                  </div>
                )}
              </div>

              <div>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-sm text-l2 transition-colors hover:bg-hover/60"
                  onClick={() => setShowAdvanced((v) => !v)}
                >
                  <FoldMark open={showAdvanced} />
                  <span className="flex-1 text-sm font-medium text-l1">Header 与中转兼容选项</span>
                  {!showAdvanced && (
                    <span className="text-micro text-l3">
                      {compatTimeout.trim() || compatNoBetas || compatNoThinking || headerText.trim()
                        ? "已开启自定义"
                        : "默认"}
                    </span>
                  )}
                </button>
                {showAdvanced && (
                  <div className="space-y-2.5 border-t border-hairline bg-canvas/40 px-3.5 py-3 text-sm text-l2">
                    <label className="block text-xs text-l2">
                      Header：名=环境变量名，每行一条
                      <textarea
                        className={`${fieldClass} mt-1 h-20 w-full font-mono text-xs`}
                        value={headerText}
                        onChange={(e) => setHeaderText(e.target.value)}
                      />
                    </label>
                    <p className="text-micro text-l3">兼容选项：这家中转有下面的毛病时再开，绑到它的连接启动和设为全局都会带上</p>
                    <label className="flex items-center gap-2 text-xs">
                      <span className="w-24 shrink-0 text-l2">请求超时</span>
                      <input
                        type="number"
                        min={1}
                        max={3600}
                        placeholder="默认"
                        className={`${fieldClass} w-24`}
                        value={compatTimeout}
                        onChange={(e) => setCompatTimeout(e.target.value)}
                      />
                      <span className="text-micro text-l3">秒。中转慢、长思考常超时时调大（Claude Code、Codex）</span>
                    </label>
                    <Checkbox
                      checked={compatNoBetas}
                      onChange={setCompatNoBetas}
                      label={
                        <span className="text-xs">
                          不发实验性请求头
                          <span className="ml-2 text-micro text-l3">中转见到 anthropic-beta 就鉴权失败或 400 时开（Claude Code）</span>
                        </span>
                      }
                    />
                    <Checkbox
                      checked={compatNoThinking}
                      onChange={setCompatNoThinking}
                      label={
                        <span className="text-xs">
                          不发思考参数
                          <span className="ml-2 text-micro text-l3">中转不收 thinking 字段、一开思考就报错时开（Claude Code）</span>
                        </span>
                      }
                    />
                  </div>
                )}
              </div>

              <div>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-sm text-l2 transition-colors hover:bg-hover/60"
                  onClick={() => setShowWallet((v) => !v)}
                >
                  <FoldMark open={showWallet} />
                  <span className="flex-1 text-sm font-medium text-l1">查余额（中转站 / 自定义 HTTP）</span>
                  <span className="text-micro text-l3">
                    {balanceMode === "http"
                      ? balanceUrl.trim()
                        ? "自定义 HTTP"
                        : "待填接口地址"
                      : balanceMode === "newapi"
                        ? "New API 兼容"
                        : isKnownWalletHost
                          ? walletToken.trim()
                            ? "已填令牌，保存后生效"
                            : editing !== "new" && editing.walletKeyHint
                              ? `已设令牌 ${editing.walletKeyHint}`
                              : "自动（已知站点）"
                          : "关闭"}
                  </span>
                </button>
                {showWallet && (
                  <div className="space-y-3 border-t border-hairline bg-canvas/40 px-3.5 py-3">
                    <div className="block text-xs text-l2">
                      <span className="mb-1 block">余额查询方式</span>
                      <div className="grid gap-1.5 sm:grid-cols-3">
                        {(
                          [
                            {
                              id: "" as const,
                              label: isKnownWalletHost ? "自动（已知站）" : "关闭",
                              hint: isKnownWalletHost ? "自动查当前站钱包" : "不在用量页查余额",
                            },
                            {
                              id: "newapi" as const,
                              label: "New API 兼容站",
                              hint: "任意 New / One API 中转",
                            },
                            {
                              id: "http" as const,
                              label: "自定义 HTTP",
                              hint: "填写返回 JSON 的查询网址",
                            },
                          ] as const
                        ).map((opt) => {
                          const active = balanceMode === opt.id;
                          return (
                            <button
                              key={opt.id || "auto"}
                              type="button"
                              onClick={() => setBalanceMode(opt.id)}
                              className={`rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                                active
                                  ? "border-field bg-seg-sel/75 text-l1"
                                  : "border-hairline bg-inset/50 text-l2 hover:bg-hover"
                              }`}
                            >
                              <div className="text-xs font-medium text-l1">{opt.label}</div>
                              <div className="text-micro text-l3">{opt.hint}</div>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {balanceMode === "http" && (
                      <label className="block text-xs text-l2">
                        余额查询地址（GET JSON）
                        <input
                          className={`${fieldClass} mt-1 w-full font-mono text-xs`}
                          value={balanceUrl}
                          onChange={(e) => setBalanceUrl(e.target.value)}
                          placeholder="https://relay.example.com/api/balance"
                        />
                        <span className="mt-1 block text-micro text-l3">
                          请求会自动带上系统访问令牌（未填则用上方推理密钥）作为 Bearer Token；返回 JSON 含{" "}
                          <code>remaining</code> / <code>used</code> / <code>total</code> / <code>currency</code>{" "}
                          或 <code>usedPercent</code> 即可识别。
                        </span>
                      </label>
                    )}

                    {walletActive && (
                      <>
                        <p className="text-micro text-l3">
                          {balanceMode === "http"
                            ? "如果余额接口需要单独的只读令牌，填在下面（不填则自动复用上方推理密钥）。"
                            : "查 New API 账户钱包余额用系统访问令牌（不是推理密钥），在站点个人设置里生成；不填时仅尝试查当前推理密钥的额度。"}
                        </p>
                        <div className="text-sm text-l2">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <label htmlFor={walletInputId}>系统访问令牌（可选）</label>
                            {editing !== "new" && editing.walletKeyHint && (
                              <button type="button" className={`${dangerGhostClass} -my-1`} onClick={() => void onClearWalletToken()}>
                                清除系统访问令牌
                              </button>
                            )}
                          </div>
                          <input
                            id={walletInputId}
                            className={`${fieldClass} mt-1 w-full`}
                            type="password"
                            value={walletToken}
                            onChange={(e) => setWalletToken(e.target.value)}
                            placeholder={
                              editing !== "new" && editing.walletKeyHint
                                ? `已保存 ${editing.walletKeyHint}，输入新令牌即替换`
                                : "不是 sk- 推理密钥"
                            }
                          />
                        </div>
                        {balanceMode !== "http" && (
                          <label className="block text-xs text-l2">
                            用户 ID（一般不用填）
                            <input
                              className={`${fieldClass} mt-1 w-full font-mono text-xs`}
                              value={walletUserId}
                              onChange={(e) => setWalletUserId(e.target.value)}
                              placeholder="老站点才要"
                            />
                          </label>
                        )}
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            disabled={walletTesting || editing === "new" || dirty}
                            title={
                              editing === "new" || dirty
                                ? "请先点右上角保存网关，再测试余额查询"
                                : "立即按已保存配置向该站点查询一次余额"
                            }
                            onClick={async () => {
                              if (editing === "new" || walletTesting) return;
                              setWalletTesting(true);
                              setWalletTestResult(null);
                              try {
                                const rows = await invoke<GatewayBalanceDto[]>("gateway_balance_overview", {
                                  force: true,
                                });
                                const hit = rows.find((r) => r.gatewayId === editing.id);
                                if (!hit) {
                                  setWalletTestResult({
                                    ok: false,
                                    text: "未返回该网关的余额记录，请确认已保存且密钥/地址有效",
                                  });
                                } else if (!hit.ok) {
                                  setWalletTestResult({
                                    ok: false,
                                    text: hit.error || "余额接口返回异常",
                                  });
                                } else if (hit.unlimited) {
                                  setWalletTestResult({
                                    ok: true,
                                    text: "查询成功：当前密钥不限额度",
                                  });
                                } else {
                                  const sym = hit.currency === "CNY" ? "¥" : hit.currency === "USD" ? "$" : "";
                                  const rem = hit.remaining != null ? `${sym}${hit.remaining.toFixed(2)}` : "已连通";
                                  setWalletTestResult({
                                    ok: true,
                                    text: `查询成功：当前可用余额 ${rem}${hit.account ? `（${hit.account}）` : ""}`,
                                  });
                                }
                              } catch (e) {
                                setWalletTestResult({ ok: false, text: `查询失败：${String(e)}` });
                              } finally {
                                setWalletTesting(false);
                              }
                            }}
                            className={rowActionClass}
                          >
                            {walletTesting ? "查询中…" : "测试查余额"}
                          </button>
                          {(editing === "new" || dirty) && (
                            <span className="text-micro text-l4">改完先点右上角保存，再测试查余额</span>
                          )}
                        </div>
                        {walletTestResult && (
                          <InlineNotice tone={walletTestResult.ok ? "ok" : "err"}>
                            {walletTestResult.text}
                          </InlineNotice>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="@container">
            {gateways.length === 0 ? (
              <EmptyState
                title="还没有网关"
                detail="新建一个 API 网关后，可同时绑给多个 Agent 共用同一把密钥与模型池。"
                action={
                  <button type="button" onClick={() => openEdit("new")} className={primaryActionClass}>
                    新建网关
                  </button>
                }
              />
            ) : (() => {
              const rows = gatewayPickerRows(gateways);
              const gridCols =
                "grid-cols-[minmax(0,1fr)_auto] @min-[47rem]:grid-cols-[minmax(12.5rem,1.05fr)_minmax(11.25rem,1.35fr)_6.5rem_12.75rem]";

              return (
                <div className="overflow-hidden rounded-lg border border-hairline">
                  <div
                    className={`hidden items-center gap-x-3 border-b border-hairline bg-rail2/70 px-3 py-1.5 text-micro text-l4 @min-[47rem]:grid ${gridCols}`}
                  >
                    <span className="min-w-0 truncate pl-[34px]">网关与密钥</span>
                    <span className="min-w-0 truncate">支持协议与模型池</span>
                    <span className="min-w-0 truncate">已绑 CLI</span>
                    <span className="min-w-0 truncate pr-1 text-right">操作</span>
                  </div>
                  <ul className="divide-y divide-hairline">
                    {rows.map((row) => {
                      const g = gateways.find((item) => item.id === row.id);
                      if (!g) return null;
                      const boundProfiles = profiles.filter((p) => p.gatewayId === g.id);
                      const n = boundProfiles.length;
                      const distinctAgents = [...new Set(boundProfiles.map((p) => p.agent))];
                      const health = gatewayHealth(g);
                      const busy = rowProbingId === g.id || listFetchingId === g.id;
                      const hosts = gatewayHosts(g.slots);
                      const hostText = hosts.length ? hosts.join(" / ") : "未填端点";
                      const keyLabel = g.noAuth
                        ? "本地免密"
                        : g.keyHint?.trim()
                          ? `密钥 ${g.keyHint.trim()}`
                          : "缺密钥";
                      const displaySlots = gatewayFilledSlots(g.slots).filter((s) => s !== "Cursor");
                      const activeModelCount = g.models.filter((m) => m.status !== "stale").length;
                      const needsKeyFix = health.tone === "err" || health.tone === "warn";

                      return (
                        <li
                          key={g.id}
                          className={`group grid cursor-pointer items-center gap-x-3 gap-y-2 px-3 py-2.5 transition-colors hover:bg-hover ${gridCols} ${
                            health.tone === "err" ? "bg-err/5" : ""
                          }`}
                          onClick={() => openEdit(g)}
                        >
                          {/* 第一列：图标 + 名称 + 健康胶囊 + 主机与密钥尾号 */}
                          <span className="flex min-w-0 items-center gap-2.5 overflow-hidden">
                            <VendorIcon vendor={vendorForGateway(g)} name={row.name} />
                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 items-center gap-2">
                                <button
                                  type="button"
                                  className="truncate text-sm font-medium text-l1"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openEdit(g);
                                  }}
                                >
                                  {row.name}
                                </button>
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
                                  title={[health.label, health.detail].filter(Boolean).join("；")}
                                >
                                  <span aria-hidden="true" className={`size-1.5 rounded-full ${healthDot[health.tone]}`} />
                                  <span>{busy ? "处理中…" : health.tone === "ok" ? "正常" : health.label}</span>
                                </span>
                              </span>
                              <span className="mt-0.5 flex min-w-0 items-center font-mono text-micro text-l3" title={row.detail}>
                                <span className="truncate">{hostText}</span>
                                <span className="mx-1 shrink-0 font-sans text-l4">·</span>
                                <span className={`shrink-0 ${health.tone === "warn" || health.tone === "err" ? "text-err-text" : "text-l2"}`}>
                                  {keyLabel}
                                </span>
                              </span>
                            </span>
                          </span>

                          {/* 第二列：已开通协议槽胶囊 + 模型数（严格裁切不越界；按容器宽度自适应展开 1 / 2 / 4 个协议） */}
                          <span
                            className="hidden min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap @min-[47rem]:flex"
                            title={displaySlots.join(" / ")}
                          >
                            {displaySlots.slice(0, 1).map((slotName) => (
                              <span
                                key={slotName}
                                className="shrink-0 rounded border border-hairline bg-inset px-1.5 py-px text-micro text-l2"
                              >
                                {slotName}
                              </span>
                            ))}
                            {displaySlots.slice(1, 2).map((slotName) => (
                              <span
                                key={slotName}
                                className="hidden shrink-0 rounded border border-hairline bg-inset px-1.5 py-px text-micro text-l2 @min-[52rem]:inline-flex"
                              >
                                {slotName}
                              </span>
                            ))}
                            {displaySlots.slice(2, 4).map((slotName) => (
                              <span
                                key={slotName}
                                className="hidden shrink-0 rounded border border-hairline bg-inset px-1.5 py-px text-micro text-l2 @min-[63rem]:inline-flex"
                              >
                                {slotName}
                              </span>
                            ))}
                            {displaySlots.length > 1 && (
                              <span className="shrink-0 rounded border border-hairline bg-inset px-1.5 py-px text-micro tabular-nums text-l3 @min-[52rem]:hidden">
                                +{displaySlots.length - 1}
                              </span>
                            )}
                            {displaySlots.length > 2 && (
                              <span className="hidden shrink-0 rounded border border-hairline bg-inset px-1.5 py-px text-micro tabular-nums text-l3 @min-[52rem]:inline-flex @min-[63rem]:hidden">
                                +{displaySlots.length - 2}
                              </span>
                            )}
                            <span className="ml-1 shrink-0 text-xs tabular-nums text-l3">
                              {activeModelCount > 0 ? `${activeModelCount} 个模型` : "未拉目录"}
                            </span>
                          </span>

                          {/* 第三列：已绑 CLI 图标簇与连接数（左对齐紧跟列头，与右侧操作符号拉开呼吸间距） */}
                          <span className="hidden min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap @min-[47rem]:flex">
                            {n > 0 ? (
                              <>
                                <span className="flex shrink-0 items-center -space-x-1">
                                  {distinctAgents.slice(0, 3).map((agId) => {
                                    const agLabel = AGENTS.find((a) => a.id === agId)?.label ?? agId;
                                    return (
                                      <span key={agId} className="rounded-full bg-canvas p-0.5" title={agLabel}>
                                        <AgentIcon agent={agId} label={agLabel} size={14} />
                                      </span>
                                    );
                                  })}
                                </span>
                                <span className="shrink-0 text-xs tabular-nums text-l2">{n} 连接</span>
                              </>
                            ) : (
                              <span className="shrink-0 rounded-full bg-warn px-2 py-px text-micro text-warn-text">
                                暂未绑 CLI
                              </span>
                            )}
                          </span>

                          {/* 第四列：常驻符号操作（测试 / 刷新模型目录 / 删除）+ 主操作 + 右箭头 */}
                          <span className="flex min-w-0 items-center justify-end gap-1 whitespace-nowrap">
                            <span className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                              <span className="flex items-center gap-0.5 text-l3">
                                <RowAction icon={<Activity className="size-3.5" />} tip="测试（用已保存的地址和密钥）" label={`测试 ${row.name}`} onClick={() => void probeListed(g)} />
                                <RowAction icon={<RefreshCw className="size-3.5" />} tip="重新获取模型目录" label={`获取 ${row.name} 的模型`} onClick={() => void refreshListedCatalog(g)} />
                                <RowAction icon={<Trash2 className="size-3.5" />} tip="删除网关" label={`删除 ${row.name}`} onClick={() => void onDelete(g)} />
                              </span>
                              {needsKeyFix ? (
                                <button
                                  type="button"
                                  className={`${rowActionClass} text-err-text`}
                                  onClick={() => openEdit(g)}
                                >
                                  去修密钥
                                </button>
                              ) : n === 0 ? (
                                <button
                                  type="button"
                                  className={rowActionClass}
                                  title="基于这个网关快速为已安装的 CLI 创建连接"
                                  onClick={() =>
                                    activeModelCount > 0
                                      ? setAutoConfigFor(g.id)
                                      : onAddConnection
                                        ? void goAddConnection(g.id)
                                        : setAutoConfigFor(g.id)
                                  }
                                >
                                  一键绑 CLI
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className={rowActionClass}
                                  title="一键配置各 CLI：给每个装了的 CLI 各建一条连接"
                                  onClick={() => setAutoConfigFor(g.id)}
                                >
                                  配齐 CLI
                                </button>
                              )}
                            </span>
                            <button
                              type="button"
                              aria-label={`编辑 ${row.name}`}
                              title="编辑网关与模型参数"
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-l3 transition-colors hover:bg-hover hover:text-l1"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEdit(g);
                              }}
                            >
                              <ChevronRight
                                aria-hidden="true"
                                className="size-4 transition-transform group-hover:translate-x-0.5"
                              />
                            </button>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })()}
          </div>
        )}
      </div>
      {(() => {
        const g = autoConfigFor ? gateways.find((x) => x.id === autoConfigFor) : undefined;
        return g ? (
          <GatewayAutoConfig
            gateway={g}
            dirty={editing !== null && editing !== "new" && editing.id === g.id && dirty}
            open
            onClose={() => setAutoConfigFor(null)}
          />
        ) : null;
      })()}
    </PagePanel>
  );
}
