import type { ChatChannelSnapshot } from "../chat-channel";
import { officialModelLabel, type OfficialAliasTable } from "../official-model-names";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpToLine,
  Check,
  ChevronDown,
  ChevronLeft,
  History,
  Info,
  Lock,
  RotateCcw,
  Search,
  Star,
  X,
} from "lucide-react";
import { AGENTS } from "../types";
import type { DetectResult, EffortUnavailableReason, ModelCapabilityDto, Profile } from "../types";
import { useAppStore } from "../store";
import { useMenuKeyNav } from "../menu-key-nav";
import { useRuntimeModelEffort } from "../runtime-model-effort";
import { connectionModels, readModelHistory } from "../model-history";
import { nonChatReason } from "../model-kinds";
import { modelCapsLabel } from "../model-caps-label";
import { clipBounds, pickPopoverSide, popoverRoom } from "../popover-side";
import { IS_MAC } from "../hotkeys";
import { profileQuotaKind } from "../chat-quota";
import { ensurePlanQuotaFresh, ensureWalletBalanceFresh } from "./ChatQuotaRing";
import {
  AGENT_ORDER_CHANGED_EVENT,
  describeUnavailableEffort,
  FAVORITE_CHANGED_EVENT,
  filterValidFavorites,
  isCustomAgentOrder,
  isFavoriteTarget,
  moveRailAgentBy,
  normalizeAgentOrder,
  partitionRailAgents,
  profileCardQuota,
  readAgentOrder,
  readFavoriteCombos,
  reorderRailAgentIds,
  searchPickerEntries,
  toggleFavoriteCombo,
  writeAgentOrder,
  writeFavoriteCombos,
} from "../chat-model-picker";
import {
  clampTabDragDx,
  rubberbandTabDx,
  tabDragSettleDx,
  tabDragShift,
  tabDragTarget,
  type TabSlot,
} from "../tab-drag";
import ContextMenu, { type ContextMenuItem } from "./ContextMenu";
import { relayAgentRows, relayModeRows, type RelayAgentRow } from "../chat-relay";
import ContextRing from "./ContextRing";
import type { ContextSnapshot } from "../composer-assist";
import EffortMark from "./EffortMark";
import { effortDepth, effortTone } from "../effort-depth";
import type { LaunchCombo } from "../launch-combos";
import { breakdownRequest } from "../context-breakdown";
import { ChatBetaNotes, useChatBeta, type NativeModeToggle } from "./ChatBetaBadge";
import { AgentMark, type RelayMenuProps } from "./RelayPicker";
import { confirmDialog } from "./ConfirmDialog";
import { HoverTip, useHoverTip } from "./HoverTip";
import type {
  LaunchPickState,
  NativePermissionMode,
  TabStatus,
} from "../pages/TerminalPage";

/** 进程已退出、还能接着聊时：选「接着聊用哪个模型 / 思考档」（写标签的启动选择，下次启动生效） */
export interface NextLaunchPick {
  models: string[];
  model: string;
  onModel: (model: string) => void;
  effortLevels: string[];
  effortReason?: EffortUnavailableReason | null;
  effortProbeNote?: string | null;
  effort: string;
  onEffort: (level: string) => void;
}

type LaunchProps = {
  kind: "launch";
  pick: LaunchPickState;
  onAgent: (id: string) => void;
  onProfile: (id: string) => void;
  onModel: (model: string) => void;
  onEffort: (level: string) => void;
  onPermission: (permission: "discuss" | "write_tree", mode?: NativePermissionMode | null) => void;
  /** 「最近在这个项目用过」的搭配（launch-combos.ts；连接已删的调用方先滤掉） */
  combos?: LaunchCombo[];
  /** 搭配标题里的项目名 */
  combosWhere?: string | null;
  /** 点一套搭配：Agent + 连接 + 模型 + 思考档一起换 */
  onCombo?: (combo: LaunchCombo) => void;
} & SharedProps;

export type { RelayMenuProps };

type SharedProps = {
  /** 换一家接着做；没有记录（新对话）或自定义运行时不传 */
  relay?: RelayMenuProps | null;
  channel?: ChatChannelSnapshot | null;
  live?: boolean;
  /** 输入框里有要模型看的图（plain = 普通图片附件；marks = 接着改的图上画了标注）：看不了图的模型在名单里标出来，
   *  当前模型看不了时经 onImageWarning 告诉输入框。接着改的图没标过不算（只交路径给出图工具，chat-image.ts composerImageKind） */
  imageKind?: "plain" | "marks" | null;
  onImageWarning?: (warning: string | null) => void;
  /** 菜单底部「测试版」那一行点开后的「切到终端」 */
  onOpenTerminal?: () => void;
  /** 同一处的「原生模式」开关（这家已点亮才给，chat-fidelity.ts nativeModeAvailable） */
  native?: NativeModeToggle | null;
  /** 在终端启动面板中使用时隐藏聊天层兼容/测试版说明角标 */
  hideChatBeta?: boolean;
  /** 菜单水平对齐边（嵌套输入台左下角传 left，避免向左溢出） */
  align?: "left" | "right";
  /** 菜单展开/收起时通知调用方（用于让输入框右上沿边宠物自动淡退让位） */
  onOpenChange?: (open: boolean) => void;
};

type RuntimeProps = {
  kind: "runtime";
  status: TabStatus | null;
  profileModels: string[];
  modelSwitch: DetectResult["modelSwitch"];
  effort: DetectResult["effort"];
  submitCsiU: boolean;
  onTuiCommand: (cmd: string) => void;
  /** 唤起 CLI 自己的选择器之后：露出下方终端（选择器可能很长，聊天层的确认卡不一定认得全） */
  onPicker?: () => void;
  next?: NextLaunchPick | null;
  /** 上一轮请求喂进去的 token（输入 + 缓存），画上下文用量圆环用；没有为 null */
  contextUsed?: number | null;
  /** 原生通道上报的上下文窗口上限兜底（模型能力库查不到窗口时用） */
  contextWindowFallback?: number | null;
  /** 上一轮上下文快照（缓存复用 / 新增输入 / 压缩次数） */
  contextSnapshot?: ContextSnapshot | null;
  /** 圆环画在芯片右边；芯片挂进底部状态栏时由状态栏画（它手里有本段用量和连接名），这里传 false */
  showRing?: boolean;
  /** 上下文浮层里的「压缩上下文」（斜杠面板 Mesa 组同一个动作；这家没有压缩命令或没在运行时不给） */
  onCompact?: (() => void) | null;
  /** 停下 Agent、带新模型 / 思考档接回原对话（会写回 CLI 全局配置的切换走这条，switch-strategy.ts） */
  onRelaunch?: (patch: { model?: string; effort?: string | null }) => void;
  /** 原生模式会话内原地热切模型 / 思考档（ACP / Claude 原生，不重启进程） */
  onInlineSwitch?: (patch: { model?: string; effort?: string | null }) => void | Promise<boolean>;
  /** 换同家另一条连接接着这段对话（标签动作 switchConnection：停下、换连接、按原会话接回）；没有会话可接回时不传 */
  onSwitchConnection?: ((profileId: string) => void) | null;
  /** 正在生成：换连接会打断这一轮，置灰（同「换权限」） */
  busy?: boolean;
} & SharedProps;

/** 菜单最高多少（px）：左轨 + 配置微卡 + 模型滚区 + 底部星光尘轨的黄金视窗上限 */
const MENU_CAP = 500;
const NO_HIDDEN: string[] = [];

/**
 * 聊天输入框右下的「Agent · 配置 · 模型 · 思考」空间切换器（2026-12-07 方案 1 + 做法 A）：
 * - 左栏 48px 纯净图标轨：开聊前一键换 Agent（未安装折叠进底部「···」），对话中点别家直接预览跨家接力；
 * - 右主区顶行：极薄抬头 + 右上角「★ | 🔍」合体微胶囊（支持直接打字秒搜，空搜态展示收藏搭配 ⌘1–⌘4 与最近用过）；
 * - 中上段：多配置时横排「配置微卡带」（自带实时余量/余额与底部细进度条），一步切配置不钻二级屏；
 * - 中段：模型列表（能力灰字、看图警告、非对话置灰、悬停 ☆ 收藏）；
 * - 底舱固定托底：原汁原味星光尘轨 / 折射石英自动晶柱；对话中浏览别家 Agent 时原地平滑翻转成「接力交接底舱」。
 */
export default function ChatModelMenu(props: LaunchProps | RuntimeProps) {
  const launch = props.kind === "launch" ? props : null;
  const runtime = props.kind === "runtime" ? props : null;

  // Codex 会话里存的图（2026-11-11）：上下文圆环到 8MB 变橙并说明；每轮用量变了再读一次
  const [imageBytes, setImageBytes] = useState<number | null>(null);
  const imgAgent = runtime?.status?.agentId ?? null;
  const imgSession = runtime?.status?.sessionId ?? null;
  const imgTick = runtime?.contextUsed ?? null;
  useEffect(() => {
    if (imgAgent !== "codex" || !imgSession) {
      setImageBytes(null);
      return;
    }
    let stale = false;
    void invoke<number>("session_image_bytes", { agent: imgAgent, sessionId: imgSession })
      .then((b) => {
        if (!stale) setImageBytes(b);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [imgAgent, imgSession, imgTick]);

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"main" | "beta">("main");
  // 做法 A：右上角 ★|🔍 合体速达抽屉（平时收起不占空间；空搜态=收藏+最近，输入态=全库检索）
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickFocusSearch, setQuickFocusSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [showExtraAgents, setShowExtraAgents] = useState(false);
  // 对话中点击左栏别家 Agent 时的接力预览状态
  const [relayBrowseAgent, setRelayBrowseAgent] = useState<string | null>(null);
  const [relayDraftProfile, setRelayDraftProfile] = useState<string>("");
  const [relayDraftModel, setRelayDraftModel] = useState<string>("");
  const [relayDraftMode, setRelayDraftMode] = useState<"new" | "resume" | null>(null);

  const [rawFavorites, setRawFavorites] = useState<LaunchCombo[]>(() => readFavoriteCombos());
  const [agentOrder, setAgentOrder] = useState<string[]>(() => readAgentOrder());
  const [railMenu, setRailMenu] = useState<{ x: number; y: number; agentId: string } | null>(null);
  const [railDrag, setRailDrag] = useState<{
    id: string;
    from: number;
    target: number;
    dy: number;
    slots: TabSlot[];
    settling: boolean;
  } | null>(null);

  useEffect(() => {
    const syncFav = () => setRawFavorites(readFavoriteCombos());
    const syncOrder = () => setAgentOrder(readAgentOrder());
    window.addEventListener(FAVORITE_CHANGED_EVENT, syncFav);
    window.addEventListener(AGENT_ORDER_CHANGED_EVENT, syncOrder);
    return () => {
      window.removeEventListener(FAVORITE_CHANGED_EVENT, syncFav);
      window.removeEventListener(AGENT_ORDER_CHANGED_EVENT, syncOrder);
    };
  }, []);
  useEffect(() => {
    if (open) {
      setRawFavorites(readFavoriteCombos());
      setAgentOrder(readAgentOrder());
    }
  }, [open]);

  const onOpenChange = props.onOpenChange;
  useEffect(() => {
    onOpenChange?.(open);
    return () => {
      if (open) onOpenChange?.(false);
    };
  }, [open, onOpenChange]);

  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const railNavRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const suppressRailClickRef = useRef(false);
  const railSettleTimerRef = useRef<number | null>(null);
  const railDragCleanupRef = useRef<(() => void) | null>(null);
  const agentOrderRef = useRef(agentOrder);
  agentOrderRef.current = agentOrder;

  const profiles = useAppStore((s) => s.profiles);
  const agents = useAppStore((s) => s.agents);
  const gateways = useAppStore((s) => s.gateways);
  const planQuotaRows = useAppStore((s) => s.planQuotaRows);
  const walletBalanceRows = useAppStore((s) => s.walletBalanceRows);
  const hiddenProfiles = useAppStore((s) => s.settings?.hiddenProfiles) ?? NO_HIDDEN;

  const status = runtime?.status ?? null;
  const rt = useRuntimeModelEffort({
    status,
    profileId: status?.profileId ?? null,
    launchModel: status?.launchModel ?? null,
    modelSwitch: runtime?.modelSwitch ?? null,
    effort: runtime?.effort ?? null,
    submitCsiU: runtime?.submitCsiU ?? false,
    send: runtime?.onTuiCommand,
    relaunch: runtime?.onRelaunch,
    channel: props.channel ?? null,
    inlineSwitch: runtime?.onInlineSwitch,
  });
  const relaunchWaiting = Boolean(runtime) && rt.relaunchBlocked && (rt.modelWaitsForTurn || rt.effortWaitsForTurn);

  const live = Boolean(status?.running && status.ptyId);
  const next = runtime && !live ? (runtime.next ?? null) : null;
  const agentId = launch ? launch.pick.agentId : (status?.agentId ?? "");
  const profileId = launch ? launch.pick.profileId : (status?.profileId ?? "");
  const agentLabel = AGENTS.find((a) => a.id === agentId)?.label ?? (agentId || "选择 Agent");
  const profile = profiles.find((p) => p.id === profileId);
  const profileLabel = launch
    ? (launch.pick.profiles.find((p) => p.value === profileId)?.label ?? "选择配置")
    : (profile?.name ?? "");

  const switchConn = runtime?.onSwitchConnection ?? null;
  const connAlternatives = useMemo(
    () =>
      switchConn
        ? profiles.filter((p) => p.agent === agentId && p.id !== profileId && !hiddenProfiles.includes(p.id))
        : [],
    [switchConn, profiles, agentId, profileId, hiddenProfiles],
  );
  const beta = useChatBeta(agentId || null, Boolean(props.native?.on));
  const via = profileLabel && profileId ? ` · 经「${profileLabel}」` : "";

  // 接力可用列表（对话中 / 接回前且调用方给了 relay 时，左轨直接列出别家 Agent）
  const relayAvailable = Boolean(props.relay?.state.available);
  const relayOnLoad = props.relay?.onLoad;
  useEffect(() => {
    if (open && relayAvailable) relayOnLoad?.();
  }, [open, relayAvailable, relayOnLoad]);

  const relayRows: RelayAgentRow[] = useMemo(() => {
    if (!relayAvailable || !props.relay) return [];
    return relayAgentRows({
      currentAgent: agentId,
      agents: AGENTS.map((a) => ({
        id: a.id,
        label: a.label,
        installed: agents.find((x) => x.id === a.id)?.binaryPath != null,
      })),
      profiles: profiles.map((p) => ({ id: p.id, agent: p.agent, name: p.name, models: p.models })),
      hiddenProfiles,
      options: props.relay.state.options,
      lastProfile: (ag) => {
        try {
          return localStorage.getItem(`ccode.lastProfile.${ag}`);
        } catch {
          return null;
        }
      },
    });
  }, [relayAvailable, props.relay, agentId, agents, profiles, hiddenProfiles]);

  const activeRelayRow = useMemo(
    () => (relayBrowseAgent ? (relayRows.find((r) => r.agentId === relayBrowseAgent) ?? null) : null),
    [relayBrowseAgent, relayRows],
  );

  // 开聊前完整左轨（不含 resumePick） vs 对话中/接回前接力左轨（均按自定义 agentOrder 排布）
  const canPickAnyAgent = Boolean(launch && !launch.pick.resumePick);
  const railPartition = useMemo(
    () =>
      canPickAnyAgent
        ? partitionRailAgents({ agents, profiles, hiddenProfiles, currentAgentId: agentId, agentOrder })
        : { primary: [], extra: [] },
    [canPickAnyAgent, agents, profiles, hiddenProfiles, agentId, agentOrder],
  );
  const visibleLaunchRail = useMemo(
    () => (showExtraAgents ? [...railPartition.primary, ...railPartition.extra] : railPartition.primary),
    [showExtraAgents, railPartition],
  );
  const visibleRelayRail = useMemo(() => {
    if (canPickAnyAgent || relayRows.length === 0) return [];
    const byId = new Map<string, (typeof AGENTS)[number]>(AGENTS.map((a) => [a.id, a]));
    const allowed = new Set<string>([agentId, ...relayRows.map((r) => r.agentId)]);
    return normalizeAgentOrder(agentOrder)
      .filter((id) => allowed.has(id))
      .map((id) => byId.get(id))
      .filter((a): a is (typeof AGENTS)[number] => Boolean(a));
  }, [canPickAnyAgent, relayRows, agentId, agentOrder]);
  const visibleRailIds = useMemo(
    () => (canPickAnyAgent ? visibleLaunchRail.map((a) => a.id) : visibleRelayRail.map((a) => a.id)),
    [canPickAnyAgent, visibleLaunchRail, visibleRelayRail],
  );
  const showRail = canPickAnyAgent || relayRows.length > 0;

  // 打开弹层时：仅当可见配置里确有订阅/钱包通道时后台静默保鲜额度（内置 2 分钟去重，零冗余开销）
  useEffect(() => {
    if (!open) return;
    let needPlan = false;
    let needWallet = false;
    for (const p of profiles) {
      if (p.agent !== agentId) continue;
      const k = profileQuotaKind(p, gateways);
      if (k === "plan") needPlan = true;
      else if (k === "wallet") needWallet = true;
    }
    if (needPlan) ensurePlanQuotaFresh();
    if (needWallet) ensureWalletBalanceFresh();
  }, [open, agentId, profiles, gateways]);

  // ---- 模型名单与当前模型 ----
  let models: string[];
  let currentModel: string;
  if (launch) {
    models = launch.pick.models;
    currentModel = launch.pick.model.trim() || models[0] || "";
  } else if (next) {
    models = next.models;
    currentModel = next.model.trim() || models[0] || "";
  } else {
    const profileBase = runtime?.profileModels ?? [];
    const base = profileBase.length > 0 ? profileBase : (props.channel?.nativeConfig?.models ?? []);
    const canonicalShown = rt.shownModel
      ? (base.find((m) => m.toLowerCase() === rt.shownModel.toLowerCase()) ?? rt.shownModel)
      : "";
    models = connectionModels(
      canonicalShown && !base.includes(canonicalShown) ? [canonicalShown, ...base] : base,
      readModelHistory(agentId, status?.profileId),
    );
    currentModel = canonicalShown;
  }

  const caps = useModelCaps(open || props.imageKind ? models : [], profile?.gatewayId ?? null);
  const officialAliases = useOfficialAliases(profile?.accountType === "official");
  const nameOf = (m: string) =>
    profile?.accountType === "official"
      ? officialModelLabel(agentId, m, officialAliases)
      : { text: m, tip: m };
  const hasImages = Boolean(props.imageKind);

  // 合并 store profiles 与当前 launch.pick.profiles 用于收藏有效性校验（兼容最小测试环境）
  const knownProfiles = useMemo(() => {
    if (!launch) return profiles;
    const ids = new Set(profiles.map((p) => p.id));
    const extras = launch.pick.profiles
      .filter((p) => !ids.has(p.value))
      .map((p) => ({ id: p.value, agent: launch.pick.agentId }));
    return extras.length > 0 ? [...profiles, ...extras] : profiles;
  }, [launch, profiles]);

  const validFavorites = useMemo(
    () => (canPickAnyAgent ? filterValidFavorites(rawFavorites, knownProfiles, hiddenProfiles) : []),
    [canPickAnyAgent, rawFavorites, knownProfiles, hiddenProfiles],
  );

  // 和当前选择一模一样的那套不列在「最近用过」
  const shownCombos = useMemo(
    () =>
      (launch?.combos ?? []).filter(
        (c) =>
          !(
            c.agentId === launch?.pick.agentId &&
            c.profileId === launch?.pick.profileId &&
            c.model === launch?.pick.model.trim() &&
            c.effort === launch?.pick.effort
          ),
      ),
    [launch],
  );

  const imageWarning =
    hasImages && currentModel && caps.vision[currentModel] === false
      ? props.imageKind === "marks"
        ? `${currentModel} 看不了图，图上的标注它看不到，只会按你写的字在原图上改。要按标注改，换个能看图的模型`
        : `${currentModel} 看不了图：带图发出去会报错，这段对话之后也会接着报错。先移除图片，或换个能看图的模型`
      : null;
  const onImageWarning = props.onImageWarning;
  useEffect(() => {
    onImageWarning?.(imageWarning);
  }, [imageWarning, onImageWarning]);

  // ---- 思考档 ----
  const effortChoices: { value: string; label: string }[] | null = launch
    ? launch.pick.effortLevels.length > 0
      ? [{ value: "", label: "默认" }, ...launch.pick.effortLevels.map((l) => ({ value: l, label: l }))]
      : null
    : next
      ? next.effortLevels.length > 0
        ? [{ value: "", label: "默认" }, ...next.effortLevels.map((l) => ({ value: l, label: l }))]
        : null
      : rt.effortSwitchable
        ? rt.levels.map((l) => ({ value: l, label: l }))
        : null;
  const currentEffort = launch
    ? launch.pick.effort
    : next
      ? next.effort
      : rt.effortIdx >= 0
        ? rt.levels[rt.effortIdx]
        : null;
  const runtimeEffortText =
    rt.effortIdx >= 0
      ? rt.levels[rt.effortIdx]
      : (rt.knownEffort ?? (rt.effortSeenDefault || rt.combo?.thinking ? "默认" : null));

  const chipModel = (m: string) =>
    !m ? m : profile?.accountType === "official" ? nameOf(m).text : officialModelLabel(agentId, m, {}).text;

  // ---- 芯片文字 ----
  let label: string;
  let title: string;
  let chipEffort: string | null;
  if (launch) {
    const noConn = launch.pick.profiles.length === 0;
    label = noConn ? `${agentLabel} · 还没有连接` : chipModel(currentModel) || agentLabel;
    chipEffort = noConn ? null : launch.pick.effort || null;
    title = `${agentLabel}${profileId ? ` · ${profileLabel}` : ""}${currentModel ? ` · ${currentModel}` : ""}\n${
      launch.pick.resumePick
        ? "这段对话上次用的配置；接着聊前可以换配置、模型和思考强度"
        : "选择这次用哪个 Agent、配置、模型和思考强度（发出第一句前都能改）"
    }`;
  } else if (next) {
    label = chipModel(currentModel) || "模型";
    chipEffort = next.effort || null;
    title = `${[label, chipEffort].filter(Boolean).join(" · ")}${via}\n接着聊时用的模型和思考强度（下次启动生效）`;
  } else {
    label = chipModel(rt.shownModel) || "模型";
    chipEffort = runtimeEffortText;
    const shown = [label, chipEffort].filter(Boolean).join(" · ");
    title = !live
      ? "Agent 没在运行"
      : rt.modelState === "pending"
        ? `${shown}\n已发送切换，等 CLI 回显确认`
        : rt.modelState === "unverifiable"
          ? `${shown}\n已发送切换；这家 CLI 不回显当前模型，以终端里显示的为准`
          : `${agentLabel} · ${shown}${via}\n换模型或思考强度`;
  }
  const chipEffortLevels = effortChoices ? effortChoices.map((c) => c.value).filter(Boolean) : [];
  const chipEffortTone = chipEffort
    ? effortTone(effortDepth(chipEffort === "默认" ? "" : chipEffort, chipEffortLevels), chipEffort)
    : "default";

  const relayPicked = props.relay?.state.pick ?? null;
  const chipAgent = relayPicked ? relayPicked.agentId : agentId;
  if (relayPicked) {
    const who = AGENTS.find((a) => a.id === relayPicked.agentId)?.label ?? relayPicked.agentId;
    const conn = profiles.find((p) => p.id === relayPicked.profileId)?.name;
    label = relayPicked.model || who;
    chipEffort = null;
    title = `${who}${conn ? ` · ${conn}` : ""}${relayPicked.model ? ` · ${relayPicked.model}` : ""}\n下一句交给它接着做`;
  }
  const pendingMark = !relayPicked && !launch && !next && rt.modelState !== "confirmed";

  // 菜单打开/切屏的键盘导航与自动滚动定位（速达搜索框聚焦时不抢焦点）
  useMenuKeyNav(menuRef, open && !quickOpen, `${view}:${agentId}:${relayBrowseAgent ?? ""}`);

  const [side, setSide] = useState<"above" | "below">("above");
  const [room, setRoom] = useState(MENU_CAP);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = menuRef.current;
      if (!rootRef.current || !menu) return;
      const anchor = rootRef.current.getBoundingClientRect();
      const body = bodyRef.current;
      const natural = menu.offsetHeight + (body ? body.scrollHeight - body.clientHeight : 0);
      const bounds = clipBounds(rootRef.current);
      const s = pickPopoverSide(anchor, bounds, Math.min(natural, MENU_CAP));
      setSide(s);
      setRoom(popoverRoom(anchor, bounds, s, MENU_CAP));
    };
    place();
    const body = bodyRef.current;
    const selected = body?.querySelector<HTMLElement>('[data-selected="true"]');
    if (body && selected) {
      const top = selected.offsetTop;
      if (top + selected.offsetHeight > body.clientHeight) body.scrollTop = top - body.clientHeight / 2;
    }
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, view, quickOpen, agentId, relayBrowseAgent]);

  // 速达抽屉展开并要求聚焦搜索框时自动聚焦
  useEffect(() => {
    if (open && quickOpen && quickFocusSearch) {
      setQuickFocusSearch(false);
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [open, quickOpen, quickFocusSearch]);

  // 关闭时复位临时视图状态
  useEffect(() => {
    if (!open) {
      setView("main");
      setQuickOpen(false);
      setQuickFocusSearch(false);
      setSearchQuery("");
      setShowExtraAgents(false);
      setRelayBrowseAgent(null);
      setRailMenu(null);
      setRailDrag(null);
      railDragCleanupRef.current?.();
      if (railSettleTimerRef.current != null) {
        window.clearTimeout(railSettleTimerRef.current);
        railSettleTimerRef.current = null;
      }
    }
  }, [open]);

  // 卸载兜底：若拖拽中途组件卸载，清理 window 监听与定时器
  useEffect(() => {
    return () => {
      railDragCleanupRef.current?.();
      if (railSettleTimerRef.current != null) {
        window.clearTimeout(railSettleTimerRef.current);
        railSettleTimerRef.current = null;
      }
    };
  }, []);

  function commitAgentOrder(next: string[] | null) {
    const normalized = normalizeAgentOrder(next);
    setAgentOrder(normalized);
    writeAgentOrder(next);
  }

  function startRailDrag(e: React.PointerEvent<HTMLButtonElement>, id: string) {
    if (e.button !== 0 || visibleRailIds.length <= 1) return;
    const navEl = railNavRef.current;
    if (!navEl) return;
    const startY = e.clientY;
    const snapshotIds = [...visibleRailIds];
    let active = false;
    let slots: TabSlot[] = [];
    let from = 0;
    let lastTarget = 0;

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      if (railDragCleanupRef.current === cleanup) railDragCleanupRef.current = null;
    };
    railDragCleanupRef.current?.();
    railDragCleanupRef.current = cleanup;
    const finish = (ev: PointerEvent) => {
      cleanup();
      if (!active) return;
      suppressRailClickRef.current = true;
      const swallow = (ce: MouseEvent) => {
        ce.preventDefault();
        ce.stopPropagation();
      };
      window.addEventListener("click", swallow, { capture: true });
      window.setTimeout(() => {
        suppressRailClickRef.current = false;
        window.removeEventListener("click", swallow, { capture: true });
      }, 0);
      if (ev.type === "pointercancel" || lastTarget === from) {
        setRailDrag(null);
        return;
      }
      const target = lastTarget;
      setRailDrag((cur) =>
        cur ? { ...cur, dy: tabDragSettleDx(cur.slots, from, target), settling: true } : null,
      );
      if (railSettleTimerRef.current != null) window.clearTimeout(railSettleTimerRef.current);
      railSettleTimerRef.current = window.setTimeout(() => {
        railSettleTimerRef.current = null;
        commitAgentOrder(reorderRailAgentIds(agentOrderRef.current, snapshotIds, from, target));
        setRailDrag(null);
      }, 140);
    };
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.abs(ev.clientY - startY) <= 5) return;
        active = true;
        setRailMenu(null);
        const els = Array.from(navEl.querySelectorAll<HTMLElement>("[data-rail-agent]"));
        slots = els.map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.top, width: r.height };
        });
        from = Math.max(0, els.findIndex((el) => el.getAttribute("data-rail-agent") === id));
        lastTarget = from;
        window.getSelection()?.removeAllRanges();
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
      }
      const rawDy = ev.clientY - startY;
      const clamped = clampTabDragDx(slots, from, rawDy);
      const target = tabDragTarget(slots, from, clamped);
      lastTarget = target;
      setRailDrag({
        id,
        from,
        target,
        dy: rubberbandTabDx(slots, from, rawDy),
        slots,
        settling: false,
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  function railButtonDragStyle(id: string, index: number): React.CSSProperties | undefined {
    if (!railDrag) return undefined;
    if (railDrag.id === id) {
      return {
        transform: `translateY(${railDrag.dy}px) scale(1.06)`,
        transition: railDrag.settling ? "transform 140ms cubic-bezier(0.2, 0.8, 0.2, 1)" : "none",
      };
    }
    const shift = tabDragShift(railDrag.slots, railDrag.from, railDrag.target, index);
    return {
      transform: shift ? `translateY(${shift}px)` : undefined,
      transition: "transform 150ms cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
  }

  function handleRailKeyReorder(e: React.KeyboardEvent<HTMLButtonElement>, id: string) {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown") || visibleRailIds.length <= 1) return;
    e.preventDefault();
    e.stopPropagation();
    commitAgentOrder(moveRailAgentBy(agentOrder, visibleRailIds, id, e.key === "ArrowUp" ? "up" : "down"));
  }

  function openRailContextMenu(e: React.MouseEvent<HTMLButtonElement>, id: string) {
    if (visibleRailIds.length <= 1 && !isCustomAgentOrder(agentOrder)) return;
    e.preventDefault();
    e.stopPropagation();
    setRailMenu({ x: e.clientX, y: e.clientY, agentId: id });
  }

  const railMenuItems: ContextMenuItem[] = useMemo(() => {
    if (!railMenu) return [];
    const idx = visibleRailIds.indexOf(railMenu.agentId);
    const items: ContextMenuItem[] = [
      {
        label: "移到最前",
        icon: ArrowUpToLine,
        disabled: idx <= 0,
        onSelect: () => commitAgentOrder(moveRailAgentBy(agentOrder, visibleRailIds, railMenu.agentId, "top")),
      },
      {
        label: "上移",
        icon: ArrowUp,
        hint: IS_MAC ? "⌥↑" : "Alt+↑",
        disabled: idx <= 0,
        onSelect: () => commitAgentOrder(moveRailAgentBy(agentOrder, visibleRailIds, railMenu.agentId, "up")),
      },
      {
        label: "下移",
        icon: ArrowDown,
        hint: IS_MAC ? "⌥↓" : "Alt+↓",
        disabled: idx < 0 || idx >= visibleRailIds.length - 1,
        onSelect: () => commitAgentOrder(moveRailAgentBy(agentOrder, visibleRailIds, railMenu.agentId, "down")),
      },
    ];
    if (isCustomAgentOrder(agentOrder)) {
      items.push(
        { separator: true },
        {
          label: "恢复默认顺序",
          icon: RotateCcw,
          onSelect: () => commitAgentOrder(null),
        },
      );
    }
    return items;
  }, [railMenu, visibleRailIds, agentOrder]);

  function openQuick(focusSearch: boolean, initialQuery = "") {
    setView("main");
    setRelayBrowseAgent(null);
    setQuickOpen(true);
    setQuickFocusSearch(focusSearch);
    if (initialQuery) setSearchQuery(initialQuery);
  }
  function closeQuick() {
    setQuickOpen(false);
    setSearchQuery("");
  }

  function handleSwitchLaunchAgent(nextAgentId: string) {
    if (!launch) return;
    setView("main");
    closeQuick();
    if (nextAgentId === launch.pick.agentId) return;
    launch.onAgent(nextAgentId);
    // 换 Agent：思考档换家后不一定还认，回到「默认」；新那家做不到只讨论 / 没有所选原生权限档，回「按本机设置」
    if (launch.pick.effort) launch.onEffort("");
    const nextAgent = agents.find((x) => x.id === nextAgentId);
    if (
      (launch.pick.permission === "discuss" && !nextAgent?.readonlySupported) ||
      (launch.pick.permissionMode && !nextAgent?.permissionModes?.includes(launch.pick.permissionMode))
    ) {
      launch.onPermission("write_tree", null);
    }
  }

  function applyLaunchCombo(combo: LaunchCombo) {
    if (!launch) return;
    if (launch.onCombo) {
      launch.onCombo(combo);
    } else {
      if (combo.agentId !== launch.pick.agentId) handleSwitchLaunchAgent(combo.agentId);
      if (combo.profileId) launch.onProfile(combo.profileId);
      if (combo.model) launch.onModel(combo.model);
      launch.onEffort(combo.effort);
    }
    closeQuick();
  }

  function enterRelayBrowse(row: RelayAgentRow) {
    setView("main");
    closeQuick();
    setRelayBrowseAgent(row.agentId);
    const samePicked = relayPicked?.agentId === row.agentId ? relayPicked : null;
    const initProf = samePicked?.profileId && row.profiles.some((p) => p.id === samePicked.profileId)
      ? samePicked.profileId
      : (row.profiles[0]?.id ?? "");
    const profObj = row.profiles.find((p) => p.id === initProf) ?? row.profiles[0];
    const profModels = profObj ? connectionModels(profObj.models, readModelHistory(row.agentId, profObj.id)) : [];
    const initModel = samePicked?.model && (profModels.length === 0 || profModels.includes(samePicked.model))
      ? samePicked.model
      : (profModels[0] ?? "");
    const modes = row.used ? relayModeRows(row.used) : [];
    const initMode = samePicked?.mode ?? modes[0]?.mode ?? "new";
    setRelayDraftProfile(initProf);
    setRelayDraftModel(initModel);
    setRelayDraftMode(initMode);
  }

  function commitRelayDraft(row: RelayAgentRow) {
    if (!props.relay || props.relay.state.blocked || !relayDraftProfile) return;
    const modes = row.used ? relayModeRows(row.used) : [];
    const chosenMode = relayDraftMode ?? modes[0]?.mode ?? "new";
    props.relay.onPick({
      agentId: row.agentId,
      profileId: relayDraftProfile,
      model: relayDraftModel,
      mode: chosenMode,
      resumeSession: chosenMode === "resume" ? (row.used?.priorSession ?? null) : null,
    });
    setOpen(false);
  }

  function handleToggleFavorite(target: LaunchCombo) {
    const nextList = toggleFavoriteCombo(rawFavorites, target);
    setRawFavorites(nextList);
    writeFavoriteCombos(nextList);
  }

  // 点击外部关闭 + Esc 分层退回 + ⌘1–⌘4 秒切收藏 + 做法 A 无感直打秒搜
  const kbRef = useRef({
    view,
    quickOpen,
    relayBrowseAgent,
    railMenuOpen: Boolean(railMenu),
    canPickAnyAgent,
    validFavorites,
    applyLaunchCombo,
    openQuick,
    closeQuick,
  });
  kbRef.current = {
    view,
    quickOpen,
    relayBrowseAgent,
    railMenuOpen: Boolean(railMenu),
    canPickAnyAgent,
    validFavorites,
    applyLaunchCombo,
    openQuick,
    closeQuick,
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (kbRef.current.railMenuOpen) return;
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      const cur = kbRef.current;
      if (cur.railMenuOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (cur.view === "beta") setView("main");
        else if (cur.quickOpen) cur.closeQuick();
        else if (cur.relayBrowseAgent) setRelayBrowseAgent(null);
        else setOpen(false);
        return;
      }
      // ⌘1–⌘4（Windows/Linux 用 Ctrl+1–4）秒切前 4 条收藏搭配
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && cur.canPickAnyAgent && ["1", "2", "3", "4"].includes(e.key)) {
        const fav = cur.validFavorites[Number(e.key) - 1];
        if (fav) {
          e.preventDefault();
          cur.applyLaunchCombo(fav);
        }
        return;
      }
      // 做法 A 无感直打秒搜：焦点不在输入框里时，敲字母/数字自动在抬头原地滑出搜索框
      const activeEl = document.activeElement;
      const inInput =
        activeEl instanceof HTMLElement &&
        (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.isContentEditable);
      if (
        cur.view === "main" &&
        !cur.quickOpen &&
        !inInput &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key.length === 1 &&
        e.key !== " "
      ) {
        e.preventDefault();
        cur.openQuick(true, e.key === "/" ? "" : e.key);
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // ---- 共享样式与动作 ----
  const twoLine = (selected: boolean) =>
    `flex w-full min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left outline-none transition-colors ${
      selected
        ? "ccode-popover-row-active text-l1"
        : "text-l2 hover:bg-hover hover:text-l1 focus-visible:bg-hover"
    }`;
  const item = (selected: boolean) =>
    `flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left outline-none transition-colors ${
      selected
        ? "ccode-popover-row-active font-medium text-l1"
        : "text-l2 hover:bg-hover hover:text-l1 focus-visible:bg-hover"
    }`;
  const section = "px-2.5 pb-1 pt-2 text-micro font-medium tracking-[0.02em] text-l4";
  const note = "px-2.5 pb-1.5 pt-0.5 text-micro leading-4 text-l4";
  const scrollBody = "relative min-h-[4.5rem] flex-1 overflow-y-auto overscroll-contain px-1.5 py-1.5";

  function pickModel(m: string) {
    if (launch) launch.onModel(m);
    else if (next) next.onModel(m);
    else rt.pickModel(m);
    if (runtime && !next) setOpen(false);
  }
  function pickEffort(v: string) {
    if (launch) launch.onEffort(v);
    else if (next) next.onEffort(v);
    else rt.setEffortLevel(v);
  }
  function openPicker(cmd: string) {
    runtime?.onTuiCommand(cmd);
    runtime?.onPicker?.();
    setOpen(false);
  }

  async function handleSwitchRuntimeConnection(targetProfile: Profile) {
    if (!switchConn || runtime?.busy) return;
    const cur = currentModel.trim();
    const fallback = cur && !targetProfile.models.includes(cur) && targetProfile.models[0] ? targetProfile.models[0] : null;
    const ok = await confirmDialog(
      `换到「${targetProfile.name}」接着这段对话？\n\nMesa 会停下 ${agentLabel}，换成这条连接后接回原来这段对话，聊过的内容不会丢。${
        fallback ? `\n\n这条连接里没有 ${cur}，会改用 ${fallback}。` : ""
      }`,
      { confirmText: "换配置" },
    );
    if (!ok) return;
    setOpen(false);
    switchConn(targetProfile.id);
  }

  // ---- 模型名单区 ----
  const modelSection = (() => {
    const list = (
      <ul className="space-y-0.5">
        {models.length === 0 && <li className={note}>用配置默认的模型</li>}
        {models.map((m) => {
          const blocked = nonChatReason(m);
          const isCurrent = m === currentModel;
          const canStar = Boolean(canPickAnyAgent && profileId && !blocked);
          const starred = canStar && isFavoriteTarget(validFavorites, { agentId, profileId, model: m });
          return (
            <li key={m} className="group/mrow relative flex items-center">
              <button
                type="button"
                data-selected={isCurrent}
                disabled={Boolean(blocked) || (relaunchWaiting && rt.modelWaitsForTurn)}
                className={`${twoLine(isCurrent)} ${canStar ? "pr-12" : ""} disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent`}
                title={blocked ? `${m}\n${blocked}` : nameOf(m).tip}
                onClick={() => pickModel(m)}
              >
                <span className="min-w-0 flex-1">
                  <span className={`block truncate leading-[18px] ${isCurrent ? "font-medium text-l1" : ""}`}>
                    {nameOf(m).text}
                  </span>
                  {blocked ? (
                    <span className="mt-0.5 block truncate text-micro leading-4 text-l4">
                      {blocked.split("，")[0]}，不能对话
                    </span>
                  ) : (
                    (caps.labels[m] || nameOf(m).text !== m) && (
                      <span className="mt-0.5 block truncate text-micro leading-4 text-l4">
                        {[nameOf(m).text !== m ? m : "", caps.labels[m] ?? ""].filter(Boolean).join(" · ")}
                      </span>
                    )
                  )}
                </span>
                {hasImages && caps.vision[m] === false && (
                  <span className="mt-0.5 shrink-0 text-micro text-caution-text">看不了图</span>
                )}
                <span className="ccode-icon-line leading-[18px]">
                  <Check
                    size={14}
                    strokeWidth={2.2}
                    aria-hidden="true"
                    className={isCurrent ? "text-cta-pill-text" : "invisible"}
                  />
                </span>
              </button>
              {canStar && (
                <button
                  type="button"
                  aria-label={starred ? `取消收藏 ${nameOf(m).text}` : `收藏 ${nameOf(m).text}`}
                  title={starred ? "取消收藏" : "收藏到右上 ★ 常用搭配"}
                  onClick={() =>
                    handleToggleFavorite({
                      agentId,
                      profileId,
                      model: m,
                      effort: isCurrent ? (currentEffort ?? "") : "",
                    })
                  }
                  className={`absolute right-7 inline-flex size-6 items-center justify-center rounded-md transition-opacity outline-none hover:bg-hover focus-visible:opacity-100 ${
                    starred
                      ? "text-warn-text opacity-100"
                      : "text-l4 opacity-0 group-hover/mrow:opacity-100 group-focus-within/mrow:opacity-100 hover:text-l1"
                  }`}
                >
                  <Star size={12} strokeWidth={1.9} fill={starred ? "currentColor" : "none"} aria-hidden="true" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    );
    if (launch) return list;
    if (next) return list;
    if ((rt.modelByRelaunch || rt.modelDirect || rt.modelInlineNative) && models.length > 0) return list;
    if (!status?.nativeRuntime && runtime?.modelSwitch?.kind === "picker") {
      return (
        <button
          type="button"
          className={item(false)}
          onClick={() => openPicker(runtime.modelSwitch!.command)}
          title="这家 CLI 的模型只能在它自己的选择器里选；点了会在下方露出终端，在那里选"
        >
          <span className="min-w-0 truncate">{currentModel ? nameOf(currentModel).text : "当前模型"}</span>
          <span className="ml-auto shrink-0 text-xs text-l4">在终端里换…</span>
        </button>
      );
    }
    return (
      <>
        <div className={`${item(true)} cursor-default hover:bg-transparent`}>
          <span className="min-w-0 flex-1 truncate">{currentModel ? nameOf(currentModel).text : "当前模型"}</span>
          <Check size={14} strokeWidth={2.2} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
        </div>
        <p className={note}>{agentLabel} 中途不能换模型；新开一段对话时在这里选。</p>
      </>
    );
  })();

  // ---- 底部思考强度（星光尘轨 / 折射石英晶柱） ----
  const effortSection = (() => {
    if (effortChoices) {
      return (
        <EffortSlider
          choices={effortChoices}
          current={currentEffort}
          onCommit={pickEffort}
          disabled={relaunchWaiting && rt.effortWaitsForTurn}
        />
      );
    }
    if (!launch && !next && rt.effortLive) {
      return (
        <div className="px-2 py-1.5">
          <button
            type="button"
            className={item(false)}
            onClick={() => openPicker(rt.effortLive!.command)}
            title="这家 CLI 的思考强度在它自己的选择器里选；点了会在下方露出终端，在那里选"
          >
            <span className="truncate">{rt.knownEffort ? `当前 ${rt.knownEffort}` : "当前档"}</span>
            <span className="ml-auto shrink-0 text-xs text-l4">在终端里换…</span>
          </button>
        </div>
      );
    }
    if (!launch && !next && rt.combo?.effortUnavailableReason) {
      const info = describeUnavailableEffort(
        rt.combo.effortUnavailableReason,
        agentLabel,
        rt.combo.probeNote,
      );
      return <AutoEffortCrystal label={info.label} note={info.note} />;
    }
    if (!launch && !next && rt.combo?.thinking) {
      return (
        <AutoEffortCrystal
          label={rt.knownEffort ?? "默认"}
          note={`当前 ${rt.knownEffort ?? "默认"}。${agentLabel} 中途不能换思考强度；新开一段对话时在这里选。`}
        />
      );
    }
    if ((launch || next) && (!launch || launch.pick.profiles.length > 0)) {
      const reason = launch ? launch.pick.effortReason : next?.effortReason;
      const probeNote = launch ? launch.pick.effortProbeNote : next?.effortProbeNote;
      const info = describeUnavailableEffort(reason, agentLabel, probeNote);
      return <AutoEffortCrystal label={info.label} note={info.note} />;
    }
    return null;
  })();

  const footer: { short: string; full: string } | null = launch || next
    ? null
    : relaunchWaiting
      ? {
          short: "正在生成，等这一轮结束再换。",
          full:
            rt.modelByRelaunch || rt.effortByRelaunch
              ? `换${rt.modelByRelaunch && rt.effortByRelaunch ? "模型或思考档" : rt.modelByRelaunch ? "模型" : "思考档"}要停下 ${agentLabel} 再接回这段对话，正在生成时换会打断这一轮。`
              : `${agentLabel} 正在生成时不接受切换命令，等这一轮结束再换。`,
        }
      : rt.nextTurnOnly && !rt.modelByRelaunch && !rt.effortByRelaunch
        ? {
            short: "正在生成，现在换从下一轮起生效。",
            full: `${agentLabel} 正在生成时也收切换，这一轮照旧用原来的设置，下一轮起换成新的。`,
          }
        : !rt.modelByRelaunch && !rt.effortByRelaunch && rt.effortPersistsViaCommand
          ? {
              short: `换思考档会写进终端执行；${agentLabel} 会把它存成以后的默认。`,
              full: `这个连接和模型启动时注不进思考档，只能用 ${agentLabel} 自己的命令换；它会把选择写回它的全局配置，以后在终端里直接运行它也会用这一档。`,
            }
          : null;

  const footerNote = footer && (
    <p
      className="mx-1.5 flex shrink-0 gap-1.5 border-t border-hairline/75 px-1.5 py-1.5 text-micro leading-4 text-l4"
      title={footer.full}
    >
      <span className="ccode-icon-line">
        <Info size={12} strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span>{footer.short}</span>
    </p>
  );

  const betaHint = (inline = false) =>
    !props.hideChatBeta &&
    beta.badge && (
      <BetaHint
        summary={beta.summary}
        warn={beta.warn}
        newer={beta.newer}
        inline={inline}
        onOpen={() => setView("beta")}
      />
    );

  // ---- 配置微卡带（开聊前 / 运行中换同家连接） ----
  const showLaunchProfileCards = Boolean(launch && launch.pick.profiles.length > 1);
  const showRuntimeProfileCards = Boolean(!launch && switchConn && connAlternatives.length > 0 && profile);
  const showProfileCards = showLaunchProfileCards || showRuntimeProfileCards;

  const renderProfileChip = (opts: {
    key: string;
    name: string;
    subHint: string | null;
    officialFallback: string | null;
    prof: Profile | undefined;
    active: boolean;
    disabled?: boolean;
    onClick: () => void;
  }) => {
    const quota = profileCardQuota(opts.prof, planQuotaRows, walletBalanceRows, gateways);
    // 有真实余量/余额时胶囊右侧直接给紧凑读数；官方账号尚无额度读数时附轻副标（如 CLI 登录），避免重复铺模型名撑破宽度
    const rightTag = quota?.shortText ?? opts.officialFallback;
    const dotTone =
      quota?.tone === "danger"
        ? "bg-err-text"
        : quota?.tone === "warn"
          ? "bg-warn-text"
          : quota
            ? "bg-ok-text"
            : null;
    return (
      <button
        key={opts.key}
        type="button"
        data-active={opts.active}
        disabled={opts.disabled}
        onClick={opts.onClick}
        className="ccode-picker-pchip disabled:cursor-not-allowed disabled:opacity-45"
        title={[opts.name, opts.subHint, quota?.fullText].filter(Boolean).join(" · ")}
      >
        {dotTone && <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${dotTone}`} />}
        <span className={`truncate text-xs ${opts.active ? "font-medium text-l1" : "text-l2"}`}>
          {opts.name}
        </span>
        {rightTag && (
          <span
            className={`shrink-0 font-mono text-[10.5px] tabular-nums ${
              quota?.tone === "danger"
                ? "text-err-text"
                : quota?.tone === "warn"
                  ? "text-warn-text"
                  : quota && opts.active
                    ? "text-cta-pill-text"
                    : "text-l4"
            }`}
          >
            {rightTag}
          </span>
        )}
        {quota?.remainPct != null && (
          <span className="ccode-picker-pchip-bar" data-tone={quota.tone} aria-hidden="true">
            <span style={{ width: `${Math.max(4, Math.min(100, quota.remainPct))}%` }} />
          </span>
        )}
      </button>
    );
  };

  // ---- 速达抽屉检索结果 ----
  const searchAllowedAgents = useMemo(() => {
    if (canPickAnyAgent) return null;
    const set = new Set<string>([agentId]);
    for (const r of relayRows) set.add(r.agentId);
    return [...set];
  }, [canPickAnyAgent, agentId, relayRows]);

  const searchHits = useMemo(() => {
    if (!quickOpen || !searchQuery.trim()) return [];
    const baseProfiles =
      profiles.length > 0
        ? profiles
        : launch
          ? launch.pick.profiles.map((p) => ({
              id: p.value,
              agent: launch.pick.agentId,
              name: p.label,
              models: p.value === launch.pick.profileId ? launch.pick.models : [],
              accountType: "api" as const,
            }))
          : [];
    return searchPickerEntries({
      query: searchQuery,
      profiles: baseProfiles,
      hiddenProfiles,
      allowedAgents: searchAllowedAgents,
      currentAgentId: agentId,
      currentProfileId: profileId,
      currentModels: models,
      agentOrder,
      readHistory: readModelHistory,
      formatModelLabel: (ag, prof, m) =>
        prof.accountType === "official" ? officialModelLabel(ag, m, officialAliases).text : m,
    });
  }, [
    quickOpen,
    searchQuery,
    profiles,
    launch,
    hiddenProfiles,
    searchAllowedAgents,
    agentId,
    profileId,
    models,
    officialAliases,
  ]);

  // 上下文圆环
  const ctxWindow = rt.combo?.context ?? runtime?.contextWindowFallback ?? null;
  const ctxUsed = runtime?.contextUsed ?? null;
  const ctxRatio =
    runtime?.showRing !== false && ctxWindow && ctxUsed ? Math.min(1, ctxUsed / ctxWindow) : null;

  const shortcutPrefix = IS_MAC ? "⌘" : "Ctrl+";

  // 接力模式子视图数据
  const relayDraftProfObj = activeRelayRow
    ? (activeRelayRow.profiles.find((p) => p.id === relayDraftProfile) ?? activeRelayRow.profiles[0] ?? null)
    : null;
  const relayDraftModels = activeRelayRow && relayDraftProfObj
    ? (() => {
        const list = connectionModels(relayDraftProfObj.models, readModelHistory(activeRelayRow.agentId, relayDraftProfObj.id));
        return list.length > 0 ? list : [""];
      })()
    : [];
  const relayModes = activeRelayRow?.used ? relayModeRows(activeRelayRow.used) : [];
  const chosenRelayMode = relayDraftMode ?? relayModes[0]?.mode ?? "new";

  return (
    <div ref={rootRef} className="relative flex min-w-0 items-center gap-1">
      {!relayPicked && ctxRatio !== null && ctxWindow && ctxUsed && (
        <ContextRing
          showPercent
          ratio={ctxRatio}
          used={ctxUsed}
          window={ctxWindow}
          agentId={agentId}
          breakdown={breakdownRequest(runtime?.status ?? null)}
          running={live}
          busy={Boolean(runtime?.busy)}
          onCompact={runtime?.onCompact}
          imageBytes={imageBytes}
          snapshot={runtime?.contextSnapshot ?? null}
        />
      )}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!launch && !live && !next}
        onClick={() => setOpen((v) => !v)}
        title={!props.hideChatBeta && beta.newer ? `${title}\n你装的 CLI 比 Mesa 核对过的新，点开看右上角「${beta.badge}」` : title}
        className={`ccode-model-trigger-chip flex h-6 min-w-0 max-w-[20rem] items-center gap-1.5 rounded-md px-2 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-l2 ${
          open ? "is-open bg-hover text-l1" : ""
        }`}
      >
        {chipAgent && <AgentMark agentId={chipAgent} />}
        <span className={`truncate leading-[18px] ${pendingMark ? "italic" : ""}`}>
          {label}
          {chipEffort ? (
            <>
              {" · "}
              <span className="ccode-effort-tone-text" data-effort-tone={chipEffortTone}>
                {chipEffort}
              </span>
            </>
          ) : null}
        </span>
        {pendingMark && rt.modelState === "pending" && <span className="shrink-0 text-l4">待确认</span>}
        <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 opacity-60" />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="dialog"
          aria-label={next ? "接着聊用的模型与思考强度" : "模型与思考强度"}
          className={`absolute ${props.align === "left" ? "left-0" : "right-0"} z-30 flex ${
            showRail ? "w-[28.25rem]" : "w-[22.5rem]"
          } max-w-[calc(100vw-24px)] overflow-hidden ccode-float-surface ccode-composer-popover text-sm whitespace-normal select-text ${
            side === "below"
              ? props.align === "left"
                ? "top-full mt-2 origin-top-left"
                : "top-full mt-2 origin-top-right"
              : props.align === "left"
                ? "bottom-full mb-2 origin-bottom-left"
                : "bottom-full mb-2 origin-bottom-right"
          }`}
          style={{ maxHeight: room }}
        >
          {/* ================= 方案 1 左栏：纯净 Agent 官方图标轨（支持拖拽、右键与 Alt+↑↓ 自定义排序） ================= */}
          {showRail && (
            <nav
              ref={railNavRef}
              aria-label="选择 Agent"
              className="ccode-picker-rail ccode-no-scrollbar overflow-y-auto overscroll-contain"
            >
              {canPickAnyAgent ? (
                <>
                  {visibleLaunchRail.map((a, idx) => {
                    const active = !quickOpen && view === "main" && a.id === agentId;
                    const draggingSelf = railDrag?.id === a.id;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        data-rail-agent={a.id}
                        data-active={active}
                        data-draggable={visibleRailIds.length > 1 ? "true" : undefined}
                        data-dragging={draggingSelf ? "true" : undefined}
                        aria-label={a.label}
                        title={a.installed ? undefined : `${a.label}（本机还没装）`}
                        style={railButtonDragStyle(a.id, idx)}
                        onPointerDown={(e) => startRailDrag(e, a.id)}
                        onContextMenu={(e) => openRailContextMenu(e, a.id)}
                        onKeyDown={(e) => handleRailKeyReorder(e, a.id)}
                        onClick={() => {
                          if (suppressRailClickRef.current) return;
                          handleSwitchLaunchAgent(a.id);
                        }}
                        className="ccode-picker-rail-btn"
                      >
                        <span className={`inline-flex text-[18px] ${a.installed ? "" : "opacity-40"}`}>
                          <AgentMark agentId={a.id} decorative />
                        </span>
                      </button>
                    );
                  })}
                  {railPartition.extra.length > 0 && (
                    <button
                      type="button"
                      aria-label={showExtraAgents ? "收起未安装 Agent" : "展开其余 Agent"}
                      title={showExtraAgents ? "收起未安装或未配置的 Agent" : `展开其余 ${railPartition.extra.length} 家 Agent`}
                      onClick={() => setShowExtraAgents((v) => !v)}
                      className="mt-auto flex h-7 w-8 shrink-0 items-center justify-center rounded-md text-xs text-l4 outline-none hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                    >
                      {showExtraAgents ? "‹" : "···"}
                    </button>
                  )}
                </>
              ) : (
                // 对话中 / 接回前：左轨列出当前 Agent（带在线绿点）+ 可接力别家 Agent（按自定义顺序排布）
                visibleRelayRail.map((a, idx) => {
                  const isSelf = a.id === agentId;
                  const r = relayRows.find((x) => x.agentId === a.id);
                  const active = isSelf
                    ? !quickOpen && view === "main" && !relayBrowseAgent
                    : !quickOpen && view === "main" && relayBrowseAgent === a.id;
                  const draggingSelf = railDrag?.id === a.id;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      data-rail-agent={a.id}
                      data-active={active}
                      data-draggable={visibleRailIds.length > 1 ? "true" : undefined}
                      data-dragging={draggingSelf ? "true" : undefined}
                      aria-label={isSelf ? `${a.label}（当前对话）` : `换到 ${a.label} 接力`}
                      title={isSelf ? `${a.label}（当前对话）` : `${a.label} · 点击发起跨家接力`}
                      style={railButtonDragStyle(a.id, idx)}
                      onPointerDown={(e) => startRailDrag(e, a.id)}
                      onContextMenu={(e) => openRailContextMenu(e, a.id)}
                      onKeyDown={(e) => handleRailKeyReorder(e, a.id)}
                      onClick={() => {
                        if (suppressRailClickRef.current) return;
                        if (isSelf) {
                          setRelayBrowseAgent(null);
                          setView("main");
                          closeQuick();
                        } else if (r) {
                          enterRelayBrowse(r);
                        }
                      }}
                      className="ccode-picker-rail-btn"
                    >
                      <span className="relative inline-flex text-[18px]">
                        <AgentMark agentId={a.id} decorative />
                        {isSelf && live && (
                          <span
                            aria-hidden="true"
                            className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full bg-ok-text ring-1 ring-raised"
                          />
                        )}
                        {!isSelf && r?.used && (
                          <span
                            aria-hidden="true"
                            className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full bg-l3 ring-1 ring-raised"
                          />
                        )}
                      </span>
                    </button>
                  );
                })
              )}
            </nav>
          )}

          {/* ================= 方案 1 右主区：抬头 + 配置微卡 + 模型 + 底部星光尘轨 ================= */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {view === "beta" ? (
              <>
                <button
                  type="button"
                  onClick={() => setView("main")}
                  className="group flex h-9 w-full shrink-0 items-center gap-1.5 border-b border-hairline/80 px-2.5 text-left outline-none transition-colors hover:bg-hover focus-visible:bg-hover"
                >
                  <ChevronLeft
                    size={13}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    className="shrink-0 text-l3 transition-colors group-hover:text-l1"
                  />
                  <span className="text-xs font-medium text-l1">{beta.heading}</span>
                </button>
                <div ref={bodyRef} className={scrollBody}>
                  <ChatBetaNotes
                    agentId={agentId || null}
                    channel={props.channel}
                    live={props.live}
                    native={props.native}
                    onOpenTerminal={
                      props.onOpenTerminal
                        ? () => {
                            setOpen(false);
                            props.onOpenTerminal?.();
                          }
                        : undefined
                    }
                    onSwitchToTerminalMode={
                      props.native
                        ? () => {
                            setOpen(false);
                            props.native?.onToggle(false);
                          }
                        : undefined
                    }
                  />
                </div>
              </>
            ) : quickOpen ? (
              /* ---------- 做法 A 速达抽屉：顶部原地搜框 + 空态收藏/最近 + 输入态全库搜 ---------- */
              <>
                <div className="ccode-picker-search-bar ccode-search-shell shrink-0">
                  <Search size={13} strokeWidth={2} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={
                      canPickAnyAgent
                        ? "搜模型、配置或 Agent…（空着即看收藏）"
                        : "搜模型或配置…"
                    }
                    aria-label="搜索模型、配置或 Agent"
                    className="min-w-0 flex-1 bg-transparent text-xs text-l1 placeholder:text-l4 outline-none"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => {
                        setSearchQuery("");
                        searchInputRef.current?.focus();
                      }}
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-l4 hover:bg-hover hover:text-l1"
                    >
                      <X size={11} strokeWidth={2} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeQuick}
                    className="shrink-0 rounded-md bg-l1/[0.06] px-2 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                  >
                    返回
                  </button>
                </div>

                <div ref={bodyRef} className={scrollBody}>
                  {searchQuery.trim() ? (
                    <>
                      <div className="flex items-center justify-between px-2.5 pb-1 pt-1 text-micro text-l4">
                        <span>全库搜索结果</span>
                        <span className="font-mono tabular-nums">{searchHits.length}</span>
                      </div>
                      {searchHits.length === 0 ? (
                        <p className={note}>没有找到匹配「{searchQuery.trim()}」的模型或配置。</p>
                      ) : (
                        <ul className="space-y-0.5">
                          {searchHits.map((hit) => {
                            const blocked = hit.model ? nonChatReason(hit.model) : null;
                            const isCurrent =
                              hit.agentId === agentId &&
                              hit.profileId === profileId &&
                              hit.model === currentModel;
                            return (
                              <li key={`${hit.agentId}\t${hit.profileId}\t${hit.model}`}>
                                <button
                                  type="button"
                                  disabled={Boolean(blocked)}
                                  data-selected={isCurrent}
                                  className={`${twoLine(isCurrent)} disabled:cursor-default disabled:opacity-45`}
                                  onClick={() => {
                                    if (canPickAnyAgent) {
                                      applyLaunchCombo({
                                        agentId: hit.agentId,
                                        profileId: hit.profileId,
                                        model: hit.model,
                                        effort: "",
                                      });
                                    } else if (hit.agentId !== agentId) {
                                      const r = relayRows.find((x) => x.agentId === hit.agentId);
                                      if (r) {
                                        enterRelayBrowse(r);
                                        setRelayDraftProfile(hit.profileId);
                                        setRelayDraftModel(hit.model);
                                      }
                                    } else {
                                      if (launch && hit.profileId !== profileId) launch.onProfile(hit.profileId);
                                      if (hit.model) pickModel(hit.model);
                                      closeQuick();
                                    }
                                  }}
                                >
                                  <span className="mt-0.5 shrink-0">
                                    <AgentMark agentId={hit.agentId} decorative />
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate leading-[18px] text-l1">
                                      {hit.displayModel}
                                    </span>
                                    <span className="mt-0.5 block truncate text-micro leading-4 text-l4">
                                      {hit.agentLabel} · {hit.profileName}
                                    </span>
                                  </span>
                                  {isCurrent && (
                                    <Check
                                      size={14}
                                      strokeWidth={2.2}
                                      aria-hidden="true"
                                      className="mt-0.5 shrink-0 text-cta-pill-text"
                                    />
                                  )}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </>
                  ) : (
                    <>
                      {canPickAnyAgent && (
                        <>
                          <div className="flex items-center justify-between px-2.5 pb-1 pt-1 text-micro text-l4">
                            <span>已收藏搭配</span>
                            <span>一键换四样</span>
                          </div>
                          {validFavorites.length === 0 ? (
                            <p className={note}>
                              在任意模型行点 ☆ 可收藏搭配，收藏后可用 {shortcutPrefix}1–4 一键切换。
                            </p>
                          ) : (
                            <ul className="space-y-0.5">
                              {validFavorites.map((fav, idx) => {
                                const agName = AGENTS.find((a) => a.id === fav.agentId)?.label ?? fav.agentId;
                                const profName =
                                  profiles.find((p) => p.id === fav.profileId)?.name ??
                                  launch?.pick.profiles.find((p) => p.value === fav.profileId)?.label ??
                                  "";
                                const isCurrent =
                                  fav.agentId === agentId &&
                                  fav.profileId === profileId &&
                                  fav.model === currentModel;
                                return (
                                  <li
                                    key={`${fav.agentId}\t${fav.profileId}\t${fav.model}`}
                                    className="group/fav relative flex items-center"
                                  >
                                    <button
                                      type="button"
                                      data-selected={isCurrent}
                                      className={`${twoLine(isCurrent)} pr-14`}
                                      onClick={() => applyLaunchCombo(fav)}
                                    >
                                      <span className="mt-0.5 shrink-0">
                                        <AgentMark agentId={fav.agentId} />
                                      </span>
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate leading-[18px] text-l1">
                                          {fav.model || agName}
                                        </span>
                                        <span className="mt-0.5 block truncate text-micro leading-4 text-l4">
                                          {[profName || agName, fav.effort || null].filter(Boolean).join(" · ")}
                                        </span>
                                      </span>
                                    </button>
                                    <span className="pointer-events-none absolute right-2 flex items-center gap-1">
                                      <button
                                        type="button"
                                        aria-label={`取消收藏 ${fav.model || agName}`}
                                        title="取消收藏"
                                        onClick={() => handleToggleFavorite(fav)}
                                        className="pointer-events-auto inline-flex size-5 items-center justify-center rounded text-warn-text hover:bg-hover"
                                      >
                                        <Star size={11} strokeWidth={1.9} fill="currentColor" aria-hidden="true" />
                                      </button>
                                      {idx < 4 && (
                                        <kbd className="rounded border border-hairline bg-l1/[0.05] px-1 font-mono text-[10px] leading-4 text-l3">
                                          {shortcutPrefix}
                                          {idx + 1}
                                        </kbd>
                                      )}
                                    </span>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </>
                      )}

                      {launch && shownCombos.length > 0 && (
                        <>
                          <h4 className={`${section} flex items-center gap-1.5`}>
                            <History size={12} strokeWidth={1.8} aria-hidden="true" />
                            {launch.combosWhere ? `最近在 ${launch.combosWhere} 用过` : "最近用过"}
                          </h4>
                          <ul className="space-y-0.5">
                            {shownCombos.map((c) => {
                              const name = AGENTS.find((a) => a.id === c.agentId)?.label ?? c.agentId;
                              const conn = profiles.find((p) => p.id === c.profileId)?.name ?? "";
                              const modelText = c.model || profiles.find((p) => p.id === c.profileId)?.models[0] || "";
                              return (
                                <li key={`${c.agentId}\t${c.profileId}\t${c.model}\t${c.effort}`}>
                                  <button
                                    type="button"
                                    className={item(false)}
                                    title={`${name}${conn ? ` · ${conn}` : ""}${modelText ? ` · ${modelText}` : ""}${c.effort ? ` · ${c.effort}` : ""}\n点一下：Agent、连接、模型和思考强度一起换`}
                                    onClick={() => {
                                      launch.onCombo?.(c);
                                      setOpen(false);
                                    }}
                                  >
                                    <AgentMark agentId={c.agentId} />
                                    <span className="shrink-0">{name}</span>
                                    <span className="ml-auto min-w-0 truncate text-xs text-l4">
                                      {[modelText || null, c.effort || null].filter(Boolean).join(" · ")}
                                    </span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                    </>
                  )}
                </div>

                {effortSection && <div className="ccode-picker-dock">{effortSection}</div>}
              </>
            ) : activeRelayRow ? (
              /* ---------- 对话中点击左栏别家 Agent：原地预览接力 + 底部接力交接底舱 ---------- */
              <>
                <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-hairline/80 bg-cta/[0.08] px-2.5">
                  <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-cta-pill-text">
                    <ArrowLeftRight size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                    <span className="truncate">换到 {activeRelayRow.label} 接力</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setRelayBrowseAgent(null)}
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                  >
                    返回当前
                  </button>
                </div>

                {activeRelayRow.profiles.length > 1 && (
                  <div className="flex max-h-20 shrink-0 flex-wrap gap-1.5 overflow-y-auto border-b border-hairline/70 px-2.5 py-2">
                    {activeRelayRow.profiles.map((rp) => {
                      const fullProf = profiles.find((x) => x.id === rp.id);
                      const isOfficial = fullProf?.accountType === "official";
                      const subHint = isOfficial
                        ? (fullProf?.officialRef?.accountHint || "CLI 登录")
                        : (rp.models[0] || null);
                      return renderProfileChip({
                        key: rp.id,
                        name: rp.name,
                        subHint,
                        officialFallback: isOfficial ? (fullProf?.officialRef?.accountHint || "CLI 登录") : null,
                        prof: fullProf,
                        active: rp.id === relayDraftProfObj?.id,
                        onClick: () => {
                          setRelayDraftProfile(rp.id);
                          const ms = connectionModels(rp.models, readModelHistory(activeRelayRow.agentId, rp.id));
                          setRelayDraftModel(ms[0] ?? "");
                        },
                      });
                    })}
                  </div>
                )}

                <div ref={bodyRef} className={scrollBody}>
                  {activeRelayRow.profiles.length === 1 && relayDraftProfObj && (
                    <div className="px-2.5 pb-1 pt-0.5 text-micro text-l4">
                      配置：{relayDraftProfObj.name}
                    </div>
                  )}
                  <ul className="space-y-0.5">
                    {relayDraftModels.map((m) => {
                      const sel = m === relayDraftModel;
                      return (
                        <li key={m || "default"}>
                          <button
                            type="button"
                            data-selected={sel}
                            disabled={Boolean(props.relay?.state.blocked)}
                            className={`${item(sel)} disabled:opacity-45`}
                            onClick={() => setRelayDraftModel(m)}
                          >
                            <span className="min-w-0 flex-1 truncate">{m || "按连接默认"}</span>
                            <Check
                              size={14}
                              strokeWidth={2.2}
                              aria-hidden="true"
                              className={sel ? "shrink-0 text-cta-pill-text" : "invisible shrink-0"}
                            />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>

                {/* 底部星光尘轨区原地翻转为「跨家接力交接舱」 */}
                <div className="ccode-picker-dock px-2.5 py-2">
                  {props.relay?.state.blocked && (
                    <p className="mb-1.5 text-micro leading-4 text-warn-text">{props.relay.state.blocked}</p>
                  )}
                  {relayModes.length > 0 && (
                    <div className="mb-2">
                      <div className="inline-flex rounded-md border border-hairline/80 bg-l1/[0.04] p-0.5">
                        {relayModes.map((m) => (
                          <button
                            key={m.mode}
                            type="button"
                            onClick={() => setRelayDraftMode(m.mode)}
                            className={`rounded px-2 py-1 text-micro transition-colors ${
                              chosenRelayMode === m.mode
                                ? "bg-seg-sel font-medium text-l1"
                                : "text-l3 hover:text-l1"
                            }`}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                      {relayModes.find((m) => m.mode === chosenRelayMode)?.note && (
                        <p className="mt-1 text-micro leading-4 text-l4">
                          {relayModes.find((m) => m.mode === chosenRelayMode)?.note}
                        </p>
                      )}
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-micro text-l3">
                      {relayDraftModel || relayDraftProfObj?.name || activeRelayRow.label}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {relayPicked && (
                        <button
                          type="button"
                          onClick={() => {
                            props.relay?.onPick(null);
                            setOpen(false);
                          }}
                          className="h-7 rounded-md px-2 text-micro text-l3 hover:bg-hover hover:text-l1"
                        >
                          不换了
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(props.relay?.state.blocked) || !relayDraftProfile}
                        onClick={() => commitRelayDraft(activeRelayRow)}
                        className="h-7 rounded-md bg-cta px-2.5 text-xs font-medium text-cta-text transition-opacity hover:opacity-90 disabled:opacity-40"
                      >
                        下一句交给 {activeRelayRow.label}
                      </button>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              /* ---------- 常态主屏：统一顶区（抬头 + ★|🔍 + 自动换行轻胶囊配置）+ 模型列表 + 底部星光尘轨 ---------- */
              <>
                <div className="shrink-0 border-b border-hairline/80">
                  <div className="flex h-9 items-center justify-between gap-2 px-2.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {!showRail && agentId && <AgentMark agentId={agentId} decorative />}
                      {next && <span className="shrink-0 text-micro text-l4">接着聊用</span>}
                      <span className="truncate text-xs font-medium text-l1">{agentLabel}</span>
                      {!showProfileCards && profileLabel && (
                        <span className="min-w-0 truncate text-micro text-l4">{profileLabel}</span>
                      )}
                      {betaHint(true)}
                    </div>
                    <div className="ccode-picker-quick-pill shrink-0" role="group" aria-label="收藏与搜索">
                      {canPickAnyAgent && (
                        <>
                          <button
                            type="button"
                            data-quick-fav
                            aria-label="收藏与最近搭配"
                            title={`收藏与最近搭配（${shortcutPrefix}1–4）`}
                            onClick={() => openQuick(false)}
                            className="inline-flex h-5 items-center gap-1 rounded-[5px] px-1.5 text-micro text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                          >
                            <Star
                              size={11}
                              strokeWidth={1.9}
                              fill={validFavorites.length > 0 ? "currentColor" : "none"}
                              className={validFavorites.length > 0 ? "text-warn-text" : ""}
                              aria-hidden="true"
                            />
                            {validFavorites.length > 0 ? (
                              <span className="font-mono text-[10px] tabular-nums text-l3">{validFavorites.length}</span>
                            ) : shownCombos.length > 0 ? (
                              <span aria-hidden="true" className="size-1 rounded-full bg-l3" />
                            ) : null}
                          </button>
                          <span aria-hidden="true" className="mx-0.5 h-2.5 w-px bg-hairline" />
                        </>
                      )}
                      <button
                        type="button"
                        data-quick-search
                        aria-label="搜索模型与配置"
                        title="搜索模型与配置（弹层开着时直接打字也能搜）"
                        onClick={() => openQuick(true)}
                        className="inline-flex h-5 items-center justify-center rounded-[5px] px-1.5 text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                      >
                        <Search size={11.5} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {/* 多配置紧凑轻胶囊：自动换行不截断，与抬头共用同一顶区减少分隔线 */}
                  {showLaunchProfileCards && launch && (
                    <div
                      role="tablist"
                      aria-label={`${agentLabel} 的配置`}
                      className="flex max-h-20 flex-wrap gap-1.5 overflow-y-auto px-2.5 pb-2 pt-0.5"
                    >
                      {launch.pick.profiles.map((p) => {
                        const prof = profiles.find((x) => x.id === p.value);
                        const isOfficial = prof?.accountType === "official";
                        const subHint = isOfficial
                          ? (prof?.officialRef?.accountHint || "CLI 登录")
                          : (prof?.models[0] || p.group || null);
                        return renderProfileChip({
                          key: p.value,
                          name: p.label,
                          subHint,
                          officialFallback: isOfficial ? (prof?.officialRef?.accountHint || "CLI 登录") : null,
                          prof,
                          active: p.value === profileId,
                          disabled: p.disabled,
                          onClick: () => {
                            if (p.value !== profileId) launch.onProfile(p.value);
                          },
                        });
                      })}
                    </div>
                  )}

                  {showRuntimeProfileCards && profile && (
                    <div className="px-2.5 pb-2 pt-0.5">
                      <div
                        role="tablist"
                        aria-label={`${agentLabel} 的配置`}
                        className="flex max-h-20 flex-wrap gap-1.5 overflow-y-auto"
                      >
                        {renderProfileChip({
                          key: profile.id,
                          name: profile.name,
                          subHint: profile.models[0] ?? null,
                          officialFallback: profile.accountType === "official" ? (profile.officialRef?.accountHint || "CLI 登录") : null,
                          prof: profile,
                          active: true,
                          onClick: () => {},
                        })}
                        {connAlternatives.map((p) =>
                          renderProfileChip({
                            key: p.id,
                            name: p.name,
                            subHint: p.models[0] ?? null,
                            officialFallback: p.accountType === "official" ? (p.officialRef?.accountHint || "CLI 登录") : null,
                            prof: p,
                            active: false,
                            disabled: runtime?.busy,
                            onClick: () => void handleSwitchRuntimeConnection(p),
                          }),
                        )}
                      </div>
                      {runtime?.busy && (
                        <p className="mt-1 px-0.5 text-micro leading-4 text-l4">
                          {agentLabel} 正在回复，等这一轮结束再换。
                        </p>
                      )}
                    </div>
                  )}

                  {launch?.pick.resumePick && !relayAvailable && (
                    <p className="px-2.5 pb-1.5 text-micro text-l4">
                      要换 Agent 请新开一段对话。
                    </p>
                  )}
                </div>

                {launch && launch.pick.profiles.length === 0 ? (
                  <div ref={bodyRef} className={scrollBody}>
                    <p className={note}>这个 Agent 还没有配置，去「连接」页添加</p>
                  </div>
                ) : (
                  <div ref={bodyRef} className={scrollBody}>
                    {modelSection}
                    {!launch && !next && rt.modelState === "unverifiable" && (
                      <p className={note}>{agentLabel} 不回显当前模型，切完以终端里显示的为准。</p>
                    )}
                    {!launch && rt.combo?.mixedModelsNote && <p className={note}>{rt.combo.mixedModelsNote}</p>}
                  </div>
                )}

                {/* 底部固定底舱：星光尘轨 / 折射石英自动晶柱 + 必要状态提示 */}
                {(effortSection || footerNote) && (
                  <div className="ccode-picker-dock">
                    {effortSection}
                    {footerNote}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {railMenu && (
        <ContextMenu
          x={railMenu.x}
          y={railMenu.y}
          items={railMenuItems}
          onClose={() => setRailMenu(null)}
        />
      )}
    </div>
  );
}

/** 官方账号别名 → 本机 CLI 实测的完整型号 */
function useOfficialAliases(enabled: boolean): OfficialAliasTable {
  const [table, setTable] = useState<OfficialAliasTable>({});
  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    invoke<OfficialAliasTable>("official_model_aliases")
      .then((t) => {
        if (!stale) setTable(t);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [enabled]);
  return table;
}

function useModelCaps(
  models: string[],
  gatewayId: string | null,
): { labels: Record<string, string>; vision: Record<string, boolean | null> } {
  const [caps, setCaps] = useState<{ labels: Record<string, string>; vision: Record<string, boolean | null> }>({
    labels: {},
    vision: {},
  });
  const key = useMemo(() => models.join("\n"), [models]);
  useEffect(() => {
    if (!key) return;
    let stale = false;
    invoke<ModelCapabilityDto[]>("model_capabilities", { models: key.split("\n"), gatewayId })
      .then((list) => {
        if (stale) return;
        const labels: Record<string, string> = {};
        const vision: Record<string, boolean | null> = {};
        for (const c of list) {
          labels[c.model] = modelCapsLabel(c);
          vision[c.model] = c.vision;
        }
        setCaps({ labels, vision });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [key, gatewayId]);
  return caps;
}

/** 有机十字星簇坐标（x, y, 是否十字星）：随思考档位递增星簇密度与层次 */
const STARDUST_CLUSTERS: readonly [number, number, boolean][] = [
  [24, 7, true],
  [30, 14, false],
  [36, 9, false],
  [64, 15, true],
  [70, 8, false],
  [76, 13, false],
  [58, 11, false],
  [106, 7, true],
  [112, 14, true],
  [118, 9, false],
  [100, 16, false],
  [124, 14, false],
  [150, 9, true],
  [156, 15, false],
  [163, 7, true],
  [168, 13, false],
  [144, 16, false],
  [176, 10, false],
  [158, 11, false],
  [198, 8, true],
  [205, 15, true],
  [212, 9, false],
  [220, 14, true],
  [228, 8, false],
  [236, 15, true],
  [244, 10, false],
  [252, 14, false],
  [192, 14, false],
];

/**
 * 不可手调思考强度的模型态：折射石英自动晶柱（同高度承接布局，配磨砂小锁与简明说明）。
 */
function AutoEffortCrystal({ label, note }: { label: string; note: string }) {
  return (
    <div className="ccode-effort-panel" data-effort-auto="1">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-l2">
          <EffortMark depth={null} className="h-3 w-auto" />
          <span>思考强度</span>
        </span>
        <span className="truncate text-xs font-semibold text-l3">{label}</span>
      </div>
      <div
        className="ccode-quartz-bar"
        role="img"
        aria-label={`思考强度：${label}（不可手动调节）`}
      >
        <span className="ccode-quartz-facets" aria-hidden="true" />
        <span className="ccode-quartz-glint" aria-hidden="true" />
        <span className="ccode-quartz-lock" aria-hidden="true">
          <Lock size={10} strokeWidth={2.2} />
        </span>
      </div>
      <p className="m-0 text-micro leading-4 text-l4">{note}</p>
    </div>
  );
}

/**
 * 思考强度滑块（2026-12-06 方案 B 随档位变色星簇光轨）：
 * 胶囊凹槽轨道随思考强度自动变色（默认银灰 → 低青绿 → 中星蓝 → 高靛紫 → 极高星尘紫粉），
 * 内含流动光带与按档位递增的有机十字星簇闪烁，保留原生隐形 range 管拖动 / 键盘 / 读屏与松手提交口径。
 */
export function EffortSlider({
  choices,
  current,
  onCommit,
  disabled = false,
  subtitle,
}: {
  choices: { value: string; label: string }[];
  current: string | null;
  onCommit: (value: string) => void;
  disabled?: boolean;
  subtitle?: ReactNode;
}) {
  const knownIdx = current === null ? -1 : choices.findIndex((c) => c.value === current);
  const [draft, setDraft] = useState<number | null>(null);
  useEffect(() => setDraft(null), [current]);
  const idx = draft ?? knownIdx;
  const last = choices.length - 1;
  const pct = (i: number) => (last > 0 ? (i / last) * 100 : 0);
  const activeVal = idx >= 0 ? choices[idx].value : "";
  const label = idx >= 0 ? choices[idx].label : "默认思考强度";
  const displayText = idx >= 0 && activeVal === "" ? "默认思考强度" : label;
  const levels = choices.map((c) => c.value).filter(Boolean);
  const depth = idx >= 0 ? effortDepth(activeVal, levels) : null;
  const tone = effortTone(depth, activeVal);
  const starCount =
    tone === "extra" ? 28 : tone === "high" ? 20 : tone === "medium" ? 13 : tone === "low" ? 8 : 4;

  function commit(rangeEl?: HTMLInputElement) {
    const picked = draft ?? (knownIdx < 0 && rangeEl ? Number(rangeEl.value) : null);
    if (picked === null || picked === knownIdx || !choices[picked]) {
      setDraft(null);
      return;
    }
    onCommit(choices[picked].value);
    setDraft(null);
  }
  const labelAll = choices.length <= 6;
  const dragging = draft !== null;
  const frac = idx >= 0 && last > 0 ? idx / last : 0;
  // 拇指中心严格对齐 .ccode-stardust-ticks（左右各缩 13px）；起点（idx=0）收起填充条避免圆点右侧露出半月灰边
  const thumbLeft = idx <= 0 ? "13px" : idx >= last ? "calc(100% - 13px)" : `calc(13px + (100% - 26px) * ${frac})`;
  const fillWidth = idx <= 0 ? "19px" : idx >= last ? "100%" : `calc(20px + (100% - 22px) * ${frac})`;

  return (
    <div className="ccode-effort-panel group/effort" data-effort-tone={tone}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-l2">
          <EffortMark depth={depth} className="h-3 w-auto" />
          <span>思考强度</span>
        </span>
        <span
          className={`ccode-effort-tone-text truncate text-xs font-semibold ${idx < 0 ? "text-l4" : ""}`}
          data-effort-tone={tone}
          title="当前思考强度"
        >
          {displayText}
        </span>
      </div>
      {subtitle}
      <div className={disabled ? "opacity-50" : ""}>
        <div
          className={`ccode-stardust-slider ${dragging ? "is-dragging" : ""}`}
          data-effort-tone={tone}
          data-effort-known={idx >= 0 ? "1" : "0"}
        >
          <div className="ccode-stardust-clip" aria-hidden="true">
            {idx >= 0 && (
              <div
                className="ccode-stardust-fill"
                style={{ width: fillWidth, opacity: idx <= 0 ? 0 : 1 }}
              >
                <span className="ccode-stardust-sheen" />
                <svg
                  className="ccode-stardust-constellation"
                  viewBox="0 0 280 22"
                  preserveAspectRatio="none"
                >
                  {STARDUST_CLUSTERS.slice(0, starCount).map(([x, y, isCross], i) => {
                    const dur = `${(2.0 + (i % 5) * 0.42).toFixed(2)}s`;
                    const delay = `${((i % 7) * 0.3).toFixed(2)}s`;
                    return isCross ? (
                      <g
                        key={i}
                        className="ccode-stardust-star"
                        style={{ animationDuration: dur, animationDelay: delay }}
                      >
                        <rect x={x - 2} y={y} width={5} height={1} fill="#ffffff" fillOpacity={0.94} />
                        <rect x={x} y={y - 2} width={1} height={5} fill="#ffffff" fillOpacity={0.94} />
                        <rect x={x} y={y} width={1} height={1} fill="#ffffff" />
                      </g>
                    ) : (
                      <rect
                        key={i}
                        className="ccode-stardust-star"
                        style={{ animationDuration: dur, animationDelay: delay }}
                        x={x}
                        y={y}
                        width={1.6}
                        height={1.6}
                        rx={0.5}
                        fill="#ffffff"
                        fillOpacity={0.8}
                      />
                    );
                  })}
                </svg>
              </div>
            )}
          </div>
          <div className="ccode-stardust-ticks" aria-hidden="true">
            {choices.map((c) => (
              <span key={c.value || "default"} className="ccode-stardust-tick" />
            ))}
          </div>
          {idx >= 0 && (
            <span
              aria-hidden="true"
              className="ccode-stardust-thumb"
              style={{ left: thumbLeft }}
            />
          )}
          <input
            type="range"
            min={0}
            max={last}
            step={1}
            value={Math.max(0, idx)}
            aria-label="思考强度"
            aria-valuetext={label}
            disabled={disabled}
            onPointerDown={(e) => {
              if (disabled || e.button !== 0 || knownIdx >= 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const pad = 12;
              const span = Math.max(1, rect.width - pad * 2);
              const r = Math.min(1, Math.max(0, (e.clientX - rect.left - pad) / span));
              setDraft(Math.round(r * last));
            }}
            onChange={(e) => setDraft(Number(e.target.value))}
            onPointerUp={(e) => commit(e.currentTarget)}
            onKeyUp={(e) => {
              if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
                commit(e.currentTarget);
              }
            }}
            className="absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none bg-transparent opacity-0 disabled:cursor-default [&::-moz-range-thumb]:size-5 [&::-webkit-slider-thumb]:size-5 [&::-webkit-slider-thumb]:appearance-none"
          />
        </div>
        {labelAll ? (
          <div className="relative mx-3 mt-1.5 h-4 text-micro">
            {choices.map((c, i) => (
              <span
                key={c.value || "default"}
                aria-hidden="true"
                onClick={() => (disabled || i === knownIdx ? undefined : onCommit(c.value))}
                className={`absolute top-0 -translate-x-1/2 cursor-pointer whitespace-nowrap leading-4 transition-colors ${
                  i === idx ? "font-medium text-l1" : "text-l4 hover:text-l2"
                }`}
                style={{ left: `${pct(i)}%` }}
              >
                {c.label}
              </span>
            ))}
          </div>
        ) : (
          <div className="mt-1.5 flex justify-between px-1 text-micro leading-4 text-l4">
            <span>{choices[0]?.label}</span>
            <span>{choices[last]?.label}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** 模型菜单抬头说明图标（统一用中性 Info 图标，仅在兼容模式或本机 CLI 新于核对版本时显示） */
function BetaHint({ summary, warn, newer, inline = false, onOpen }: {
  summary: string;
  warn: string | null;
  newer: boolean;
  inline?: boolean;
  onOpen: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const { tip, show, hide } = useHoverTip(ref, true);
  return (
    <>
      <button
        ref={ref}
        type="button"
        data-beta-hint
        aria-label={warn ? `${summary}${warn}` : summary}
        onClick={onOpen}
        onMouseEnter={show}
        onMouseLeave={hide}
        className={`${inline ? "relative" : "absolute right-1.5 top-1.5 z-10"} inline-flex size-6 items-center justify-center rounded-md text-l4 outline-none hover:bg-hover hover:text-l2 focus-visible:bg-hover`}
      >
        <Info size={13} strokeWidth={1.8} aria-hidden="true" />
        {newer && <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 rounded-full bg-caution-text" />}
      </button>
      <HoverTip tip={tip} text={summary} warn={warn} up />
    </>
  );
}
