import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, Check, ChevronDown, X } from "lucide-react";
import {
  applySettingAnswer,
  unfilledProjectSettings,
  type GroupOverviewDto,
} from "../project-group";
import {
  buildProjectAgentRoster,
  parseStepSlotKey,
  selectedProjectAgentProfile,
} from "../project-agents";
import { SETTING_NOTES } from "../setting-choices";
import { selectHiddenProfiles, useAppStore } from "../store";
import { toast } from "../toast";
import { AGENTS, type ProjectConfigReadDto, type ProjectDto } from "../types";
import AgentIcon from "./AgentIcon";
import {
  compactFieldClass,
  compactPrimaryActionClass,
  secondaryActionClass,
} from "./PageFrame";

const EMPTY_TASK_KINDS: ReadonlySet<string> = new Set();
const AGENT_PRIORITY_ORDER = ["claude-code", "codex", "kimi", "agy", "gemini"];

/**
 * 新项目开场向导（三步引导）：
 * 仅在全新、尚未有任何步骤保存或历史线程的项目里出现。
 * 1. 确认并快捷切换本项目成员默认模型（或跳「成员」页逐位配置）；
 * 2. 顺手点选项目全局设定（可跳过、支持展开全部未填项）；
 * 3. 一键进入第 1 步开工。
 */
export default function GroupWelcomeCard({
  overview,
  project,
  onProjectChanged,
  onOpenMembersTab,
  onStartFirstStep,
  onDirectKickoffFirstStep,
  directKickoffBusy = false,
  onDismiss,
  onSettingsUpdated,
}: {
  overview: GroupOverviewDto;
  project?: ProjectDto;
  onProjectChanged?: (next: ProjectDto) => void;
  onOpenMembersTab?: () => void;
  onStartFirstStep?: () => void;
  onDirectKickoffFirstStep?: () => void;
  directKickoffBusy?: boolean;
  onDismiss: () => void;
  onSettingsUpdated: () => void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const hiddenProfiles = useAppStore(selectHiddenProfiles);
  const setPage = useAppStore((s) => s.setPage);

  const unfilled = useMemo(() => unfilledProjectSettings(overview.settings), [overview.settings]);
  const totalSettings = overview.settings.length;
  const answeredSettings = Math.max(0, totalSettings - unfilled.length);
  const firstMember = overview.members[0] ?? null;

  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [savingIdx, setSavingIdx] = useState<number | null>(null);
  const [showAllSettings, setShowAllSettings] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelMenuWrapRef = useRef<HTMLDivElement>(null);
  const modelMenuTriggerRef = useRef<HTMLButtonElement>(null);

  const roster = useMemo(() => {
    if (!project) return null;
    return buildProjectAgentRoster({
      catalog: AGENTS,
      profiles,
      hiddenProfileIds: hiddenProfiles,
      defaultAgent: project.defaultAgent,
      defaultProfiles: project.defaultProfiles,
      defaultModels: project.defaultModels,
      tasks: [],
      taskKinds: EMPTY_TASK_KINDS,
      workMode: project.workMode,
    });
  }, [hiddenProfiles, profiles, project]);

  const defaultRow = useMemo(
    () => roster?.rows.find((row) => row.isProjectDefault) ?? null,
    [roster],
  );
  const defaultSelectedProfile = defaultRow
    ? selectedProjectAgentProfile(defaultRow)
    : undefined;
  const otherRows = useMemo(() => {
    if (!roster) return [];
    const defaultProfiles = project?.defaultProfiles ?? {};
    const rankOf = (row: (typeof roster.rows)[number]) => {
      if (Boolean(defaultProfiles[row.agentId])) return -10;
      const p = AGENT_PRIORITY_ORDER.indexOf(row.agentId);
      return p >= 0 ? p : 100;
    };
    return roster.rows
      .filter((row) => !row.isProjectDefault)
      .slice()
      .sort((a, b) => rankOf(a) - rankOf(b));
  }, [project?.defaultProfiles, roster]);
  const inlineOtherRows = useMemo(
    () => (otherRows.length <= 5 ? otherRows : otherRows.slice(0, 4)),
    [otherRows],
  );
  const hasMoreOtherRows = otherRows.length > inlineOtherRows.length;

  const customStepCount = useMemo(() => {
    const bindings = project?.taskBindings;
    if (!bindings) return 0;
    const names = new Set<string>();
    for (const slot of Object.keys(bindings)) {
      const parsed = parseStepSlotKey(slot);
      if (parsed) names.add(parsed.stepName);
    }
    return names.size;
  }, [project?.taskBindings]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const onDoc = (event: MouseEvent) => {
      if (!modelMenuWrapRef.current?.contains(event.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setModelMenuOpen(false);
        modelMenuTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [modelMenuOpen]);

  async function saveSetting(index: number, q: string, value: string) {
    const trimmed = value.trim();
    if (!trimmed) return;
    setSavingIdx(index);
    try {
      const read = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: overview.projectRoot,
      });
      const nextSettings = applySettingAnswer(read.config.settings ?? [], index, q, trimmed);
      await invoke("write_project_config", {
        path: overview.projectRoot,
        config: { ...read.config, settings: nextSettings },
        expectedVersion: read.version ?? null,
      });
      toast(`已记下「${q}：${trimmed}」`, "success");
      onSettingsUpdated();
    } catch (reason) {
      toast(`保存设定失败：${String(reason)}`, "error");
    } finally {
      setSavingIdx(null);
    }
  }

  async function saveDefaultAgent(agentId: string, label: string) {
    if (!project || savingModel) return;
    setSavingModel(true);
    try {
      await invoke("set_project_default_agent", {
        projectRoot: project.path,
        agent: agentId || null,
      });
      setModelMenuOpen(false);
      onProjectChanged?.({
        ...project,
        defaultAgent: agentId || null,
      });
      onSettingsUpdated();
      toast(`已将项目默认切到「${label}」`, "success");
    } catch (reason) {
      toast(`切换默认模型失败：${String(reason)}`, "error");
    } finally {
      setSavingModel(false);
    }
  }

  async function saveDefaultProfile(
    agentId: string,
    profileId: string,
    modelId: string,
    profileName: string,
  ) {
    if (!project || !agentId || savingModel) return;
    setSavingModel(true);
    const nextProfiles = { ...(project.defaultProfiles ?? {}) };
    if (profileId) nextProfiles[agentId] = profileId;
    else delete nextProfiles[agentId];
    const nextModels = { ...(project.defaultModels ?? {}) };
    if (profileId && modelId) nextModels[agentId] = modelId;
    else delete nextModels[agentId];
    try {
      await invoke("set_project_default_profile", {
        projectRoot: project.path,
        agent: agentId,
        profileId: profileId || null,
        model: modelId || null,
      });
      setModelMenuOpen(false);
      onProjectChanged?.({
        ...project,
        defaultProfiles: nextProfiles,
        defaultModels: nextModels,
      });
      onSettingsUpdated();
      toast(`已切到「${profileName} / ${modelId || "CLI 默认"}」`, "success");
    } catch (reason) {
      toast(`切换默认模型失败：${String(reason)}`, "error");
    } finally {
      setSavingModel(false);
    }
  }

  const showModelStep = Boolean(project && roster);
  const showSettingsStep = totalSettings > 0;
  const settingsStepNo = showModelStep ? 2 : 1;
  const startStepNo = (showModelStep ? 1 : 0) + (showSettingsStep ? 1 : 0) + 1;
  const visibleUnfilled = showAllSettings ? unfilled : unfilled.slice(0, 4);

  return (
    <section
      aria-label="项目群开场引导"
      className="ccode-well rounded-xl border border-hairline px-4 py-3 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium text-l1">
            项目群已就位 · 共 {overview.members.length} 位步骤负责人
          </p>
          <p className="mt-0.5 text-micro leading-4 text-l3">
            先确认成员用的模型、顺手定下设定，就可以直接从第 1 步开工；所有产出都先经你审过再保存。
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          知道了
          <X size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {/* 步骤 1：成员与默认模型 */}
      {showModelStep && roster && (
        <div className="mt-3 border-t border-hairline pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-seg-sel text-micro font-medium text-l2">
                1
              </span>
              <span className="text-micro font-medium text-l2">确认成员用的模型</span>
              {defaultRow && (
                <span className="text-micro text-l4">
                  {customStepCount > 0
                    ? `· 另有 ${customStepCount} 步单独指定`
                    : "· 全部成员跟随项目默认"}
                </span>
              )}
            </div>
            {onOpenMembersTab && (
              <button
                type="button"
                onClick={onOpenMembersTab}
                className="inline-flex items-center gap-0.5 text-micro text-l3 transition-colors hover:text-l1 hover:underline"
              >
                逐位配模型
                <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </div>

          {roster.rows.length === 0 ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-canvas/50 px-2.5 py-2">
              <span className="text-micro text-l3">
                还没有可用连接，先去连接页配一家 AI 即可开工。
              </span>
              <button
                type="button"
                onClick={() => setPage("profiles")}
                className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
              >
                去连接页
              </button>
            </div>
          ) : (
            <div className="mt-2 space-y-2">
              {defaultRow ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-canvas/50 px-2.5 py-1.5">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <AgentIcon
                      agent={defaultRow.agentId}
                      label={defaultRow.label}
                      size={14}
                      className="shrink-0"
                    />
                    <span className="shrink-0 font-medium text-l1">{defaultRow.label}</span>
                    {defaultSelectedProfile ? (
                      <span className="min-w-0 truncate font-mono text-micro text-l2">
                        {defaultSelectedProfile.name} / {defaultSelectedProfile.model}
                      </span>
                    ) : (
                      <span className="text-micro text-l4">还没有连接</span>
                    )}
                  </div>
                  {defaultRow.profiles.length > 1 && (
                    <div ref={modelMenuWrapRef} className="relative shrink-0">
                      <button
                        ref={modelMenuTriggerRef}
                        type="button"
                        disabled={savingModel}
                        aria-expanded={modelMenuOpen}
                        aria-haspopup="listbox"
                        aria-label={`更换 ${defaultRow.label} 的项目默认模型`}
                        onClick={() => setModelMenuOpen((v) => !v)}
                        className={`${secondaryActionClass} !h-6 gap-1 !px-2 !text-micro`}
                      >
                        <span>换模型</span>
                        <ChevronDown
                          size={11}
                          strokeWidth={1.8}
                          className={`transition-transform ${modelMenuOpen ? "rotate-180" : ""}`}
                          aria-hidden="true"
                        />
                      </button>
                      {modelMenuOpen && (
                        <ul
                          role="listbox"
                          aria-label={`${defaultRow.label} 可选连接与模型`}
                          className="ccode-float-surface absolute right-0 z-50 mt-1.5 max-h-56 w-64 max-w-[calc(100vw-3rem)] overflow-y-auto overscroll-contain rounded-xl border border-field p-1 text-xs shadow-lg"
                        >
                          {defaultRow.profiles.map((choice) => {
                            const selected =
                              choice.id === defaultSelectedProfile?.id &&
                              choice.modelId === defaultSelectedProfile?.modelId;
                            return (
                              <li key={`${choice.id}\n${choice.modelId}`}>
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={selected}
                                  disabled={savingModel}
                                  onClick={() =>
                                    void saveDefaultProfile(
                                      defaultRow.agentId,
                                      choice.id,
                                      choice.modelId,
                                      choice.name,
                                    )
                                  }
                                  className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-50 ${
                                    selected
                                      ? "bg-hover text-l1"
                                      : "text-l2 hover:bg-hover hover:text-l1"
                                  }`}
                                >
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-xs font-medium">
                                      {choice.name}
                                    </span>
                                    <span className="block truncate font-mono text-micro text-l3">
                                      {choice.model}
                                    </span>
                                  </span>
                                  {selected && (
                                    <Check
                                      size={13}
                                      className="shrink-0 text-cta"
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-micro text-l3">
                  还没选项目默认模型，点下方任一家即可设为本项目默认：
                </p>
              )}

              {inlineOtherRows.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-micro text-l4">
                    {defaultRow ? "切换默认：" : "设为默认："}
                  </span>
                  {inlineOtherRows.map((row) => {
                    const picked = selectedProjectAgentProfile(row);
                    return (
                      <button
                        key={row.agentId}
                        type="button"
                        disabled={savingModel}
                        title={
                          picked
                            ? `切到 ${row.label}（${picked.name} / ${picked.model}）`
                            : `切到 ${row.label}`
                        }
                        onClick={() => void saveDefaultAgent(row.agentId, row.label)}
                        className="inline-flex h-6 items-center gap-1.5 rounded-full border border-hairline bg-canvas/70 px-2.5 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1 disabled:opacity-50"
                      >
                        <AgentIcon agent={row.agentId} label={row.label} size={12} />
                        <span>{row.label}</span>
                      </button>
                    );
                  })}
                  {hasMoreOtherRows && onOpenMembersTab && (
                    <button
                      type="button"
                      onClick={onOpenMembersTab}
                      className="inline-flex h-6 items-center gap-0.5 rounded-full border border-hairline px-2 text-micro text-l3 transition-colors hover:border-field hover:bg-hover hover:text-l1"
                    >
                      <span>更多 {otherRows.length - inlineOtherRows.length} 家</span>
                      <ArrowRight size={10} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 步骤 2：项目全局设定（可跳过，复用 setting-choices.ts 直接点选） */}
      {showSettingsStep && (
        <div className="mt-3 border-t border-hairline pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-seg-sel text-micro font-medium text-l2">
                {settingsStepNo}
              </span>
              <span className="text-micro font-medium text-l2">顺手定一下项目全局设定</span>
              <span className="text-micro text-l4">
                {unfilled.length === 0
                  ? `· 已全部定好（${totalSettings}/${totalSettings}）`
                  : `· 可跳过，已定 ${answeredSettings}/${totalSettings}`}
              </span>
            </div>
            {unfilled.length > 4 && (
              <button
                type="button"
                onClick={() => setShowAllSettings((v) => !v)}
                className="text-micro text-l3 transition-colors hover:text-l1 hover:underline"
              >
                {showAllSettings ? "收起多余项" : `展开其余 ${unfilled.length - 4} 项`}
              </button>
            )}
          </div>
          {unfilled.length > 0 && (
            <div className="mt-2 space-y-2">
              {visibleUnfilled.map((item) => {
                const notes = SETTING_NOTES[item.field.q];
                const isSaving = savingIdx === item.index;
                return (
                  <div key={item.index} className="space-y-1">
                    <p className="text-xs font-medium text-l2">{item.field.q}</p>
                    {item.field.options ? (
                      <div className="flex flex-wrap gap-1.5">
                        {item.field.options.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            disabled={isSaving}
                            title={notes?.options[opt] ?? opt}
                            onClick={() => void saveSetting(item.index, item.field.q, opt)}
                            className={secondaryActionClass}
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={drafts[item.index] ?? ""}
                          onChange={(e) =>
                            setDrafts((cur) => ({ ...cur, [item.index]: e.target.value }))
                          }
                          placeholder={item.field.hint || "填写答案…"}
                          className={`${compactFieldClass} flex-1`}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void saveSetting(item.index, item.field.q, drafts[item.index] ?? "");
                            }
                          }}
                        />
                        <button
                          type="button"
                          disabled={isSaving || !(drafts[item.index] ?? "").trim()}
                          onClick={() =>
                            void saveSetting(item.index, item.field.q, drafts[item.index] ?? "")
                          }
                          className={secondaryActionClass}
                        >
                          记下
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 步骤 3：直接在群里开跑，或进第 1 步工位细调任务书 */}
      {firstMember && (onStartFirstStep || onDirectKickoffFirstStep) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-hairline pt-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-seg-sel text-micro font-medium text-l2">
              {startStepNo}
            </span>
            <span className="text-micro leading-4 text-l3">
              可以直接在下方和统筹 / 负责人聊定方向并原地开工，也可以一键启动第 1 步或进工位细调任务书。
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {onStartFirstStep && (
              <button
                type="button"
                onClick={onStartFirstStep}
                title={`进入第 1 步「${firstMember.name}」私聊与工位细调任务书`}
                className={`${secondaryActionClass} shrink-0`}
              >
                进「{firstMember.shortName}」工位
              </button>
            )}
            {onDirectKickoffFirstStep ? (
              <button
                type="button"
                disabled={directKickoffBusy}
                onClick={onDirectKickoffFirstStep}
                title={`留在项目群里直接启动第 1 步「${firstMember.name}」开工`}
                className={`${compactPrimaryActionClass} shrink-0 gap-1.5`}
              >
                <span>{directKickoffBusy ? "启动中…" : `直接开始「${firstMember.shortName}」`}</span>
                <ArrowRight size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            ) : onStartFirstStep ? (
              <button
                type="button"
                onClick={onStartFirstStep}
                className={`${compactPrimaryActionClass} shrink-0 gap-1.5`}
              >
                <span>进第 1 步「{firstMember.shortName}」商量 / 开工</span>
                <ArrowRight size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
