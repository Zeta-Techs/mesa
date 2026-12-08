import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, ChevronDown, Info, Search, Sparkles, Star, X } from "lucide-react";
import {
  AGENTS,
  type ComboSurfaceDto,
  type EffortUnavailableReason,
  type ModelCapabilityDto,
  type Profile,
} from "../types";
import { selectHiddenProfiles, useAppStore } from "../store";
import { useMenuKeyNav } from "../menu-key-nav";
import { officialModelLabel, type OfficialAliasTable } from "../official-model-names";
import { modelCapsLabel } from "../model-caps-label";
import { clipBounds, pickPopoverSide, popoverRoom } from "../popover-side";
import { resolveProfileModel, type ProjectAgentBinding } from "../project-agents";
import {
  DIRECT_API_AGENT_ID,
  DIRECT_GATEWAY_PREFIX,
  directGatewaySlotProfiles,
} from "../ai-profile-choice";
import {
  eligibleSlotProfiles,
  formatSlotChipLabel,
  pickPreferredProfileForAgent,
  slotAgentCapability,
  type SlotModelKind,
} from "../chat-slot-model";
import {
  AGENT_ORDER_CHANGED_EVENT,
  describeUnavailableEffort,
  FAVORITE_CHANGED_EVENT,
  filterValidFavorites,
  isFavoriteTarget,
  normalizeAgentOrder,
  profileCardQuota,
  readAgentOrder,
  readFavoriteCombos,
  searchPickerEntries,
  toggleFavoriteCombo,
  writeFavoriteCombos,
} from "../chat-model-picker";
import { connectionModels, readModelHistory } from "../model-history";
import { nonChatReason } from "../model-kinds";
import { ensurePlanQuotaFresh, ensureWalletBalanceFresh } from "./ChatQuotaRing";
import { AutoEffortCrystal, EffortSlider } from "./ChatModelMenu";
import { AgentMark } from "./RelayPicker";

const MENU_CAP = 520;
/** 按「连接 + 模型」缓存 combo_surface（stale-while-revalidate），切项目群首帧即知是否支持思考档、不跳变 */
const comboSurfaceCache = new Map<string, ComboSurfaceDto>();

export interface SlotModelSelection {
  profileId: string;
  model: string;
  effort: string | null;
}

/**
 * 项目群 / 团队对话 / 负责人私聊底部聊天层模型与思考强度菜单（与 ChatModelMenu 方案 1 + 做法 A 同源）：
 * - 左栏：直连网关（有网关时置顶）+ 各家 Agent 官方图标轨（与主聊天层共用自定义排序）；
 * - 右上：抬头 + ★ 收藏 | 🔍 全库搜索（弹层开着时直打字母直接搜）+ 多配置轻胶囊（含余量/余额摘要）；
 * - 中区：滚动模型列表（能力灰字 + 悬停星标收藏，与主聊天层互通收藏夹）；
 * - 底舱：星簇思考强度滑块 / 折射石英自动晶柱 + 一键「恢复默认」。
 */
export default function ChatSlotModelMenu({
  slotKind,
  binding,
  resolved,
  defaultSummary,
  defaultProfiles,
  disabled = false,
  hasImages = false,
  onImageWarning,
  onOpenChange,
  onSave,
  onAddConnection,
  align = "right",
  ariaLabel,
}: {
  slotKind: SlotModelKind;
  binding: ProjectAgentBinding | null | undefined;
  resolved: {
    agentId: string | null;
    profileId: string | null;
    model: string | null;
    effort?: string | null;
  } | null;
  /** 恢复默认后会回落到哪条连接（用于菜单里展示） */
  defaultSummary: string;
  defaultProfiles?: Record<string, string> | null;
  disabled?: boolean;
  hasImages?: boolean;
  onImageWarning?: (warning: string | null) => void;
  onOpenChange?: (open: boolean) => void;
  /** null 表示清除专属绑定，恢复跟随默认 */
  onSave: (next: SlotModelSelection | null) => Promise<void> | void;
  onAddConnection?: () => void;
  align?: "left" | "right";
  ariaLabel?: string;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const agents = useAppStore((s) => s.agents);
  const hiddenProfiles = useAppStore(selectHiddenProfiles);
  const planQuotaRows = useAppStore((s) => s.planQuotaRows);
  const walletBalanceRows = useAppStore((s) => s.walletBalanceRows);

  const [open, setOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [browseAgentId, setBrowseAgentId] = useState<string | null>(null);
  const [browseProfileId, setBrowseProfileId] = useState<string | null>(null);
  const [favorites, setFavorites] = useState(() => readFavoriteCombos());
  const [agentOrder, setAgentOrder] = useState(() => readAgentOrder());
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [side, setSide] = useState<"above" | "below">("above");
  const [room, setRoom] = useState(MENU_CAP);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  // 与主聊天层 ChatModelMenu 互通收藏夹与 Agent 图标顺序
  useEffect(() => {
    const syncFav = () => setFavorites(readFavoriteCombos());
    const syncOrder = () => setAgentOrder(readAgentOrder());
    window.addEventListener(FAVORITE_CHANGED_EVENT, syncFav);
    window.addEventListener(AGENT_ORDER_CHANGED_EVENT, syncOrder);
    return () => {
      window.removeEventListener(FAVORITE_CHANGED_EVENT, syncFav);
      window.removeEventListener(AGENT_ORDER_CHANGED_EVENT, syncOrder);
    };
  }, []);

  const boundProfileId = binding?.profile?.trim() || null;
  const directGwProfiles = useMemo(
    () =>
      directGatewaySlotProfiles(gateways).map(
        (g) =>
          ({
            id: g.id,
            agent: g.agent,
            name: g.name,
            models: g.models,
            gatewayId: g.gatewayId,
            accountType: "api",
          }) as unknown as Profile,
      ),
    [gateways],
  );
  const visibleProfiles = useMemo(
    () => [
      ...directGwProfiles,
      ...eligibleSlotProfiles(profiles, hiddenProfiles, boundProfileId),
    ],
    [directGwProfiles, profiles, hiddenProfiles, boundProfileId],
  );

  // 已生效（已保存 / 跟随默认）的组合
  const activeProfile: Profile | null = useMemo(() => {
    const pid = resolved?.profileId ?? boundProfileId;
    if (!pid) return null;
    return visibleProfiles.find((p) => p.id === pid) ?? profiles.find((p) => p.id === pid) ?? null;
  }, [resolved?.profileId, boundProfileId, visibleProfiles, profiles]);

  const activeAgentId = resolved?.agentId ?? activeProfile?.agent ?? null;
  const activeAgentLabel = activeAgentId
    ? activeAgentId === DIRECT_API_AGENT_ID
      ? "直连网关"
      : (AGENTS.find((a) => a.id === activeAgentId)?.label ?? activeAgentId)
    : null;
  const activeProfileName = activeProfile?.name?.trim() || null;
  const activeModel =
    resolved?.model?.trim() ||
    (activeProfile ? resolveProfileModel(activeProfile.models, binding?.model ?? undefined) : "") ||
    "";
  const activeEffort = resolved?.effort?.trim() || "";
  const isBound = Boolean(boundProfileId && activeProfile && activeProfile.id === boundProfileId);

  // 左栏可用 Agent（直连网关置顶，其余按主聊天层自定义顺序排布）
  const availableAgents = useMemo(() => {
    const present = new Set(visibleProfiles.map((p) => p.agent));
    const directItem = present.has(DIRECT_API_AGENT_ID)
      ? [{ id: DIRECT_API_AGENT_ID, label: "直连网关", installed: true }]
      : [];
    const orderedIds = normalizeAgentOrder(agentOrder);
    const catalogMatched = orderedIds
      .filter((id) => present.has(id))
      .map((id) => ({
        id,
        label: AGENTS.find((a) => a.id === id)?.label ?? id,
        installed: agents.length === 0 || agents.find((x) => x.id === id)?.binaryPath != null,
      }));
    const extras = Array.from(present)
      .filter((id) => id !== DIRECT_API_AGENT_ID && !orderedIds.includes(id))
      .map((id) => ({
        id,
        label: id,
        installed: agents.length === 0 || agents.find((x) => x.id === id)?.binaryPath != null,
      }));
    return [...directItem, ...catalogMatched, ...extras];
  }, [visibleProfiles, agentOrder, agents]);

  // 菜单内正在浏览的 Agent / 连接（切左栏不提前落盘，点配置微卡 / 模型 / 滑块才写盘）
  const viewAgentId = useMemo(() => {
    if (browseAgentId && availableAgents.some((a) => a.id === browseAgentId)) return browseAgentId;
    if (activeAgentId && availableAgents.some((a) => a.id === activeAgentId)) return activeAgentId;
    return availableAgents[0]?.id ?? null;
  }, [browseAgentId, activeAgentId, availableAgents]);

  const viewAgentLabel = viewAgentId
    ? viewAgentId === DIRECT_API_AGENT_ID
      ? "直连网关"
      : (AGENTS.find((a) => a.id === viewAgentId)?.label ?? viewAgentId)
    : "选择连接";

  const viewProfiles = useMemo(
    () => (viewAgentId ? visibleProfiles.filter((p) => p.agent === viewAgentId) : []),
    [visibleProfiles, viewAgentId],
  );

  const viewProfile: Profile | null = useMemo(() => {
    if (browseProfileId) {
      const hit = viewProfiles.find((p) => p.id === browseProfileId);
      if (hit) return hit;
    }
    if (activeProfile && activeProfile.agent === viewAgentId) return activeProfile;
    if (viewAgentId) {
      return pickPreferredProfileForAgent(viewProfiles, viewAgentId, defaultProfiles);
    }
    return null;
  }, [browseProfileId, viewProfiles, activeProfile, viewAgentId, defaultProfiles]);

  const isViewingActiveProfile = Boolean(viewProfile && activeProfile && viewProfile.id === activeProfile.id);
  const viewModel = isViewingActiveProfile ? activeModel : (viewProfile?.models[0]?.trim() ?? "");

  // 展开多配置时按需拉取余量与余额（与 ChatModelMenu 共享缓存，不重复发请求）
  useEffect(() => {
    if (!open || viewProfiles.length < 2) return;
    if (viewAgentId && viewAgentId !== DIRECT_API_AGENT_ID && viewProfiles.some((p) => p.accountType === "official")) {
      void ensurePlanQuotaFresh();
    }
    if (viewProfiles.some((p) => p.gatewayId)) {
      void ensureWalletBalanceFresh();
    }
  }, [open, viewProfiles, viewAgentId]);

  // 当前浏览组合是否允许注入思考强度（combo_surface 真源；直连网关免查 CLI 能力表）
  const surfaceCacheKey =
    viewProfile?.id && !viewProfile.id.startsWith(DIRECT_GATEWAY_PREFIX)
      ? `${viewProfile.id}\0${viewModel}`
      : "";
  const [surfaceState, setSurfaceState] = useState<{
    key: string;
    injectable: boolean;
    levels: string[];
    reason: EffortUnavailableReason | null;
    probeNote: string | null;
  }>(() => {
    const cached = surfaceCacheKey ? comboSurfaceCache.get(surfaceCacheKey) : undefined;
    return {
      key: surfaceCacheKey,
      injectable: cached?.injectEffortAllowed === true,
      levels: Array.isArray(cached?.effortLevels) ? cached!.effortLevels : [],
      reason: cached?.effortUnavailableReason ?? null,
      probeNote: cached?.probeNote ?? null,
    };
  });
  useEffect(() => {
    if (!viewProfile?.id || !surfaceCacheKey) {
      setSurfaceState({ key: "", injectable: false, levels: [], reason: null, probeNote: null });
      return;
    }
    let cancelled = false;
    invoke<ComboSurfaceDto>("combo_surface", {
      profileId: viewProfile.id,
      model: viewModel || null,
    })
      .then((c) => {
        if (cancelled) return;
        comboSurfaceCache.set(surfaceCacheKey, c);
        const injectable = c.injectEffortAllowed === true;
        const levels = Array.isArray(c.effortLevels) ? c.effortLevels : [];
        const reason = c.effortUnavailableReason ?? null;
        const probeNote = c.probeNote ?? null;
        setSurfaceState((prev) =>
          prev.key === surfaceCacheKey &&
          prev.injectable === injectable &&
          prev.reason === reason &&
          prev.probeNote === probeNote &&
          prev.levels.length === levels.length &&
          prev.levels.every((lv, idx) => lv === levels[idx])
            ? prev
            : { key: surfaceCacheKey, injectable, levels, reason, probeNote },
        );
      })
      .catch(() => {
        if (cancelled) return;
        setSurfaceState({ key: surfaceCacheKey, injectable: false, levels: [], reason: null, probeNote: null });
      });
    return () => {
      cancelled = true;
    };
  }, [viewProfile?.id, viewModel, surfaceCacheKey]);

  const cachedSurface = surfaceCacheKey ? comboSurfaceCache.get(surfaceCacheKey) : undefined;
  const effortInjectable =
    surfaceState.key === surfaceCacheKey
      ? surfaceState.injectable
      : cachedSurface?.injectEffortAllowed === true;
  const comboEffortLevels =
    surfaceState.key === surfaceCacheKey
      ? surfaceState.levels
      : Array.isArray(cachedSurface?.effortLevels)
        ? cachedSurface!.effortLevels
        : [];
  const effortReason =
    surfaceState.key === surfaceCacheKey
      ? surfaceState.reason
      : (cachedSurface?.effortUnavailableReason ?? null);
  const effortProbeNote =
    surfaceState.key === surfaceCacheKey
      ? surfaceState.probeNote
      : (cachedSurface?.probeNote ?? null);

  const effortLevels = useMemo(() => {
    if (comboEffortLevels.length > 0) return comboEffortLevels;
    const detected = viewAgentId ? agents.find((a) => a.id === viewAgentId)?.effort?.levels : undefined;
    return detected && detected.length > 0 ? detected : ["low", "medium", "high"];
  }, [comboEffortLevels, agents, viewAgentId]);

  const effortChoices = useMemo(
    () =>
      effortInjectable && effortLevels.length > 0
        ? [{ value: "", label: "默认" }, ...effortLevels.map((l) => ({ value: l, label: l }))]
        : null,
    [effortInjectable, effortLevels],
  );

  useMenuKeyNav(menuRef, open, quickOpen ? "quick" : (viewAgentId ?? "main"));

  // 官方模型别名（仅官方账号按需查一次）
  const [officialAliases, setOfficialAliases] = useState<OfficialAliasTable>({});
  const needsAliases =
    activeProfile?.accountType === "official" || viewProfile?.accountType === "official";
  useEffect(() => {
    if (!needsAliases) return;
    let stale = false;
    invoke<OfficialAliasTable>("official_model_aliases")
      .then((t) => {
        if (!stale) setOfficialAliases(t);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [needsAliases]);

  const rawModels = useMemo(() => {
    if (!viewProfile) return [] as string[];
    const list = connectionModels(
      viewProfile.models.map((m) => m.trim()).filter(Boolean),
      viewAgentId && viewAgentId !== DIRECT_API_AGENT_ID
        ? readModelHistory(viewAgentId, viewProfile.id)
        : [],
    );
    if (isViewingActiveProfile && activeModel && !list.includes(activeModel)) {
      return [activeModel, ...list];
    }
    return list.length > 0 ? list : [""];
  }, [viewProfile, viewAgentId, isViewingActiveProfile, activeModel]);

  // 模型能力标注（200K · 思考 · 看图）与看图预警
  const [caps, setCaps] = useState<{ labels: Record<string, string>; vision: Record<string, boolean | null> }>({
    labels: {},
    vision: {},
  });
  const modelsKey = useMemo(() => {
    const set = new Set<string>(rawModels.filter(Boolean));
    if (hasImages && activeModel) set.add(activeModel);
    return [...set].join("\n");
  }, [rawModels, hasImages, activeModel]);
  useEffect(() => {
    if ((!open && !hasImages) || !modelsKey) return;
    let stale = false;
    invoke<ModelCapabilityDto[]>("model_capabilities", {
      models: modelsKey.split("\n"),
      gatewayId: (open ? viewProfile?.gatewayId : activeProfile?.gatewayId) ?? null,
    })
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
  }, [open, hasImages, modelsKey, viewProfile?.gatewayId, activeProfile?.gatewayId]);

  const imageWarning =
    hasImages && activeModel && caps.vision[activeModel] === false
      ? `${activeModel} 看不了图，换一个支持看图的模型或把图里的字打出来`
      : null;
  useEffect(() => {
    onImageWarning?.(imageWarning);
  }, [imageWarning, onImageWarning]);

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
    const sel = body?.querySelector<HTMLElement>('[data-selected="true"]');
    if (body && sel && sel.offsetTop + sel.offsetHeight > body.clientHeight) {
      body.scrollTop = sel.offsetTop - body.clientHeight / 2;
    }
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, quickOpen, viewAgentId, viewProfile?.id, effortInjectable, searchQuery]);

  function openQuick(focusInput: boolean, initial = "") {
    setQuickOpen(true);
    setSearchQuery(initial);
    if (focusInput) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }

  function closeQuick() {
    setQuickOpen(false);
    setSearchQuery("");
  }

  useEffect(() => {
    if (!open) {
      setQuickOpen(false);
      setSearchQuery("");
      setBrowseAgentId(null);
      setBrowseProfileId(null);
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (quickOpen) closeQuick();
        else setOpen(false);
        return;
      }
      // 弹层开着时直接打字母/数字原地展开速达搜索（同 ChatModelMenu 做法 A）
      if (
        !quickOpen &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key.length === 1 &&
        /\S/.test(e.key)
      ) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        e.preventDefault();
        openQuick(true, e.key);
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, quickOpen]);

  const validFavorites = useMemo(
    () => filterValidFavorites(favorites, visibleProfiles, hiddenProfiles),
    [favorites, visibleProfiles, hiddenProfiles],
  );

  const searchHits = useMemo(() => {
    if (!quickOpen || !searchQuery.trim()) return [];
    return searchPickerEntries({
      query: searchQuery,
      profiles: visibleProfiles,
      hiddenProfiles: [],
      currentAgentId: activeAgentId ?? "",
      currentProfileId: activeProfile?.id ?? null,
      currentModels: activeModel ? [activeModel] : [],
      agentOrder,
      readHistory: (ag, pid) => (ag === DIRECT_API_AGENT_ID ? [] : readModelHistory(ag, pid)),
      formatModelLabel: (ag, prof, m) =>
        prof.accountType === "official" ? officialModelLabel(ag, m, officialAliases).text : m,
    });
  }, [
    quickOpen,
    searchQuery,
    visibleProfiles,
    activeAgentId,
    activeProfile?.id,
    activeModel,
    agentOrder,
    officialAliases,
  ]);

  const nameOf = (agent: string | null, prof: Profile | null, m: string) =>
    prof?.accountType === "official"
      ? officialModelLabel(agent ?? "", m, officialAliases)
      : { text: officialModelLabel(agent ?? "", m, {}).text, tip: m };

  const defaultLabel = slotKind === "assistant" ? "跟随项目默认" : "跟随成员默认";
  const syncNote =
    slotKind === "assistant"
      ? "同步保存到项目助手配置 · 固定只读，不改文件"
      : "同步保存到本步私聊商量 · 固定只读，不改干活配置";

  const activeCapInfo = slotAgentCapability(slotKind, activeAgentId);
  const viewCapInfo = slotAgentCapability(slotKind, viewAgentId);
  const chipLabel = formatSlotChipLabel({
    agentId: activeAgentId,
    agentLabel: activeAgentLabel,
    model: activeModel || null,
    effort: activeEffort || null,
    accountType: activeProfile?.accountType ?? null,
    officialAliases,
    fallbackText: defaultLabel,
  });

  const chipTitle = [
    [activeAgentLabel, activeProfileName, activeModel || "默认模型", activeEffort || null]
      .filter(Boolean)
      .join(" · ") || defaultSummary,
    `${isBound ? "已专属指定" : defaultLabel} · ${activeCapInfo.short}`,
    activeCapInfo.detail,
    "点击切换模型与思考强度",
  ].join("\n");

  function handleSelectEffort(level: string) {
    if (!viewProfile || disabled) return;
    void onSave({
      profileId: viewProfile.id,
      model: viewModel,
      effort: level || null,
    });
  }

  function handleSelectModel(modelId: string) {
    if (!viewProfile || disabled) return;
    const sameAgent = viewProfile.agent === activeAgentId;
    const nextLevels =
      comboEffortLevels.length > 0
        ? comboEffortLevels
        : (agents.find((a) => a.id === viewProfile.agent)?.effort?.levels ?? []);
    const keptEffort =
      sameAgent && activeEffort && (nextLevels.length === 0 || nextLevels.includes(activeEffort))
        ? activeEffort
        : null;
    setOpen(false);
    void onSave({
      profileId: viewProfile.id,
      model: modelId,
      effort: keptEffort,
    });
  }

  function handleSelectProfile(p: Profile) {
    if (disabled) return;
    setBrowseAgentId(p.agent);
    setBrowseProfileId(p.id);
    const sameAgent = p.agent === activeAgentId;
    const keptModel =
      sameAgent && activeModel && p.models.includes(activeModel) ? activeModel : (p.models[0] ?? "");
    const nextLevels = agents.find((a) => a.id === p.agent)?.effort?.levels ?? [];
    const keptEffort = sameAgent && activeEffort && nextLevels.includes(activeEffort) ? activeEffort : null;
    void onSave({
      profileId: p.id,
      model: keptModel,
      effort: keptEffort,
    });
  }

  function handleApplyDirect(target: { profileId: string; model: string; effort?: string | null }) {
    if (disabled) return;
    setOpen(false);
    void onSave({
      profileId: target.profileId,
      model: target.model,
      effort: target.effort ?? null,
    });
  }

  function handleResetDefault() {
    if (disabled) return;
    setOpen(false);
    void onSave(null);
  }

  function toggleFav(target: { agentId: string; profileId: string; model: string }) {
    const next = toggleFavoriteCombo(favorites, {
      agentId: target.agentId,
      profileId: target.profileId,
      model: target.model,
      effort: "",
    });
    setFavorites(next);
    writeFavoriteCombos(next);
  }

  const showRail = availableAgents.length > 1;
  const showProfileCards = viewProfiles.length > 1;
  const scrollBody = "ccode-chat-scroll relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-1.5";
  const note = "px-2 pb-1 pt-0.5 text-micro leading-4 text-l4";
  const twoLine = (selected: boolean) =>
    `flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-hover focus-visible:bg-hover ${
      selected ? "ccode-popover-row-active text-l1" : "text-l2 hover:text-l1"
    }`;

  const unavailableEffort = useMemo(() => {
    if (!viewProfile || effortChoices) return null;
    if (viewProfile.id.startsWith(DIRECT_GATEWAY_PREFIX)) {
      return {
        label: "自动适配",
        note: "直连网关按所选模型自动适配思考策略，免启终端直接响应",
      };
    }
    return describeUnavailableEffort(effortReason, viewAgentLabel, effortProbeNote);
  }, [viewProfile, effortChoices, effortReason, viewAgentLabel, effortProbeNote]);

  return (
    <div ref={rootRef} className="relative inline-flex min-w-0 items-center">
      <button
        type="button"
        disabled={disabled}
        data-testid="slot-model-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel ?? "切换对话模型与思考强度"}
        title={chipTitle}
        className={`flex h-6 min-w-0 max-w-[20rem] items-center gap-1.5 rounded-md px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:cursor-default disabled:opacity-50 ${
          open ? "bg-hover text-l1" : ""
        }`}
      >
        {activeAgentId === DIRECT_API_AGENT_ID ? (
          <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
        ) : activeAgentId ? (
          <AgentMark agentId={activeAgentId} />
        ) : (
          <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
        )}
        <span className="truncate leading-[18px]">{chipLabel}</span>
        <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 opacity-60" />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="dialog"
          aria-label={ariaLabel ?? "模型与思考强度"}
          className={`absolute ${align === "left" ? "left-0" : "right-0"} z-50 flex ${
            showRail ? "w-[28.25rem]" : "w-[22.5rem]"
          } max-w-[calc(100vw-2rem)] overflow-hidden ccode-float-surface ccode-composer-popover text-sm whitespace-normal select-text ${
            side === "below"
              ? align === "left"
                ? "top-full mt-2 origin-top-left"
                : "top-full mt-2 origin-top-right"
              : align === "left"
                ? "bottom-full mb-2 origin-bottom-left"
                : "bottom-full mb-2 origin-bottom-right"
          }`}
          style={{ maxHeight: room }}
        >
          {/* ================= 方案 1 左栏：直连网关 + Agent 官方图标轨 ================= */}
          {showRail && (
            <nav
              aria-label="选择 Agent"
              className="ccode-picker-rail ccode-no-scrollbar overflow-y-auto overscroll-contain"
            >
              {availableAgents.map((a) => {
                const isDirect = a.id === DIRECT_API_AGENT_ID;
                const active = !quickOpen && a.id === viewAgentId;
                const cap = slotAgentCapability(slotKind, a.id);
                return (
                  <button
                    key={a.id}
                    type="button"
                    data-rail-agent={a.id}
                    data-active={active}
                    aria-label={a.label}
                    title={`${a.label} · ${cap.short}${a.installed ? "" : "（本机未安装）"}\n${cap.detail}`}
                    onClick={() => {
                      closeQuick();
                      setBrowseAgentId(a.id);
                      const pref = pickPreferredProfileForAgent(visibleProfiles, a.id, defaultProfiles);
                      setBrowseProfileId(pref?.id ?? null);
                    }}
                    className="ccode-picker-rail-btn"
                  >
                    <span className={`inline-flex ${a.installed ? "" : "opacity-40"}`}>
                      {isDirect ? (
                        <Sparkles size={15} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
                      ) : (
                        <AgentMark agentId={a.id} decorative />
                      )}
                    </span>
                  </button>
                );
              })}
            </nav>
          )}

          {/* ================= 右主区：抬头 + ★|🔍 + 配置微卡 + 模型列表 + 底部星光尘轨 ================= */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {quickOpen ? (
              <>
                <div className="ccode-picker-search-bar ccode-search-shell shrink-0">
                  <Search size={13} strokeWidth={2} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜模型、配置或 Agent…（空着即看收藏）"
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
                      <div className="flex items-center justify-between px-2 pb-1 pt-0.5 text-micro text-l4">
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
                              hit.profileId === activeProfile?.id && hit.model === activeModel;
                            return (
                              <li key={`${hit.agentId}\t${hit.profileId}\t${hit.model}`}>
                                <button
                                  type="button"
                                  disabled={Boolean(blocked)}
                                  data-selected={isCurrent}
                                  className={`${twoLine(isCurrent)} disabled:cursor-default disabled:opacity-45`}
                                  onClick={() =>
                                    handleApplyDirect({ profileId: hit.profileId, model: hit.model })
                                  }
                                >
                                  <span className="mt-0.5 shrink-0">
                                    {hit.agentId === DIRECT_API_AGENT_ID ? (
                                      <Sparkles size={13} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
                                    ) : (
                                      <AgentMark agentId={hit.agentId} decorative />
                                    )}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-xs font-medium leading-[18px] text-l1">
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
                      <div className="flex items-center justify-between px-2 pb-1 pt-0.5 text-micro text-l4">
                        <span>常用收藏</span>
                        <span className="font-mono tabular-nums">{validFavorites.length}</span>
                      </div>
                      {validFavorites.length === 0 ? (
                        <p className={note}>
                          把鼠标移到模型行上点星标，常用搭配会与主聊天层同步收藏在这里。
                        </p>
                      ) : (
                        <ul className="space-y-0.5">
                          {validFavorites.map((fav) => {
                            const prof = visibleProfiles.find((p) => p.id === fav.profileId) ?? null;
                            const label =
                              fav.agentId === DIRECT_API_AGENT_ID
                                ? "直连网关"
                                : (AGENTS.find((a) => a.id === fav.agentId)?.label ?? fav.agentId);
                            const mInfo = fav.model
                              ? nameOf(fav.agentId, prof, fav.model)
                              : { text: "按配置默认", tip: "按配置默认" };
                            const isCurrent =
                              fav.profileId === activeProfile?.id && fav.model === activeModel;
                            return (
                              <li
                                key={`${fav.agentId}\t${fav.profileId}\t${fav.model}`}
                                className="group/fav flex items-center gap-0.5"
                              >
                                <button
                                  type="button"
                                  data-selected={isCurrent}
                                  className={`${twoLine(isCurrent)} flex-1`}
                                  onClick={() =>
                                    handleApplyDirect({
                                      profileId: fav.profileId,
                                      model: fav.model,
                                      effort: fav.effort || null,
                                    })
                                  }
                                >
                                  <span className="mt-0.5 shrink-0">
                                    {fav.agentId === DIRECT_API_AGENT_ID ? (
                                      <Sparkles size={13} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
                                    ) : (
                                      <AgentMark agentId={fav.agentId} decorative />
                                    )}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-xs font-medium leading-[18px] text-l1">
                                      {mInfo.text}
                                    </span>
                                    <span className="mt-0.5 block truncate text-micro leading-4 text-l4">
                                      {label}
                                      {prof ? ` · ${prof.name}` : ""}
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
                                <button
                                  type="button"
                                  aria-label={`取消收藏 ${mInfo.text}`}
                                  title="取消收藏"
                                  onClick={() =>
                                    toggleFav({
                                      agentId: fav.agentId,
                                      profileId: fav.profileId,
                                      model: fav.model,
                                    })
                                  }
                                  className="inline-flex size-6 shrink-0 items-center justify-center rounded text-warn-text hover:bg-hover"
                                >
                                  <Star size={12} strokeWidth={1.8} fill="currentColor" aria-hidden="true" />
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="shrink-0 border-b border-hairline/80">
                  <div className="flex h-9 items-center justify-between gap-2 px-2.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {!showRail && viewAgentId && (
                        viewAgentId === DIRECT_API_AGENT_ID ? (
                          <Sparkles size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
                        ) : (
                          <AgentMark agentId={viewAgentId} decorative />
                        )
                      )}
                      <span className="truncate text-xs font-medium text-l1">{viewAgentLabel}</span>
                      {!showProfileCards && viewProfile?.name && (
                        <span className="min-w-0 truncate text-micro text-l4">{viewProfile.name}</span>
                      )}
                      <span
                        className={`shrink-0 text-micro ${
                          viewCapInfo.tone === "warn"
                            ? "text-warn-text"
                            : viewAgentId === DIRECT_API_AGENT_ID
                              ? "text-cta"
                              : "text-l4"
                        }`}
                        title={viewCapInfo.detail}
                      >
                        · {viewCapInfo.short}
                      </span>
                    </div>
                    <div className="ccode-picker-quick-pill shrink-0" role="group" aria-label="收藏与搜索">
                      <button
                        type="button"
                        data-quick-fav
                        aria-label="常用收藏"
                        title="查看常用收藏（与主聊天层互通）"
                        onClick={() => openQuick(false)}
                        className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-micro text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                      >
                        <Star
                          size={11}
                          strokeWidth={1.9}
                          fill={validFavorites.length > 0 ? "currentColor" : "none"}
                          className={validFavorites.length > 0 ? "text-warn-text" : ""}
                          aria-hidden="true"
                        />
                        {validFavorites.length > 0 && (
                          <span className="font-mono text-micro tabular-nums text-l3">{validFavorites.length}</span>
                        )}
                      </button>
                      <span aria-hidden="true" className="mx-0.5 h-2.5 w-px bg-hairline" />
                      <button
                        type="button"
                        data-quick-search
                        aria-label="搜索模型与配置"
                        title="搜索模型与配置（弹层开着时直接打字也能搜）"
                        onClick={() => openQuick(true)}
                        className="inline-flex h-5 items-center justify-center rounded px-1.5 text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                      >
                        <Search size={11.5} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {/* 多配置紧凑轻胶囊（与 ChatModelMenu 同款 .ccode-picker-pchip，含余量/余额摘要） */}
                  {showProfileCards && (
                    <div
                      role="tablist"
                      aria-label={`${viewAgentLabel} 的配置`}
                      className="flex max-h-20 flex-wrap gap-1.5 overflow-y-auto px-2.5 pb-2 pt-0.5"
                    >
                      {viewProfiles.map((p) => {
                        const isOfficial = p.accountType === "official";
                        const quota = profileCardQuota(p, planQuotaRows, walletBalanceRows, gateways);
                        const rightTag = quota?.shortText ?? (isOfficial ? (p.officialRef?.accountHint || "CLI 登录") : null);
                        const dotTone =
                          quota?.tone === "danger"
                            ? "bg-err-text"
                            : quota?.tone === "warn"
                              ? "bg-warn-text"
                              : quota
                                ? "bg-ok-text"
                                : null;
                        const chipActive = p.id === viewProfile?.id;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            data-active={chipActive}
                            disabled={disabled}
                            onClick={() => handleSelectProfile(p)}
                            className="ccode-picker-pchip disabled:cursor-not-allowed disabled:opacity-45"
                            title={[p.name, p.models[0] || null, quota?.fullText].filter(Boolean).join(" · ")}
                          >
                            {dotTone && <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${dotTone}`} />}
                            <span className={`truncate text-xs ${chipActive ? "font-medium text-l1" : "text-l2"}`}>
                              {p.name}
                            </span>
                            {rightTag && (
                              <span
                                className={`shrink-0 font-mono text-[10.5px] tabular-nums ${
                                  quota?.tone === "danger"
                                    ? "text-err-text"
                                    : quota?.tone === "warn"
                                      ? "text-warn-text"
                                      : quota && chipActive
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
                      })}
                    </div>
                  )}
                </div>

                {/* 中区：滚动模型列表 */}
                <div ref={bodyRef} className={scrollBody}>
                  {!viewProfile ? (
                    <div className="space-y-2 px-1 py-2">
                      <p className={note}>还没有可用连接，先去「连接」页添加一条。</p>
                      {onAddConnection && (
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onAddConnection();
                          }}
                          className="rounded-md border border-hairline bg-inset px-2.5 py-1 text-xs text-l2 hover:bg-hover hover:text-l1"
                        >
                          去连接页添加
                        </button>
                      )}
                    </div>
                  ) : (
                    <ul className="space-y-0.5" role="listbox" aria-label="模型列表">
                      {rawModels.map((m) => {
                        const selected = isViewingActiveProfile && activeModel === m;
                        const info = m ? nameOf(viewAgentId, viewProfile, m) : { text: "按配置默认", tip: "按配置默认" };
                        const capText = m ? caps.labels[m] : "";
                        const noVision = hasImages && m && caps.vision[m] === false;
                        const blocked = m ? nonChatReason(m) : null;
                        const faved =
                          Boolean(viewAgentId) &&
                          isFavoriteTarget(favorites, {
                            agentId: viewAgentId!,
                            profileId: viewProfile.id,
                            model: m,
                          });
                        return (
                          <li key={m || "__default__"} className="group/mrow flex items-center gap-0.5">
                            <button
                              type="button"
                              role="option"
                              aria-selected={selected}
                              data-selected={selected}
                              disabled={Boolean(blocked) || disabled}
                              title={blocked ? `${info.tip} · ${blocked}` : info.tip}
                              onClick={() => handleSelectModel(m)}
                              className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-hover focus-visible:bg-hover disabled:cursor-default disabled:opacity-45 ${
                                selected ? "ccode-popover-row-active text-l1" : "text-l2 hover:text-l1"
                              }`}
                            >
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-xs font-medium">{info.text}</span>
                                {(capText || noVision || blocked) && (
                                  <span className="block truncate text-micro leading-4 text-l4">
                                    {blocked ?? capText}
                                    {noVision ? `${capText ? " · " : ""}看不了图` : ""}
                                  </span>
                                )}
                              </span>
                              <Check
                                size={13}
                                strokeWidth={2.2}
                                aria-hidden="true"
                                className={`shrink-0 ${selected ? "text-cta-pill-text" : "invisible"}`}
                              />
                            </button>
                            {viewAgentId && !blocked && (
                              <button
                                type="button"
                                aria-label={faved ? `取消收藏 ${info.text}` : `收藏 ${info.text}`}
                                title={faved ? "取消收藏" : "收藏到常用搭配"}
                                onClick={() =>
                                  toggleFav({
                                    agentId: viewAgentId,
                                    profileId: viewProfile.id,
                                    model: m,
                                  })
                                }
                                className={`inline-flex size-6 shrink-0 items-center justify-center rounded transition-opacity hover:bg-hover ${
                                  faved
                                    ? "text-warn-text opacity-100"
                                    : "text-l4 opacity-0 group-hover/mrow:opacity-100 focus-visible:opacity-100"
                                }`}
                              >
                                <Star
                                  size={11.5}
                                  strokeWidth={1.8}
                                  fill={faved ? "currentColor" : "none"}
                                  aria-hidden="true"
                                />
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                {/* 底部固定底舱：星光尘轨 / 自动晶柱 + 同步说明与恢复默认 */}
                <div className="ccode-picker-dock">
                  {effortChoices ? (
                    <EffortSlider
                      choices={effortChoices}
                      current={isViewingActiveProfile ? activeEffort : ""}
                      onCommit={handleSelectEffort}
                      disabled={disabled}
                    />
                  ) : unavailableEffort ? (
                    <AutoEffortCrystal
                      label={unavailableEffort.label}
                      note={unavailableEffort.note}
                    />
                  ) : null}
                  <div className="mt-1 flex shrink-0 items-center justify-between gap-2 border-t border-hairline/70 px-1 pt-1.5 text-micro leading-4 text-l4">
                    <span className="flex min-w-0 items-center gap-1.5" title={defaultSummary ? `${syncNote}\n默认：${defaultSummary}` : syncNote}>
                      <Info size={11.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                      <span className="truncate">{syncNote}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      {isBound ? (
                        <button
                          type="button"
                          onClick={handleResetDefault}
                          title={`清除专属指定，恢复${defaultLabel}（${defaultSummary}）`}
                          className="rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                        >
                          恢复默认
                        </button>
                      ) : (
                        <span className="text-micro text-l4">{defaultLabel}</span>
                      )}
                    </span>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
