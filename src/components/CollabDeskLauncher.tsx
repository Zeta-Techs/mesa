import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Columns2, Columns3, Crown, GitBranch, Layers, ShieldCheck, Zap } from "lucide-react";
import { Modal } from "./Modal";
import { useAppStore } from "../store";
import { AGENTS, type ProjectDto } from "../types";
import {
  buildPresetDeskSlots,
  MAX_DESK_PANES,
  type DeskLaunchSlotDraft,
  type DeskMode,
} from "../collab-desk";

type LauncherTab = "preset3" | "preset2" | "existing";

export interface DeskLaunchPlan {
  kind: "slots" | "existing";
  cwd: string;
  mode: DeskMode;
  allowAllCommand: boolean;
  slots?: DeskLaunchSlotDraft[];
  existingTabIds?: string[];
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
  openTabs,
  currentPaneIds,
  initialMode,
  initialAllowAll,
  onClose,
  onLaunch,
}: {
  open: boolean;
  defaultCwd: string;
  openTabs: readonly { id: string; title: string; agentId?: string | null; cwd?: string | null }[];
  currentPaneIds: readonly string[];
  initialMode: DeskMode;
  initialAllowAll: boolean;
  onClose: () => void;
  onLaunch: (plan: DeskLaunchPlan) => Promise<void> | void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const [projects, setProjects] = useState<ProjectDto[]>([]);

  const [tab, setTab] = useState<LauncherTab>("preset3");
  const [cwd, setCwd] = useState(defaultCwd);
  const [mode, setMode] = useState<DeskMode>(initialMode);
  const [allowAllCommand, setAllowAllCommand] = useState(initialAllowAll);
  const [slots, setSlots] = useState<DeskLaunchSlotDraft[]>([]);
  const [pickedTabIds, setPickedTabIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usableProfiles = useMemo(
    () => profiles.filter((p) => !p.slotMissing),
    [profiles],
  );

  useEffect(() => {
    if (!open) return;
    let alive = true;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (alive && Array.isArray(list)) setProjects(list);
      })
      .catch(() => {});
    setError(null);
    setCwd(defaultCwd);
    setMode(initialMode);
    setAllowAllCommand(initialAllowAll);
    setSlots(buildPresetDeskSlots(usableProfiles, tab === "preset2" ? 2 : 3));
    const seed =
      currentPaneIds.length >= 2
        ? [...currentPaneIds]
        : openTabs.slice(0, Math.min(3, openTabs.length)).map((t) => t.id);
    setPickedTabIds(seed);
    return () => {
      alive = false;
    };
    // 仅打开时重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function switchTab(next: LauncherTab) {
    setTab(next);
    setError(null);
    if (next === "preset3") setSlots(buildPresetDeskSlots(usableProfiles, 3));
    if (next === "preset2") setSlots(buildPresetDeskSlots(usableProfiles, 2));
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
      await onLaunch({
        kind: "slots",
        cwd,
        mode,
        allowAllCommand,
        slots,
      });
      onClose();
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
            默认轮次上限 6 轮，随时可点顶条「总暂停」或「+6 轮」
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-hairline px-3 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || (tab === "existing" && pickedTabIds.length < 2)}
              onClick={() => void handleSubmit()}
              data-desk-launch-submit="1"
              className="rounded-md border border-cta-bd bg-cta px-3.5 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
            >
              {submitting ? "正在布桌…" : "开启协作桌"}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* 模式切换 */}
        <div role="tablist" aria-label="布桌方式" className="grid grid-cols-3 gap-1.5 rounded-lg bg-inset p-1">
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
                      onClick={() => updateSlot(slot.id, { canCommand: !slot.canCommand })}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-micro transition-colors ${
                        slot.canCommand
                          ? "border-cta/45 bg-cta/12 font-medium text-cta"
                          : "border-hairline bg-canvas text-l3 hover:text-l1"
                      }`}
                    >
                      <Crown size={10.5} strokeWidth={1.9} aria-hidden="true" />
                      <span>{slot.canCommand ? "有跨栏指挥权" : "接收指令"}</span>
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

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                    <label className="space-y-1">
                      <span className="block text-micro text-l3">栏位昵称</span>
                      <input
                        type="text"
                        value={slot.alias}
                        onChange={(e) => updateSlot(slot.id, { alias: e.target.value })}
                        className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                      />
                    </label>

                    <label className="space-y-1 sm:col-span-2">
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

                    <label className="space-y-1">
                      <span className="block text-micro text-l3">模型 / 权限</span>
                      <div className="flex gap-1">
                        {models.length > 0 ? (
                          <select
                            value={slot.model}
                            onChange={(e) => updateSlot(slot.id, { model: e.target.value })}
                            className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-1.5 text-micro text-l1 outline-none focus:border-cta"
                          >
                            {models.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            value={slot.model}
                            onChange={(e) => updateSlot(slot.id, { model: e.target.value })}
                            placeholder="默认"
                            className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-1.5 text-micro text-l1 outline-none focus:border-cta"
                          />
                        )}
                        <select
                          value={slot.permission}
                          onChange={(e) =>
                            updateSlot(slot.id, {
                              permission: e.target.value as "discuss" | "ask" | "auto",
                            })
                          }
                          aria-label="权限档位"
                          className="h-7 w-16 shrink-0 rounded-md border border-field bg-canvas px-1 text-micro text-l2 outline-none focus:border-cta"
                        >
                          <option value="discuss">只读</option>
                          <option value="ask">问我</option>
                          <option value="auto">帮批</option>
                        </select>
                      </div>
                    </label>
                  </div>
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
              {openTabs.length < 2 ? (
                <p className="py-6 text-center text-xs text-l4">
                  当前打开的对话不足 2 段，请切到「3 栏经典桌」或「2 栏商讨桌」一键新建。
                </p>
              ) : (
                openTabs.map((t) => {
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
                <span>自动指挥（限 6 轮）</span>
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

        {error && (
          <p role="alert" className="rounded-lg border border-warn-bd/60 bg-warn-bg/40 px-3 py-2 text-xs text-warn-text">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
