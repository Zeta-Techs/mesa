import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Bookmark, Columns2, Columns3, Crown, GitBranch, Layers, ShieldCheck, Users, X, Zap } from "lucide-react";
import { Modal } from "./Modal";
import { IS_WINDOWS } from "../hotkeys";
import { filterProjectCandidateTabs } from "../independent-review";
import { useAppStore } from "../store";
import { buildDeskWorktreeBranch } from "../collab-desk-layout";
import { auditLayoutSwitchDecoupling } from "../collab-controlled-dispatch";
import { deskSlotsToPackDesk, mergePackAndLegacyDeskPresets } from "../space-layout";
import { AGENTS, type ProjectDto, type TaskPackDto } from "../types";
import {
  applySavedPresetToSlots,
  buildPresetDeskSlots,
  buildTacticalDeskSlots,
  defaultPaneAlias,
  deleteSavedDeskPreset,
  DESK_TACTICAL_PRESETS,
  loadSavedDeskPresets,
  MAX_DESK_PANES,
  saveDeskPreset,
  type DeskLaunchSlotDraft,
  type DeskMode,
  type SavedDeskPreset,
} from "../collab-desk";
import type { NativePermissionMode } from "../pages/TerminalPage";

type LauncherTab = "preset3" | "preset2" | "tactical" | "existing";

export interface DeskLaunchedEntry {
  slotId: string;
  slotIndex: number;
  tabId: string;
  alias: string;
  canCommand: boolean;
  blind?: boolean;
  branch?: string | null;
  roleInstruction?: string | null;
  cwd: string;
  permission: "discuss" | "write_tree";
}

export interface DeskPausedSlot {
  slotIndex: number;
  slot: DeskLaunchSlotDraft;
  reason: string;
}

export interface DeskLaunchResult {
  launched: DeskLaunchedEntry[];
  pausedSlots: DeskPausedSlot[];
  /** 条件接力席位（如 C 等待 A、B 交付且经人具体采纳后再启动，首轮启动运行数为 0：R24 · V24A） */
  deferredSlots?: DeskLaunchSlotDraft[];
}

export interface DeskLaunchPlan {
  kind: "slots" | "existing";
  cwd: string;
  mode: DeskMode;
  allowAllCommand: boolean;
  slots?: DeskLaunchSlotDraft[];
  existingTabIds?: string[];
  /** 重试或单席补启动时传入已成功启动的席位，保证绝不重复拉起已启动栏 */
  alreadyLaunched?: readonly DeskLaunchedEntry[];
  /** 用户对特定席位显式二次确认「共享目录可写」的 slot.id 白名单 */
  explicitSharedWriteSlotIds?: readonly string[];
  /** 标记为条件接力等待人工采纳后再拉起的 slot.id 集合（首轮不调用 addTab、不启动付费运行） */
  deferredUntilAdoptionSlotIds?: readonly string[];
}

function agentLabel(agentId: string): string {
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

/**
 * 「多栏协作桌」启动弹层：
 * - 3 栏经典桌（主指挥 + 审稿把关 + 独立分支施工，例如 Agy + Claude + Codex）；
 * - 2 栏商讨桌（双栏完整对话互相商讨）；
 * - 把当前已打开的 2～4 段对话直接拉成一桌（零重启）。
 */
export default function CollabDeskLauncher({
  open,
  defaultCwd,
  initialPreset,
  openTabs,
  currentPaneIds,
  initialMode,
  initialAllowAll,
  onClose,
  onLaunch,
}: {
  open: boolean;
  defaultCwd: string;
  initialPreset?: SavedDeskPreset;
  openTabs: readonly { id: string; title: string; agentId?: string | null; cwd?: string | null }[];
  currentPaneIds: readonly string[];
  initialMode: DeskMode;
  initialAllowAll: boolean;
  onClose: () => void;
  onLaunch: (plan: DeskLaunchPlan) => Promise<DeskLaunchResult | void> | DeskLaunchResult | void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const agents = useAppStore((s) => s.agents);
  const [projects, setProjects] = useState<ProjectDto[]>([]);

  const [tab, setTab] = useState<LauncherTab>("preset3");
  const [selectedPresetId, setSelectedPresetId] = useState<string>(DESK_TACTICAL_PRESETS[0].id);
  const [savedPresets, setSavedPresets] = useState<SavedDeskPreset[]>([]);
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetNameDraft, setPresetNameDraft] = useState("");
  const [cwd, setCwd] = useState(defaultCwd);
  const [mode, setMode] = useState<DeskMode>(initialMode);
  const [allowAllCommand, setAllowAllCommand] = useState(initialAllowAll);
  const [slots, setSlots] = useState<DeskLaunchSlotDraft[]>([]);
  const [pickedTabIds, setPickedTabIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [launchedEntries, setLaunchedEntries] = useState<DeskLaunchedEntry[]>([]);
  const [pausedSlots, setPausedSlots] = useState<DeskPausedSlot[]>([]);

  const usableProfiles = useMemo(
    () => profiles.filter((p) => !p.slotMissing),
    [profiles],
  );
  const candidateExistingTabs = useMemo(() => {
    if (!defaultCwd || defaultCwd === "~") return openTabs;
    return filterProjectCandidateTabs(
      openTabs,
      defaultCwd,
      currentPaneIds[0] ?? openTabs[0]?.id ?? null,
      IS_WINDOWS,
    );
  }, [openTabs, defaultCwd, currentPaneIds]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (alive && Array.isArray(list)) setProjects(list);
      })
      .catch(() => {});
    setError(null);
    setLaunchedEntries([]);
    setPausedSlots([]);
    setSavingPreset(false);
    setPresetNameDraft("");
    setSavedPresets(loadSavedDeskPresets());
    void invoke<TaskPackDto[]>("list_task_packs")
      .then((packs) => setSavedPresets(mergePackAndLegacyDeskPresets(packs, loadSavedDeskPresets())))
      .catch(() => {});
    setCwd(defaultCwd);
    setMode(initialMode);
    setAllowAllCommand(initialAllowAll);

    if (initialPreset) {
      const installed = usableProfiles.filter((p) => agents.some((a) => a.id === p.agent && a.binaryPath));
      setTab(initialPreset.slots.length === 2 ? "preset2" : "preset3");
      setSlots(applySavedPresetToSlots(initialPreset, agents.length > 0 ? installed : usableProfiles));
      setMode(initialPreset.mode);
      setAllowAllCommand(initialPreset.allowAllCommand);
    } else if (tab === "tactical") {
      setSlots(buildTacticalDeskSlots(selectedPresetId, usableProfiles));
    } else {
      setSlots(buildPresetDeskSlots(usableProfiles, tab === "preset2" ? 2 : 3));
    }
    const sameProjectTabs =
      defaultCwd && defaultCwd !== "~"
        ? filterProjectCandidateTabs(
            openTabs,
            defaultCwd,
            currentPaneIds[0] ?? null,
            IS_WINDOWS,
          )
        : openTabs;
    const sameProjectIdSet = new Set(sameProjectTabs.map((t) => t.id));
    const currentInProject = currentPaneIds.filter((id) => sameProjectIdSet.has(id));
    const seed =
      currentInProject.length >= 2
        ? [...currentInProject]
        : sameProjectTabs.slice(0, Math.min(3, sameProjectTabs.length)).map((t) => t.id);
    setPickedTabIds(seed);
    return () => {
      alive = false;
    };
    // 仅打开时重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPreset]);

  function switchTab(next: LauncherTab) {
    setTab(next);
    setError(null);
    if (next === "preset3") setSlots(buildPresetDeskSlots(usableProfiles, 3));
    if (next === "preset2") setSlots(buildPresetDeskSlots(usableProfiles, 2));
    if (next === "tactical") setSlots(buildTacticalDeskSlots(selectedPresetId, usableProfiles));
  }

  function pickTacticalPreset(presetId: string) {
    setSelectedPresetId(presetId);
    setSlots(buildTacticalDeskSlots(presetId, usableProfiles));
  }

  function handleSaveCurrentPreset() {
    const clean = presetNameDraft.trim();
    if (!clean) return;
    void invoke<TaskPackDto>("save_task_pack", {
      id: null,
      name: clean,
      description: `协作桌常用配置（${slots.length} 栏）`,
      params: [],
      steps: [],
      basedOn: null,
      projectSettings: null,
      members: null,
      desk: deskSlotsToPackDesk(mode, allowAllCommand, slots),
    })
      .then(() => invoke<TaskPackDto[]>("list_task_packs"))
      .then((packs) => setSavedPresets(mergePackAndLegacyDeskPresets(packs, loadSavedDeskPresets())))
      .catch(() => setSavedPresets(saveDeskPreset(clean, mode, allowAllCommand, slots)));
    setSavingPreset(false);
    setPresetNameDraft("");
  }

  function handleApplySavedPreset(preset: SavedDeskPreset) {
    setMode(preset.mode);
    setAllowAllCommand(preset.allowAllCommand);
    const installed = usableProfiles.filter((p) => agents.some((a) => a.id === p.agent && a.binaryPath));
    setSlots(applySavedPresetToSlots(preset, preset.slots.some((s) => s.blind) && agents.length > 0 ? installed : usableProfiles));
    if (tab === "existing") setTab("preset3");
  }

  function updateSlot(id: string, patch: Partial<DeskLaunchSlotDraft>) {
    setSlots((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }

  function toggleExistingTab(tabId: string) {
    setPickedTabIds((prev) => {
      if (prev.includes(tabId)) return prev.filter((x) => x !== tabId);
      if (prev.length >= MAX_DESK_PANES) return prev;
      return [...prev, tabId];
    });
  }

  async function handleSubmit() {
    if (submitting) return;
    setError(null);
    if (tab === "existing") {
      if (pickedTabIds.length < 2) {
        setError("请至少勾选 2 段已打开的对话组成协作桌");
        return;
      }
      setSubmitting(true);
      try {
        await onLaunch({
          kind: "existing",
          cwd,
          mode,
          allowAllCommand,
          existingTabIds: pickedTabIds,
        });
        onClose();
      } catch (e) {
        setError(String(e));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (slots.some((s) => !s.alias.trim())) {
      setError("每一栏都需要一个昵称（供跨栏指挥时称呼）");
      return;
    }
    const lowerSet = new Set(slots.map((s) => s.alias.trim().toLowerCase()));
    if (lowerSet.size !== slots.length) {
      setError("各栏昵称不能重复，请区分开以便跨栏指挥");
      return;
    }
    setSubmitting(true);
    try {
      const res = await onLaunch({
        kind: "slots",
        cwd,
        mode,
        allowAllCommand,
        slots,
      });
      if (res && res.pausedSlots.length > 0) {
        setLaunchedEntries(res.launched);
        setPausedSlots(res.pausedSlots);
        return;
      }
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResolvePausedSlot(
    paused: DeskPausedSlot,
    resolution: "retry" | "readonly" | "confirm-shared",
  ) {
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const targetSlot: DeskLaunchSlotDraft =
        resolution === "readonly"
          ? { ...paused.slot, isolateWorktree: false, permission: "discuss" }
          : resolution === "confirm-shared"
            ? { ...paused.slot, isolateWorktree: false }
            : { ...paused.slot, isolateWorktree: true };
      const res = await onLaunch({
        kind: "slots",
        cwd,
        mode,
        allowAllCommand,
        slots: [targetSlot],
        alreadyLaunched: launchedEntries,
        explicitSharedWriteSlotIds:
          resolution === "confirm-shared" ? [paused.slot.id] : undefined,
      });
      const nextLaunched = res ? res.launched : launchedEntries;
      const retryStillPaused = res?.pausedSlots ?? [];
      const remaining = pausedSlots
        .filter((item) => item.slot.id !== paused.slot.id)
        .concat(
          retryStillPaused.map((item) => ({
            ...item,
            slotIndex: paused.slotIndex,
          })),
        );
      setLaunchedEntries(nextLaunched);
      setPausedSlots(remaining);
      if (remaining.length === 0) {
        onClose();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-2">
          <Columns3 size={15} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
          <span>多栏协作桌（真多输入框 + 跨栏指挥）</span>
        </span>
      }
      description="每栏都是完整独立的真对话（官方 Antigravity / Claude / Codex 均可满血运行），指挥栏可直接调同伴商讨方案或派活施工并同步拿到结果。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-micro text-l4">
            默认跨栏上限 20 次（顶条可随时切 50 次或不限）；开桌后每栏右下角仍可随时换模型
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-hairline px-3 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
            >
              {pausedSlots.length > 0 && launchedEntries.length > 0 ? "保留已启动栏并关闭" : "取消"}
            </button>
            {pausedSlots.length === 0 && (
              <button
                type="button"
                disabled={submitting || (tab === "existing" && pickedTabIds.length < 2)}
                onClick={() => void handleSubmit()}
                data-desk-launch-submit="1"
                className="rounded-md border border-cta-bd bg-cta px-3.5 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
              >
                {submitting ? "正在布桌…" : "开启协作桌"}
              </button>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* 模式切换 */}
        <div role="tablist" aria-label="布桌方式" className="grid grid-cols-2 gap-1.5 rounded-lg bg-inset p-1 sm:grid-cols-4">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "preset3"}
            onClick={() => switchTab("preset3")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              tab === "preset3" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <Columns3 size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>3 栏经典桌</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "preset2"}
            onClick={() => switchTab("preset2")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              tab === "preset2" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <Columns2 size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>2 栏商讨桌</span>
          </button>
          <button
            type="button"
            role="tab"
            data-desk-tab="tactical"
            aria-selected={tab === "tactical"}
            onClick={() => switchTab("tactical")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              tab === "tactical" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <Users size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>攻关编队</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "existing"}
            onClick={() => switchTab("existing")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              tab === "existing" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <Layers size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>组合已开对话</span>
          </button>
        </div>

        {/* 现场攻关编队挑选区（即时协同，不含长流程专家团） */}
        {tab === "tactical" && (
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-l1">选择一套即时攻关编队</span>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {DESK_TACTICAL_PRESETS.map((pr) => (
                <button
                  key={pr.id}
                  type="button"
                  data-desk-tactical-pick={pr.id}
                  onClick={() => pickTacticalPreset(pr.id)}
                  className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                    selectedPresetId === pr.id
                      ? "border-cta/50 bg-cta/10 text-l1"
                      : "border-hairline bg-canvas text-l2 hover:border-field hover:text-l1"
                  }`}
                >
                  <div className="text-xs font-medium">{pr.name}</div>
                  <div className="mt-0.5 line-clamp-2 text-micro text-l4">{pr.tagline}</div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 常用桌一键复用 / 保存条 */}
        {tab !== "existing" && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-hairline/80 bg-inset/35 px-2.5 py-1.5 text-micro">
            <span className="inline-flex items-center gap-1 font-medium text-l3">
              <Bookmark size={11} strokeWidth={1.8} aria-hidden="true" />
              <span>常用桌：</span>
            </span>
            {savedPresets.map((p) => (
              <span
                key={p.id}
                className="inline-flex items-center overflow-hidden rounded-md border border-hairline bg-canvas text-l2"
              >
                <button
                  type="button"
                  data-desk-saved-preset={p.name}
                  onClick={() => handleApplySavedPreset(p)}
                  className="px-2 py-0.5 hover:bg-hover hover:text-l1"
                  title={`一键套用「${p.name}」（${p.slots.length} 栏）`}
                >
                  {p.name}
                </button>
                <button
                  type="button"
                  aria-label={`删除常用桌 ${p.name}`}
                  onClick={() => {
                        if (p.id.startsWith("pack:")) {
                          const pid = p.id.slice(5);
                          void invoke("delete_task_pack", { id: pid })
                            .then(() => invoke<TaskPackDto[]>("list_task_packs"))
                            .then((packs) => setSavedPresets(mergePackAndLegacyDeskPresets(packs, loadSavedDeskPresets())))
                            .catch(() => {});
                        } else {
                          setSavedPresets(deleteSavedDeskPreset(p.id));
                        }
                      }}
                  className="border-l border-hairline px-1 py-0.5 text-l4 hover:bg-hover hover:text-warn-text"
                >
                  <X size={10} strokeWidth={2} aria-hidden="true" />
                </button>
              </span>
            ))}
            {savingPreset ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleSaveCurrentPreset();
                }}
                className="ml-auto flex items-center gap-1"
              >
                <input
                  autoFocus
                  value={presetNameDraft}
                  onChange={(e) => setPresetNameDraft(e.target.value)}
                  placeholder="起个名字，如 三巨头编程"
                  aria-label="常用桌名称"
                  className="h-6 w-36 rounded border border-cta bg-canvas px-2 text-micro text-l1 outline-none"
                />
                <button
                  type="submit"
                  className="h-6 rounded bg-cta px-2 text-micro font-medium text-cta-text"
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => setSavingPreset(false)}
                  className="h-6 rounded px-1.5 text-micro text-l4 hover:text-l1"
                >
                  取消
                </button>
              </form>
            ) : (
              <button
                type="button"
                data-desk-save-preset="1"
                onClick={() => setSavingPreset(true)}
                className="ml-auto rounded border border-dashed border-hairline px-2 py-0.5 text-micro text-l3 hover:border-field hover:text-l1"
              >
                + 存为常用桌
              </button>
            )}
          </div>
        )}

        {/* 项目目录选择（预设新开模式） */}
        {tab !== "existing" && (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-l1">工作目录</span>
            <div className="flex items-center gap-2">
              {projects.length > 0 ? (
                <select
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  className="h-8 flex-1 rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
                >
                  {!projects.some((p) => p.path === cwd) && (
                    <option value={cwd}>{cwd || "~"}</option>
                  )}
                  {projects.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.name}（{p.path}）
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  className="h-8 flex-1 rounded-lg border border-field bg-canvas px-2.5 font-mono text-xs text-l1 outline-none focus:border-cta"
                />
              )}
            </div>
          </label>
        )}

        {/* 各栏配置卡片 */}
        {tab !== "existing" ? (
          <div className="space-y-2.5">
            {slots.map((slot, idx) => {
              const selectedProfile = usableProfiles.find((p) => p.id === slot.profileId) ?? null;
              const models = selectedProfile?.models ?? [];
              return (
                <div
                  key={slot.id}
                  data-desk-slot={idx}
                  className="rounded-xl border border-hairline bg-inset/45 p-3"
                >
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <span className="rounded bg-canvas px-1.5 py-0.5 text-micro font-medium text-l3">
                      第 {idx + 1} 栏 · {slot.roleLabel}
                    </span>
                    <button
                      type="button"
                      disabled={slot.blind}
                      onClick={() => updateSlot(slot.id, { canCommand: !slot.canCommand })}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-micro transition-colors ${
                        slot.canCommand
                          ? "border-cta/45 bg-cta/12 font-medium text-cta"
                          : "border-hairline bg-canvas text-l3 hover:text-l1"
                      }`}
                    >
                      <Crown size={10.5} strokeWidth={1.9} aria-hidden="true" />
                      <span>{slot.blind ? "独立盲审" : slot.canCommand ? "有跨栏指挥权" : "接收指令"}</span>
                    </button>
                    <label className="ml-auto inline-flex items-center gap-1.5 text-micro text-l3">
                      <input
                        type="checkbox"
                        checked={slot.isolateWorktree}
                        onChange={(e) => updateSlot(slot.id, { isolateWorktree: e.target.checked })}
                        className="accent-cta"
                      />
                      <GitBranch size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>独立 Git 分支（防改文件冲突）</span>
                    </label>
                  </div>

                  <div className="space-y-2">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                      <label className="space-y-1 sm:col-span-3">
                        <span className="block text-micro text-l3">栏位昵称</span>
                        <input
                          type="text"
                          value={slot.alias}
                          onChange={(e) => updateSlot(slot.id, { alias: e.target.value })}
                          className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                        />
                      </label>

                      <label className="space-y-1 sm:col-span-6">
                        <span className="block text-micro text-l3">Agent 与连接</span>
                        <select
                          value={slot.profileId}
                          onChange={(e) => {
                            const nextProf = usableProfiles.find((p) => p.id === e.target.value);
                            if (!nextProf) return;
                            updateSlot(slot.id, {
                              profileId: nextProf.id,
                              agentId: nextProf.agent,
                              model: nextProf.models[0] ?? "",
                              ...(slot.permission === "discuss" && nextProf.agent === "agy"
                                ? { isolateWorktree: true }
                                : {}),
                            });
                          }}
                          className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                        >
                          {usableProfiles.map((p) => (
                            <option key={p.id} value={p.id}>
                              {agentLabel(p.agent)} · {p.name}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="space-y-1 sm:col-span-3">
                        <span className="block text-micro text-l3">权限档位</span>
                        <select
                          value={slot.permission}
                          onChange={(e) => {
                            const nextPerm = e.target.value as "discuss" | "ask" | "auto";
                            updateSlot(slot.id, {
                              permission: nextPerm,
                              ...(nextPerm === "discuss" && slot.agentId === "agy"
                                ? { isolateWorktree: true }
                                : {}),
                            });
                          }}
                          aria-label="权限档位"
                          className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l2 outline-none focus:border-cta"
                        >
                          <option value="discuss">只读审阅</option>
                          <option value="ask">问我批准</option>
                          <option value="auto">帮我批准</option>
                        </select>
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                      <label className="space-y-1 sm:col-span-8">
                        <span className="block text-micro text-l3">开局模型（可选列表或直接输入）</span>
                        <input
                          type="text"
                          list={`desk-models-${slot.id}`}
                          value={slot.model}
                          onChange={(e) => updateSlot(slot.id, { model: e.target.value })}
                          placeholder="留空走连接默认，或输入/选择模型名"
                          aria-label={`第 ${idx + 1} 栏开局模型`}
                          className="h-7 w-full rounded-md border border-field bg-canvas px-2 font-mono text-micro text-l1 outline-none focus:border-cta"
                        />
                        {models.length > 0 && (
                          <datalist id={`desk-models-${slot.id}`}>
                            {models.map((m) => (
                              <option key={m} value={m} />
                            ))}
                          </datalist>
                        )}
                      </label>

                      <label className="space-y-1 sm:col-span-4">
                        <span className="block text-micro text-l3">思考深度</span>
                        <select
                          value={slot.effort ?? ""}
                          onChange={(e) => updateSlot(slot.id, { effort: e.target.value })}
                          aria-label={`第 ${idx + 1} 栏思考深度`}
                          className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-micro text-l2 outline-none focus:border-cta"
                        >
                          <option value="">默认</option>
                          <option value="low">低（low）</option>
                          <option value="medium">中（medium）</option>
                          <option value="high">高（high）</option>
                          <option value="xhigh">极高（xhigh）</option>
                          <option value="max">最高（max）</option>
                        </select>
                      </label>
                    </div>
                  </div>
                  {slot.roleInstruction && (
                    <p className="mt-2 truncate text-micro text-l4" title={slot.roleInstruction}>
                      岗位职责：{slot.roleInstruction}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-xs text-l3">
              勾选 2～{MAX_DESK_PANES} 段已打开的对话并排放入协作桌（保持原进程不重启，第 1 勾选的默认为主指挥）：
            </p>
            <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-hairline bg-canvas/50 p-1.5">
              {candidateExistingTabs.length < 2 ? (
                <p className="py-6 text-center text-xs text-l4">
                  当前项目打开的对话不足 2 段，请切到「3 栏经典桌」或「2 栏商讨桌」一键新建。
                </p>
              ) : (
                candidateExistingTabs.map((t) => {
                  const idx = pickedTabIds.indexOf(t.id);
                  const checked = idx >= 0;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => toggleExistingTab(t.id)}
                      className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors ${
                        checked ? "bg-cta/12 text-l1" : "text-l2 hover:bg-hover"
                      }`}
                    >
                      <span
                        className={`flex size-4 shrink-0 items-center justify-center rounded border text-micro font-medium ${
                          checked ? "border-cta bg-cta text-cta-text" : "border-field bg-canvas text-transparent"
                        }`}
                      >
                        {checked ? idx + 1 : ""}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">{t.title}</span>
                      {t.agentId && (
                        <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 font-mono text-micro text-l4">
                          {agentLabel(t.agentId)}
                        </span>
                      )}
                      {idx === 0 && (
                        <span className="shrink-0 rounded bg-cta/15 px-1.5 py-0.5 text-micro text-cta">
                          主指挥
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* 跨栏控制模式 */}
        <div className="grid grid-cols-1 gap-2 rounded-xl border border-hairline bg-inset/40 p-3 sm:grid-cols-2">
          <div className="space-y-1">
            <span className="text-micro font-medium text-l2">跨栏派活放行方式</span>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setMode("confirm")}
                className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md border px-2 py-1.5 text-xs transition-colors ${
                  mode === "confirm"
                    ? "border-cta/50 bg-canvas font-medium text-l1"
                    : "border-hairline text-l3 hover:text-l1"
                }`}
              >
                <ShieldCheck size={12} strokeWidth={1.8} aria-hidden="true" />
                <span>先让我点放行</span>
              </button>
              <button
                type="button"
                onClick={() => setMode("auto")}
                className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md border px-2 py-1.5 text-xs transition-colors ${
                  mode === "auto"
                    ? "border-cta/50 bg-canvas font-medium text-l1"
                    : "border-hairline text-l3 hover:text-l1"
                }`}
              >
                <Zap size={12} strokeWidth={1.8} aria-hidden="true" />
                <span>自动指挥</span>
              </button>
            </div>
          </div>

          <div className="space-y-1">
            <span className="text-micro font-medium text-l2">谁能主动跨栏发消息</span>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setAllowAllCommand(false)}
                className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md border px-2 py-1.5 text-xs transition-colors ${
                  !allowAllCommand
                    ? "border-cta/50 bg-canvas font-medium text-l1"
                    : "border-hairline text-l3 hover:text-l1"
                }`}
              >
                <Crown size={12} strokeWidth={1.8} aria-hidden="true" />
                <span>按栏皇冠（默认左栏）</span>
              </button>
              <button
                type="button"
                onClick={() => setAllowAllCommand(true)}
                className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md border px-2 py-1.5 text-xs transition-colors ${
                  allowAllCommand
                    ? "border-cta/50 bg-canvas font-medium text-l1"
                    : "border-hairline text-l3 hover:text-l1"
                }`}
              >
                <span>全员自由互发</span>
              </button>
            </div>
          </div>
        </div>

        {pausedSlots.length > 0 && (
          <div
            data-desk-paused-panel="1"
            className="space-y-2.5 rounded-xl border border-warn-bd/60 bg-warn-bg/30 p-3 text-xs"
          >
            <div className="font-medium text-warn-text">
              部分席位的独立工作目录创建失败，已暂停启动该席（未降级为共享目录可写）
            </div>
            {launchedEntries.length > 0 && (
              <p className="text-micro text-l3">
                已就绪席位：{launchedEntries.map((e) => `${e.alias}（${e.cwd}）`).join("、")}。重试或关闭不会重新打开已启动席位。
              </p>
            )}
            <div className="space-y-2">
              {pausedSlots.map((item) => (
                <div
                  key={item.slot.id}
                  data-desk-paused-slot={item.slot.id}
                  className="rounded-lg border border-hairline bg-canvas p-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-l1">
                      第 {item.slotIndex + 1} 栏 · {item.slot.alias}
                    </span>
                    <span className="text-micro text-warn-text">原因：{item.reason}</span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={submitting}
                      data-desk-paused-action="retry"
                      onClick={() => void handleResolvePausedSlot(item, "retry")}
                      className="rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
                    >
                      重试独立目录
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      data-desk-paused-action="readonly"
                      onClick={() => void handleResolvePausedSlot(item, "readonly")}
                      className="rounded-md border border-field bg-canvas px-2.5 py-1 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-45"
                    >
                      改为只读加入
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      data-desk-paused-action="confirm-shared"
                      onClick={() => void handleResolvePausedSlot(item, "confirm-shared")}
                      className="rounded-md border border-warn-bd/60 bg-warn-bg/35 px-2.5 py-1 text-micro text-warn-text hover:brightness-105 disabled:opacity-45"
                    >
                      确认共享目录可写
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-warn-bd/60 bg-warn-bg/40 px-3 py-2 text-xs text-warn-text">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

/**
 * 执行「开启多栏协作桌」方案：支持直接组合已开标签（零重启），或按预设新建 2～4 栏完整对话，
 * 勾选了独立分支的栏位自动经 `coding_create_worktree` 开独立工作树防改文件冲突。
 */
export async function executeDeskLaunch(
  plan: DeskLaunchPlan,
  ctx: {
    openTabs: readonly { id: string; title: string; agentId?: string | null }[];
    addTab: (init: {
      cwd?: string;
      agentId?: string;
      profileId?: string;
      model?: string;
      effort?: string | null;
      title?: string;
      permission?: "discuss" | "write_tree";
      permissionMode?: NativePermissionMode | null;
      nativeMode?: boolean;
    }) => string;
    setActiveId: (id: string) => void;
    setExtraPaneIds: (ids: string[]) => void;
    setFocusedPaneId: (id: string | null) => void;
    setChatSurfaceForTabs: (ids: string[]) => void;
    applyPaneMetaBatch: (
      entries: Array<{
        tabId: string;
        alias: string;
        canCommand: boolean;
        blind?: boolean;
        branch?: string | null;
        roleInstruction?: string | null;
      }>,
      mode: DeskMode,
      allowAll: boolean,
      cwdHint?: string | null,
    ) => void;
    toast: (msg: string, tone?: "info" | "success" | "warning" | "error") => void;
  },
  ): Promise<DeskLaunchResult> {
  if (plan.kind === "existing" && plan.existingTabIds && plan.existingTabIds.length >= 2) {
    const ids = plan.existingTabIds;
    const aliases: string[] = [];
    const entries: DeskLaunchedEntry[] = ids.map((tid, idx) => {
      const t = ctx.openTabs.find((x) => x.id === tid);
      const alias = defaultPaneAlias(t?.agentId, t?.title, aliases);
      aliases.push(alias);
      return {
        slotId: tid,
        slotIndex: idx,
        tabId: tid,
        alias,
        canCommand: idx === 0,
        branch: null,
        cwd: plan.cwd || "~",
        permission: "write_tree",
      };
    });
    ctx.applyPaneMetaBatch(entries, plan.mode, plan.allowAllCommand, plan.cwd);
    const snap = entries.map((e) => ({
      tabId: e.tabId,
      alias: e.alias,
      canCommand: e.canCommand,
      permissionTier: "ask" as const,
      cwd: e.cwd,
      isolatedWorktree: false,
      draftText: "",
      queuedCount: 0,
      awaitingApprovalRequestId: null,
      runCount: 1,
    }));
    void auditLayoutSwitchDecoupling({
      beforePanes: snap,
      afterPanes: snap,
      visibleTabIdsAfter: entries.map((e) => e.tabId),
      newRunsTriggered: 0,
      extraGrantsIssued: 0,
    });
    return { launched: entries, pausedSlots: [], deferredSlots: [] };
  }

  const priorLaunched = plan.alreadyLaunched ? [...plan.alreadyLaunched] : [];
  const deferredIdSet = new Set(plan.deferredUntilAdoptionSlotIds ?? []);
  const allPlanSlots = plan.slots ?? [];
  const deferredSlots = allPlanSlots.filter((s) => deferredIdSet.has(s.id));
  const slots = allPlanSlots.filter((s) => !deferredIdSet.has(s.id));
  if (slots.length === 0 || (priorLaunched.length === 0 && slots.length < 2)) {
    return { launched: priorLaunched, pausedSlots: [], deferredSlots };
  }
  const blindSlots = slots.filter((slot) => slot.blind);
  if (
    priorLaunched.length === 0 &&
    blindSlots.length >= 2 &&
    new Set(blindSlots.map((slot) => slot.agentId)).size < 2
  ) {
    ctx.toast("单模型降级提醒：两席盲审使用同一家 CLI，可在开桌前修改连接与模型。", "warning");
  }
  const explicitSharedSet = new Set(plan.explicitSharedWriteSlotIds ?? []);
  const now = new Date();
  const prepared: Array<{
    slot: DeskLaunchSlotDraft;
    slotIndex: number;
    slotCwd: string;
    slotBranch: string | null;
  }> = [];
  const pausedSlots: DeskPausedSlot[] = [];

  for (let idx = 0; idx < slots.length; idx += 1) {
    const slot = slots[idx]!;
    const slotIndex = priorLaunched.length + idx;
    let slotCwd = (plan.cwd || "").trim() || "~";
    let slotBranch: string | null = null;
    if (slot.isolateWorktree && !explicitSharedSet.has(slot.id)) {
      if (!slotCwd || slotCwd === "~") {
        const reason = "当前未选定可创建独立工作树的项目目录";
        pausedSlots.push({ slotIndex, slot, reason });
        ctx.toast(`「${slot.alias}」未启动：${reason}`, "warning");
        continue;
      }
      const branch = buildDeskWorktreeBranch(slot.alias, slotIndex, now);
      try {
        const op = await invoke<{
          ok: boolean;
          message?: string;
          worktree?: { path?: string | null; branch?: string | null } | null;
        }>("coding_create_worktree", {
          repoPath: slotCwd,
          branch,
          source: { kind: "fromBase" },
        });
        const wtPath = op?.worktree?.path?.trim() ?? "";
        if (op?.ok && wtPath) {
          slotCwd = wtPath;
          slotBranch = op.worktree?.branch ?? branch;
        } else {
          const reason = op?.message?.trim() || "无法在该目录创建独立 Git 工作树";
          pausedSlots.push({ slotIndex, slot, reason });
          ctx.toast(`「${slot.alias}」独立目录创建失败，已暂停启动该栏：${reason}`, "warning");
          continue;
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err || "创建独立工作树异常");
        pausedSlots.push({ slotIndex, slot, reason });
        ctx.toast(`「${slot.alias}」独立目录创建失败，已暂停启动该栏：${reason}`, "warning");
        continue;
      }
    }
    prepared.push({ slot, slotIndex, slotCwd, slotBranch });
  }

  const createdIds: string[] = [];
  const newEntries: DeskLaunchedEntry[] = [];
  for (const { slot, slotIndex, slotCwd, slotBranch } of prepared) {
    const effPermission: "discuss" | "write_tree" =
      slot.blind || slot.permission === "discuss" ? "discuss" : "write_tree";
    const tid = ctx.addTab({
      cwd: slotCwd,
      agentId: slot.agentId,
      profileId: slot.profileId || undefined,
      model: slot.model || undefined,
      effort: slot.effort || null,
      title: slot.alias.trim(),
      permission: effPermission,
      permissionMode: slot.blind || slot.permission === "discuss" ? null : slot.permission,
      nativeMode: true,
    });
    createdIds.push(tid);
    newEntries.push({
      slotId: slot.id,
      slotIndex,
      tabId: tid,
      alias: slot.alias.trim(),
      canCommand: !slot.blind && slot.canCommand,
      blind: slot.blind,
      branch: slotBranch,
      roleInstruction: slot.roleInstruction ?? null,
      cwd: slotCwd,
      permission: effPermission,
    });
  }
  if (createdIds.length > 0) {
    ctx.setChatSurfaceForTabs(createdIds);
  }
  const allEntries = [...priorLaunched, ...newEntries];
  const anyBlind = allEntries.some((e) => Boolean(e.blind));
  if (allEntries.length >= 2) {
    ctx.applyPaneMetaBatch(
      allEntries,
      plan.mode,
      !anyBlind && plan.allowAllCommand,
      plan.cwd,
    );
  }
  return { launched: allEntries, pausedSlots, deferredSlots };
}
