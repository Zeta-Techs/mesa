import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Info, Search, Sparkles } from "lucide-react";
import { AGENTS, type ComboSurfaceDto, type ModelCapabilityDto, type Profile } from "../types";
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
import { EffortSlider } from "./ChatModelMenu";
import { AgentMark } from "./RelayPicker";

const MENU_CAP = 460;
/** 按「连接 + 模型」缓存 combo_surface（stale-while-revalidate），切项目群首帧即知是否支持思考档、不跳变 */
const comboSurfaceCache = new Map<string, ComboSurfaceDto>();

export interface SlotModelSelection {
  profileId: string;
  model: string;
  effort: string | null;
}

/**
 * 项目群 / 团队对话 / 负责人私聊专用的聊天层同款模型与思考强度菜单：
 * - 触发器与 ChatModelMenu 像素级对齐（h-6 紧凑芯片 + 官方 Agent 图标 + 模型 · 思考档 + 下拉箭头）；
 * - 弹层采用聊天层同款 .ccode-composer-popover 与三屏结构：
 *   支持思考强度时默认开在「思考强度」（M▁ 琥珀滑块 + 模型入口行）→「模型列表（含能力灰字与搜索）」→「Agent · 连接」；
 *   不支持思考强度时直接开在「模型列表」；
 * - 选完即调用 onSave 写回项目槽位绑定，菜单内始终保留一键恢复「跟随项目默认 / 跟随成员默认」。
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

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"main" | "model" | "who">("main");
  const [query, setQuery] = useState("");
  const [draftAgentId, setDraftAgentId] = useState<string>("");
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState<"above" | "below">("above");
  const [room, setRoom] = useState(MENU_CAP);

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

  // 当前组合是否允许注入思考强度（combo_surface 真源；直连网关免查 CLI 能力表）
  const surfaceCacheKey =
    activeProfile?.id && !activeProfile.id.startsWith(DIRECT_GATEWAY_PREFIX)
      ? `${activeProfile.id}\0${activeModel}`
      : "";
  const [surfaceState, setSurfaceState] = useState<{
    key: string;
    injectable: boolean;
    levels: string[];
  }>(() => {
    const cached = surfaceCacheKey ? comboSurfaceCache.get(surfaceCacheKey) : undefined;
    return {
      key: surfaceCacheKey,
      injectable: cached?.injectEffortAllowed === true,
      levels: Array.isArray(cached?.effortLevels) ? cached!.effortLevels : [],
    };
  });
  useEffect(() => {
    if (!activeProfile?.id || !surfaceCacheKey) {
      setSurfaceState({ key: "", injectable: false, levels: [] });
      return;
    }
    let cancelled = false;
    invoke<ComboSurfaceDto>("combo_surface", {
      profileId: activeProfile.id,
      model: activeModel || null,
    })
      .then((c) => {
        if (cancelled) return;
        comboSurfaceCache.set(surfaceCacheKey, c);
        const injectable = c.injectEffortAllowed === true;
        const levels = Array.isArray(c.effortLevels) ? c.effortLevels : [];
        setSurfaceState((prev) =>
          prev.key === surfaceCacheKey &&
          prev.injectable === injectable &&
          prev.levels.length === levels.length &&
          prev.levels.every((lv, idx) => lv === levels[idx])
            ? prev
            : { key: surfaceCacheKey, injectable, levels },
        );
      })
      .catch(() => {
        if (cancelled) return;
        setSurfaceState({ key: surfaceCacheKey, injectable: false, levels: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [activeProfile?.id, activeModel, surfaceCacheKey]);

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

  const effortLevels = useMemo(() => {
    if (comboEffortLevels.length > 0) return comboEffortLevels;
    const detected = activeAgentId ? agents.find((a) => a.id === activeAgentId)?.effort?.levels : undefined;
    return detected && detected.length > 0 ? detected : ["low", "medium", "high"];
  }, [comboEffortLevels, agents, activeAgentId]);

  const effortChoices = useMemo(
    () =>
      effortInjectable && effortLevels.length > 0
        ? [{ value: "", label: "默认" }, ...effortLevels.map((l) => ({ value: l, label: l }))]
        : null,
    [effortInjectable, effortLevels],
  );

  // 打开时按能力自动落位：有思考档开主屏（与聊天层 ChatModelMenu 一致），无连接直接进 who 屏，其余进模型屏
  const effectiveView: "main" | "model" | "who" =
    view === "main"
      ? !activeProfile
        ? "who"
        : effortChoices
          ? "main"
          : "model"
      : view;

  useMenuKeyNav(menuRef, open, effectiveView);

  // 官方模型别名（仅官方账号按需查一次）
  const [officialAliases, setOfficialAliases] = useState<OfficialAliasTable>({});
  useEffect(() => {
    if (activeProfile?.accountType !== "official") return;
    let stale = false;
    invoke<OfficialAliasTable>("official_model_aliases")
      .then((t) => {
        if (!stale) setOfficialAliases(t);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [activeProfile?.accountType]);

  const rawModels = useMemo(() => {
    if (!activeProfile) return [] as string[];
    const list = activeProfile.models.map((m) => m.trim()).filter(Boolean);
    if (activeModel && !list.includes(activeModel)) return [activeModel, ...list];
    return list.length > 0 ? list : [""];
  }, [activeProfile, activeModel]);

  // 模型能力标注（200K · 思考 · 看图）与看图预警
  const [caps, setCaps] = useState<{ labels: Record<string, string>; vision: Record<string, boolean | null> }>({
    labels: {},
    vision: {},
  });
  const modelsKey = useMemo(() => rawModels.filter(Boolean).join("\n"), [rawModels]);
  useEffect(() => {
    if ((!open && !hasImages) || !modelsKey) return;
    let stale = false;
    invoke<ModelCapabilityDto[]>("model_capabilities", {
      models: modelsKey.split("\n"),
      gatewayId: activeProfile?.gatewayId ?? null,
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
  }, [open, hasImages, modelsKey, activeProfile?.gatewayId]);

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
  }, [open, effectiveView, draftAgentId, effortInjectable, query]);

  useEffect(() => {
    if (!open) {
      setView("main");
      setQuery("");
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (effectiveView === "who" && activeProfile) {
        setView("model");
      } else if (effectiveView === "model" && effortChoices) {
        setView("main");
      } else {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, effectiveView, activeProfile, effortChoices]);

  const availableAgents = useMemo(() => {
    const present = new Set(visibleProfiles.map((p) => p.agent));
    const directItem = present.has(DIRECT_API_AGENT_ID)
      ? [{ id: DIRECT_API_AGENT_ID, label: "直连网关" }]
      : [];
    const catalogMatched = AGENTS.filter((a) => present.has(a.id));
    const extras = Array.from(present)
      .filter((id) => id !== DIRECT_API_AGENT_ID && !AGENTS.some((a) => a.id === id))
      .map((id) => ({ id, label: id }));
    return [...directItem, ...catalogMatched, ...extras];
  }, [visibleProfiles]);

  const currentWhoAgent = useMemo(() => {
    if (draftAgentId && availableAgents.some((a) => a.id === draftAgentId)) return draftAgentId;
    if (activeAgentId && availableAgents.some((a) => a.id === activeAgentId)) return activeAgentId;
    return availableAgents[0]?.id ?? "";
  }, [draftAgentId, activeAgentId, availableAgents]);

  const whoProfiles = useMemo(
    () => visibleProfiles.filter((p) => p.agent === currentWhoAgent),
    [visibleProfiles, currentWhoAgent],
  );

  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rawModels;
    return rawModels.filter((m) => (m || "cli 默认").toLowerCase().includes(q));
  }, [query, rawModels]);

  const nameOf = (m: string) =>
    activeProfile?.accountType === "official"
      ? officialModelLabel(activeAgentId ?? "", m, officialAliases)
      : { text: officialModelLabel(activeAgentId ?? "", m, {}).text, tip: m };

  const defaultLabel = slotKind === "assistant" ? "跟随项目默认" : "跟随成员默认";
  const syncNote =
    slotKind === "assistant"
      ? "同步保存到项目助手配置 · 固定只读，不改文件"
      : "同步保存到本步私聊商量 · 固定只读，不改干活配置";

  const capInfo = slotAgentCapability(slotKind, activeAgentId);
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
    `${isBound ? "已专属指定" : defaultLabel} · ${capInfo.short}`,
    capInfo.detail,
    "点击切换模型与思考强度",
  ].join("\n");

  function openWho() {
    setDraftAgentId(activeAgentId ?? availableAgents[0]?.id ?? "");
    setView("who");
  }

  function handleSelectEffort(level: string) {
    if (!activeProfile || disabled) return;
    void onSave({
      profileId: activeProfile.id,
      model: activeModel,
      effort: level || null,
    });
  }

  function handleSelectModel(modelId: string) {
    if (!activeProfile || disabled) return;
    setOpen(false);
    void onSave({
      profileId: activeProfile.id,
      model: modelId,
      effort: activeEffort || null,
    });
  }

  function handleSelectProfile(p: Profile) {
    if (disabled) return;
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
    setQuery("");
    setView("model");
  }

  function handlePickAgentInWho(nextAgentId: string) {
    setDraftAgentId(nextAgentId);
    // 只有一条连接时点选 Agent 直接切到那条连接并进入模型屏，操作同聊天层一样干脆
    const list = visibleProfiles.filter((p) => p.agent === nextAgentId);
    if (list.length === 1) {
      handleSelectProfile(list[0]);
      return;
    }
    const pref = pickPreferredProfileForAgent(visibleProfiles, nextAgentId, defaultProfiles);
    if (pref && nextAgentId !== activeAgentId) {
      const nextLevels = agents.find((a) => a.id === nextAgentId)?.effort?.levels ?? [];
      const keptEffort = activeEffort && nextLevels.includes(activeEffort) ? activeEffort : null;
      void onSave({
        profileId: pref.id,
        model: pref.models[0] ?? "",
        effort: keptEffort,
      });
    }
  }

  function handleResetDefault() {
    if (disabled) return;
    setOpen(false);
    void onSave(null);
  }

  const item = (selected: boolean) =>
    `flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs outline-none transition-colors hover:bg-hover focus-visible:bg-hover disabled:opacity-40 ${
      selected ? "ccode-popover-row-active font-medium text-l1" : "text-l2 hover:text-l1"
    }`;
  const mark = (selected: boolean) => (
    <Check size={13} strokeWidth={2} aria-hidden="true" className={`shrink-0 ${selected ? "text-l2" : "invisible"}`} />
  );
  const section = "px-2 pb-1 pt-1.5 text-micro font-medium text-l3";
  const note = "px-2 pb-1 pt-0.5 text-micro leading-4 text-l4";
  const scrollBody = "ccode-chat-scroll relative min-h-0 flex-1 overflow-y-auto overscroll-contain";

  const whoLine = (
    <button
      type="button"
      onClick={() => setView("model")}
      className="group mt-0.5 inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-0.5 text-xs text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
      title="点这里换模型、连接或 Agent"
    >
      {activeAgentId === DIRECT_API_AGENT_ID ? (
        <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
      ) : activeAgentId ? (
        <AgentMark agentId={activeAgentId} />
      ) : null}
      <span className="min-w-0 truncate">
        {[activeProfileName, activeModel ? nameOf(activeModel).text : "默认模型"].filter(Boolean).join(" · ")}
      </span>
      <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4 group-hover:text-l2" />
    </button>
  );

  return (
    <div ref={rootRef} className="relative flex min-w-0 items-center">
      <button
        type="button"
        data-testid="slot-model-trigger"
        aria-label={ariaLabel ?? "切换对话模型与思考强度"}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={chipTitle}
        onClick={() => {
          if (!open) {
            setDraftAgentId(activeAgentId ?? availableAgents[0]?.id ?? "");
            setView("main");
          }
          setOpen((v) => !v);
        }}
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
          className={`absolute ${align === "left" ? "left-0" : "right-0"} z-50 flex w-[21.5rem] max-w-[calc(100vw-2rem)] flex-col overflow-y-auto ccode-float-surface ccode-composer-popover p-1.5 text-sm whitespace-normal select-text ${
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
          {effectiveView === "main" && effortChoices ? (
            <>
              <EffortSlider
                choices={effortChoices}
                current={activeEffort}
                onCommit={handleSelectEffort}
                disabled={disabled}
                subtitle={whoLine}
              />
              <p className="mx-1 mt-1 flex shrink-0 items-center justify-between gap-2 border-t border-hairline px-1 pb-0.5 pt-1.5 text-micro leading-4 text-l4">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Info size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                  <span className="truncate">{syncNote}</span>
                </span>
                {isBound && (
                  <button
                    type="button"
                    onClick={handleResetDefault}
                    className="shrink-0 rounded px-1 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                  >
                    恢复默认
                  </button>
                )}
              </p>
            </>
          ) : effectiveView === "who" ? (
            <>
              {activeProfile && (
                <>
                  <button
                    type="button"
                    onClick={() => setView("model")}
                    className="flex h-7 w-full shrink-0 items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                  >
                    <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
                    <span className="text-xs">模型</span>
                  </button>
                  <div className="mx-1.5 my-1 h-px shrink-0 bg-hairline/80" />
                </>
              )}
              <div ref={bodyRef} className={scrollBody}>
                <button
                  type="button"
                  data-selected={!isBound}
                  onClick={handleResetDefault}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-hover ${
                    !isBound ? "ccode-popover-row-active text-l1" : "text-l2 hover:text-l1"
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-l1">{defaultLabel}</span>
                    {defaultSummary && (
                      <span className="block truncate text-micro text-l4">{defaultSummary}</span>
                    )}
                  </span>
                  {mark(!isBound)}
                </button>
                <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />

                <h4 className={section}>Agent</h4>
                {availableAgents.length === 0 ? (
                  <p className={note}>还没有可用连接，先去连接页添加一条。</p>
                ) : (
                  <div className="grid grid-cols-2 gap-1 px-0.5">
                    {availableAgents.map((a) => {
                      const isDirect = a.id === DIRECT_API_AGENT_ID;
                      const installed =
                        isDirect || agents.length === 0 || agents.find((x) => x.id === a.id)?.binaryPath != null;
                      const selected = a.id === currentWhoAgent;
                      const cap = slotAgentCapability(slotKind, a.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          data-selected={selected}
                          className={item(selected)}
                          title={`${a.label} · ${cap.short}${installed ? "" : "（本机未安装）"}\n${cap.detail}`}
                          onClick={() => handlePickAgentInWho(a.id)}
                        >
                          <span className={installed ? "shrink-0" : "shrink-0 opacity-40"}>
                            {isDirect ? (
                              <Sparkles size={13} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
                            ) : (
                              <AgentMark agentId={a.id} decorative />
                            )}
                          </span>
                          <span className={`min-w-0 flex-1 truncate ${installed ? "" : "text-l4"}`}>
                            {a.label}
                          </span>
                          <span
                            className={`shrink-0 text-micro ${
                              !installed
                                ? "text-l4"
                                : cap.tone === "warn"
                                  ? "text-warn-text"
                                  : isDirect
                                    ? "text-cta"
                                    : "text-l4"
                            }`}
                          >
                            {isDirect
                              ? "最快"
                              : !installed
                                ? "未装"
                                : cap.short === "只读 Agent"
                                  ? "Agent"
                                  : cap.short === "只读查文件" || cap.short === "可读文件"
                                    ? "读文件"
                                    : "仅记录"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {whoProfiles.length > 0 && (
                  <>
                    <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />
                    <h4 className={section}>配置</h4>
                    <ul className="space-y-0.5">
                      {whoProfiles.map((p) => {
                        const selected = activeProfile?.id === p.id;
                        const subHint =
                          p.accountType === "official"
                            ? (p.officialRef?.accountHint || p.models[0] || "CLI 登录")
                            : (p.models[0] || null);
                        return (
                          <li key={p.id}>
                            <button
                              type="button"
                              data-selected={selected}
                              className={item(selected)}
                              onClick={() => handleSelectProfile(p)}
                            >
                              <span className="min-w-0 flex-1 truncate">{p.name}</span>
                              {subHint && (
                                <span className="max-w-[8.5rem] shrink-0 truncate font-mono text-micro text-l4">
                                  {subHint}
                                </span>
                              )}
                              {mark(selected)}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}

                {onAddConnection && (
                  <>
                    <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        onAddConnection();
                      }}
                      className="flex h-7 w-full items-center rounded-md px-2 text-left text-xs text-l4 hover:bg-hover hover:text-l1"
                    >
                      去连接页添加
                    </button>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              {effortChoices && (
                <>
                  <button
                    type="button"
                    onClick={() => setView("main")}
                    className="flex h-7 w-full shrink-0 items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                  >
                    <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
                    <span className="text-xs">思考强度</span>
                  </button>
                  <div className="mx-1.5 my-1 h-px shrink-0 bg-hairline/80" />
                </>
              )}
              <button
                type="button"
                onClick={openWho}
                className="group my-0.5 flex h-9 w-full shrink-0 items-center gap-2 rounded-md border border-hairline/80 bg-l1/[0.03] px-2.5 text-left text-l1 outline-none transition-colors hover:border-hairline hover:bg-l1/[0.06] focus-visible:bg-hover"
              >
                {activeAgentId === DIRECT_API_AGENT_ID ? (
        <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
      ) : activeAgentId ? (
        <AgentMark agentId={activeAgentId} />
      ) : null}
                <span className="truncate text-xs font-medium">{activeAgentLabel ?? "选择 Agent"}</span>
                {activeProfileName && (
                  <span className="min-w-0 truncate text-xs text-l3">{activeProfileName}</span>
                )}
                <span className="ml-auto flex shrink-0 items-center gap-0.5 text-micro text-l4 transition-colors group-hover:text-l2">
                  换
                  <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
                </span>
              </button>

              <div className="flex shrink-0 items-center justify-between px-2 pb-1 pt-1.5 text-micro">
                <span className="font-medium text-l3">模型</span>
                {isBound ? (
                  <button
                    type="button"
                    onClick={handleResetDefault}
                    className="rounded px-1 py-0.5 text-micro text-l4 hover:bg-hover hover:text-l1"
                    title={`清除专属指定，恢复${defaultLabel}（${defaultSummary}）`}
                  >
                    {defaultLabel}
                  </button>
                ) : (
                  <span className="text-l4">{defaultLabel}</span>
                )}
              </div>

              {rawModels.length >= 6 && (
                <div className="mx-1 mb-1 flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-inset px-2">
                  <Search size={12} className="shrink-0 text-l4" aria-hidden="true" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="筛选模型…"
                    aria-label="筛选模型"
                    className="w-full min-w-0 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
                  />
                </div>
              )}

              <div ref={bodyRef} className={scrollBody}>
                <ul className="space-y-0.5" role="listbox" aria-label="模型列表">
                  {filteredModels.length === 0 ? (
                    <li className={note}>没有匹配的模型</li>
                  ) : (
                    filteredModels.map((m) => {
                      const selected = activeModel === m;
                      const info = m ? nameOf(m) : { text: "CLI 默认", tip: "CLI 默认" };
                      const capText = m ? caps.labels[m] : "";
                      const noVision = hasImages && m && caps.vision[m] === false;
                      return (
                        <li key={m || "__default__"}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={selected}
                            data-selected={selected}
                            title={info.tip}
                            onClick={() => handleSelectModel(m)}
                            className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-hover focus-visible:bg-hover ${
                              selected ? "ccode-popover-row-active text-l1" : "text-l2 hover:text-l1"
                            }`}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-xs font-medium">{info.text}</span>
                              {(capText || noVision) && (
                                <span className="block truncate text-micro leading-4 text-l4">
                                  {capText}
                                  {noVision ? `${capText ? " · " : ""}看不了图` : ""}
                                </span>
                              )}
                            </span>
                            {mark(selected)}
                          </button>
                        </li>
                      );
                    })
                  )}
                </ul>
              </div>

              <p className="mx-1 mt-1 flex shrink-0 items-center gap-1.5 border-t border-hairline px-1 pb-0.5 pt-1.5 text-micro leading-4 text-l4">
                <Info size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                <span className="truncate">
                  {capInfo.short} · {syncNote}
                </span>
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
